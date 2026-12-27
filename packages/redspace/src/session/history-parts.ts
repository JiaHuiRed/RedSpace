import { Database } from "@/storage/db"
import type { MessageV2 } from "./message-v2"
import type { MessageID, SessionID } from "./schema"

const MAX_READERS = 8
const MAX_MESSAGES = 2_000
const MAX_ESTIMATED_BYTES = 12 * 1024 * 1024
const MAX_TOTAL_ESTIMATED_BYTES = 32 * 1024 * 1024
type Part = MessageV2.Part
type Entry = { parts: Part[]; bytes: number }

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
function copy<T>(value: T, visit?: (bytes: number) => void, depth = 0): T {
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
    return value.map((item) => copy(item, visit, depth + 1)) as T
  }
  visit?.(48)
  const result: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    visit?.(24 + key.length * 2)
    const cloned = copy((value as Record<string, unknown>)[key], visit, depth + 1)
    if (key === "__proto__") {
      Object.defineProperty(result, key, { value: cloned, enumerable: true, writable: true, configurable: true })
    } else result[key] = cloned
  }
  return result as T
}

export class HistoryParts {
  private messages = new Map<MessageID, Entry>()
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
    if (!this.enabled || this.messages.size >= MAX_MESSAGES) return
    const remaining = Math.min(MAX_ESTIMATED_BYTES - this.bytes, MAX_TOTAL_ESTIMATED_BYTES - retainedBytes)
    if (remaining < 64) return
    let bytes = 64
    try {
      const snapshot = copy(parts, (size) => {
        bytes += size
        if (bytes > remaining) throw new RangeError("History parts exceed cache budget")
      })
      this.messages.set(id, { parts: snapshot, bytes })
      this.bytes += bytes
      retainedBytes += bytes
    } catch {
      // Unusually large or deep values still use the normal uncached read.
    }
  }

  invalidate(id?: MessageID) {
    if (id === undefined) {
      this.messages.clear()
      retainedBytes -= this.bytes
      this.bytes = 0
      return
    }
    const entry = this.messages.get(id)
    if (!entry) return
    this.messages.delete(id)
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
