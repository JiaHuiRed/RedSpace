// Window-local display choices. Never persist task ids or server responses here.
export function windowPreference(name: string) {
  const key = "RedSpace.gui-v2.window." + name
  return {
    get() {
      try { return sessionStorage.getItem(key) } catch { return null }
    },
    set(value: string) {
      try { sessionStorage.setItem(key, value) } catch { /* Storage is optional. */ }
    },
  }
}
