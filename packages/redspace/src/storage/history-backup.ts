import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { sql } from "drizzle-orm"
import { init } from "#db"
import { Volumes } from "./volumes"

type DB = ReturnType<typeof init>
const tables = ["part", "message", "group_history_line", "attachment_blob"] as const

function open(source: string) {
  const file = fs.statSync(source)
  if (!file.isFile() || !file.size) throw new Error("Expected a non-empty SQLite database")
  return init(path.resolve(source), { readonly: true })
}

function available(destination: string) {
  for (const suffix of ["", "-wal", "-shm", "-journal", ".volumes"]) {
    if (fs.lstatSync(destination + suffix, { throwIfNoEntry: false }))
      throw new Error("Backup destination or SQLite sidecar already exists")
  }
}

// Early installations could retain todos after a session was deleted. They
// are not ours to repair. Compare complete orphan rows (not just the count)
// with the source before publishing a backup or completing a conversion.
function orphanTodos(db: DB) {
  const hash = createHash("sha256")
  let count = 0
  if (db.get(sql`SELECT 1 FROM pragma_foreign_key_list('todo')
    WHERE "table"='session' AND "from"='session_id' AND "to"='id'`)) {
    const rows = db.$client.prepare(`SELECT t.* FROM todo t WHERE NOT EXISTS
      (SELECT 1 FROM session s WHERE s.id=t.session_id) ORDER BY t.session_id,t.position`)
    try {
      for (const row of rows.iterate()) {
        hash.update(JSON.stringify(row))
        count++
      }
    } finally {
      rows.finalize?.()
    }
  }
  return { count, fingerprint: hash.digest("hex") }
}

export function baseline(source: string) {
  const db = open(source)
  try {
    return orphanTodos(db)
  } finally {
    db.$client.close()
  }
}

export function backup(source: string, destination: string) {
  const target = path.resolve(destination)
  if (["-wal", "-shm", "-journal"].some((suffix) => !path.relative(path.resolve(source) + suffix, target)))
    throw new Error("Backup destination is a source SQLite sidecar")
  available(destination)
  const dir = fs.mkdtempSync(path.join(path.dirname(target), ".history-backup-"))
  const file = path.join(dir, "snapshot.db")
  try {
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 })
    const original = open(source)
    let before
    try {
      before = orphanTodos(original)
      original.run(sql`VACUUM INTO ${file}`)
    } finally {
      original.$client.close()
    }
    const counts = inspect(init(file), source, true, before)
    // Unlike rename, a hard link never replaces a concurrent creator's file.
    available(destination)
    fs.linkSync(file, destination)
    return counts
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
}

export function verify(source: string, before?: ReturnType<typeof baseline>) {
  return inspect(open(source), source, false, before)
}

// Counts cover the input snapshot. bytes counts external payloads, including
// media; attachmentBytes counts all attachment blobs, inline or external.
function inspect(db: DB, source: string, hydrate: boolean, before?: ReturnType<typeof baseline>) {
  const counts = { history: 0, media: 0, bytes: 0, attachments: 0, attachmentBytes: 0 }
  let volumes: Volumes | undefined
  try {
    if (hydrate) db.run(sql`PRAGMA journal_mode = DELETE`)
    db.run(sql`BEGIN`)
    const columns = (name: string) =>
      db.all<{ name: string }>(sql`SELECT name FROM pragma_table_info(${name})`).map((row) => row.name)
    const external = tables.filter((name) => columns(name).includes("storage"))
    // Representation changes must not invalidate message_usage or release
    // part_attachment links. Suspend triggers only in the private snapshot.
    const config = hydrate && columns("history_config").includes("enabled")
    const updated: string[] = config ? [...external, "history_config"] : external
    const triggers =
      hydrate && updated.length
        ? db.all<{ name: string; sql: string }>(sql`
          SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'
          AND tbl_name IN (SELECT value FROM json_each(${JSON.stringify(updated)})) ORDER BY rowid`)
        : []
    for (const trigger of triggers) db.run(sql`DROP TRIGGER ${sql.identifier(trigger.name.replaceAll('"', '""'))}`)
    if (config) {
      db.run(sql`INSERT INTO history_config(id,enabled) VALUES(1,0) ON CONFLICT(id) DO UPDATE SET enabled=0`)
    }
    for (const name of external) {
      const table = sql.identifier(name)
      // Page only keys, never a batch of potentially oversized payloads.
      let cursor: string | undefined
      for (;;) {
        const rows = db.all<{ id: string; storage: string }>(sql`
          SELECT CAST(rowid AS TEXT) AS id, storage FROM ${table} WHERE storage IS NOT NULL
          ${cursor === undefined ? sql`` : sql`AND rowid > ${cursor}`} ORDER BY rowid LIMIT 256`)
        if (!rows.length) break
        for (const row of rows) {
          const kind = name === "attachment_blob" ? "media" : "history"
          volumes ??= new Volumes(source)
          const data = volumes.read(kind, row.storage)
          counts[kind]++
          counts.bytes += data.length
          if (name !== "attachment_blob") history(db, name, row.id, data, hydrate)
          else if (hydrate) db.run(sql`UPDATE attachment_blob SET data=${data}, storage=NULL WHERE rowid=${row.id}`)
          else {
            const blob = db.get<{ digest: string }>(sql`SELECT digest FROM attachment_blob WHERE rowid=${row.id}`)
            if (!blob) throw new Error("Missing attachment")
            checkAttachment(blob.digest, data)
          }
        }
        cursor = rows[rows.length - 1].id
      }
      if (hydrate && db.get(sql`SELECT 1 FROM ${table} WHERE storage IS NOT NULL LIMIT 1`))
        throw new Error("Backup contains external references")
    }
    for (const trigger of triggers) db.run(sql.raw(trigger.sql))
    if (hydrate) db.run(sql`COMMIT`)
    if (db.get<{ integrity_check: string }>(sql`PRAGMA integrity_check`)?.integrity_check !== "ok")
      throw new Error("SQLite integrity check failed")
    const todos = orphanTodos(db)
    const violations = db.get<{ total: number; todos: number }>(sql`SELECT count(*) AS total,
      count(*) FILTER (WHERE "table"='todo' AND parent='session') AS todos FROM pragma_foreign_key_check`)!
    if (violations.total !== todos.count || violations.todos !== todos.count || (before && before.fingerprint !== todos.fingerprint))
      throw new Error("SQLite foreign key check failed")
    if (columns("attachment_blob").includes("digest")) {
      const filter = external.includes("attachment_blob") && !hydrate ? "WHERE storage IS NULL" : ""
      const statement = db.$client.prepare<{ digest: string; data: Uint8Array }, []>(
        `SELECT digest,data FROM attachment_blob ${filter}`,
      )
      try {
        for (const row of statement.iterate()) checkAttachment(row.digest, row.data)
      } finally {
        statement.finalize?.()
      }
    }
    if (!hydrate) db.run(sql`COMMIT`)
    return todos.count ? { ...counts, orphanTodos: todos.count } : counts
  } finally {
    try {
      volumes?.close()
    } finally {
      db.$client.close()
    }
  }

  function checkAttachment(digest: string, data: Uint8Array) {
    if (!(data instanceof Uint8Array) || createHash("sha256").update(data).digest("hex") !== digest)
      throw new Error("Attachment digest mismatch")
    counts.attachments++
    counts.attachmentBytes += data.length
  }
}

function history(db: DB, name: "part" | "message" | "group_history_line", id: string, data: Buffer, hydrate: boolean) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(data)
  if (name === "group_history_line") {
    if (hydrate) db.run(sql`UPDATE group_history_line SET text=${text}, storage=NULL WHERE rowid=${id}`)
    return
  }
  const type = name === "message" ? "array" : "object"
  if (!db.get(sql`SELECT 1 WHERE json_valid(${text}) AND json_type(${text})=${type}`))
    throw new Error("Invalid history payload")
  if (name === "part") {
    if (hydrate) db.run(sql`UPDATE part SET data=${text}, storage=NULL WHERE rowid=${id}`)
    return
  }
  if (
    !db.get(sql`SELECT 1 FROM message WHERE rowid=${id}
      AND json_type(data)='object' AND coalesce(json_type(data,'$.summary'),'object')='object'`)
  )
    throw new Error("Invalid message summary")
  if (hydrate)
    db.run(sql`UPDATE message SET data=json_set(data,'$.summary.diffs',json(${text})),
    storage=NULL WHERE rowid=${id}`)
}

export * as HistoryBackup from "./history-backup"
