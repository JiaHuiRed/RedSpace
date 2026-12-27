import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { sessionDiffs } from "@/utils/diffs"
import type { SessionFeedRow } from "./session-feed"

export type SessionWindowScope = {
  client: OpencodeClient
  server: string
  directory: string
  sessionID: string
  revision?: number
  generation?: number
}

export type SessionWindowSnapshot = {
  revisionKey?: string
  rows: SessionFeedRow[]
  more: boolean
  newer: boolean
}

// File details come from the authoritative read. Retaining patch strings here
// evicts a whole 40-message preview for a single 1 MiB diff.
function previewRow(row: SessionFeedRow): SessionFeedRow {
  const info = row.info
  if (info.role !== "user" || !info.summary?.diffs.length) return row
  const summary = { ...info.summary, diffs: sessionDiffs(info.summary.diffs) }
  return { ...row, info: { ...info, summary } }
}

// This preview is never a journal cursor. Lossy entries cannot be revalidated.
// Bound retained object/string size before cloning, so a large tool result is not duplicated
// just to find out that it exceeds the cache budget.
function retainedBytes(value: unknown, limit: number) {
  let bytes = 0
  const seen = new WeakSet<object>()
  const visit = (item: unknown, depth: number): boolean => {
    if (typeof item === "string") bytes += item.length * 2 + 16
    else if (item !== null && typeof item === "object") {
      if (depth > 40 || seen.has(item)) return false
      seen.add(item)
      bytes += 64
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue
        bytes += key.length * 2 + 16
        if (bytes > limit || !visit((item as Record<string, unknown>)[key], depth + 1)) return false
      }
    } else bytes += 8
    return bytes <= limit
  }
  return visit(value, 0) ? bytes : undefined
}

export function createSessionWindowCache(limits = { entries: 8, bytes: 8 * 1024 * 1024, entryBytes: 2 * 1024 * 1024 }) {
  // Preview identity must not keep a disconnected client and all of its per-client caches alive.
  type StoredScope = Omit<SessionWindowScope, "client"> & { client: WeakRef<OpencodeClient> }
  const entries: { scope: StoredScope; value: SessionWindowSnapshot; bytes: number }[] = []
  let bytes = 0
  const same = (a: StoredScope, b: SessionWindowScope) =>
    a.client.deref() === b.client && a.server === b.server && a.directory === b.directory && a.sessionID === b.sessionID
  const remove = (index: number) => {
    if (index < 0) return
    const [entry] = entries.splice(index, 1)
    bytes -= entry!.bytes
    return entry
  }
  const forget = (scope: SessionWindowScope) => {
    remove(entries.findIndex((entry) => same(entry.scope, scope)))
  }
  return {
    forget,
    take(scope: SessionWindowScope) {
      // Ownership transfers to the active reader; the cache keeps no mutable live store.
      const entry = remove(entries.findIndex((entry) => same(entry.scope, scope)))
      if (entry?.scope.revision !== scope.revision || entry?.scope.generation !== scope.generation) return
      return entry?.value
    },
    put(scope: SessionWindowScope, value: SessionWindowSnapshot) {
      forget(scope)
      if (!value.rows.length) return
      const rows = value.rows.map(previewRow)
      const lossy = rows.some((row, index) => row !== value.rows[index])
      const preview = { ...value, rows, ...(lossy ? { revisionKey: undefined } : {}) }
      const size = retainedBytes(preview, Math.min(limits.bytes, limits.entryBytes))
      if (size === undefined) return
      let copy: SessionWindowSnapshot
      try {
        copy = structuredClone(preview)
      } catch {
        return
      }
      for (let i = entries.length - 1; i >= 0; i--) {
        if (!entries[i].scope.client.deref()) remove(i)
      }
      while (entries.length && (entries.length >= limits.entries || bytes + size > limits.bytes)) remove(0)
      entries.push({ scope: { ...scope, client: new WeakRef(scope.client) }, value: copy, bytes: size })
      bytes += size
    },
  }
}

export const sessionWindowCache = createSessionWindowCache()
