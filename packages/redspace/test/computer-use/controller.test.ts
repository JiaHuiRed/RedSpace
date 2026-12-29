import { UnsupportedCapture } from "../../src/computer-use/native-driver"
import { afterEach, expect, test } from "bun:test"
import { Effect } from "effect"
import { MessageID, SessionID } from "../../src/session/schema"
import { ComputerPrivacy } from "../../src/session/computer-privacy"
import {
  supportsComputerUse,
  type ComputerHost,
  type ComputerMode,
  type ComputerState,
} from "@redcode-ai/core/computer-use"
import { createController } from "../../src/computer-use/controller"
import type { NativeAction } from "../../src/computer-use/native-input"
import type { Driver, Frame } from "../../src/computer-use/driver"
import type { ControlEvidence, watchWindow } from "../../src/computer-use/window-watch"
import { bindAccess, computerGuidance, computerTools } from "../../src/computer-use/tools"

const fingerprint = (value: number) => Buffer.alloc(3072, value).toString("base64")
const sample: Frame = {
  fingerprint: fingerprint(0),
  data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAwZKP8MGSgAB84BmnnKnxUAAAAASUVORK5CYII=",
  width: 2,
  height: 1,
  mime: "image/png",
  bounds: "0,0,2,1",
}
const line = { kind: "type", text: "hello-private", purpose: "draft" } as const
const sessionID = "ses_main"
const signal = new AbortController().signal
const cleanup: (() => void)[] = []
afterEach(() => {
  for (const stop of cleanup.splice(0)) stop()
})

function control(name: string, role = "Button", extra: Partial<ControlEvidence> = {}): ControlEvidence {
  return { id: "1/2", name, role, focused: true, password: false, enabled: true, ...extra }
}
function rig(
  options: {
    ask?: ComputerHost["ask"]
    driver?: Partial<Driver>
    monitor?: typeof watchWindow
    inspect?: () => ControlEvidence | undefined
    delay?: (ms: number, signal: AbortSignal) => Promise<void>
    sent?: boolean | "matched" | "unchanged" | "already"
    onDispatch?: (action: NativeAction) => boolean | "matched" | "unchanged"
  } = {},
) {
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
    async (lost) => {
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
            inspect: async () => options.inspect?.(),
            dispatch: async (
              action: NativeAction,
              bounds: string,
              _evidence?: ControlEvidence,
              prepare?: () => void,
            ) => {
              prepare?.()
              events.push([action.kind, bounds, ...("x" in action ? [action.x, action.y] : [])].join(" "))
              return options.onDispatch?.(action) ?? options.sent ?? true
            },
            check: async () => {
              events.push("checked")
            },
          },
        )
      }),
    () => clock,
    options.delay ?? (async () => {}),
  )
  cleanup.push(c.stop)
  const command = (type: "pause" | "resume" | "close" | "apps") => c.command({ type, sessionID })
  const access = (turn = "first", role: ComputerMode = "auto") => c.access(sessionID, turn, role)!
  const mode = (mode: ComputerMode) => c.command({ type: "mode", sessionID, mode })
  const elevate = (mode: ComputerMode) => c.command({ type: "elevate", sessionID, mode })
  const start = async (mode: ComputerMode = "redmind") => {
    await command("apps")
    await c.command({ type: "windows", sessionID, appID: "editor" })
    expect((await c.command({ type: "start", sessionID, windowID: "72", mode })).state.phase).toBe("active")
  }
  async function request() {
    const { output } = await access().run(signal)
    return { kind: "click" as const, observationID: output.split(" ")[1], x: 999, y: 999, purpose: "inspect" }
  }
  return {
    c,
    events,
    command,
    access,
    start,
    mode,
    elevate,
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

test("the shared host check admits Windows 10 22H2 x64 and newer builds, failing closed on invalid releases", () => {
  for (const release of ["10.0.19045", "10.0.19045.5608", "10.0.22000", "10.0.26100"])
    expect(supportsComputerUse("win32", "x64", release)).toBe(true)
  for (const release of ["10.0.19044", "10.0.17763", "6.3.9600", "10.0.19045x", "10.0.1e5", "bad", ""])
    expect(supportsComputerUse("win32", "x64", release)).toBe(false)
  expect(supportsComputerUse("win32", "arm64", "10.0.26100")).toBe(false)
  expect(supportsComputerUse("win32", "ia32", "10.0.19045")).toBe(false)
  expect(supportsComputerUse("linux", "x64", "10.0.19045")).toBe(false)
})

test("availability is a bounded projection, without window data, capture, or mode changes", async () => {
  const r = rig()
  cleanup.push(bindAccess(r.c.access, r.c.availability))
  const base = { sessionID, agent: "redmind", modelReady: true, observeAllowed: true, visible: {} }
  const view = (diff: Partial<typeof base> = {}) => {
    const text = computerGuidance({ ...base, ...diff })
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(224)
    expect(text).not.toMatch(/Private|ses_main|ses_other|Editor|72/)
    return text
  }
  expect(view()).toContain("授权此窗口")
  expect(view({ agent: "custom" })).toContain("Plan, RedMind or Auto")
  expect(view({ modelReady: false })).toContain("image input")
  expect(view({ observeAllowed: false })).toContain("permissions")
  expect(r.state().phase).toBe("off")
  const other = () => view({ sessionID: "ses_other" })
  const idle = other()
  await r.command("apps")
  expect(other()).toBe(idle)
  expect(view()).toContain("finish choosing")
  await r.command("close")
  await r.start("auto")
  const visible = { computer_observe: {}, computer_click: {} }
  expect(other()).toContain("exclusive")
  expect(other()).toContain("end any other session's grant first")
  expect(other()).toBe(idle)
  expect(view()).toContain("Access changed")
  expect(view({ visible: { computer_observe: {} } })).toContain("observation only")
  expect(view({ visible, agent: "auto" })).toContain("Auto")
  expect(r.state().mode).toBe("auto")
  expect(r.events).not.toContain("observe")
  await r.command("pause")
  expect(view({ visible })).toContain("Paused")
  expect(other()).toBe(idle)
  await r.command("resume")
  expect(view({ visible, agent: "auto" })).toContain("Auto")
  await r.command("close")
  expect(view({ visible })).toContain("Not authorized")
})

test("exclusive desktop setup restricts app, window, session, mode and permissions", async () => {
  const r = rig()
  cleanup.push(bindAccess(r.c.access, r.c.availability))
  const names = (deny?: string) =>
    computerTools(sessionID, "first", "redmind", true, (key) => key !== deny).map((tool) => tool.id)
  expect(names()).toEqual([])
  await r.command("apps")
  expect((await r.c.command({ type: "apps", sessionID: "ses_other" })).error).toBeDefined()
  expect((await r.c.command({ type: "windows", sessionID, appID: "fake" })).error).toBeDefined()
  expect((await r.c.command({ type: "start", sessionID, windowID: "72", mode: "redmind" })).error).toBeDefined()
  await r.command("pause")
  expect(r.state().phase).toBe("off")
  await r.start("plan")
  expect(names()).toEqual(["computer_status", "computer_observe"])
  expect(r.c.access("ses_other", "first", "auto")).toBeUndefined()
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
    "click 0,0,2,1 1 0",
    "observe",
    "observe",
    "observe",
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
    const r = rig({ ask: async () => (scenario === "reject" ? 1 : 0), sent: false })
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
      return Object.assign(() => {}, {
        check: async () => {},
        inspect: async () => undefined,
        dispatch: async () => true,
      })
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
  for (let i = 0; i < 6; i++) await r.access().run(signal, undefined, undefined, { controls: true })
  await expect(r.access().run(signal, undefined, undefined, { controls: true })).rejects.toThrow("budget")
  expect((await r.access("new").run(signal)).frame).toEqual(sample)
  await r.command("close")
  const other = rig({ driver: { observe: async () => ({ ...sample, width: 3 }) } })
  await other.start()
  await expect(other.access().run(signal)).rejects.toThrow()
  expect(other.state().phase).toBe("paused")
})

test("a new turn cannot bypass the 40-frame authorization ceiling", async () => {
  const r = rig()
  await r.start("plan")
  for (let i = 0; i < 40; i++)
    await r.access(String(Math.floor(i / 8))).run(signal, undefined, undefined, { controls: true })
  await expect(r.access("another").run(signal, undefined, undefined, { controls: true })).rejects.toThrow("budget")
})

test("repeated full-window observations stop returning screenshots until an action or a different view", async () => {
  const r = rig()
  await r.start("auto")
  const first = await r.access().run(signal)
  expect(first.frame).toBeDefined()
  const second = await r.access().run(signal)
  expect(second.frame).toBeDefined()
  const third = await r.access().run(signal)
  expect(third.frame).toBeDefined()
  const capped = await r.access().run(signal)
  expect(capped.frame).toBeUndefined()
  expect(capped.output).toContain("No new screenshot returned")
  expect(capped.output).toContain(third.record!.afterID!)
  expect(r.access().budget?.()).toContain("3/8")
  expect(r.events.filter((event) => event === "observe")).toHaveLength(3)
  const crop = await r.access().run(signal, undefined, { x: 0, y: 0, width: 10, height: 10 })
  expect(crop.frame).toBeDefined()
  const resumed = await r.access().run(signal)
  expect(resumed.frame).toBeDefined()
  const next = await r.access("second").run(signal)
  expect(next.frame).toBeDefined()
})

test("stale observation errors name the latest observation for recovery", async () => {
  const r = rig()
  await r.start()
  const click = await r.request()
  const result = await r.access().run(signal, click)
  const latest = result.record!.afterID!
  await expect(r.access().run(signal, { ...click, observationID: click.observationID })).rejects.toThrow(
    `latest Observation ${latest}`,
  )
})

test("current mode, grant ceiling and ordinary permission rules all limit tools", async () => {
  const r = rig()
  cleanup.push(bindAccess(r.c.access, r.c.availability))
  await r.start("auto")
  const names = (role: string, deny = "", vision = true) =>
    computerTools(sessionID, "first", role, vision, (key) => key !== deny).map((t) => t.id)
  expect(names("auto")).toEqual([
    "computer_status",
    "computer_observe",
    "computer_click",
    "computer_scroll",
    "computer_type",
    "computer_key",
  ])
  expect(names("auto", "computer_key")).not.toContain("computer_key")
  expect(names("auto", "edit")).toEqual(["computer_status", "computer_observe"])
  expect(names("auto", "", false)).toEqual([])
  const old = r.access()
  expect(names("plan")).toEqual(["computer_status", "computer_observe"])
  expect(old.valid()).toBe(false)
  expect(names("auto")).not.toContain("computer_type")
  expect(names("custom")).toEqual([])
  expect(names("build")).not.toContain("computer_click")
})

test("moving up requires an explicit, current, approved request even after resuming", async () => {
  let answer = 1
  const r = rig({ ask: async () => answer })
  await r.start("plan")
  const first = r.access()
  const previous = await r.request()
  await r.mode("auto")
  expect(r.state()).toMatchObject({ mode: "plan", requested: "auto" })
  expect(first.valid()).toBe(false)
  expect((await r.elevate("redmind")).error).toBeDefined()
  expect((await r.elevate("auto")).state.mode).toBe("plan")
  await r.command("pause")
  answer = 0
  await r.mode("redmind")
  expect((await r.elevate("redmind")).error).toBeDefined()
  expect(r.state().phase).toBe("paused")
  await r.command("resume")
  expect(r.state().mode).toBe("plan")
  await r.elevate("redmind")
  expect(r.state().mode).toBe("redmind")
  await expect(r.access().run(signal, previous)).rejects.toThrow("stale")
  await r.mode("auto")
  expect(r.state().mode).toBe("redmind")
  await r.elevate("auto")
  expect(r.state().mode).toBe("auto")
  await r.mode("plan")
  await r.mode("auto")
  expect(r.state().mode).toBe("plan")
})

test("late elevation approval cannot survive a second switch", async () => {
  const answer = Promise.withResolvers<number>()
  const r = rig({ ask: () => answer.promise })
  await r.start("redmind")
  await r.mode("auto")
  const pending = r.elevate("auto")
  await r.mode("plan")
  await r.mode("auto")
  answer.resolve(0)
  await pending
  expect(r.state()).toMatchObject({ phase: "active", mode: "plan", requested: "auto" })
})

test("downgrading cancels a pending operation and does not pause the new Plan grant", async () => {
  const started = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<number>()
  const r = rig({
    ask: (_, stop) => {
      started.resolve()
      expect(stop.aborted).toBe(false)
      return answer.promise
    },
  })
  await r.start("auto")
  const click = await r.request()
  const pending = r.access().run(signal, click)
  await started.promise
  await r.mode("plan")
  answer.resolve(0)
  await expect(pending).rejects.toThrow("Do not retry")
  expect(r.events).toEqual(["observe", "unwatch"])
  expect(r.state()).toMatchObject({ phase: "active", mode: "plan" })
  expect((await r.access().run(signal)).frame).toEqual(sample)
})

test("native approvals follow the target and actual operation, not the model's risk description", async () => {
  for (const mode of ["redmind", "auto"] as const) {
    let evidence = control("返回")
    let prompts = 0
    const r = rig({
      inspect: () => evidence,
      ask: async () => {
        prompts++
        return 0
      },
    })
    await r.start(mode)
    async function act(kind: "click" | "type" | "key" | "scroll", expected: boolean, enter = false) {
      const { observationID, x, y } = await r.request()
      const previous = prompts
      const action =
        kind === "type"
          ? ({ kind, text: "RedSpace" } as const)
          : kind === "key"
            ? ({ kind, key: enter ? "Enter" : "Tab" } as const)
            : kind === "scroll"
              ? ({ kind, x, y, delta: 2 } as const)
              : ({ kind, x, y } as const)
      const result = await r
        .access(String(prompts) + kind + evidence.name)
        .run(signal, { ...action, observationID, purpose: "normal navigation" })
      expect(result.frame).toEqual(sample)
      expect(prompts - previous).toBe(expected ? 1 : 0)
    }
    await act("click", false)
    evidence = control("发送")
    await act("click", true)
    evidence = control("下一页", "Button", { scrollID: "2/3" })
    await act("scroll", false)
    evidence = control("深色模式", "CheckBox")
    await act("click", mode === "redmind")
    evidence = control("搜索", "Edit")
    await act("type", mode === "redmind")
    await act("key", mode === "redmind")
    await act("key", true, true)
    evidence = control("未知", "Edit")
    await act("type", true)
    await r.command("close")
  }
})

test("a turn grant covers one identified edit field, not submission or another field", async () => {
  for (const mode of ["redmind", "auto"] as const) {
    let field = control("消息", "Edit")
    const prompts: string[][] = []
    const r = rig({
      inspect: () => field,
      sent: "matched",
      ask: async ({ options }) => {
        prompts.push(options)
        return options.length === 3 ? 2 : 0
      },
    })
    await r.start(mode)
    let { record } = await r.access().run(signal, await r.request())
    expect(record?.approval).toBe("approved")
    expect(prompts[0]).toEqual(["仅允许这一次", "拒绝", "本轮允许此输入框"])
    for (const action of [
      { kind: "type", text: "hello" },
      { kind: "key", key: "ArrowLeft" },
      { kind: "type", text: "!" },
    ] as const) {
      const next = await r.access().run(signal, { ...action, observationID: record!.afterID!, purpose: "draft" })
      record = next.record
      expect(record?.approval).toBe("auto")
    }
    expect(prompts).toHaveLength(1)
    field = { ...field, id: "3/4" }
    const next = await r.access().run(signal, {
      kind: "type",
      observationID: record!.afterID!,
      text: "hi",
      purpose: "draft",
    })
    expect(next.record?.approval).toBe("approved")
    await r.access().run(signal, {
      kind: "key",
      observationID: next.record!.afterID!,
      key: "Enter",
      purpose: "draft",
    })
    expect(prompts.map((options) => options.length)).toEqual([3, 3, 2])
  }
})

test("Auto's ordinary text entry preserves the grant for clicks in the same field", async () => {
  let prompts = 0
  const r = rig({
    inspect: () => control("搜索", "Edit"),
    sent: "matched",
    ask: async () => {
      prompts++
      return 2
    },
  })
  await r.start("auto")
  const click = await r.request()
  const first = await r.access().run(signal, click)
  const typed = await r.access().run(signal, {
    kind: "type",
    observationID: first.record!.afterID!,
    text: "hello",
    purpose: "search",
  })
  const next = await r.access().run(signal, { ...click, observationID: typed.record!.afterID! })
  expect(next.record?.approval).toBe("auto")
  expect(prompts).toBe(1)
})

test("one-time, paused, expired, unverified and previous-turn approvals cannot be reused", async () => {
  for (const scenario of ["once", "pause", "expired", "unverified", "turn", "mode"]) {
    let prompts = 0
    const r = rig({
      inspect: () => control("消息", "Edit"),
      sent: scenario === "unverified" ? true : "matched",
      ask: async () => {
        if (++prompts === 1 && scenario === "expired") {
          for (let i = 0; i < 7; i++) r.tick(10000)
        }
        return scenario === "once" ? 0 : 2
      },
    })
    await r.start("auto")
    const type = async (turn: string, text: string) => {
      const access = r.access(turn)
      const observationID = (await access.run(signal)).record!.afterID!
      return access.run(signal, { kind: "type", observationID, purpose: "draft", text })
    }
    const first = await type("first", "hello")
    if (scenario === "expired") expect(first.record?.reason).toBe("expired")
    if (scenario === "pause") {
      await r.command("pause")
      await r.command("resume")
    }
    if (scenario === "mode") await r.mode("redmind")
    await type(scenario === "turn" ? "second" : "first", "world")
    expect(prompts).toBe(2)
  }
})

test("a batch answer is invalid for sensitive or ambiguous operations even after a grant", async () => {
  for (const action of [
    { kind: "type", text: "支付" },
    { kind: "type", text: "ok", purpose: "提交" },
    { kind: "key", key: "Ctrl+A" },
    { kind: "key", key: "Tab" },
    { kind: "click", x: 1, y: 1, variant: "double" },
    { kind: "click", x: 1, y: 1, variant: "right" },
  ] as const) {
    const prompts: number[] = []
    const r = rig({
      inspect: () => control("消息", "Edit"),
      sent: "matched",
      ask: async ({ options }) => {
        prompts.push(options.length)
        return 2
      },
    })
    await r.start()
    const first = await r.access().run(signal, await r.request())
    const result = await r.access().run(signal, {
      purpose: "draft",
      observationID: first.record!.afterID!,
      ...action,
    })
    expect(prompts).toEqual([3, 2])
    expect(result.record?.approval).toBe("denied")
    expect(r.state().phase).toBe("paused")
  }
})

test("focus changes, unknown destinations, disabled and password controls fail closed", async () => {
  for (const evidence of [
    undefined,
    control("密码", "Edit", { password: true }),
    control("搜索", "Edit", { focused: false }),
    control("搜索", "Edit", { enabled: false }),
  ]) {
    const r = rig({ inspect: () => evidence })
    await r.start("auto")
    const { observationID } = await r.request()
    const result = await r.access().run(signal, { kind: "type", text: "Hello", purpose: "Test", observationID })
    expect(result.frame).toBeUndefined()
    expect(r.state().phase).toBe("paused")
    expect(r.events).toEqual(["observe", "unwatch"])
  }
  let target = control("搜索", "Edit")
  const r = rig({
    inspect: () => target,
    ask: async () => {
      target = { ...target, id: "5/6" }
      return 0
    },
  })
  await r.start()
  const { observationID } = await r.request()
  const result = await r.access().run(signal, { kind: "key", key: "Enter", purpose: "Search", observationID })
  expect(result.output).toContain("Target changed")
  expect(r.events).toEqual(["observe", "unwatch"])
})

test("authorization wall clock and attempt caps survive pauses and mode changes", async () => {
  let toggle = false
  const r = rig({ inspect: () => control("深色模式", "CheckBox", { checked: (toggle = !toggle) }) })
  await r.start("auto")
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 15; j++) r.tick(10000)
    if (i < 3) await r.access().run(signal)
  }
  expect(r.state().phase).toBe("off")
  await r.start("auto")
  for (let i = 0; i < 50;) {
    const run = r.access(String(i)).run
    let frame = await run(signal)
    for (let j = 0; j < 7 && i < 50; j++, i++) {
      const observationID = frame.output.match(/Observation ([^ ]+)/)![1]
      if (i === 49) {
        await expect(run(signal, { ...line, observationID, enter: true })).rejects.toThrow("Insufficient input budget")
        expect(r.events.filter((e) => e === "checked")).toHaveLength(49)
      }
      frame = await run(signal, { kind: "click", observationID, x: 100, y: 100, purpose: "back" })
      expect(frame.frame).toEqual(sample)
    }
  }
  expect(r.state().phase).toBe("off")
  expect(r.events.filter((x) => x.startsWith("click"))).toHaveLength(50)
}, 15000)

test("delayed navigation samples until stable and only bills the returned image", async () => {
  let i = 0
  const delays: number[] = []
  const r = rig({
    driver: { observe: async () => ({ ...sample, fingerprint: fingerprint(++i <= 2 ? 0 : 120) }) },
    inspect: () => control("下一页"),
    delay: async (ms) => {
      delays.push(ms)
      r.tick(ms)
    },
  })
  await r.start()
  const click = await r.request()
  const result = await r.access().run(signal, click)
  expect(delays).toEqual([100, 200, 350])
  expect(result.record).toMatchObject({
    version: 1,
    action: "click",
    beforeID: click.observationID,
    approval: "auto",
    mode: "redmind",
    elapsedMs: 650,
    samples: 3,
    bytes: sample.data.length,
    outcome: "changed",
    point: { x: 999, y: 999 },
    role: "Button",
  })
  expect(result.output).toContain("Observation " + result.record?.afterID)
  expect(result.output).toContain("2/8")
  expect(r.access().budget?.()).toContain("Local samples 4")
  expect(r.access().budget?.()).toContain(String(sample.data.length * 2) + "/")
  expect(r.events.filter((x) => x.startsWith("click"))).toHaveLength(1)
})

test("a moving view provides only a preview and cannot immediately drive input", async () => {
  let i = 0
  const r = rig({ driver: { observe: async () => ({ ...sample, fingerprint: fingerprint(i++ * 40) }) } })
  await r.start()
  const click = await r.request()
  const result = await r.access().run(signal, click)
  expect(result.record).toMatchObject({ approval: "approved", outcome: "uncertain", samples: 4, reason: "unstable" })
  expect(result.output).toContain("Read-only")
  await expect(r.access().run(signal, { ...click, observationID: result.record!.afterID! })).rejects.toThrow("stale")
  expect(r.events.filter((x) => x.startsWith("click"))).toHaveLength(1)
})

test("a repeated uncertain action is blocked even after observing again or rewording the purpose", async () => {
  const r = rig()
  await r.start()
  const first = await r.access().run(signal, await r.request())
  expect(first.record).toMatchObject({ outcome: "unchanged", reason: "no_effect", samples: 4 })
  const again = await r.access().run(signal, { ...(await r.request()), purpose: "retry with other words" })
  expect(again.record).toMatchObject({ outcome: "blocked", reason: "duplicate", samples: 0 })
  expect(r.state().phase).toBe("paused")
  expect(r.events.filter((x) => x.startsWith("click"))).toHaveLength(1)
  await r.command("resume")
  expect((await r.access().run(signal, await r.request())).record?.outcome).toBe("unchanged")
})

test("a different pixel on the same control cannot repeat an unverified click", async () => {
  const r = rig({ inspect: () => control("Preview") })
  await r.start()
  const first = await r.access().run(signal, await r.request())
  expect(first.record?.outcome).toBe("unchanged")
  const again = await r.access().run(signal, { ...(await r.request()), x: 0 })
  expect(again.record).toMatchObject({ outcome: "blocked", reason: "duplicate" })
  expect(r.events.filter((event) => event.startsWith("click"))).toHaveLength(1)
})

test("stale input records preserve only whitelisted gestures for history", async () => {
  const r = rig()
  await r.start()
  const stale = { observationID: "old", purpose: "not for history" }
  for (const key of ["Ctrl+A", "private"]) {
    await expect(r.access().run(signal, { ...stale, kind: "key", key })).rejects.toMatchObject({
      record: { outcome: "blocked", reason: "stale", key: key === "private" ? undefined : key },
    })
  }
  await expect(r.access().run(signal, { ...stale, kind: "click", variant: "right", x: 1, y: 1 })).rejects.toMatchObject(
    {
      record: { outcome: "blocked", reason: "stale", variant: "right" },
    },
  )
})

test("HD crops are read only, invalidate the last full view, and stay within the window", async () => {
  const regions: unknown[] = []
  const r = rig({
    driver: {
      observe: async (_id, _signal, region) => {
        regions.push(region)
        return sample
      },
    },
  })
  await r.start("auto")
  const click = await r.request()
  const region = { x: 900, y: 50, width: 100, height: 850 }
  for (const bad of [
    { ...region, x: 901 },
    { ...region, y: -1 },
    { ...region, width: 0 },
    { ...region, height: 0.1 },
  ]) {
    await expect(r.access().run(signal, undefined, bad)).rejects.toThrow("Invalid crop")
  }
  await expect(r.access().run(signal, click, region)).rejects.toThrow("Invalid crop")
  const crop = await r.access().run(signal, undefined, region)
  expect(crop.record).toMatchObject({ region, outcome: "observed", approval: "none", samples: 1 })
  expect(crop.output).toContain("Read-only crop")
  for (const observationID of [click.observationID, crop.record!.afterID!])
    await expect(r.access().run(signal, { ...click, observationID })).rejects.toThrow("stale")
  expect(regions).toEqual([undefined, region])
  await r.mode("plan")
  expect((await r.access().run(signal, undefined, region)).frame).toEqual(sample)
})

test("scroll at the boundary sends nothing and a real scroll in the requested direction is verified", async () => {
  let scrollPercent = 100
  const r = rig({
    inspect: () => control("列表", "List", { scrollID: "1/4", scrollPercent }),
    delay: async () => {
      scrollPercent = 0
    },
  })
  await r.start()
  const scroll = { ...(await r.request()), kind: "scroll" as const, delta: 1 }
  const edge = await r.access().run(signal, scroll)
  expect(edge.record).toMatchObject({ outcome: "boundary", reason: "edge", samples: 0, bytes: 0 })
  expect(r.events).toEqual(["observe"])
  const moved = await r.access().run(signal, { ...scroll, observationID: (await r.request()).observationID, delta: -1 })
  expect(moved.record).toMatchObject({ outcome: "verified", approval: "auto", delta: -1 })
  expect(moved.output).toContain("reached the edge")
  expect(r.events.filter((x) => x.startsWith("scroll"))).toHaveLength(1)
})

test("typed text evidence is local and masked, and unknown results never count as confirmed", async () => {
  for (const sent of ["matched", "unchanged", true] as const) {
    const r = rig({ inspect: () => control("搜索", "Edit"), sent })
    await r.start("auto")
    const text = "sample-private-input"
    const result = await r
      .access()
      .run(signal, { kind: "type", observationID: (await r.request()).observationID, text, purpose: text })
    expect(result.record).toMatchObject({
      action: "type",
      textLength: text.length,
      outcome: sent === "matched" ? "verified" : sent === true ? "uncertain" : "unchanged",
    })
    expect(JSON.stringify(result)).not.toContain(text)
    expect(JSON.stringify(result.record)).not.toContain("搜索")
    expect(r.events.filter((x) => x.startsWith("type"))).toHaveLength(1)
    await r.command("close")
  }
})

test("pause between samples, changed bounds and unsupported captures never replay or return a late frame", async () => {
  for (const scenario of ["pause", "geometry", "blank"]) {
    let count = 0
    const r = rig({
      driver: {
        observe: async () => {
          if (++count === 1) return sample
          if (scenario === "blank") throw new UnsupportedCapture()
          return scenario === "geometry" ? { ...sample, bounds: "0,1,3,1" } : sample
        },
      },
      delay: async () => {
        if (scenario === "pause" && count === 2) await r.command("pause")
      },
    })
    await r.start()
    const click = await r.request()
    const err = await r
      .access()
      .run(signal, click)
      .catch((e: unknown) => e)
    expect(err).toMatchObject({
      record: {
        outcome: "uncertain",
        bytes: 0,
        reason: scenario === "pause" ? "interrupted" : scenario === "geometry" ? "target_changed" : "unsupported",
      },
    })
    expect(count).toBe(2)
    expect(r.state().phase).toBe("paused")
    expect(r.events.filter((x) => x.startsWith("click"))).toHaveLength(1)
    await r.command("close")
  }
})

const tree = [
  { id: "11/42", role: "Pane", name: "", x: 500, y: 500, enabled: true },
  { id: "1/2", parent: "11/42", role: "Button", name: "Next page", x: 999, y: 0, enabled: true },
  { id: "1/3", parent: "11/42", role: "Button", name: "Next page", x: 0, y: 0, enabled: false },
]
const treeDriver: Partial<Driver> = {
  observe: async (_, __, ___, controls) => (controls ? { ...sample, controls: tree } : sample),
}

test("Plan can request a bounded hierarchy with local IDs removed, while crops and actions cannot query it", async () => {
  const r = rig({ driver: treeDriver })
  await r.start("plan")
  const access = r.access("first", "plan")
  const view = await access.run(signal, undefined, undefined, { controls: true })
  expect(view.frame).toEqual(sample)
  expect(view.record?.controls).toBe(3)
  expect(view.output).toContain('"element":2,"parent":1')
  expect(view.output).toContain('"disabled":true')
  expect(JSON.stringify(view)).not.toContain("11/42")
  expect(JSON.stringify(view.record)).not.toContain("Next page")
  await expect(access.run(signal, undefined, { x: 0, y: 0, width: 2, height: 2 }, { controls: true })).rejects.toThrow(
    "full-window",
  )
  await expect(
    access.run(signal, { kind: "click", element: 2, observationID: view.record!.afterID!, purpose: "Next" }),
  ).rejects.toThrow("disabled")
  for (const query of [{ find: " " }, { find: "x".repeat(81) }, { controls: false, find: "Next" }])
    await expect(access.run(signal, undefined, undefined, query)).rejects.toThrow("search")
  expect(r.events.some((e) => e.startsWith("click "))).toBe(false)
})

test("a name filter retains duplicates, numbers only visible rows and consumes its binding once", async () => {
  const r = rig({ driver: treeDriver, inspect: () => control("Next page") })
  await r.start()
  const access = r.access()
  const view = await access.run(signal, undefined, undefined, { find: "ＮＥＸＴ" })
  expect(view.record?.controls).toBe(2)
  expect(view.output).not.toContain('"parent"')
  const click = { kind: "click" as const, element: 1, observationID: view.record!.afterID!, purpose: "Next" }
  for (const element of [0, 2, 3, 1.5])
    await expect(access.run(signal, { ...click, element })).rejects.toThrow("unavailable")
  await expect(access.run(signal, { ...click, x: 0, y: 0 })).rejects.toThrow("Invalid")
  const result = await access.run(signal, click)
  expect(result.record).toMatchObject({ point: { x: 999, y: 0 }, element: 1, approval: "auto" })
  expect(r.events.filter((e) => e.startsWith("click "))).toEqual(["click 0,0,2,1 1 0"])
  await expect(access.run(signal, click)).rejects.toThrow("stale")
  await expect(access.run(signal, { ...click, observationID: result.record!.afterID! })).rejects.toThrow("unavailable")
})

test("a different control, renamed target, disabled or protected hit can never take a numbered click", async () => {
  for (const hit of [
    undefined,
    control("Next page", "Button", { id: "1/3" }),
    control("Next page", "TabItem"),
    control("Send"),
    control("Next page", "Button", { enabled: false }),
    control("Next page", "Button", { password: true }),
  ]) {
    const r = rig({ driver: treeDriver, inspect: () => hit })
    await r.start()
    const view = await r.access().run(signal, undefined, undefined, { controls: true })
    const result = await r.access().run(signal, {
      kind: "click",
      element: 2,
      observationID: view.record!.afterID!,
      purpose: "Next",
    })
    expect(result.record).toMatchObject({ outcome: "blocked", reason: "target_changed", approval: "none" })
    expect(r.events.some((e) => e.startsWith("click "))).toBe(false)
  }
})

test("name search reports missing semantics separately from zero matches and bounds untrusted names by bytes", async () => {
  const items = Array.from({ length: 96 }, (_, i) => ({
    ...tree[1]!,
    id: "12/" + i,
    name: "内容\n\u202e" + "界".repeat(510),
  }))
  for (const controls of [undefined, items]) {
    const r = rig({ driver: { observe: async () => ({ ...sample, controls }) } })
    await r.start()
    const none = await r.access().run(signal, undefined, undefined, { find: "unrelated" })
    expect(none.output).toContain(controls ? "No match" : "No accessible")
    expect(none.record?.controls).toBe(0)
    const view = await r.access().run(signal, undefined, undefined, { controls: true })
    expect(view.frame).toEqual(sample)
    if (!controls) continue
    expect(view.output).toContain("[truncated]")
    expect(view.output).not.toContain("\u202e")
    expect(Buffer.byteLength(view.output.slice(view.output.indexOf("Untrusted controls")))).toBeLessThanOrEqual(4096)
    expect(view.record!.controls!).toBeLessThan(48)
  }
})

test("new gestures always ask in Auto, pause on uncertainty and never reuse preapproval evidence", async () => {
  for (const variant of ["right", "double"] as const) {
    const r = rig({ driver: treeDriver, inspect: () => control("Next page") })
    await r.start("auto")
    const view = await r.access().run(signal, undefined, undefined, { controls: true })
    const result = await r
      .access()
      .run(signal, { kind: "click", variant, element: 2, observationID: view.record!.afterID!, purpose: "Inspect" })
    expect(result.record).toMatchObject({ variant, approval: "approved", outcome: "uncertain" })
    expect(r.state().phase).toBe("paused")
    expect(r.events.filter((e) => e.startsWith("click "))).toHaveLength(1)
    let inspections = 0
    const changed = rig({ inspect: () => control(++inspections === 1 ? "Next page" : "Delete") })
    await changed.start("auto")
    const response = await changed.access().run(signal, { ...(await changed.request()), variant })
    expect(response.record?.reason).toBe("target_changed")
    expect(changed.events.some((e) => e.startsWith("click "))).toBe(false)
  }
  for (const key of ["Ctrl+A", "Shift+ArrowLeft", "Shift+ArrowRight"]) {
    const r = rig({ inspect: () => control("Search", "Edit"), sent: "matched" })
    await r.start("auto")
    const { observationID } = await r.request()
    const result = await r.access().run(signal, { kind: "key", observationID, key, purpose: "Select" })
    expect(result.record).toMatchObject({ approval: "approved", key, outcome: "verified" })
    expect(r.events.filter((e) => e.startsWith("key "))).toHaveLength(1)
  }
})

test("application cap survives a role cycle; policy changes revoke an in-progress approval", async () => {
  const limited = rig({
    driver: { windows: async () => [{ id: "72", label: "Private", bounds: sample.bounds, cap: "redmind" }] },
  })
  await limited.start("auto")
  expect(limited.access().mode).toBe("redmind")
  expect((await limited.elevate("auto")).error).toBeDefined()
  await limited.mode("plan")
  await limited.mode("auto")
  expect(limited.access().mode).toBe("plan")
  expect((await limited.elevate("redmind")).state.mode).toBe("redmind")
  let allowed = true
  const r = rig({
    driver: {
      checkPolicy: () => {
        if (!allowed) throw new Error("changed")
      },
    },
    ask: async () => {
      allowed = false
      return 0
    },
  })
  await r.start()
  const error = await r
    .access()
    .run(signal, await r.request())
    .catch((e) => e)
  expect(error.record).toMatchObject({ dispatch: "not_sent" })
  expect(r.state().phase).toBe("off")
  expect(r.events.some((event) => event.startsWith("click "))).toBe(false)
})

test("Plan points out a single page match locally without acting and clears it on expiry or a new view", async () => {
  let matches = tree.slice(0, 2)
  const r = rig({
    driver: {
      observe: async () => ({ ...sample, controls: matches }),
      preview: async () => sample,
    },
  })
  await r.start("plan")
  const access = r.access("first", "plan")
  const find = () => access.run(signal, undefined, undefined, { find: "Next page" })
  const preview = async () => (await r.c.command({ type: "preview", sessionID })).preview
  const view = await find()
  expect(view.frame).toEqual(sample)
  expect((await preview())?.point).toEqual({ x: 1, y: 0, pending: false, guide: true, sequence: 0 })
  r.tick(10500)
  expect((await preview())?.point).toBeUndefined()
  matches = tree
  await find()
  r.tick(501)
  expect((await preview())?.point).toBeUndefined()
  expect(r.events).toEqual([])
})

test("the local preview is single-flight, uncharged, ephemeral, and cannot replace an observation", async () => {
  let calls = 0
  const late = Promise.withResolvers<Frame>()
  const r = rig({ driver: { preview: async () => (++calls === 1 ? sample : late.promise) } })
  await r.start()
  const request = await r.request()
  const before = r.access().budget!()
  expect((await r.c.command({ type: "preview", sessionID: "other" })).error).toBeDefined()
  const preview = () => r.c.command({ type: "preview", sessionID })
  expect((await preview()).preview).toEqual({ data: sample.data, width: 2, height: 1 })
  expect((await preview()).preview).toBeUndefined()
  expect(calls).toBe(1)
  expect(r.access().budget!()).toEqual(before)
  expect(JSON.stringify(r.state())).not.toContain(sample.data)
  const result = await r.access().run(signal, { ...request, x: 1, y: 0, space: "pixel" })
  expect(result.record).toMatchObject({
    point: { x: 1, y: 0 },
    imageSize: { width: 2, height: 1 },
    space: "pixel",
    dispatch: "unconfirmed",
  })
  r.tick(650)
  const pending = preview()
  expect((await preview()).preview).toBeUndefined()
  expect(calls).toBe(2)
  await r.command("pause")
  late.resolve(sample)
  expect((await pending).preview).toBeUndefined()
  expect((await preview()).error).toBeDefined()
  expect(calls).toBe(2)
})

test("the approval preview shows the exact pending pixel; denial dispatches nothing", async () => {
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<number>()
  const r = rig({
    driver: { preview: async () => sample },
    ask: async () => {
      asked.resolve()
      return answer.promise
    },
  })
  await r.start()
  const click = await r.request()
  const pending = r.access().run(signal, click)
  await asked.promise
  const image = await r.c.command({ type: "preview", sessionID })
  expect(image.preview?.point).toMatchObject({ x: 0.75, y: 0.5, pending: true })
  answer.resolve(1)
  expect((await pending).record).toMatchObject({ dispatch: "not_sent", approval: "denied", samples: 0 })
  expect(r.events.some((event) => event.startsWith("click "))).toBe(false)
})

test("paged searches return a bounded continuation, invalidate older numbers and invoke exactly once", async () => {
  const pages: number[] = []
  const r = rig({
    driver: {
      observe: async (_id, _signal, _region, controls, offset = 0) => {
        if (!controls) return sample
        pages.push(offset)
        return { ...sample, controls: tree, moreControls: true }
      },
    },
    inspect: () => control("Next page"),
  })
  await r.start("auto")
  const access = r.access()
  const read = (offset: number) => access.run(signal, undefined, undefined, { offset, find: "Next page" })
  for (const bad of [-1, 1.5, 384]) await expect(read(bad)).rejects.toThrow()
  const old = await read(0)
  const view = await read(96)
  expect(pages).toEqual([0, 96])
  expect(view.output).toContain("next offset=" + (96 + tree.length))
  const invoke = (observationID: string) =>
    access.run(signal, { kind: "click", variant: "invoke", element: 1, observationID, purpose: "Open next" })
  await expect(invoke(old.record!.afterID!)).rejects.toThrow("stale")
  const result = await invoke(view.record!.afterID!)
  expect(result.record).toMatchObject({ variant: "invoke", approval: "approved", dispatch: "unconfirmed" })
  expect(r.events.filter((event) => event.startsWith("click "))).toHaveLength(1)
  expect(r.state().phase).toBe("paused")
})

test("refresh invalidates the chosen window without reopening the native process or retargeting an active grant", async () => {
  const r = rig()
  await r.command("apps")
  const windows = { type: "windows", sessionID, appID: "editor" } as const
  const start = { type: "start", sessionID, mode: "plan", windowID: "72" } as const
  await r.c.command(windows)
  expect((await r.command("apps")).choices).toHaveLength(1)
  expect((await r.c.command(start)).error).toBeTruthy()
  await r.c.command(windows)
  expect((await r.c.command(start)).state.phase).toBe("active")
  expect((await r.command("apps")).choices).toBeUndefined()
})

test("a verified identical replacement consumes the ID without a write or extra screenshot", async () => {
  const r = rig({ sent: "already", inspect: () => control("Search", "Edit") })
  await r.start("auto")
  const access = r.access()
  const { observationID } = await r.request()
  const action = { kind: "type", observationID, text: "fixture", purpose: "replace", replace: true } as const
  const result = await access.run(signal, action)
  expect(result.record).toMatchObject({ outcome: "verified", dispatch: "not_sent", samples: 0, approval: "approved" })
  expect(result.frame).toBeUndefined()
  expect(result.output).not.toContain("fixture")
  await expect(access.run(signal, action)).rejects.toThrow("stale")
  expect(r.state().phase).toBe("active")
})

test("whole-field replacement stops before dispatch when the native approval snapshot is stale", async () => {
  const checks: unknown[] = []
  const r = rig({
    monitor: async () =>
      Object.assign(() => {}, {
        check: async () => {},
        inspect: async (query?: unknown) => {
          checks.push(query)
          return query === "replace-check" ? undefined : control("Search", "Edit")
        },
        dispatch: async () => {
          throw Error("stale replacement reached dispatch")
        },
      }),
  })
  await r.start("auto")
  const { observationID } = await r.request()
  const result = await r
    .access()
    .run(signal, { kind: "type", observationID, purpose: "Find", text: "A", replace: true })
  expect(checks).toEqual(["replace-begin", "replace-check"])
  expect(result.record).toMatchObject({ outcome: "blocked", reason: "target_changed", dispatch: "not_sent" })
  expect(r.state().phase).toBe("paused")
})

test("whole-field replacement gets a one-shot approval and redacted audit even in Auto", async () => {
  const r = rig({
    inspect: () => control("Search", "Edit"),
    sent: "matched",
    ask: async ({ message, options }) => {
      expect(message).toContain("替换输入框全部内容")
      expect(options).toHaveLength(2)
      return 0
    },
  })
  await r.start("auto")
  const { observationID } = await r.request()
  const result = await r
    .access()
    .run(signal, { kind: "type", observationID, purpose: "Find notes", text: "Draft", replace: true })
  expect(result.record).toMatchObject({
    outcome: "verified",
    replace: true,
    textLength: 5,
    approval: "approved",
    dispatch: "observed",
  })
  expect(JSON.stringify(result)).not.toContain("Draft")
})

test("Plan guides a unique visible control; ambiguity, stale pages and pause cannot keep the mark", async () => {
  const item = { id: "1/2", name: "导出", role: "Button", enabled: true, x: 123, y: 345 }
  let frame: Frame = { ...sample, controls: [item] }
  const r = rig({
    driver: {
      observe: async () => frame,
      preview: async () => sample,
      guide: async (id, point) => {
        r.events.push(point ? "guide " + id + " " + point.x + "," + point.y : "clear")
        return true
      },
      unhighlight: () => r.events.push("unhighlight"),
    },
  })
  await r.start("plan")
  const access = r.access()
  expect((await access.run(signal, undefined, undefined, { find: "导出" })).output).toContain("The user clicks")
  expect(r.events).toEqual(["guide 72 123,345"])
  frame = { ...frame, controls: [item, { ...item, id: "1/3" }] }
  await access.run(signal, undefined, undefined, { find: "导出" })
  expect(r.events).toEqual(["guide 72 123,345", "clear"])
  frame = { ...frame, controls: [item], moreControls: true }
  await access.run(signal, undefined, undefined, { find: "导出" })
  const { preview } = await r.c.command({ type: "preview", sessionID })
  expect(preview).toBeDefined()
  expect(preview?.point).toBeUndefined()
  await r.command("pause")
  expect(access.valid()).toBe(false)
  expect(r.events).toEqual(["guide 72 123,345", "clear", "unhighlight"])
})

test("a stale second selection, mode change and elevation each retire the previous Plan guide", async () => {
  const item = { id: "1/2", name: "Export", role: "Button", enabled: true, x: 100, y: 345 }
  const elements = [item, { ...item, id: "1/3", x: 800 }]
  let bounds = sample.bounds
  let clearable = true
  const r = rig({
    ask: async () => 0,
    driver: {
      controls: async () => ({ elements, bounds, more: false }),
      preview: async () => sample,
      guide: async (_, point) => {
        r.events.push(point ? "mark " + point.x : "clear")
        return !!point || clearable
      },
      unhighlight: () => r.events.push("unhighlight"),
    },
  })
  await r.start("plan")
  const show = (candidate: string) => r.c.command({ type: "guide-show", sessionID, candidate })
  async function mark() {
    const reply = await r.c.command({ type: "guide-find", sessionID, name: "Export" })
    const [a, b] = reply.guide!.candidates!
    expect((await show(a.id)).guide?.marked).toBe(true)
    return b.id
  }
  const b = await mark()
  bounds = "0,0,4,1"
  expect((await show(b)).error).toBeDefined()
  expect(r.events).toEqual(["mark 100", "clear"])
  const { preview } = await r.c.command({ type: "preview", sessionID })
  expect(preview).toBeDefined()
  expect(preview?.point).toBeUndefined()
  bounds = sample.bounds
  await mark()
  await r.mode("auto")
  expect(r.events.at(-1)).toBe("clear")
  await mark()
  expect((await r.elevate("auto")).state.mode).toBe("auto")
  expect(r.events.at(-1)).toBe("clear")
  await r.mode("plan")
  const next = await mark()
  clearable = false
  expect((await show(next)).state.phase).toBe("paused")
  expect(r.events.slice(-2)).toEqual(["clear", "unhighlight"])
})

const focus = { x: 1, y: 0, space: "pixel" } as const
const field = control("Message", "Edit")

const resultRegion = { x: 250, y: 188, width: 500, height: 250 }
const sendButton = { id: "8/4", role: "Button", name: "Private send", x: 811, y: 900, enabled: true }

async function submitAt(
  visibleAt: number,
  options: {
    button?: (ms: number) => typeof sendButton | undefined
    noise?: boolean
    stop?: "resize" | "cancel" | "slow"
    tiles?: number
    stream?: boolean
  } = {},
) {
  let hits = 0,
    elapsed = 0,
    probes = 0,
    images = 0,
    approvals = 0
  const read = () => {
    const pixels = Buffer.alloc(3072, hits < 2 ? hits * 70 : 140)
    if (hits === 3) {
      if (options.noise) pixels.fill(200, 0, 24)
      if (elapsed >= visibleAt)
        pixels.fill(options.stream && elapsed < 1400 ? 170 : 220, 600, 600 + 3 * (options.tiles ?? 8))
    }
    const bounds = options.stop === "resize" && elapsed > 1000 ? "0,0,3,1" : sample.bounds
    return { width: 2, height: 1, bounds, fingerprint: pixels.toString("base64") }
  }
  const r = rig({
    inspect: () => ({ ...field, focused: hits > 0 }),
    driver: {
      observe: async () => {
        images++
        return { ...sample, ...read(), controls: [sendButton] }
      },
      probe: async () => {
        probes++
        return read()
      },
      controls: async (_, __, offset) => {
        expect(offset).toBe(48)
        const button = options.button?.(elapsed)
        return button ? { bounds: sample.bounds, elements: [button], more: false } : undefined
      },
    },
    ask: async ({ options }) => {
      approvals++
      return options.length === 3 ? 2 : 0
    },
    onDispatch: (action) => {
      hits++
      return action.kind === "type" ? "matched" : true
    },
    delay: async (ms) => {
      r.tick(ms)
      if (hits !== 3) return
      elapsed += ms
      if (elapsed > 1000 && options.stop === "cancel") r.intervene()
      if (options.stop === "slow") r.tick(6100)
    },
  })
  await r.start()
  const access = r.access()
  const first = await access.run(signal, undefined, undefined, { controls: true, offset: 48 })
  const input = {
    ...line,
    focus,
    enter: true,
    resultRegion,
    observationID: first.record!.afterID!,
    readyControl: options.button ? 1 : undefined,
  }
  try {
    const result = await access.run(signal, input)
    expect(JSON.stringify([result.record, result.output])).not.toContain(sendButton.name)
    expect(result.record?.steps).toHaveLength(3)
    expect(result.record?.samples).toBe(probes + images - 1)
    if (result.frame) {
      expect(result.frame.data).toBe(sample.data)
      expect(result.record?.afterID).toBeTruthy()
      expect(result.record?.bytes).toBe(sample.data.length)
      expect(result.record?.outcome).toBe("changed")
      await expect(access.run(signal, input)).rejects.toThrow("stale")
    } else {
      expect(r.state().phase).toBe("paused")
      expect(result.record?.afterID).toBeUndefined()
    }
    return { ...result, elapsed, probes, images }
  } finally {
    expect(hits).toBe(3)
    expect(approvals).toBe(2)
    r.c.stop()
  }
}

test("CUA 1.4: a changed region needs two stable samples, with a final confirmation slot at 3.2s", async () => {
  let returned = 0
  for (let ms = 0; ms <= 4000; ms += 100) {
    const result = await submitAt(ms)
    expect(result.elapsed).toBeLessThanOrEqual(3200)
    expect(result.probes).toBeGreaterThanOrEqual(5)
    expect(result.images).toBe(2)
    expect(!!result.frame).toBe(ms <= 2900)
    if (result.frame) returned++
    if (!ms) expect([result.elapsed, result.images]).toEqual([300, 2])
  }
  expect(returned).toBe(30)
})

test("CUA 1.4: ignore outside changes, tiny differences and a lone late result", async () => {
  expect((await submitAt(1400, { noise: true })).elapsed).toBe(2250)
  expect((await submitAt(Infinity, { noise: true })).record?.outcome).toBe("unchanged")
  expect((await submitAt(0, { tiles: 3 })).frame).toBeUndefined()
  expect((await submitAt(3000)).record?.reason).toBe("unstable")
})

test("CUA 1.4: wait through a partial answer until the same button returns twice", async () => {
  const visual = await submitAt(0, { stream: true })
  expect(visual.elapsed).toBe(300)
  expect(visual.output).toContain("does not prove completion")
  const result = await submitAt(0, {
    stream: true,
    button: (ms) => (ms < 1400 ? { ...sendButton, name: "Stop" } : sendButton),
  })
  expect(result.elapsed).toBeGreaterThan(1400)
  expect(result.output).toContain("Ready button returned")
  expect(result.output).toContain("does not prove completion")
  const disabled = await submitAt(0, { button: (ms) => ({ ...sendButton, enabled: ms >= 300 }) })
  expect(disabled.elapsed).toBe(650)
  for (const next of [undefined, { ...sendButton, id: "8/5" }, { ...sendButton, x: 812 }]) {
    const missing = await submitAt(0, { button: (ms) => (ms < 300 ? { ...sendButton, enabled: false } : next) })
    expect(missing.record?.outcome).toBe("uncertain")
    expect(missing.frame).toBeUndefined()
  }
  expect((await submitAt(0, { button: () => sendButton })).frame).toBeUndefined()
})

test("CUA 1.4: interruption, slow capture and changed bounds never replay Enter", async () => {
  for (const [stop, reason] of [
    ["cancel", "interrupted"],
    ["resize", "target_changed"],
    ["slow", "unverified"],
  ] as const)
    await expect(submitAt(1400, { stop })).rejects.toMatchObject({ record: { reason, outcome: "uncertain" } })
})

test("CUA 1.4: invalid result hints are rejected before the first click", async () => {
  const r = rig({ inspect: () => field })
  await r.start()
  const { observationID } = await r.request()
  for (const hint of [
    { resultRegion },
    { readyControl: 1, enter: true },
    { resultRegion, enter: true, readyControl: 1 },
    { resultRegion: { ...resultRegion, width: 1 }, enter: true },
    { resultRegion: { ...resultRegion, y: 999 }, enter: true },
  ]) {
    await expect(r.access().run(signal, { ...line, focus, observationID, ...hint })).rejects.toMatchObject({
      record: { dispatch: "not_sent", reason: "unsupported" },
    })
  }
  expect(r.events).toEqual(["observe"])
})

test("one bounded call uses one final image, three native checks and separately approved Enter", async () => {
  const dispatched: NativeAction[] = []
  const prompts: string[] = []
  const r = rig({
    inspect: () => ({ ...field, focused: dispatched.length > 0 }),
    driver: { observe: async () => ({ ...sample, fingerprint: fingerprint(70 * dispatched.length) }) },
    ask: async ({ message, options }) => {
      prompts.push(message)
      return options.length === 3 ? 2 : 0
    },
    onDispatch: (action) => {
      dispatched.push(action)
      return action.kind === "type" ? "matched" : true
    },
  })
  await r.start()
  const { observationID } = await r.request()
  const input = { ...line, observationID, focus, enter: true }
  const { record, frame, output } = await r.access().run(signal, input)
  expect(dispatched).toEqual([
    { kind: "click", x: 1, y: 0, width: 2, height: 1 },
    { kind: "type", text: line.text, guardEnter: true },
    { kind: "key", key: "Enter", guardEnter: true },
  ])
  expect(r.events.filter((item) => item === "checked")).toHaveLength(3)
  expect(prompts).toHaveLength(2)
  expect(prompts[0]).toContain("1/3")
  expect(prompts[1]).toContain("3/3")
  expect(prompts[1]).toContain("Enter")
  expect(record).toMatchObject({
    action: "type",
    beforeID: observationID,
    outcome: "changed",
    samples: 6,
    bytes: sample.data.length,
    dispatch: "observed",
    textLength: line.text.length,
  })
  expect(record?.steps?.map(({ action, outcome, approval }) => [action, outcome, approval])).toEqual([
    ["click", "verified", "approved"],
    ["type", "verified", "auto"],
    ["key", "changed", "approved"],
  ])
  expect(output).toContain("2/8")
  expect(output).toContain("Inputs 3/50")
  expect(output).toContain("effect visually")
  expect(frame?.fingerprint).toBe(fingerprint(210))
  expect(JSON.stringify([record, output])).not.toContain(line.text)
  expect(JSON.stringify(record)).not.toContain(field.name)
  await expect(r.access().run(signal, input)).rejects.toThrow("stale")
  expect(dispatched).toHaveLength(3)
})

test("same three native actions as separate calls return four full views including the first observation", async () => {
  let hits = 0
  const r = rig({
    inspect: () => ({ ...field, focused: hits > 0 }),
    driver: { observe: async () => ({ ...sample, fingerprint: fingerprint(70 * hits) }) },
    onDispatch: (action) => {
      hits++
      return action.kind === "type" ? "matched" : true
    },
    ask: async ({ options }) => (options.length === 3 ? 2 : 0),
  })
  await r.start()
  const { observationID } = await r.request()
  const click = await r.access().run(signal, { kind: "click", ...focus, observationID, purpose: line.purpose })
  const type = await r.access().run(signal, { ...line, observationID: click.record!.afterID! })
  const enter = await r
    .access()
    .run(signal, { kind: "key", key: "Enter", purpose: line.purpose, observationID: type.record!.afterID! })
  expect(enter.output).toContain("4/8")
  expect(enter.output).toContain("Inputs 3/50")
  expect(enter.frame?.fingerprint).toBe(fingerprint(210))
})

test("a late focus after a sequence click uses the remaining samples without repeating input", async () => {
  let hits = 0
  let reads = 0
  const r = rig({
    inspect: () => (hits === 1 && ++reads === 1 ? undefined : field),
    onDispatch: (action) => {
      hits++
      return action.kind === "type" ? "matched" : true
    },
  })
  await r.start()
  const { observationID } = await r.request()
  const result = await r.access().run(signal, { ...line, focus, observationID })
  expect(result.record?.steps?.map((s) => s.samples)).toEqual([3, 2])
  expect(hits).toBe(2)
  expect(result.record?.outcome).toBe("verified")
})

test("a numbered Edit can be focused without visual change, with one-time approval per step", async () => {
  const r = rig({
    inspect: () => field,
    driver: { observe: async () => ({ ...sample, controls: [{ ...field, x: 500, y: 0 }] }) },
    onDispatch: (action) => (action.kind === "type" ? "matched" : true),
  })
  await r.start()
  const before = await r.access().run(signal, undefined, undefined, { controls: true })
  const { record } = await r
    .access()
    .run(signal, { ...line, observationID: before.record!.afterID!, focus: { element: 1 } })
  expect(record).toMatchObject({ element: 1, outcome: "verified", samples: 4 })
  expect(record?.steps?.map((s) => s.approval)).toEqual(["approved", "approved"])
  expect(r.state().phase).toBe("active")
})

test("validate all text, target and modes before even the first click", async () => {
  const r = rig({ inspect: () => field })
  await r.start()
  const { observationID } = await r.request()
  const input = { ...line, observationID, focus }
  for (const extra of [
    { text: "bad\nline" },
    { replace: true },
    { focus: { ...focus, element: 1 } },
    { focus: { ...focus, variant: "right" } },
    { focus: { element: 2 } },
    { focus: { ...focus, x: 2 } },
  ]) {
    await expect(r.access().run(signal, { ...input, ...extra })).rejects.toThrow("Invalid action")
  }
  expect(r.events).toEqual(["observe"])
})

test("unverified, unchanged, moved or protected typing stops before Enter even after a screen change", async () => {
  for (const result of ["missing", "unchanged", "changed", "password", "disabled", "unfocused", "unstable"] as const) {
    let calls = 0
    let samples = 0
    const r = rig({
      inspect: () =>
        !calls
          ? field
          : result === "changed"
            ? { ...field, id: "9" }
            : result === "password"
              ? { ...field, password: true }
              : result === "disabled"
                ? { ...field, enabled: false }
                : result === "unfocused"
                  ? { ...field, focused: false }
                  : field,
      onDispatch: () => {
        calls++
        return result === "missing" ? true : result === "unchanged" ? "unchanged" : "matched"
      },
      driver: {
        observe: async () => ({
          ...sample,
          fingerprint: fingerprint(result === "unstable" ? 40 * samples++ : 80 * calls),
        }),
      },
    })
    await r.start()
    const { observationID } = await r.request()
    const { record, frame } = await r.access().run(signal, { ...line, observationID, enter: true })
    expect(calls).toBe(1)
    expect(record?.steps).toHaveLength(1)
    expect(record?.dispatch).toBe("unconfirmed")
    expect(record?.outcome).toBe(result === "unchanged" ? "unchanged" : "uncertain")
    expect(frame).toBeUndefined()
    expect(r.state().phase).toBe("paused")
    await r.command("close")
  }
})

test("a field change, refusal, expiry or app policy change at Enter cannot replay a confirmed edit", async () => {
  for (const reason of ["target_changed", "denied", "expired", "policy"] as const) {
    let moved = false
    let revoked = false
    const r = rig({
      inspect: () => (moved ? { ...field, id: "3/4" } : field),
      sent: "matched",
      driver: {
        checkPolicy: () => {
          if (revoked) throw new Error("policy")
        },
      },
      ask: async ({ message }) => {
        if (!message.includes("2/2")) return 0
        if (reason === "target_changed") moved = true
        if (reason === "denied") return 1
        if (reason === "expired") for (let i = 0; i < 7; i++) r.tick(10000)
        if (reason === "policy") revoked = true
        return 0
      },
    })
    await r.start()
    const { observationID } = await r.request()
    const run = r.access().run(signal, { ...line, observationID, enter: true })
    if (reason === "policy") {
      await expect(run).rejects.toThrow("Do not retry")
      expect(r.state().phase).toBe("off")
    } else {
      const { record, output } = await run
      expect(record).toMatchObject({ dispatch: "observed", reason })
      expect(record?.steps?.map((s) => s.dispatch)).toEqual(["observed", "not_sent"])
      expect(output).toContain("1 earlier step")
      expect(output).not.toContain("Nothing sent")
      expect(r.state().phase).toBe("paused")
    }
    expect(r.events.filter((e) => e.startsWith("type "))).toHaveLength(1)
    expect(r.events.some((e) => e.startsWith("key "))).toBe(false)
    await r.command("close")
  }
})

test("one transient focus miss consumes the frame, keeps the turn grant and requires the same field", async () => {
  for (const retry of ["ready", "missing", "other", "protected"] as const) {
    let current: ControlEvidence | undefined = field
    let approvals = 0
    const r = rig({
      inspect: () => current,
      sent: "matched",
      ask: async () => {
        approvals++
        return 2
      },
    })
    await r.start()
    const click = await r.access().run(signal, await r.request())
    current = retry === "missing" ? { ...field, focused: false } : undefined
    const old = { ...line, observationID: click.record!.afterID! }
    const miss = await r.access().run(signal, old)
    expect(miss.record).toMatchObject({ reason: "focus_pending", dispatch: "not_sent", outcome: "blocked" })
    expect(r.state().phase).toBe("active")
    await expect(r.access().run(signal, old)).rejects.toThrow("stale")
    current =
      retry === "other"
        ? { ...field, id: "8" }
        : retry === "protected"
          ? { ...field, password: true }
          : retry === "missing"
            ? undefined
            : field
    const { observationID } = await r.request()
    const next = await r.access().run(signal, { ...line, observationID })
    expect(approvals).toBe(1)
    expect(next.record?.dispatch).toBe(retry === "ready" ? "observed" : "not_sent")
    expect(r.state().phase).toBe(retry === "ready" ? "active" : "paused")
    await r.command("close")
  }
})

test("empty control hint never substitutes a real Plan query and expires with the window", async () => {
  let bounds = sample.bounds
  let controls = 0
  const r = rig({
    driver: {
      observe: async (_id, _signal, _region, query) => {
        if (query) controls++
        return { ...sample, bounds, controls: query && controls > 1 ? [{ ...field, x: 500, y: 500 }] : undefined }
      },
    },
  })
  await r.start("plan")
  const observe = (query?: { controls?: boolean; find?: string }) =>
    r.access("first", "plan").run(signal, undefined, undefined, query)
  await observe({ controls: true })
  expect((await observe()).output).toContain("Last control scan was empty")
  bounds = "0,0,3,1"
  expect((await observe()).output).not.toContain("Last control scan")
  const search = await observe({ find: "Message" })
  expect(controls).toBe(2)
  expect(search.output).toContain("Message")
  expect((await observe({ find: "missing" })).output).toContain("No match")
  expect((await observe()).output).not.toContain("Last control scan")
})

test("computer_type gates every constituent tool before dispatch and projects only length and ID", async () => {
  const permissions: string[] = []
  const r = rig({ inspect: () => field, sent: "matched" })
  cleanup.push(bindAccess(r.c.access, r.c.availability))
  await r.start()
  const { observationID } = await r.request()
  const input = { observationID, text: line.text, purpose: line.text, focus, enter: true }
  expect(ComputerPrivacy.publicInput("computer_type", input)).toEqual({ observationID, textLength: line.text.length })
  const hookInputs: Record<string, unknown>[] = []
  const execute = (deny?: string, args: unknown = input) => {
    const tool = computerTools(
      sessionID,
      "first",
      "redmind",
      true,
      (key) => key !== deny,
      (key, args) => {
        hookInputs.push(args)
        return Effect.succeed(deny !== "hook:" + key)
      },
    ).find((t) => t.id === "computer_type")!
    return Effect.runPromise(
      tool.execute(args, {
        sessionID: SessionID.descending(),
        messageID: MessageID.ascending(),
        agent: "redmind",
        messages: [],
        abort: signal,
        ask: ({ permission }) =>
          Effect.sync(() => {
            permissions.push(permission)
          }),
        metadata: () => Effect.void,
      }),
    )
  }
  for (const deny of ["computer_click", "computer_key", "hook:computer_click", "hook:computer_key"])
    await expect(execute(deny)).rejects.toThrow()
  await expect(execute("hook:computer_observe", { ...input, resultRegion, readyControl: 1 })).rejects.toThrow()
  expect(hookInputs.at(-1)).toEqual({ controls: true })
  await expect(execute(undefined, { ...input, focus: { ...focus, variant: "double" } })).rejects.toThrow()
  expect(r.events).toEqual(["observe"])
  expect(permissions).toEqual([])
  const result = await execute()
  expect(permissions).toEqual(["computer_click", "computer_type", "computer_key"])
  expect(result.output).not.toContain(line.text)
  expect(JSON.stringify(hookInputs)).not.toContain(line.text)
  expect(hookInputs.at(-1)?.key).toBe("Enter")
})

test("a partial sequence never receives the non-dispatch retry allowance", () => {
  for (const reason of ["expired", "stale", "unsupported", "focus_pending"]) {
    expect(ComputerPrivacy.recoverableTyping("blocked", reason, "not_sent")).toBe(true)
    expect(ComputerPrivacy.recoverableTyping("blocked", reason, null)).toBe(reason !== "focus_pending")
    expect(ComputerPrivacy.recoverableTyping("blocked", reason, "observed")).toBe(false)
    expect(ComputerPrivacy.recoverableTyping("blocked", reason, "unconfirmed")).toBe(false)
  }
})

test("unsettled focus after a sequence click never advances, even following a previous standalone click", async () => {
  let hits = 0
  const r = rig({
    inspect: () => (hits === 2 ? undefined : field),
    driver: { observe: async () => ({ ...sample, fingerprint: fingerprint(60 * hits) }) },
    onDispatch: () => {
      hits++
      return true
    },
  })
  await r.start()
  const click = await r.access().run(signal, await r.request())
  const result = await r.access().run(signal, { ...line, focus, enter: true, observationID: click.record!.afterID! })
  expect(result.record).toMatchObject({ dispatch: "unconfirmed", outcome: "uncertain", reason: "target_changed" })
  expect(result.record?.steps).toHaveLength(1)
  expect(hits).toBe(2)
  expect(r.state().phase).toBe("paused")
})

test("a title change during the edit stops the sequence and records only the attempted step", async () => {
  let typed = false
  const r = rig({
    inspect: () => field,
    driver: { observe: async () => ({ ...sample, bounds: typed ? "0,0,2,1,10,30,TmV3" : "0,0,2,1,10,30,Private" }) },
    onDispatch: () => {
      typed = true
      return "matched"
    },
  })
  await r.start()
  const { observationID } = await r.request()
  await expect(r.access().run(signal, { ...line, observationID, enter: true })).rejects.toMatchObject({
    record: {
      dispatch: "unconfirmed",
      outcome: "uncertain",
      reason: "target_changed",
      steps: [{ action: "type", dispatch: "unconfirmed", outcome: "uncertain" }],
    },
  })
  expect(r.events.some((e) => e.startsWith("key "))).toBe(false)
  expect(r.state().phase).toBe("paused")
})
