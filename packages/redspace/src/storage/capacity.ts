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
  const blobs = db.get<{ uniqueFiles: number; storedBytes: number; references: number; sourceBytes: number }>(sql`
    SELECT count(*) AS uniqueFiles, coalesce(sum(length(data)), 0) AS storedBytes,
           coalesce(sum(n), 0) AS "references", coalesce(sum(n * length(data)), 0) AS sourceBytes
    FROM attachment_blob JOIN (SELECT digest, sum(copies) AS n FROM part_attachment GROUP BY digest) USING(digest)
  `)!
  return {
    fileBytes: path === ":memory:" ? 0 : (statSync(path, { throwIfNoEntry: false })?.size ?? 0),
    walBytes: path === ":memory:" ? 0 : (statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0),
    ...pages,
    ...blobs,
  }
}

type Client = ReturnType<typeof Database.Client>
type Candidate = { id: string; hash: string }
type Phase = "scanning" | "ready" | "applying" | "done" | "expired" | "cancelled" | "busy"
type Action = "scan" | "continue" | "apply" | "cancel"

function progress(phase: Phase, token = "") {
  return {
    phase,
    token,
    scannedParts: 0,
    inlineFiles: 0,
    inlineBytes: 0,
    duplicates: 0,
    duplicateBytes: 0,
    changedParts: 0,
    skippedParts: 0,
  }
}

function begin(db: Client) {
  const end = db.get<{ n: number }>(sql`SELECT coalesce(max(rowid), 0) AS n FROM part`)!.n
  return {
    result: progress("scanning", randomUUID()),
    cursor: 0,
    end,
    first: new Map<string, Candidate>(),
    duplicates: new Set<string>(),
    targets: new Set<Candidate>(),
    timer: undefined as ReturnType<typeof setTimeout> | undefined,
  }
}

type Job = ReturnType<typeof begin>
const jobs = new WeakMap<Client, Job>()
// Avoid decoding unbounded historical tool results into JS strings.
const limit = 48 * 1024 * 1024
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
    if (!first && !db.get(sql`SELECT 1 FROM attachment_blob WHERE digest = ${item.digest}`)) {
      job.first.set(item.digest, row)
      continue
    }
    if (first) job.targets.add(first)
    job.targets.add(row)
    job.duplicates.add(item.digest)
    job.result.duplicates++
    job.result.duplicateBytes += item.data.length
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
    FROM part WHERE rowid > ? AND rowid <= ? ORDER BY rowid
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
function apply(row: Candidate, eligible: ReadonlySet<string>) {
  return Database.transaction(
    (db) => {
      const current = db.get<{ data: string }>(
        sql`SELECT data FROM part WHERE id = ${row.id} AND length(CAST(data AS blob)) <= ${limit}`,
      )
      if (!current || hash(current.data) !== row.hash) return false
      const { stored, pending } = Attachment.prepare(JSON.parse(current.data), eligible)
      if (!pending.size) return false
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
    if (apply(row, job.duplicates)) job.result.changedParts++
    else job.result.skippedParts++
    job.targets.delete(row)
    if (performance.now() >= until && job.targets.size) return
  }
  job.result.phase = "done"
}

// One bounded-lifetime plan per database. Only the client holding this
// preview's token can turn it into writes. The API exposes aggregates only.
export function attachments(input: { action: Action; token?: string }) {
  const db = Database.Client()
  const existing = jobs.get(db)
  if (input.action === "scan" && existing?.result.phase === "applying") return progress("busy")
  const job = input.action === "scan" ? begin(db) : existing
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
