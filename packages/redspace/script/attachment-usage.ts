import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"

// One row at a time, retain only digests for the current session. Never resolve
// external references, cross permission boundaries or print identifiers.
export function attachmentUsage(db: Database) {
  const result = {
    sessionsWithImages: 0,
    sessionsWithRepeats: 0,
    images: 0,
    bytes: 0,
    repeatImages: 0,
    repeatBytes: 0,
    externalImages: 0,
    malformed: 0,
  }
  const rows = db.query<{ session_id: string; data: string }, []>(`
    SELECT session_id, data FROM part
    WHERE CASE WHEN json_valid(data) THEN
      json_extract(data, '$.type') = 'file' OR
      (json_extract(data, '$.type') = 'tool' AND json_type(data, '$.state.attachments') = 'array')
    ELSE 1 END
    ORDER BY session_id, id
  `)
  let current: string | undefined
  let repeated = false
  const seen = new Set<string>()
  for (const row of rows.iterate()) {
    if (current !== row.session_id) {
      current = row.session_id
      seen.clear()
      repeated = false
    }
    try {
      const part = JSON.parse(row.data)
      const files = part.type === "file" ? [part] : part.state.attachments
      for (const file of files) {
        if (typeof file?.mime !== "string" || !file.mime.startsWith("image/")) continue
        if (typeof file.url !== "string") {
          result.malformed++
          continue
        }
        if (!file.url.startsWith("data:")) {
          result.externalImages++
          continue
        }
        const comma = file.url.indexOf(",")
        if (comma < 0 || !file.url.slice(0, comma).endsWith(";base64")) {
          result.malformed++
          continue
        }
        const raw = file.url.slice(comma + 1)
        const bytes = Buffer.from(raw, "base64")
        if (!bytes.length || bytes.toString("base64") !== raw) {
          result.malformed++
          continue
        }
        const key = JSON.stringify([part.type, file.mime, file.metadata?.trust, file.metadata?.variant,
          createHash("sha256").update(bytes).digest("hex")])
        if (!seen.size) result.sessionsWithImages++
        result.images++
        result.bytes += bytes.length
        if (seen.has(key)) {
          if (!repeated) result.sessionsWithRepeats++
          repeated = true
          result.repeatImages++
          result.repeatBytes += bytes.length
        }
        seen.add(key)
      }
    } catch {
      result.malformed++
    }
  }
  return result
}

if (import.meta.main) {
  if (process.argv.length !== 3) throw new Error("Usage: bun script/attachment-usage.ts <database>")
  const db = new Database(process.argv[2]!, { readonly: true })
  try {
    console.log(JSON.stringify(attachmentUsage(db), null, 2))
  } finally {
    db.close()
  }
}
