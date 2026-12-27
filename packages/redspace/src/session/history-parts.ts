import { Database } from "@/storage/db"
import type { MessageV2 } from "./message-v2"
import type { MessageID, SessionID } from "./schema"

const MAX_READERS = 8
const MAX_MESSAGES = 2_000
const MAX_ESTIMATED_BYTES = 12 * 1024 * 1024
const MAX_TOTAL_ESTIMATED_BYTES = 32 * 1024 * 1024
type Part = MessageV2.Part
type Image = { url: string; bytes: number; users: number }
type Entry = { parts: Part[]; bytes: number; images?: Set<Image> }
type ImageCopy = (file: Record<string, unknown>, url: string) => string

const active = new Map<SessionID, Set<HistoryParts>>()
let readers = 0
let retainedBytes = 0

function dataVersion(db: ReturnType<typeof Database.Client>) {
  const statement = db.$client.prepare<{ data_version: number }, []>("PRAGMA data_version")
  try {
    return statement.get()?.data_version
  } finally {
    // Bun 的未释放语句会在 close 后继续占用 Windows 文件；Node 由连接管理语句。
    statement.finalize?.()
  }
}

// Persisted parts contain only JSON values (plus optional undefined fields
// restored on read). Keep immutable strings by reference instead of encoding
// and reparsing large tool bodies. Plugins and Pin may mutate nested objects.
function copy<T>(value: T, visit?: (bytes: number) => void, depth = 0, image?: ImageCopy): T {
  if (visit && depth === 64) throw new RangeError("History part nesting exceeds cache budget")
  if (typeof value === "string") {
    visit?.(value.length * 2 + 24)
    return value
  }
  if (!value || typeof value !== "object") {
    visit?.(8)
    return value
  }
  if (Array.isArray(value)) {
    visit?.(32 + value.length * 8)
    return value.map((item) => copy(item, visit, depth + 1, image)) as T
  }
  visit?.(48)
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    visit?.(24 + key.length * 2)
    const object = value as Record<string, unknown>
    const child = object[key]
    const cloned = image && key === "url" && object.type === "file" && typeof child === "string" &&
      child.length >= 64 * 1024 && child.startsWith("data:image/")
      ? image(object, child)
      : copy(child, visit, depth + 1, image)
    if (key === "__proto__") {
      Object.defineProperty(result, key, { value: cloned, enumerable: true, writable: true, configurable: true })
    } else result[key] = cloned
  }
  return result as T
}

export class HistoryParts {
  private messages = new Map<MessageID, Entry>()
  // Exact URL equality, including MIME and encoding. No sharing across
  // readers, projections or sessions. The map never owns file metadata.
  private images = new Map<string, Image>()
  private bytes = 0
  private db?: ReturnType<typeof Database.Client>
  private version?: number
  private enabled = false
  private projection?: "prompt"
  private closed = false

  constructor(readonly sessionID: SessionID) {}

  // Only cache committed reads. A separately opened SQLite connection may
  // bypass our projectors; data_version detects those commits.
  begin(db: Database.TxOrDb) {
    this.enabled = false
    if (this.closed || !("$client" in db)) return
    const current = dataVersion(db)
    if (current === undefined) return
    if (this.db !== db || this.version !== current) this.invalidate()
    this.db = db
    this.version = current
    this.enabled = true
  }

  finish() {
    if (!this.enabled) return true
    this.enabled = false
    const current = this.db && dataVersion(this.db)
    if (current !== this.version) {
      this.invalidate()
      return false
    }
    return true
  }

  selectProjection(projection?: "prompt") {
    if (this.projection === projection) return
    this.invalidate()
    this.projection = projection
  }

  read(id: MessageID) {
    const entry = this.enabled ? this.messages.get(id) : undefined
    return entry && copy(entry.parts)
  }

  remember(id: MessageID, parts: Part[]) {
    if (!this.enabled || this.messages.size >= MAX_MESSAGES || this.messages.has(id)) return
    const remaining = Math.min(MAX_ESTIMATED_BYTES - this.bytes, MAX_TOTAL_ESTIMATED_BYTES - retainedBytes)
    if (remaining < 64) return
    let bytes = 64
    let imageBytes = 0
    let images: Map<string, Image> | undefined
    const charge = (size: number) => {
      bytes += size
      if (bytes + imageBytes > remaining) throw new RangeError("History parts exceed cache budget")
    }
    const intern = (file: Record<string, unknown>, url: string) => {
      if (file.sessionID !== this.sessionID || file.messageID !== id) {
        charge(url.length * 2 + 24)
        return url
      }
      images ??= new Map()
      let item = images.get(url) ?? this.images.get(url)
      if (!item) {
        item = { url, bytes: url.length * 2 + 128, users: 0 }
        imageBytes += item.bytes
      }
      charge(48)
      images.set(url, item)
      return item.url
    }
    try {
      const snapshot = copy(parts, charge, 0, intern)
      // Commit the charges and owners only after the complete message fits.
      const refs = images && new Set(images.values())
      if (refs) for (const item of refs) {
        if (item.users++ === 0) this.images.set(item.url, item)
      }
      this.messages.set(id, { parts: snapshot, bytes, images: refs })
      this.bytes += bytes + imageBytes
      retainedBytes += bytes + imageBytes
    } catch {
      // Unusually large or deep values still use the normal uncached read.
    }
  }

  usage() {
    let imageReferences = 0
    for (const item of this.images.values()) imageReferences += item.users
    return { messages: this.messages.size, bytes: this.bytes, images: this.images.size, imageReferences }
  }

  invalidate(id?: MessageID) {
    if (id === undefined) {
      this.messages.clear()
      this.images.clear()
      retainedBytes -= this.bytes
      this.bytes = 0
      return
    }
    const entry = this.messages.get(id)
    if (!entry) return
    this.messages.delete(id)
    if (entry.images) for (const item of entry.images) {
      if (--item.users) continue
      this.images.delete(item.url)
      this.bytes -= item.bytes
      retainedBytes -= item.bytes
    }
    this.bytes -= entry.bytes
    retainedBytes -= entry.bytes
  }

  dispose() {
    if (this.closed) return
    this.closed = true
    this.invalidate()
    const group = active.get(this.sessionID)
    if (!group?.delete(this)) return
    readers--
    if (!group.size) active.delete(this.sessionID)
  }
}

export function createHistoryReader(sessionID: SessionID) {
  const reader = new HistoryParts(sessionID)
  if (readers >= MAX_READERS) {
    reader.dispose()
    return reader
  }
  let group = active.get(sessionID)
  if (!group) active.set(sessionID, (group = new Set()))
  group.add(reader)
  readers++
  return reader
}

export function hasCachedHistoryParts() {
  return retainedBytes > 0
}

export function invalidateHistoryParts(sessionID: SessionID, id?: MessageID) {
  const group = active.get(sessionID)
  if (!group) return
  Database.effect(() => {
    for (const reader of group) reader.invalidate(id)
  })
}

export function withHistoryReader<T>(
  sessionID: SessionID,
  reader: HistoryParts | undefined,
  read: (history?: HistoryParts) => T,
): T {
  if (reader?.sessionID !== sessionID) return read()
  let result: T
  let valid: boolean
  try {
    result = read(reader)
  } finally {
    valid = reader.finish()
  }
  return valid ? result : read()
}
