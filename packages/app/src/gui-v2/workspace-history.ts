import { createEffect, createSignal, on } from "solid-js"

export const RECENT_PROJECTS = 5
export const MAX_PINNED_PROJECTS = RECENT_PROJECTS - 1
const MAX_WORKSPACE_HISTORY = 24
const workspaceHistoryKey = (server: string) => `redspace.gui-v2.workspace-recents:${server}`

function readWorkspaceHistory(server: string, pins = false): string[] | undefined {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(workspaceHistoryKey(server) + (pins ? ":pins" : "")) ?? "[]")
    if (!Array.isArray(data)) return []
    return Array.from(new Set(data.filter((id): id is string => typeof id === "string" && id.length > 0)))
      .slice(0, MAX_WORKSPACE_HISTORY)
  } catch {
    return undefined
  }
}

export function createWorkspaceHistory(serverKey: () => string) {
  const [history, setHistory] = createSignal({ server: serverKey(), ids: readWorkspaceHistory(serverKey()) ?? [] })
  const ids = () => {
    const state = history()
    return state.server === serverKey() ? state.ids : []
  }
  createEffect(on(serverKey, (server) => {
    if (history().server !== server) setHistory({ server, ids: readWorkspaceHistory(server) ?? [] })
  }))
  const record = (id?: string) => {
    if (!id || id === "global") return
    const server = serverKey()
    const previous = ids()
    const stored = readWorkspaceHistory(server) ?? previous
    if (previous[0] === id && stored[0] === id) return
    const next = [id, ...stored.filter((seen) => seen !== id)].slice(0, MAX_WORKSPACE_HISTORY)
    setHistory({ server, ids: next })
    try {
      localStorage.setItem(workspaceHistoryKey(server), JSON.stringify(next))
    } catch {
      // In-memory ordering still works if local storage is unavailable.
    }
  }
  const readPins = () => (readWorkspaceHistory(serverKey(), true) ?? []).slice(0, MAX_PINNED_PROJECTS)
  const [pinned, setPinned] = createSignal(readPins())
  createEffect(on(serverKey, () => setPinned(readPins()), { defer: true }))
  function togglePin(id: string) {
    const previous = pinned()
    const next = previous.includes(id) ? previous.filter((item) => item !== id) :
      [id, ...previous].slice(0, MAX_PINNED_PROJECTS)
    setPinned(next)
    try {
      localStorage.setItem(workspaceHistoryKey(serverKey()) + ":pins", JSON.stringify(next))
    } catch {
      // Pinning also works for the lifetime of a private window.
    }
  }
  return { ids, record, pinned, togglePin }
}

export type WorkspaceHistory = ReturnType<typeof createWorkspaceHistory>

export function recentWorkspaceEntries<T extends { id: string }>(all: T[], ids: string[], active?: string) {
  if (all.length <= RECENT_PROJECTS) return all
  const byID = new Map(all.map((entry) => [entry.id, entry]))
  const front = [...new Set([active, ...ids])].flatMap((id) => {
    const entry = id ? byID.get(id) : undefined
    if (!entry) return []
    byID.delete(entry.id)
    return [entry]
  })
  return [...front, ...byID.values()].slice(0, RECENT_PROJECTS)
}
