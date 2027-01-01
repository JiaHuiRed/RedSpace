import { createHash, randomUUID } from "node:crypto"
import { statSync } from "node:fs"
import { sql } from "drizzle-orm"
import type { MessageV2 } from "../session/message-v2"
import * as Attachment from "./attachment"
import { Database } from "./db"

export function stats() {
  const path = Database.getPath()
  const db = Database.Client()
  const pages = db.get<{ pageBytes: number; freeBytes: number }>(sql`
    SELECT page_count * page_size AS pageBytes, freelist_count * page_size AS freeBytes
    FROM pragma_page_count, pragma_page_size, pragma_freelist_count
  `)!
  // SQLite can measure a BLOB without loading the content. Avoid reading
  // message JSON entirely until the user asks for a legacy scan.
  const blobs = db.get<{ uniqueFiles: number; storedBytes: number; references: number; sourceBytes: number; mediaPayloadBytes: number }>(sql`
    WITH owners AS (
      SELECT digest, copies FROM part_attachment UNION ALL SELECT digest, 1 FROM group_history_image
    ), sizes AS (
      SELECT coalesce(CAST(storage AS INTEGER),length(data)) AS size, storage, n
      FROM attachment_blob JOIN (SELECT digest, sum(copies) AS n FROM owners GROUP BY digest) USING(digest)
    )
    SELECT count(*) AS uniqueFiles, coalesce(sum(size), 0) AS storedBytes, coalesce(sum(n), 0) AS "references",
           coalesce(sum(n * size), 0) AS sourceBytes, coalesce(sum(size) FILTER (WHERE storage IS NOT NULL), 0) AS mediaPayloadBytes
    FROM sizes
  `)!
  return {
    fileBytes: path === ":memory:" ? 0 : (statSync(path, { throwIfNoEntry: false })?.size ?? 0),
    walBytes: path === ":memory:" ? 0 : (statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0),
    ...pages,
    ...blobs,
    ...Database.volumes().stats(),
    historyEnabled: !!db.get(sql`SELECT 1 FROM history_config WHERE id = 1 AND enabled = 1`),
  }
}

type Client = ReturnType<typeof Database.Client>
type Candidate = { id: string; hash: string }
type Phase = "scanning" | "ready" | "applying" | "done" | "expired" | "cancelled" | "busy"
type Action = "scan" | "continue" | "apply" | "cancel"
type Mode = "duplicates" | "compact"

function progress(phase: Phase, mode: Mode = "duplicates", token = "") {
  return {
    phase,
    mode,
    token,
    scannedParts: 0,
    inlineFiles: 0,
    inlineBytes: 0,
    duplicates: 0,
    duplicateBytes: 0,
    targetFiles: 0,
    targetParts: 0,
    estimatedPayloadSavingsBytes: 0,
    changedParts: 0,
    skippedParts: 0,
  }
}

function begin(db: Client, mode: Mode = "duplicates") {
  const end = db.get<{ n: number }>(sql`SELECT coalesce(max(rowid), 0) AS n FROM part`)!.n
  return {
    result: progress("scanning", mode, randomUUID()),
    cursor: 0,
    end,
    first: new Map<string, { row: Candidate; savings: number }>(),
    eligible: new Set<string>(),
    shared: new Set<string>(),
    targets: new Set<Candidate>(),
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }
}

type Job = ReturnType<typeof begin>
const jobs = new WeakMap<Client, Job>()
// Avoid decoding unbounded historical tool results into JS strings.
const limit = 48 * 1024 * 1024
// Only for legacy singletons. Small BLOBs and their indexes can cost more pages than they save.
const compactMinimum = 64 * 1024
const hash = (raw: string) => createHash("sha256").update(raw).digest("hex")

function inspect(db: Client, job: Job, id: string, raw: string) {
  if (!raw.includes("data:") || !raw.includes(";base64,")) return
  const part = parse(raw)
  if (!part || typeof part !== "object") {
    job.result.skippedParts++
    return
  }
  let row: Candidate | undefined
  for (const file of Attachment.files(part)) {
    const item = Attachment.decode(file)
    if (!item) continue
    job.result.inlineFiles++
    job.result.inlineBytes += item.data.length
    row ??= { id, hash: hash(raw) }
    const first = job.first.get(item.digest)
    const seen = !!first || job.eligible.has(item.digest)
    if (!seen && db.get(sql`SELECT 1 FROM attachment_blob WHERE digest = ${item.digest}`)) job.shared.add(item.digest)
    const duplicate = seen || job.shared.has(item.digest)
    // Charge a new original only on its first occurrence. URL headers may differ for identical bytes.
    const savings = Buffer.byteLength(file.url) - Buffer.byteLength(Attachment.marker + item.digest) -
      (duplicate ? 0 : item.data.length)
    if (!duplicate && (job.result.mode === "duplicates" || item.data.length < compactMinimum)) {
      job.first.set(item.digest, { row, savings })
      continue
    }
    if (first) {
      job.first.delete(item.digest)
      job.targets.add(first.row)
      job.result.targetFiles++
      job.result.estimatedPayloadSavingsBytes += first.savings
    }
    if (duplicate) {
      job.result.duplicates++
      job.result.duplicateBytes += item.data.length
    }
    job.eligible.add(item.digest)
    job.targets.add(row)
    job.result.targetFiles++
    job.result.targetParts = job.targets.size
    job.result.estimatedPayloadSavingsBytes += savings
  }
}

function parse(raw: string): MessageV2.Part | undefined {
  try {
    return JSON.parse(raw)
  } catch {
    return undefined
  }
}

// A request advances the job by one short slice. No open cursor, writer lock
// or file contents survive between requests, including while awaiting consent.
function scan(db: Client, job: Job, until: number) {
  const statement = db.$client.prepare<
    { n: number; id: string; size: number; raw: string | null },
    [number, number, number, number]
  >(`
    SELECT rowid AS n, id, length(CAST(data AS blob)) AS size,
      CASE WHEN length(CAST(data AS blob)) BETWEEN ? AND ? THEN data END AS raw
    FROM part WHERE rowid > ? AND rowid <= ? AND storage IS NULL ORDER BY rowid
  `)
  try {
    for (const row of statement.iterate(Math.ceil(Attachment.minimumBytes / 3) * 4, limit, job.cursor, job.end)) {
      job.cursor = row.n
      job.result.scannedParts++
      if (row.size > limit) job.result.skippedParts++
      if (row.raw) inspect(db, job, row.id, row.raw)
      if (performance.now() >= until && job.cursor < job.end) return
    }
  } finally {
    statement.finalize?.()
  }
  job.first.clear()
  job.result.phase = "ready"
}

// Check the *whole* projected part before writing. Rows edited, removed or
// migrated by another window after the preview must not be overwritten.
function apply(row: Candidate, job: Job) {
  return Database.transaction(
    (db) => {
      const current = db.get<{ data: string }>(
        sql`SELECT data FROM part WHERE id = ${row.id} AND storage IS NULL AND length(CAST(data AS blob)) <= ${limit}`,
      )
      if (!current || hash(current.data) !== row.hash) return false
      const { stored, pending } = Attachment.prepare(JSON.parse(current.data), job.eligible)
      if (!pending.size) return false
      // A preview that promised reuse must not recreate a BLOB released by a different session.
      for (const digest of pending.keys()) {
        if (job.shared.has(digest) && !db.get(sql`SELECT 1 FROM attachment_blob WHERE digest = ${digest}`)) return false
      }
      db.run(sql`UPDATE part SET data = ${JSON.stringify(stored)} WHERE id = ${row.id}`)
      Attachment.link(db, row.id, pending)
      return true
    },
    { behavior: "immediate" },
  )
}

function advance(job: Job) {
  const until = performance.now() + 25
  if (job.result.phase === "scanning") return scan(Database.Client(), job, until)
  if (job.result.phase !== "applying") return
  for (const row of job.targets) {
    if (apply(row, job)) job.result.changedParts++
    else job.result.skippedParts++
    job.targets.delete(row)
    if (performance.now() >= until && job.targets.size) return
  }
  job.result.phase = "done"
}

// One bounded-lifetime plan per database. Only the client holding this
// preview's token can turn it into writes. The API exposes aggregates only.
export function attachments(input: { action: Action; token?: string; mode?: Mode }) {
  const db = Database.Client()
  const existing = jobs.get(db)
  if (input.action !== "scan" && input.mode !== undefined) return progress("expired")
  if (input.action === "scan" && existing?.result.phase === "applying") return progress("busy", input.mode)
  const job = input.action === "scan" ? begin(db, input.mode) : existing
  if (!job || (input.action !== "scan" && input.token !== job.result.token)) return progress("expired")
  clearTimeout(existing?.timer)
  jobs.delete(db)
  if (input.action === "cancel") return { ...job.result, phase: "cancelled" as const, token: "" }
  if (input.action === "apply" && job.result.phase === "ready") job.result.phase = "applying"
  advance(job)
  if (job.result.phase === "done") return { ...job.result, token: "" }
  jobs.set(db, job)
  job.timer = setTimeout(() => jobs.delete(db), 5 * 60_000)
  job.timer.unref()
  return { ...job.result }
}
