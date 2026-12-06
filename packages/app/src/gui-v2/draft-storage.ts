// Failed disk writes stay usable across reader remounts in this window. Do not claim
// these fallback values are durable: a process exit still requires a successful disk write.
const volatileDrafts = new Map<string, string>()

export function readDraftValue(key: string) {
  if (volatileDrafts.has(key)) return volatileDrafts.get(key) ?? ""
  return readPersistedDraftValue(key)
}

export function readPersistedDraftValue(key: string) {
  try {
    if (typeof localStorage !== "undefined") return localStorage.getItem(key) ?? ""
  } catch {
    // Storage may be disabled.
  }
  return ""
}

export function writeDraftValue(key: string, value: string, fallback: boolean) {
  try {
    if (typeof localStorage !== "undefined") {
      if (value) localStorage.setItem(key, value)
      else localStorage.removeItem(key)
      volatileDrafts.delete(key)
      return true
    }
  } catch {
    // Leave recovery to the source slot during a cross-session transfer.
  }
  if (fallback) volatileDrafts.set(key, value)
  return false
}
