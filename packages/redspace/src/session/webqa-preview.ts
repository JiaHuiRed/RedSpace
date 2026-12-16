import { AsyncLocalStorage } from "node:async_hooks"

export const PREFIX = "redspace:webqa:"
const TTL = 90_000
const MAX_FRAME = 240_000
const MAX_SESSIONS = 8

type Owner = { directory: string; sessionID: string; run: string; call: string; vision?: boolean; live?: boolean }
type Snapshot = { run: string; revision: number; active: boolean; jpeg?: string; location?: string }
type Entry = Snapshot & { time: number; call: string }
const scope = new AsyncLocalStorage<Owner>()
const entries = new Map<string, Entry>()
let revision = 0
const key = ({ directory, sessionID }: Pick<Owner, "directory" | "sessionID">) => JSON.stringify([directory, sessionID])

export function isWebQaTool(key: string) {
  return key === "webqa_webqa_interact" || key === "webqa_webqa_screenshot"
}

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
      location: existing?.run === owner.run && now - existing.time < TTL ? existing.location : undefined,
      time: now,
    })
    while (entries.size > MAX_SESSIONS) entries.delete(entries.keys().next().value!)
    return
  }
  if (!existing?.active || existing.call !== owner.call) return
  if (item === "clear") {
    delete existing.jpeg
    delete existing.location
  } else {
    let jpeg: unknown = item
    let location: string | undefined
    if (item.startsWith("{")) {
      if (item.length > MAX_FRAME + 4096) return
      try {
        const payload = JSON.parse(item)
        jpeg = payload.jpeg
        if (typeof payload.location !== "string" || payload.location.length > 2048) return
        const url = new URL(payload.location)
        if (!["http:", "https:"].includes(url.protocol) || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
          return
        location = url.origin + url.pathname
      } catch {
        return
      }
    }
    if (
      typeof jpeg !== "string" ||
      jpeg.length > MAX_FRAME ||
      !jpeg.startsWith("/9j/") ||
      !/^[A-Za-z0-9+/=]+$/.test(jpeg)
    )
      return
    if (existing.jpeg === jpeg && existing.location === location) return
    existing.jpeg = jpeg
    existing.location = location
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
    ...(entry.location && { location: entry.location }),
  }
}
