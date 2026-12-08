import { AsyncLocalStorage } from "node:async_hooks"

export const PREFIX = "redspace:webqa:"
const TTL = 90_000
const MAX_FRAME = 240_000
const MAX_SESSIONS = 8

type Owner = { directory: string; sessionID: string; run: string; call: string }
type Snapshot = { run: string; revision: number; active: boolean; jpeg?: string }
type Entry = Snapshot & { time: number; call: string }
const scope = new AsyncLocalStorage<Owner>()
const entries = new Map<string, Entry>()
let revision = 0
const key = ({ directory, sessionID }: Pick<Owner, "directory" | "sessionID">) => JSON.stringify([directory, sessionID])

export function current() {
  return scope.getStore()
}

export async function withPreview<T>(owner: Owner, task: () => PromiseLike<T>): Promise<T> {
  try {
    return await scope.run(owner, task)
  } finally {
    const entry = entries.get(key(owner))
    if (entry?.call === owner.call) {
      entry.active = false
      entry.revision = ++revision
      entry.time = Date.now()
    }
  }
}

/** Only the local WebQA transport calls this. Never log or persist frame data. */
export function accept(owner: Owner, message: string) {
  if (!message.startsWith(PREFIX)) return
  const item = message.slice(PREFIX.length)
  const id = key(owner)
  const existing = entries.get(id)
  const now = Date.now()
  if (item === "start") {
    entries.delete(id)
    entries.set(id, {
      call: owner.call,
      run: owner.run,
      revision: ++revision,
      active: true,
      jpeg: existing?.run === owner.run && now - existing.time < TTL ? existing.jpeg : undefined,
      time: now,
    })
    while (entries.size > MAX_SESSIONS) entries.delete(entries.keys().next().value!)
    return
  }
  if (!existing?.active || existing.call !== owner.call) return
  if (item === "clear") {
    delete existing.jpeg
  } else {
    if (item.length > MAX_FRAME || !item.startsWith("/9j/") || !/^[A-Za-z0-9+/]+={0,2}$/.test(item)) return
    if (existing.jpeg === item) return
    existing.jpeg = item
  }
  existing.revision = ++revision
  existing.time = now
}

export function read(directory: string, sessionID: string, after?: number): Snapshot | null {
  const id = key({ directory, sessionID })
  const entry = entries.get(id)
  if (!entry) return null
  if (Date.now() - entry.time > TTL) {
    entries.delete(id)
    return null
  }
  return {
    run: entry.run,
    active: entry.active,
    revision: entry.revision,
    jpeg: after === entry.revision ? undefined : entry.jpeg,
  }
}
