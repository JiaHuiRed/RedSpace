import type { StoredSend } from "./session-draft"

// Keep one fallback per existing draft key. For an in-flight send keep the original
// snapshot so polling an ID never serializes or parses a large inline attachment.
type WindowSend = { send: StoredSend; length: number; previous?: string; replaced?: boolean }
type WindowValue = { value: string; previous?: string }
const volatileDrafts = new Map<string, WindowValue | WindowSend>()

// 窗口内恢复编辑状态，跟随服务端客户端释放。只保留最近使用的非空草稿，不写入磁盘。
export function windowDrafts<T>(limit = 32) {
  const clients = new WeakMap<object, Map<string, T>>()
  return (client: object, key: string) => {
    let drafts = clients.get(client)
    if (!drafts) clients.set(client, drafts = new Map())
    return {
      read: () => drafts.get(key),
      clearClient: () => drafts.clear(),
      write(value?: T) {
        drafts.delete(key)
        if (value === undefined) return
        drafts.set(key, value)
        if (drafts.size > limit) drafts.delete(drafts.keys().next().value!)
      },
    }
  }
}

function diskValue(key: string) {
  try {
    return localStorage.getItem(key) ?? ""
  } catch {
    // An inaccessible store is different from an empty slot.
    return undefined
  }
}

export function readPersistedDraftValue(key: string) {
  return diskValue(key) ?? ""
}

export function readDraftValue(key: string) {
  const local = volatileDrafts.get(key)
  if (!local) return readPersistedDraftValue(key)
  if ("send" in local) return JSON.stringify(local.send)
  if (local.previous === undefined) return local.value
  const current = diskValue(key)
  if (current === undefined || current === local.previous) return local.value
  volatileDrafts.delete(key)
  return current
}

export function windowDraftKeys() {
  return volatileDrafts.keys()
}

export function windowSend(key: string) {
  const local = volatileDrafts.get(key)
  if (!local || !("send" in local)) return
  const current = diskValue(key)
  // A competing disk write revokes the old request's ownership. Its only copy
  // stays available for explicit recovery or discard, even if disk clears later.
  if (current !== undefined && current !== (local.previous ?? "")) local.replaced = true
  return local
}

// The budget accommodates a full 20 MiB prompt after base64 expansion. Never
// evict another unresolved message to admit a new one.
export function keepWindowSend(key: string, send: StoredSend) {
  const files = send.files?.map(({ dataUrl, ...file }) => file)
  const length = JSON.stringify({ ...send, files }).length +
    (send.files?.reduce((total, file) => total + (file.dataUrl?.length ?? 0), 0) ?? 0)
  let total = length
  let count = 1
  for (const [id, item] of volatileDrafts) {
    if (id === key || !("send" in item)) continue
    count++
    total += item.length
  }
  if (count > 32 || total > 32 * 1024 * 1024) return false
  volatileDrafts.set(key, { send, length, previous: diskValue(key) })
  return true
}

export function writeDraftValue(key: string, value: string, fallback: boolean | "tracked") {
  if (windowSend(key)?.replaced) {
    if (!value) volatileDrafts.delete(key)
    return false
  }
  try {
    if (value) localStorage.setItem(key, value)
    else localStorage.removeItem(key)
    volatileDrafts.delete(key)
    return true
  } catch {
    // Leave recovery to the source slot during a cross-session transfer.
  }
  if (fallback) {
    const previous = !value || fallback === "tracked" ? diskValue(key) : undefined
    if (value || previous) volatileDrafts.set(key, { value, previous })
    else volatileDrafts.delete(key)
  }
  return false
}
