import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js"

// Only resolved sessions enter the trail. A draft, filter or home route never
// displaces the previous reading position. sessionView owns the scroll anchor.
export function createSessionTrail(server: () => string) {
  const [trail, set] = createSignal({ server: server(), hrefs: [] as string[], index: -1 })
  let pending: number | undefined
  function visit(href: string) {
    const previous = trail()
    const current = previous.server === server() ? previous : { server: server(), hrefs: [], index: -1 }
    if (current.hrefs[current.index] === href) return
    const index = pending
    pending = undefined
    if (index !== undefined && current.hrefs[index] === href) return void set({ ...current, index })
    const hrefs = [...current.hrefs.slice(0, current.index + 1), href].slice(-24)
    set({ server: server(), hrefs, index: hrefs.length - 1 })
  }
  function target(delta: number) {
    const current = trail()
    if (current.server === server()) return current.hrefs[current.index + delta]
  }
  function go(delta: number) {
    const href = target(delta)
    if (!href) return
    pending = trail().index + delta
    location.hash = href
  }
  return { visit, target, go }
}

type Mark = { id: string; pinned: boolean; unread: boolean }
function read(key: string): Mark[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    if (!Array.isArray(data)) return []
    return data.filter((m) => typeof m?.id === "string" && typeof m.pinned === "boolean" &&
      typeof m.unread === "boolean").slice(0, 128)
  } catch {
    return []
  }
}

export function sessionMarks(scope: () => string, current: () => string | undefined) {
  const key = createMemo(() => "redspace.gui-v2.session-marks:" + scope())
  const state = createMemo(() => createSignal(read(key())))
  const index = createMemo(() => new Map(state()[0]().map((m) => [m.id, m])))
  const get = (id: string) => index().get(id)
  function toggle(id: string, kind: "pinned" | "unread") {
    const previous = get(id) ?? { id, pinned: false, unread: false }
    const item = { ...previous, [kind]: !previous[kind] }
    const next = state()[0]().filter((m) => m.id !== id)
    if (item.pinned || item.unread) next.unshift(item)
    const limited = next.slice(0, 128)
    state()[1](limited)
    try { localStorage.setItem(key(), JSON.stringify(limited)) } catch { /* window only */ }
  }
  // Explicit navigation to a visible reader clears its own flag. Progress
  // notifications never appear in this dependency list.
  const opened = () => {
    const id = current()
    if (!document.hidden && id && get(id)?.unread) toggle(id, "unread")
  }
  createEffect(on([key, current], opened))
  document.addEventListener("visibilitychange", opened)
  onCleanup(() => document.removeEventListener("visibilitychange", opened))
  return { get, toggle }
}
