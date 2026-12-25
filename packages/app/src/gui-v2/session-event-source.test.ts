import { expect, spyOn, test, vi } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createRoot, createSignal } from "solid-js"
import { createEventSource } from "./session-event-source"

type Frame = { directory?: string; payload: { type: string } }

async function tick(ms = 0) {
  if (ms) vi.advanceTimersByTime(ms)
  for (let i = 0; i < 16; i++) await Promise.resolve()
}

function harness() {
  vi.useFakeTimers()
  const attempts: { signal: AbortSignal; push(type: string, directory?: string): void; end(): void }[] = []
  const client = {
    global: {
      event: ({ signal }: { signal: AbortSignal }) => ({
        // Deliberately ignore cancellation. A stale SDK read may still return buffered events.
        stream: new ReadableStream<Frame>({
          start(controller) {
            attempts.push({
              signal,
              push: (type, directory) => controller.enqueue({ directory, payload: { type } }),
              end: () => controller.close(),
            })
          },
        }),
      }),
    },
  } as unknown as OpencodeClient
  const [generation, change] = createSignal(0)
  const log: string[] = []
  const { dispose, source } = createRoot((dispose) => ({ dispose, source: createEventSource(client, generation) }))
  const global = source.listenGlobal(
    () => {},
    () => log.push("up"),
    () => log.push("down"),
  )
  const local = source.listen("C:/repo", (event) => log.push(event.type), () => log.push("ready"))
  return {
    source,
    attempts,
    log,
    change,
    local,
    global,
    [Symbol.dispose]() {
      dispose()
      vi.useRealTimers()
    },
  }
}

test("only global quota updates reach all directory feeds, once per listener", async () => {
  using view = harness()
  const other: string[] = []
  const global: string[] = []
  const off = view.source.listen("D:/other", (event) => other.push(event.type), () => {})
  view.source.listenGlobal((event) => global.push(event.type), () => {})
  const stream = view.attempts[0]!
  stream.push("session.idle", "global")
  stream.push("provider.quota.updated", "global")
  stream.push("provider.quota.updated", "C:/repo")
  await tick()
  expect(view.log).toEqual(["provider.quota.updated", "provider.quota.updated"])
  expect(other).toEqual(["provider.quota.updated"])
  expect(global).toEqual(["session.idle", "provider.quota.updated", "provider.quota.updated"])
  off()
  stream.push("provider.quota.updated", "global")
  await tick()
  expect(other).toHaveLength(1)
  expect(view.attempts).toHaveLength(1)
})

test("90 seconds without a first frame retires the stalled read and ignores its late connection", async () => {
  using view = harness()
  await tick()
  const first = view.attempts[0]!
  await tick(89_999)
  expect(first.signal.aborted).toBe(false)
  await tick(1)
  await tick(300)
  expect(view.attempts).toHaveLength(2)
  expect(first.signal.aborted).toBe(true)
  first.push("server.connected")
  first.push("session.idle", "C:/repo")
  view.attempts[1]!.push("server.connected")
  await tick()
  expect(view.log).toEqual(["down", "ready", "up"])
})

test("ten minutes of heartbeats and unrelated directory events keep a single shared stream alive", async () => {
  using view = harness()
  const first = view.attempts[0]!
  first.push("server.connected")
  await tick()
  for (let i = 0; i < 60; i++) {
    await tick(9_999)
    if (i < 30) first.push("server.heartbeat")
    else first.push("session.idle", "C:/other")
    await tick()
    await tick(1) // yield to the UI
  }
  expect(view.attempts).toHaveLength(1)
  expect(view.log).toEqual(["ready", "up"])
  first.push("session.idle", "C:\\repo\\")
  await tick()
  expect(view.log.at(-1)).toBe("session.idle")
  await tick(89_999)
  expect(first.signal.aborted).toBe(false)
  await tick(1)
  expect(first.signal.aborted).toBe(true)
})

test("wake and network replacement converge on one new attempt, then the last unsubscribe clears its timer", async () => {
  using view = harness()
  const first = view.attempts[0]!
  await tick()
  window.dispatchEvent(new Event("online"))
  expect(first.signal.aborted).toBe(false)
  // During sleep the wall clock can advance while browser timers stay suspended.
  {
    const wake = Date.now() + 120_000
    using clock = spyOn(Date, "now").mockReturnValue(wake)
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new Event("online"))
    expect(first.signal.aborted).toBe(true)
    view.change(1)
    window.dispatchEvent(new Event("online"))
  }
  await tick(2_000)
  expect(view.attempts).toHaveLength(2)
  expect(view.log).toEqual(["down"])
  view.local()
  expect(view.attempts[1]!.signal.aborted).toBe(false)
  view.global()
  expect(view.attempts[1]!.signal.aborted).toBe(true)
  await tick(1)
  expect(vi.getTimerCount()).toBe(0)
  await tick(600_000)
  expect(view.attempts).toHaveLength(2)
})

test("normal EOF reconnects and unsubscribing during backoff cancels the pending retry", async () => {
  using view = harness()
  view.attempts[0]!.end()
  await tick()
  await tick(300)
  expect(view.attempts).toHaveLength(2)
  view.attempts[1]!.end()
  await tick()
  view.local()
  view.global()
  await tick(1)
  expect(vi.getTimerCount()).toBe(0)
  await tick(600_000)
  expect(view.attempts).toHaveLength(2)
})

test("global consumers share exactly one signal until their connection ends", async () => {
  using view = harness()
  const received: (AbortSignal | undefined)[] = []
  const connected = (signal?: AbortSignal) => received.push(signal)
  view.source.listenGlobal(() => {}, connected)
  view.source.listenGlobal(() => {}, connected)
  const first = view.attempts[0]!
  first.push("server.connected")
  await tick()
  expect(received[0]).toBe(first.signal)
  expect(received[1]).toBe(first.signal)
  first.end()
  await tick()
  expect(first.signal.aborted).toBe(true)
  await tick(300)
  const second = view.attempts[1]!
  second.push("server.connected")
  await tick()
  expect(received).toHaveLength(4)
  expect(received[2]).toBe(second.signal)
  expect(received[3]).toBe(second.signal)
  expect(second.signal.aborted).toBe(false)
})
