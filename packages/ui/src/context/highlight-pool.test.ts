import { afterEach, expect, test, vi } from "bun:test"

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window")
const originalWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker")
const idle = 120_000
let sequence = 0

class HighlightWorker extends EventTarget {
  requests: number[] = []
  terminated = false

  postMessage(request: { id: number }) {
    this.requests.push(request.id)
  }

  reply(html: string) {
    this.dispatchEvent(new MessageEvent("message", { data: { id: this.requests.shift(), html } }))
  }

  terminate() {
    this.terminated = true
  }
}

async function setup(limit = 2) {
  vi.useFakeTimers()
  const workers: HighlightWorker[] = []
  class Worker extends HighlightWorker {
    constructor() {
      super()
      if (workers.filter((worker) => !worker.terminated).length >= limit) throw new Error("worker quota reached")
      workers.push(this)
    }
  }
  Object.defineProperty(globalThis, "window", { configurable: true, value: {} })
  Object.defineProperty(globalThis, "Worker", { configurable: true, value: Worker })
  // Give each case an independent pool, including its per-window failure state.
  const pool: typeof import("./highlight-pool") = await import(`./highlight-pool.ts?case=${++sequence}`)
  return { pool, workers }
}

afterEach(() => {
  vi.useRealTimers()
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow)
  else Reflect.deleteProperty(globalThis, "window")
  if (originalWorker) Object.defineProperty(globalThis, "Worker", originalWorker)
  else Reflect.deleteProperty(globalThis, "Worker")
})

test("prewarming and serial requests use one worker and release it while idle", async () => {
  const { pool, workers } = await setup()
  expect(pool.highlightPoolAvailable()).toBe(true)
  expect(workers).toHaveLength(1)
  vi.advanceTimersByTime(idle)
  expect(workers[0].terminated).toBe(true)

  for (const text of ["one", "two"]) {
    const request = pool.highlightViaWorker(text, "ts")
    workers[1].reply(text)
    expect(await request).toBe(text)
  }
  expect(workers).toHaveLength(2)
  vi.advanceTimersByTime(idle)
  expect(workers[1].terminated).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test("concurrency stays bounded and an idle sibling retires without interrupting an active job", async () => {
  const { pool, workers } = await setup()
  const requests = ["a", "b", "c"].map((code) => pool.highlightViaWorker(code, "ts"))
  expect(workers).toHaveLength(2)
  workers[1].reply("b")
  workers[0].reply("a")
  workers[0].reply("c")
  expect(await Promise.all(requests)).toEqual(["a", "b", "c"])

  vi.advanceTimersByTime(idle - 1)
  const running = pool.highlightViaWorker("d", "ts")
  vi.advanceTimersByTime(1)
  expect(workers[0].terminated).toBe(false)
  expect(workers[1].terminated).toBe(true)
  workers[1].dispatchEvent(new Event("error"))
  workers[0].reply("d")
  expect(await running).toBe("d")
  vi.advanceTimersByTime(idle)
  expect(workers[0].terminated).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test("failure to add capacity preserves the first worker and its idle cleanup", async () => {
  const { pool, workers } = await setup(1)
  expect(pool.highlightPoolAvailable()).toBe(true)
  const requests = ["a", "b"].map((code) => pool.highlightViaWorker(code, "ts"))
  workers[0].reply("a")
  workers[0].reply("b")
  expect(await Promise.all(requests)).toEqual(["a", "b"])
  vi.advanceTimersByTime(idle)
  expect(workers[0].terminated).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test("crashes reject all requests and leave no live workers or timers", async () => {
  const { pool, workers } = await setup()
  const requests = [pool.highlightViaWorker("a", "ts"), pool.tokenizeViaWorker(["b"], "ts")]
  const results = Promise.allSettled(requests)
  workers[0].dispatchEvent(new Event("error"))
  for (const result of await results) {
    expect(result).toMatchObject({ status: "rejected", reason: new Error("highlight worker crashed") })
  }
  expect(workers.every((worker) => worker.terminated)).toBe(true)
  expect(pool.highlightPoolAvailable()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
})

test("three consecutive timeouts disable the pool", async () => {
  const { pool, workers } = await setup()
  for (let i = 0; i < 3; i++) {
    const request = pool.highlightViaWorker("x", "ts")
    vi.advanceTimersByTime(10_000)
    await expect(request).rejects.toThrow("timed out")
  }
  expect(pool.highlightPoolAvailable()).toBe(false)
  expect(workers.every((worker) => worker.terminated)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

test("a failed startup disables the probe without arming an idle timer", async () => {
  const { pool } = await setup(0)
  expect(pool.highlightPoolAvailable()).toBe(false)
  await expect(pool.highlightViaWorker("a", "ts")).rejects.toThrow("unavailable")
  expect(vi.getTimerCount()).toBe(0)
})

test("a failed post releases the job and leaves the worker eligible for idle cleanup", async () => {
  const { pool, workers } = await setup()
  pool.highlightPoolAvailable()
  workers[0].postMessage = () => {
    throw new Error("failed post")
  }
  await expect(pool.highlightViaWorker("a", "ts")).rejects.toThrow("failed post")
  vi.advanceTimersByTime(idle)
  expect(workers[0].terminated).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})
