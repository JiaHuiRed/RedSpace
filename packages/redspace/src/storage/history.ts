import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"
import { Database } from "./db"
import type { Volumes } from "./volumes"

const AGE = 30 * 86400_000
const MAX = 48 * 1024 * 1024
const tables = ["attachment_blob", "message", "part", "group_history_line"] as const
type Table = typeof tables[number]
type Row = { n: number; size: number; session: string | null }

export function enabled(db: Database.TxOrDb) {
  return !!db.get(sql`SELECT 1 FROM history_config WHERE id = 1 AND enabled = 1`)
}

export function groupText(text: string, storage: string | null) {
  return storage ? Database.volumes().read("history", storage).toString("utf8") : text
}

// Evaluate the whole family inside the publishing transaction. A missing parent,
// cycle, recent sibling or interrupted run disqualifies the family. time_archived
// only controls visibility and must not influence storage.
function cold(db: Database.TxOrDb, id: string, cutoff: number) {
  return !!db.get(sql`
    WITH RECURSIVE parents(id, parent_id) AS (
      SELECT id, parent_id FROM session WHERE id = ${id}
      UNION SELECT s.id, s.parent_id FROM session s JOIN parents p ON s.id = p.parent_id
    ), family(id) AS (
      SELECT id FROM parents WHERE parent_id IS NULL
      UNION ALL SELECT s.id FROM session s JOIN family f ON s.parent_id = f.id
    )
    SELECT 1 WHERE EXISTS (SELECT 1 FROM family) AND NOT EXISTS (
      SELECT 1 FROM family f JOIN session s ON s.id = f.id
      WHERE s.time_updated >= ${cutoff} OR s.time_created >= ${cutoff}
        OR EXISTS (SELECT 1 FROM session_recovery r WHERE r.session_id = s.id)
        OR EXISTS (SELECT 1 FROM message m WHERE m.session_id = s.id AND m.time_created >= ${cutoff})
    )`)
}

// The indexed shape and all operational flags stay hot. Do not rewrite control
// parts, tool inputs, unsettled calls or attachment ownership. Only the explicit
// content projections (search, outline, transcript, edit receipts) need to read
// the full JSON. New writes replace that one row, not an entire thawed session.
function slim(raw: string) {
  const part = JSON.parse(raw)
  if (part.type === "text" || part.type === "reasoning") {
    delete part.text
  } else if (part.type === "tool" && part.state?.status === "completed") {
    if (part.state.attachments?.some((file: { url?: string }) => file.url?.startsWith("data:"))) return
    delete part.state.output
    if (part.state.metadata) {
      delete part.state.metadata.diff
      delete part.state.metadata.filediff
      delete part.state.metadata.diagnostics
      delete part.state.metadata.files
    }
  } else return
  const data = JSON.stringify(part)
  if (Buffer.byteLength(raw) - Buffer.byteLength(data) >= 512) return data
}

function move(db: Database.TxOrDb, files: Volumes, table: Table, row: Row, cutoff: number) {
  if (table === "attachment_blob") {
    const blob = db.get<{ digest: string; data: Uint8Array }>(sql`
      SELECT digest,data FROM attachment_blob WHERE rowid=${row.n} AND storage IS NULL`)
    if (!blob) return false
    const data = Buffer.from(blob.data)
    if (createHash("sha256").update(data).digest("hex") !== blob.digest) throw new Error("Damaged attachment")
    const ref = files.write("media", data)
    db.run(sql`UPDATE attachment_blob SET data=x'',storage=${ref} WHERE rowid=${row.n}`)
    return true
  }
  if (table === "group_history_line") {
    const line = db.get<{ text: string }>(sql`
      SELECT text FROM group_history_line g WHERE seq=${row.n} AND storage IS NULL
        AND time_created < ${cutoff} AND seq < (
          SELECT seq FROM group_history_line WHERE room_id=g.room_id ORDER BY seq DESC LIMIT 1 OFFSET 63
        )`)
    if (!line) return false
    const ref = files.write("history", Buffer.from(line.text))
    db.run(sql`UPDATE group_history_line SET text='',storage=${ref} WHERE seq=${row.n}`)
    return true
  }
  if (table === "message") {
    // Detach only the array: later json_set operations on branch pointers must
    // never be shadowed by a stale copy of the message in a volume.
    const msg = db.get<{ diffs: string }>(sql`
      SELECT data -> '$.summary.diffs' AS diffs FROM message WHERE rowid=${row.n} AND storage IS NULL
        AND json_extract(data,'$.role')='user' AND json_type(data,'$.summary.diffs')='array'
        AND coalesce(json_extract(data,'$.delivery'),'') NOT IN ('queued','pending_steer')`)
    if (!msg || Buffer.byteLength(msg.diffs) < 4096) return false
    const ref = files.write("history", Buffer.from(msg.diffs))
    db.run(sql`UPDATE message SET data=json_remove(data,'$.summary.diffs'),storage=${ref} WHERE rowid=${row.n}`)
    return true
  }
  const part = db.get<{ data: string }>(sql`
    SELECT data FROM part WHERE rowid=${row.n} AND storage IS NULL AND session_id=${row.session}
      AND time_updated < ${cutoff} AND time_created < ${cutoff}
      AND EXISTS (SELECT 1 FROM message m WHERE m.id=part.message_id AND m.session_id=part.session_id
        AND coalesce(json_extract(m.data,'$.delivery'),'') NOT IN ('queued','pending_steer'))`)
  if (!part) return false
  const data = slim(part.data)
  if (!data) return false
  const ref = files.write("history", Buffer.from(part.data))
  db.run(sql`UPDATE part SET data=${data},storage=${ref} WHERE rowid=${row.n}`)
  return true
}

// Only a bounded page of lengths crosses a yield. Re-read the row under the
// writer lock, including its owner: a rowid may have been reused in between.
export function* sweep(now = Date.now()) {
  const db = Database.Client()
  const files = Database.volumes()
  const cutoff = now - AGE
  const totals = { attachment_blob: 0, message: 0, part: 0, group_history_line: 0 }
  for (const table of tables) {
    const name = sql.identifier(table)
    const field = sql.identifier(table === "group_history_line" ? "text" : "data")
    const owner = table === "part" ? sql`session_id` : sql`null`
    const min = table === "part" ? 512 : table === "message" ? 4096 : 1
    const end = db.get<{ n: number }>(sql`SELECT coalesce(max(rowid),0) n FROM ${name}`)!.n
    let cursor = 0
    while (cursor < end) {
      if (!enabled(db)) return totals
      const rows = db.all<Row>(sql`
        SELECT rowid n, ${owner} AS session, octet_length(${field}) size FROM ${name}
        WHERE rowid > ${cursor} AND rowid <= ${end} AND storage IS NULL ORDER BY rowid LIMIT 1024`)
      if (!rows.length) break
      cursor = rows[rows.length - 1].n
      const candidates = rows.filter((r) => r.size >= min && r.size <= MAX)
      let index = 0
      while (index < candidates.length) {
        try {
          const active = db.transaction((tx) => {
            if (!enabled(tx)) return false
            const eligible = new Map<string, boolean>()
            const until = performance.now() + 20
            let size = 0
            do {
              const row = candidates[index++]
              if (row.session !== null) {
                if (!eligible.has(row.session)) eligible.set(row.session, cold(tx, row.session, cutoff))
                if (!eligible.get(row.session)) continue
              }
              size += row.size
              if (move(tx, files, table, row, cutoff)) totals[table]++
            } while (index < candidates.length && size < 4 * 1024 * 1024 && performance.now() < until)
            files.flush()
            return true
          }, { behavior: "immediate" })
          if (!active) return totals
        } finally {
          files.abort()
        }
        yield totals
      }
      if (!candidates.length) yield totals
    }
  }
  return totals
}
