import { toolAttachmentReference } from "@redcode-ai/core/util/tool-attachment"
import { createHash } from "node:crypto"
import { sql } from "drizzle-orm"
import type { MessageV2 } from "../session/message-v2"
import { AttachmentBlobTable as Blob, PartAttachmentTable as Link } from "./attachment.sql"
import { marker } from "./attachment-url"
import { Database } from "./db"

export { marker } from "./attachment-url"
export const minimumBytes = 1024
export const maximumBytes = 32 * 1024 * 1024
type File = MessageV2.FilePart
type Part = MessageV2.Part
type Payload = { digest: string; data: Buffer }
type Pending = Map<string, Payload & { copies: number; hasStoredCopy?: boolean }>

export function files(part: Part): readonly File[] {
  if (part.type === "file") return [part]
  if (part.type !== "tool" || part.state?.status !== "completed" || !Array.isArray(part.state.attachments)) return []
  return part.state.attachments
}

function prefix(file: File) {
  return "data:" + file.mime + ";base64,"
}

export function decode(file: File): Payload | undefined {
  if (typeof file?.url !== "string" || typeof file.mime !== "string" || !file.mime || !file.url.startsWith("data:"))
    return
  const head = prefix(file)
  if (!file.url.startsWith(head)) return
  const raw = file.url.slice(head.length)
  if (raw.length < (minimumBytes * 4) / 3 || raw.length > Math.ceil(maximumBytes / 3) * 4 || raw.length % 4) return
  const data = Buffer.from(raw, "base64")
  if (data.length < minimumBytes || data.length > maximumBytes || data.toString("base64") !== raw) return
  return { digest: digest(data), data }
}

function digest(data: Buffer) {
  return createHash("sha256").update(data).digest("hex")
}

function bytes(hash: string, inline: Uint8Array, storage: string | null) {
  const data = storage ? Database.volumes().read("media", storage) : Buffer.from(inline.buffer, inline.byteOffset, inline.byteLength)
  if (digest(data) !== hash) throw new Error("Attachment payload failed verification")
  return data
}

export function readBlob(db: Database.TxOrDb, hash: string) {
  const row = db.get<{ data: Uint8Array; storage: string | null }>(sql`
    SELECT data, storage FROM attachment_blob WHERE digest = ${hash}`)
  if (!row) throw new Error("Missing attachment payload")
  return bytes(hash, row.data, row.storage)
}

export function putBlob(db: Database.TxOrDb, data: Buffer, hash = digest(data)) {
  const inserted = db.insert(Blob).values({ digest: hash, data }).onConflictDoNothing().returning({ digest: Blob.digest }).get()
  if (!inserted) {
    const row = db.get<{ storage: string | null; same: number }>(sql`
      SELECT storage, data = ${data} AS same FROM attachment_blob WHERE digest = ${hash}`)
    if (!row || !(row.storage ? Database.volumes().read("media", row.storage).equals(data) : row.same))
      throw new Error("Conflicting attachment payload")
  }
  return hash
}

function transform(part: Part, replace: (file: File, index: number) => File): Part {
  if (part.type === "file") return replace(part, 0)
  if (
    part.type !== "tool" ||
    part.state?.status !== "completed" ||
    !Array.isArray(part.state.attachments) ||
    !part.state.attachments.length
  )
    return part
  return { ...part, state: { ...part.state, attachments: part.state.attachments.map(replace) } }
}

// The event and the live renderer always keep their original URLs. Only the
// durable projection is compact. Each link belongs to the actual part ID.
export function prepare(part: Part, eligible?: ReadonlySet<string>) {
  const pending: Pending = new Map()
  const stored = transform(part, (file) => {
    if (typeof file?.url === "string" && file.url.startsWith(marker)) {
      if (eligible) return file
      throw new Error("Internal attachment references cannot be submitted")
    }
    const item = decode(file)
    if (!item || (eligible && !eligible.has(item.digest))) return file
    const known = pending.get(item.digest)
    if (known) known.copies++
    else pending.set(item.digest, { ...item, copies: 1 })
    return { ...file, url: marker + item.digest }
  })
  // A legacy tool may already reference the same bytes. link() replaces the
  // count for the whole part, including markers before the first inline copy.
  if (eligible && pending.size) {
    for (const file of files(part)) {
      if (typeof file?.url !== "string" || !file.url.startsWith(marker)) continue
      const item = pending.get(file.url.slice(marker.length))
      if (!item) continue
      item.copies++
      item.hasStoredCopy = true
    }
  }
  return { stored, pending }
}

// Runs in the same transaction as the part. An error here must roll back the
// projection too, including any trigger-driven release of an old attachment.
export function link(db: Database.TxOrDb, id: string, pending: Pending) {
  for (const { digest, data, copies, hasStoredCopy } of pending.values()) {
    // Adding an inline copy must not legitimize a marker that this part never owned.
    if (hasStoredCopy && !db.get(sql`
      SELECT 1 FROM part_attachment JOIN attachment_blob USING(digest)
      WHERE part_id = ${id} AND digest = ${digest}
    `)) throw new Error("Missing attachment payload for this part")
    putBlob(db, data, digest)
    db.insert(Link)
      .values({ part_id: id, digest, copies })
      .onConflictDoUpdate({
        target: [Link.part_id, Link.digest],
        set: { copies },
        setWhere: sql`${Link.copies} <> ${copies}`,
      })
      .run()
  }
}

function referenced(part: Part) {
  if (part.type !== "file" && part.type !== "tool") return false
  return files(part).some((file) => typeof file?.url === "string" && file.url.startsWith(marker))
}

// Collect only links owned by this read. Group before joining the BLOB so
// duplicate references never pull the same binary through SQLite twice.
// Stream distinct originals one by one to avoid retaining a page of buffers.
export function restore(parts: Part[], attachments?: "reference"): Part[] {
  const stored = parts.filter(referenced)
  if (!stored.length) return parts
  // Keep the per-part link and blob existence checks even for a reference.
  // A user upload may share its digest with a tool result on the same page.
  const originals = attachments ? stored.flatMap((part) => part.type === "file" ? [part.url.slice(marker.length)] : []) : []
  const statement = Database.Client().$client.prepare<
    { digest: string; owners: string; data: Uint8Array | null; storage: string | null }, [number, string, string]
  >(`
    SELECT links.digest, links.owners, b.storage,
      CASE WHEN ? OR links.digest IN (SELECT value FROM json_each(?)) THEN b.data END AS data
    FROM (
      SELECT digest, json_group_array(part_id) AS owners
      FROM part_attachment
      WHERE part_id IN (SELECT value FROM json_each(?))
      GROUP BY digest
    ) AS links
    JOIN attachment_blob AS b ON b.digest = links.digest
  `)
  const bodies = new Map<string, { owners: Set<string>; body?: string }>()
  const ids = JSON.stringify(stored.map((part) => part.id))
  try {
    for (const row of statement.iterate(attachments ? 0 : 1, JSON.stringify(originals), ids)) {
      const owners = new Set<string>(JSON.parse(row.owners))
      if (row.data === null) {
        bodies.set(row.digest, { owners })
        continue
      }
      const data = bytes(row.digest, row.data, row.storage)
      bodies.set(row.digest, { owners, body: data.toString("base64") })
    }
  } finally {
    statement.finalize?.()
  }
  return parts.map((part) => {
    if (!referenced(part)) return part
    return transform(part, (file, index) => {
      if (typeof file?.url !== "string" || !file.url.startsWith(marker)) return file
      const payload = bodies.get(file.url.slice(marker.length))
      if (!payload?.owners.has(part.id)) throw new Error("Missing attachment payload for this part")
      if (attachments && part.type === "tool") return { ...file, url: toolAttachmentReference(index) }
      if (payload.body === undefined) throw new Error("Missing attachment payload for this part")
      return { ...file, url: prefix(file) + payload.body }
    })
  })
}
