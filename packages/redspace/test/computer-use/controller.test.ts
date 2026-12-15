import { afterEach, expect, test } from "bun:test"
import type { ComputerHost, ComputerState } from "@redcode-ai/core/computer-use"
import { createController } from "../../src/computer-use/controller"
import type { Driver, Frame } from "../../src/computer-use/driver"
import type { watchWindow } from "../../src/computer-use/window-watch"
import { bindAccess, computerTools } from "../../src/computer-use/tools"

const sample: Frame = {
  data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAwZKP8MGSgAB84BmnnKnxUAAAAASUVORK5CYII=",
  width: 2,
  height: 1,
  mime: "image/png",
  bounds: "0,0,2,1",
}
const sessionID = "ses_main"
const signal = new AbortController().signal
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
})

function rig(options: { ask?: ComputerHost["ask"]; driver?: Partial<Driver>; monitor?: typeof watchWindow } = {}) {
  const events: string[] = []
  let state: ComputerState = { phase: "off" }
  let clock = 0
  let disconnect: () => void
  let intervene: (reason: string) => void
  const driver: Driver = {
    apps: async () => [{ id: "editor", label: "Editor" }],
    windows: async () => [{ id: "72", label: "Private", bounds: sample.bounds }],
    observe: async () => {
      events.push("observe")
      return sample
    },
    click: async (id, bounds, x, y) => {
      events.push(`click ${id} ${bounds} ${x} ${y}`)
      return true
    },
    close: async () => {
      events.push("closed")
    },
    ...options.driver,
  }
  const c = createController(
    {
      publish: (next) => {
        state = next
      },
      ask:
        options.ask ??
        (async ({ message }) => {
          events.push(message)
          return 0
        }),
    },
    async (_, lost) => {
      disconnect = lost
      return driver
    },
    options.monitor ??
      (async (_, pause) => {
        intervene = pause
        return Object.assign(
          () => {
            events.push("unwatch")
          },
          {
            check: async () => {
              events.push("checked")
            },
          },
        )
      }),
    () => clock,
  )
  cleanup.push(c.stop)
  const command = (type: "pause" | "resume" | "close" | "apps") => c.command({ type, sessionID })
  const access = (turn = "first") => c.access(sessionID, turn)!
  const start = async (mode: "click" | "observe" = "click") => {
    await command("apps")
    await c.command({ type: "windows", sessionID, appID: "editor" })
    expect((await c.command({ type: "start", sessionID, windowID: "72", mode })).state.phase).toBe("active")
  }
  async function request() {
    const { output } = await access().run(signal)
    return { observationID: output.split(" ")[1], x: 999, y: 999, purpose: "inspect" }
  }
  return {
    c,
    events,
    command,
    access,
    start,
    request,
    state: () => state,
    disconnect: () => disconnect(),
    intervene: () => intervene("user"),
    tick: (ms: number) => {
      clock += ms
      c.heartbeat()
    },
  }
}

test("exclusive desktop setup restricts app, window, session, mode and permissions", async () => {
  const r = rig()
  cleanup.push(bindAccess(r.c.access))
  const names = (deny?: string) => computerTools(sessionID, "first", (key) => key !== deny).map((tool) => tool.id)
  expect(names()).toEqual([])
  await r.command("apps")
  expect((await r.c.command({ type: "apps", sessionID: "ses_other" })).error).toBeDefined()
  expect((await r.c.command({ type: "windows", sessionID, appID: "fake" })).error).toBeDefined()
  expect((await r.c.command({ type: "start", sessionID, windowID: "72", mode: "click" })).error).toBeDefined()
  await r.command("pause")
  expect(r.state().phase).toBe("off")
  await r.start("observe")
  expect(names()).toEqual(["computer_status", "computer_observe"])
  expect(r.c.access("ses_other", "first")).toBeUndefined()
  expect((await r.c.command({ type: "resume", sessionID: "ses_other" })).error).toBeDefined()
  await expect(r.access().run(signal, await r.request())).rejects.toThrow()
  await r.command("close")
  await r.start()
  expect(names()).toContain("computer_click")
  expect(names("edit")).not.toContain("computer_click")
  expect(names("computer_observe")).toEqual([])
  await r.command("pause")
  expect(names()).toEqual([])
})

test("click requires a valid frame, one fresh approval and intervention check, then verifies", async () => {
  const r = rig()
  await r.start()
  const click = await r.request()
  for (const x of [-1, 0.1, 1000]) await expect(r.access().run(signal, { ...click, x })).rejects.toThrow()
  const result = await r.access().run(signal, click)
  expect(result.frame).toEqual(sample)
  expect(result.output).toContain("dispatched")
  expect(result.output).not.toContain("Private")
  expect(r.events).toEqual([
    "observe",
    expect.stringContaining("Private"),
    "checked",
    "click 72 0,0,2,1 1 0",
    "observe",
  ])
  await expect(r.access().run(signal, click)).rejects.toThrow("stale")
})

test("pause invalidates a pending approval and cached tools even across resume and reauthorization", async () => {
  const answer = Promise.withResolvers<number>()
  const r = rig({ ask: () => answer.promise })
  await r.start()
  const old = r.access()
  const click = await r.request()
  const pending = old.run(signal, click)
  await expect(old.run(signal)).rejects.toThrow("one desktop")
  await r.command("pause")
  answer.resolve(0)
  await expect(pending).rejects.toThrow("Do not retry")
  expect(r.events).toEqual(["observe", "unwatch"])
  await r.command("resume")
  await expect(old.run(signal)).rejects.toThrow("inactive")
  await expect(r.access().run(signal, click)).rejects.toThrow("stale")
  await r.command("close")
  await r.start()
  expect(old.valid()).toBe(false)
})

test("intervention, rejection, uncertainty and disconnect halt actions", async () => {
  for (const scenario of ["user", "reject", "uncertain", "lost"]) {
    const r = rig({ ask: async () => (scenario === "reject" ? 1 : 0), driver: { click: async () => false } })
    await r.start()
    const click = await r.request()
    if (scenario === "user") r.intervene()
    else if (scenario === "lost") r.disconnect()
    else expect((await r.access().run(signal, click)).output).toContain("Do not retry")
    expect(r.state().phase).toBe(scenario === "lost" ? "off" : "paused")
    expect(r.access()).toBeUndefined()
  }
})

test("pause while rearming watcher keeps the original grant paused", async () => {
  const ready = Promise.withResolvers<void>()
  let first = true
  const r = rig({
    monitor: async () => {
      if (!first) await ready.promise
      first = false
      return Object.assign(() => {}, { check: async () => {} })
    },
  })
  await r.start()
  await r.command("pause")
  const resuming = r.command("resume")
  await r.command("pause")
  ready.resolve()
  expect((await resuming).state.phase).toBe("paused")
  expect((await r.command("resume")).state.phase).toBe("active")
})

test("abort rejects late screenshot and revokes the action epoch", async () => {
  const late = Promise.withResolvers<Frame>()
  const r = rig({ driver: { observe: () => late.promise } })
  await r.start()
  const abort = new AbortController()
  const frame = r.access().run(abort.signal)
  abort.abort()
  late.resolve(sample)
  await expect(frame).rejects.toThrow()
  expect(r.state().phase).toBe("paused")
})

test("stale frames, inactivity and missed heartbeats are checked synchronously", async () => {
  const r = rig()
  await r.start()
  const click = await r.request()
  for (let i = 0; i < 7; i++) r.tick(10_000)
  await expect(r.access().run(signal, click)).rejects.toThrow("stale")
  for (let i = 0; i < 23; i++) r.tick(10_000)
  expect(r.state().phase).toBe("paused")
  for (let i = 0; i < 60; i++) r.tick(10_000)
  expect(r.state().phase).toBe("off")
  await r.start()
  r.tick(21_000)
  expect(r.state().phase).toBe("off")
})

test("budget counts verification frames and rejects malformed images", async () => {
  const r = rig()
  await r.start()
  const click = await r.request()
  await r.access().run(signal, click)
  for (let i = 0; i < 6; i++) await r.access().run(signal)
  await expect(r.access().run(signal)).rejects.toThrow("budget")
  expect((await r.access("new").run(signal)).frame).toEqual(sample)
  await r.command("close")
  const other = rig({ driver: { observe: async () => ({ ...sample, width: 3 }) } })
  await other.start()
  await expect(other.access().run(signal)).rejects.toThrow()
  expect(other.state().phase).toBe("paused")
})

test("a new turn cannot bypass the 40-frame authorization ceiling", async () => {
  const r = rig()
  await r.start("observe")
  for (let i = 0; i < 40; i++) await r.access(String(Math.floor(i / 8))).run(signal)
  await expect(r.access("another").run(signal)).rejects.toThrow("budget")
})
