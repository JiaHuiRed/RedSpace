import { createHash } from "node:crypto"
import { eq, sql } from "drizzle-orm"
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
type Pending = Map<string, Payload & { copies: number }>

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

function transform(part: Part, replace: (file: File) => File): Part {
  if (part.type === "file") return replace(part)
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
  return { stored, pending }
}

// Runs in the same transaction as the part. An error here must roll back the
// projection too, including any trigger-driven release of an old attachment.
export function link(db: Database.TxOrDb, id: string, pending: Pending) {
  for (const { digest, data, copies } of pending.values()) {
    const inserted = db
      .insert(Blob)
      .values({ digest, data })
      .onConflictDoNothing()
      .returning({ digest: Blob.digest })
      .get()
    if (!inserted && !db.get(sql`SELECT 1 FROM attachment_blob WHERE digest = ${digest} AND data = ${data}`))
      throw new Error("Conflicting attachment payload")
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

export function restore(part: Part): Part {
  if (part.type !== "file" && part.type !== "tool") return part
  if (!files(part).some((file) => typeof file?.url === "string" && file.url.startsWith(marker))) return part
  return Database.use((db) => {
    const rows = db
      .select({ digest: Blob.digest, data: Blob.data })
      .from(Link)
      .innerJoin(Blob, eq(Blob.digest, Link.digest))
      .where(eq(Link.part_id, part.id))
      .all()
    const bodies = new Map<string, string>()
    for (const row of rows) {
      const data = Buffer.from(row.data)
      if (digest(data) !== row.digest) throw new Error("Attachment payload failed verification")
      bodies.set(row.digest, data.toString("base64"))
    }
    return transform(part, (file) => {
      if (typeof file?.url !== "string" || !file.url.startsWith(marker)) return file
      const body = bodies.get(file.url.slice(marker.length))
      if (!body) throw new Error("Missing attachment payload for this part")
      return { ...file, url: prefix(file) + body }
    })
  })
}
