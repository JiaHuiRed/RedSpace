import { AsyncLocalStorage } from "node:async_hooks"
import { randomUUID } from "node:crypto"
import type { BrowserScope, PageAccess, PageDriver, PageLookup } from "@redcode-ai/core/project-browser"

export const PREFIX = "redspace:webqa:"
const TTL = 90_000
const MAX_FRAME = 240_000
const MAX_SESSIONS = 8

type Owner = { directory: string; sessionID: string; run: string; call: string; vision?: boolean; live?: boolean }
type Snapshot = { run: string; revision: number; active: boolean; jpeg?: string; location?: string }
type Entry = Snapshot & { time: number; owner: Owner }
const scope = new AsyncLocalStorage<Owner>()
const entries = new Map<string, Entry>()
const liveCalls = new WeakSet<Owner>()
let revision = 0
const key = ({ directory, sessionID }: Pick<Owner, "directory" | "sessionID">) => JSON.stringify([directory, sessionID])

type Observation = { token: string; complete: boolean }
const observations = new Map<string, Observation>()
const pending = new WeakMap<object, { observation: Observation; text: string }>()

let desktop: { driver: PageDriver; access?: PageLookup } | undefined

// Only installed by the desktop utility process. No HTTP endpoint or renderer-supplied owner.
export function installProjectPage(driver: PageDriver, access?: PageLookup) {
  const installed = { driver, access }
  desktop = installed
  return () => {
    if (desktop === installed) desktop = undefined
  }
}

// Fixed text only. Never copy guest content or infer authorization from the reminder.
const pageNotices: Record<PageAccess, string> = {
  shared: "[WebQA] 当前页已共享，收起时也可操作。按任务需要沿用有效定位，不必反复检查。停服时核实并恢复本任务的测试服务，原址用 reload，换址用 goto。",
  manual: "[WebQA] 当前网页由用户控制。需要读取或操作此页时，请用户点击「允许 WebQA」。不要另开页面绕过接管或重放之前的操作。",
  multiple: "[WebQA] 多个窗口打开了本会话。需要操作当前网页时，请用户只保留目标窗口并确认共享，不要猜测目标。",
}

// A request-tail status is not retained in history. Repeat restrictions, but don't
// make a standing grant look like a new request to check the page after every tool.
export function createProjectNotice() {
  let sharedTurn: string | undefined
  return (scope: BrowserScope | undefined, turn: string) => {
    const access = scope && desktop?.access?.(scope)
    if (access === "shared" && turn === sharedTurn) return
    sharedTurn = access === "shared" ? turn : undefined
    if (access) return pageNotices[access]
  }
}

export async function projectPage(owner: Owner, args: unknown, signal?: AbortSignal) {
  if (!desktop || owner.live === false || !liveCalls.has(owner) || current() !== owner) return
  signal?.throwIfAborted()
  if (!args || typeof args !== "object" || !("steps" in args) || !Array.isArray(args.steps) || !args.steps.length)
    throw Error("WebQA needs a non-empty list of steps")
  const { directory, sessionID, run, vision } = owner
  const result = await desktop.driver({ directory, sessionID, run, vision, steps: args.steps }, signal)
  if (result) {
    observations.delete(key(owner))
    entries.delete(key(owner))
  }
  return result
}

// A local WebQA server can serve several sessions in the same directory. Only
// reuse its baseline after the original text has survived hooks and fitting.
export function beginObservation(owner: Owner) {
  const id = key(owner)
  const previous = observations.get(id)
  const observation = { token: previous?.complete ? previous.token : randomUUID(), complete: false }
  observations.delete(id)
  observations.set(id, observation)
  while (observations.size > MAX_SESSIONS) observations.delete(observations.keys().next().value!)
  return {
    token: observation.token,
    received(result: unknown) {
      if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return
      const first = result.content[0]
      if (first?.type === "text" && typeof first.text === "string") pending.set(result, { observation, text: first.text })
    },
  }
}

export function delivered(result: object, output: string) {
  const receipt = pending.get(result)
  if (!receipt) return
  pending.delete(result)
  // Late completion of an overlapping call can only touch its own entry.
  receipt.observation.complete = receipt.text === output
}

export function isWebQaTool(key: string) {
  return key === "webqa_webqa_interact" || key === "webqa_webqa_screenshot"
}

export function current() {
  return scope.getStore()
}

export async function withPreview<T>(owner: Owner, task: () => PromiseLike<T>): Promise<T> {
  liveCalls.add(owner)
  try {
    return await scope.run(owner, task)
  } finally {
    liveCalls.delete(owner)
    const entry = entries.get(key(owner))
    if (entry?.owner === owner) {
      entry.active = false
      entry.revision = ++revision
      entry.time = Date.now()
    }
  }
}

/** Only the local WebQA transport calls this. Never log or persist frame data. */
export function accept(owner: Owner, message: string) {
  if (!liveCalls.has(owner) || !message.startsWith(PREFIX)) return
  const item = message.slice(PREFIX.length)
  const id = key(owner)
  const existing = entries.get(id)
  const now = Date.now()
  if (item === "start") {
    entries.delete(id)
    entries.set(id, {
      owner,
      run: owner.run,
      revision: ++revision,
      active: true,
      time: now,
    })
    while (entries.size > MAX_SESSIONS) entries.delete(entries.keys().next().value!)
    return
  }
  if (!existing?.active || existing.owner !== owner) return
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
