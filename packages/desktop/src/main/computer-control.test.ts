import { describe, expect, test } from "bun:test"
import type { ComputerHost, ComputerState } from "@redcode-ai/core/computer-use"
import { installComputerChannel, type ComputerEvent, type ComputerRequest } from "./computer-channel"
import { computerPrompt, createComputerControl, localComputerPage, validComputerCommand } from "./computer-control"

const sessionID = "ses_a"
const apps = { type: "apps", sessionID } as const
const ask = { message: "Approve?", options: ["Allow", "Deny"] }

function client() {
  const states: ComputerState[] = []
  return {
    states,
    isDestroyed: () => false,
    send: (_channel: string, state: ComputerState) => states.push(state),
  }
}

function fixture() {
  const source = client()
  const requests: ComputerRequest[] = []
  const dialogs: { signal: AbortSignal; select: (value: number) => void }[] = []
  const cleared: string[] = []
  let shortcut!: () => void
  const control = createComputerControl({
    ownWindow: (id) => id === "100",
    register: (pause) => {
      shortcut = pause
      return "Ctrl+Alt+F10"
    },
    unregister: (key) => cleared.push(key),
    ask: (_, signal) => new Promise((select) => dialogs.push({ signal, select })),
  })
  const channel = control.connect((request) => requests.push(request))
  const emit = (event: ComputerEvent) => channel.receive(event)
  const reply = (id: number, state = control.state(source)) => emit({ type: "computer-reply", id, reply: { state } })
  return { source, control, requests, dialogs, cleared, channel, emit, reply, hotkey: () => shortcut() }
}

describe("private computer control", () => {
  test("setup follows the visible main session in the workbench and at home", () => {
    const url = "oc://renderer/v2.html#code/project/ses_a"
    expect(localComputerPage(url)).toBe(true)
    expect(localComputerPage("https://remote.example.org/v2.html#code/project/ses_a")).toBe(false)
    expect(localComputerPage("oc://renderer/pet.html")).toBe(false)
    expect(validComputerCommand(apps, url)).toBe(true)
    expect(validComputerCommand({ type: "preview", sessionID }, url)).toBe(true)
    expect(validComputerCommand({ type: "guide-find", sessionID, name: "Export" }, url)).toBe(true)
    expect(validComputerCommand({ type: "guide-find", sessionID, name: "Export" }, url.replace("ses_a", "ses_b"))).toBe(
      false,
    )
    expect(validComputerCommand({ type: "guide-show", sessionID, candidate: "nope" }, url)).toBe(false)
    expect(validComputerCommand({ type: "guide-clear", sessionID }, url.replace("ses_a", "ses_b"))).toBe(true)
    expect(validComputerCommand({ type: "preview", sessionID }, url.replace("ses_a", "ses_b"))).toBe(false)
    for (const mode of ["chat", "home"]) {
      const current = url.replace("#code", `#${mode}`)
      expect(validComputerCommand({ type: "preview", sessionID }, current)).toBe(true)
      expect(validComputerCommand(apps, current.replace("ses_a", "ses_b"))).toBe(false)
    }
    expect(validComputerCommand(apps, url.replace("ses_a", "ses_b"))).toBe(false)
    expect(validComputerCommand(apps, "oc://renderer/v2.html#home")).toBe(false)
    expect(validComputerCommand({ type: "pause", sessionID }, url.replace("#code", "#chat"))).toBe(true)
    expect(validComputerCommand({ type: "start", sessionID, mode: "redmind", windowID: "" }, url)).toBe(false)
    expect(validComputerCommand({ type: "click", sessionID } as never, url)).toBe(false)
    for (const mode of ["plan", "redmind", "auto"] as const) {
      expect(validComputerCommand({ type: "start", sessionID, mode, windowID: "101" }, url)).toBe(true)
      expect(validComputerCommand({ type: "mode", sessionID, mode }, url.replace("#code", "#chat"))).toBe(true)
      expect(validComputerCommand({ type: "elevate", sessionID, mode }, url)).toBe(true)
      expect(validComputerCommand({ type: "elevate", sessionID, mode }, url.replace("ses_a", "ses_b"))).toBe(false)
    }
    for (const type of ["mode", "elevate", "start"]) {
      expect(validComputerCommand({ type, sessionID, mode: "click", windowID: "101" } as never, url)).toBe(false)
    }
  })

  test("preview is exclusive, outside state, and a late frame cannot cross pause or grant revocation", async () => {
    const { source, control, emit, reply, channel, requests } = fixture()
    const pending = control.command(source, apps)
    reply(1)
    await pending
    const active: ComputerState = { phase: "active", sessionID, mode: "plan", requested: "auto", cap: "plan" }
    emit({ type: "computer-state", grant: 1, state: active })
    const preview = { type: "preview", sessionID } as const
    expect((await control.command(client(), preview)).error).toBeTruthy()
    expect((await control.command(source, { type: "elevate", mode: "auto", sessionID })).error).toBeTruthy()
    const shot = control.command(source, preview)
    const id = requests.at(-1)!
    if (id.type !== "computer-command") throw new Error("preview request missing")
    const pause = control.command(source, { type: "pause", sessionID })
    emit({ type: "computer-state", grant: 1, state: { ...active, phase: "paused" } })
    reply(id.id + 1, { ...active, phase: "paused" })
    await pause
    const resume = control.command(source, { type: "resume", sessionID })
    emit({ type: "computer-state", grant: 1, state: active })
    reply(id.id + 2, active)
    await resume
    emit({
      type: "computer-reply",
      id: id.id,
      reply: { state: active, preview: { data: "sample", width: 1, height: 1 } },
    })
    expect((await shot).preview).toBeUndefined()
    expect(JSON.stringify(source.states)).not.toContain("sample")
    const next = control.command(source, preview)
    emit({
      type: "computer-reply",
      id: id.id + 3,
      reply: { state: active, preview: { data: "live", width: 1, height: 1 } },
    })
    expect((await next).preview?.data).toBe("live")
    channel.disconnect()
  })

  test("isolates windows, sessions, state and heartbeats, including identical session IDs", async () => {
    const { source, control, requests, reply, channel } = fixture()
    const other = client()
    const pending = control.command(source, apps)
    reply(1)
    expect((await pending).state.shortcut).toBe("Ctrl+Alt+F10")
    expect(control.state(other)).toEqual({ phase: "off" })
    expect((await control.command(other, { type: "close", sessionID })).error).toBeTruthy()
    expect((await control.command(source, { ...apps, sessionID: "ses_b" })).error).toBeTruthy()
    control.heartbeat(other)
    control.end(other)
    expect(requests).toHaveLength(1)
    control.heartbeat(source)
    expect(requests.at(-1)).toEqual({ type: "computer-heartbeat" })
    control.end(source)
    expect(requests.at(-1)).toMatchObject({ command: { type: "close", sessionID } })
    expect(control.state(source).phase).toBe("off")
    channel.disconnect()
  })

  test("filters the desktop itself and rejects a forged target even if it was never offered", async () => {
    const { source, control, requests, emit, reply, channel } = fixture()
    const pending = control.command(source, apps)
    reply(1)
    await pending
    const windows = control.command(source, { type: "windows", sessionID, appID: "editor" })
    const target = { id: "101", label: "editor" }
    emit({
      type: "computer-reply",
      id: 2,
      reply: {
        state: control.state(source),
        choices: [{ id: "100", label: "RedSpace" }, target],
      },
    })
    expect((await windows).choices).toEqual([target])
    const denied = await control.command(source, { type: "start", sessionID, windowID: "100", mode: "redmind" })
    expect(denied.error).toBeTruthy()
    expect(requests).toHaveLength(2)
    channel.disconnect()
  })

  test("hotkey interrupts setup before apps replies, discarding a late native approval", async () => {
    const { source, control, requests, hotkey, emit, dialogs, cleared, reply } = fixture()
    const pending = control.command(source, apps)
    emit({ type: "computer-ask", id: 42, grant: 1, request: ask })
    hotkey()
    expect(requests[1]).toMatchObject({ command: { type: "pause", sessionID } })
    expect(dialogs[0].signal.aborted).toBe(true)
    dialogs[0].select(0)
    emit({ type: "computer-state", grant: 1, state: { phase: "off" } })
    reply(2)
    reply(1, { phase: "setup", sessionID })
    expect((await pending).state.phase).toBe("off")
    expect(cleared).toEqual(["Ctrl+Alt+F10"])
    expect(requests).toHaveLength(3)
    expect(requests.at(-1)).toEqual({ type: "computer-answer", id: 42 })
  })

  test("role downgrade cancels approval, handles in-flight asks and never forwards a late affirmative", async () => {
    const { source, control, requests, dialogs, emit, reply, channel } = fixture()
    const pending = control.command(source, apps)
    const active: ComputerState = { phase: "active", sessionID, mode: "auto", requested: "auto" }
    emit({ type: "computer-state", grant: 1, state: active })
    reply(1)
    await pending
    emit({ type: "computer-ask", id: 30, grant: 1, request: ask })
    const downgrade = control.command(source, { type: "mode", mode: "plan", sessionID })
    expect(dialogs[0].signal.aborted).toBe(true)
    expect(requests[1]).toMatchObject({ command: { type: "mode", mode: "plan" } })
    expect(requests[2]).toEqual({ type: "computer-answer", id: 30 })
    // The first role change must not lift the barrier protecting the second one.
    const switchBack = control.command(source, { type: "mode", mode: "auto", sessionID })
    emit({ type: "computer-state", grant: 1, state: { ...active, mode: "plan", requested: "plan" } })
    reply(2)
    await downgrade
    emit({ type: "computer-ask", id: 31, grant: 1, request: ask })
    expect(dialogs).toHaveLength(1)
    expect(requests.at(-1)).toEqual({ type: "computer-answer", id: 31 })
    dialogs[0].select(0)
    emit({ type: "computer-state", grant: 1, state: { ...active, mode: "plan" } })
    reply(3)
    expect((await switchBack).state.mode).toBe("plan")
    expect(requests.filter((r) => r.type === "computer-answer" && r.answer !== undefined)).toEqual([])
    channel.disconnect()
  })

  test("elevation is owner-only, requires an active matching role and cannot outlive a role change", async () => {
    const { source, control, dialogs, channel } = fixture()
    channel.disconnect()
    const decisions: (number | undefined)[] = []
    let phase: ComputerState["phase"] = "active"
    let requested: ComputerState["requested"] = "auto"
    const bridge = control.connect((request) => sidecar.receive(request))
    const sidecar = installComputerChannel(
      (host) => ({
        command: async (command) => {
          if (command.type === "elevate") {
            // Deliberately leave the signal open. The main process must still
            // settle this question when a different role takes effect.
            decisions.push(await host.ask(ask, new AbortController().signal))
          }
          if (command.type === "pause") phase = "paused"
          if (command.type === "mode") requested = command.mode
          const state: ComputerState = { phase, sessionID, mode: "plan", requested }
          host.publish(state)
          return { state }
        },
        heartbeat() {},
        stop() {},
      }),
      bridge.receive,
    )
    await control.command(source, apps)
    const elevate = { type: "elevate", sessionID, mode: "auto" } as const
    expect((await control.command(client(), elevate)).error).toBeTruthy()
    expect((await control.command(source, { ...elevate, mode: "redmind" })).error).toBeTruthy()
    expect(dialogs).toHaveLength(0)
    const approval = control.command(source, elevate)
    expect(dialogs).toHaveLength(1)
    await control.command(source, { type: "mode", mode: "plan", sessionID })
    await approval
    dialogs[0].select(0)
    expect(decisions).toEqual([undefined])
    await control.command(source, { type: "mode", mode: "auto", sessionID })
    const next = control.command(source, elevate)
    dialogs[1].select(0)
    await next
    expect(decisions).toEqual([undefined, 0])
    await control.command(source, { type: "pause", sessionID })
    await control.command(source, { type: "mode", mode: "redmind", sessionID })
    expect(control.state(source).phase).toBe("paused")
    expect((await control.command(source, { ...elevate, mode: "redmind" })).error).toBeTruthy()
    expect(dialogs).toHaveLength(2)
    bridge.disconnect()
    sidecar.stop()
  })

  test("tray pauses active control, disconnection settles calls and a stale grant cannot revoke the next", async () => {
    const { source, control, requests, emit, reply, channel } = fixture()
    const pending = control.command(source, apps)
    emit({ type: "computer-state", grant: 1, state: { phase: "active", sessionID } })
    reply(1)
    await pending
    control.pause()
    expect(requests.at(-1)).toMatchObject({ command: { type: "pause", sessionID } })
    emit({ type: "computer-state", grant: 1, state: { phase: "paused", sessionID } })
    reply(2)
    expect(control.state(source).phase).toBe("paused")
    control.end()
    const other = client()
    const next = control.command(other, apps)
    emit({ type: "computer-state", grant: 1, state: { phase: "off" } })
    expect(control.state(other).phase).toBe("setup")
    channel.disconnect()
    expect((await next).error).toBeTruthy()
    expect(other.states.at(-1)?.phase).toBe("off")
  })

  test("renderer prompts reject malformed option lists and strip control characters", () => {
    expect(computerPrompt({ message: "Approve?", options: ["Allow\u0007", "Deny\tnow"] })).toEqual({
      message: "Approve?",
      options: ["Allow ", "Deny now"],
    })
    expect(computerPrompt({ message: "Approve?", options: [] })).toBeUndefined()
    expect(computerPrompt({ message: "Approve?", options: Array.from({ length: 13 }, () => "ok") })).toBeUndefined()
  })

  test("sidecar uses zero-based answers and dismisses aborted dialogs without waiting for a reply", async () => {
    let host!: ComputerHost
    const events: ComputerEvent[] = []
    const channel = installComputerChannel(
      (installed) => {
        host = installed
        return {
          command: async () => ({ state: { phase: "off" } }),
          heartbeat() {},
          stop() {},
        }
      },
      (event) => events.push(event),
    )
    const abort = new AbortController()
    const selected = host.ask(ask, abort.signal)
    channel.receive({ type: "computer-answer", id: 1, answer: 0 })
    expect(await selected).toBe(0)
    const canceled = host.ask(ask, abort.signal)
    abort.abort()
    channel.receive({ type: "computer-answer", id: 2, answer: 0 })
    expect(await canceled).toBeUndefined()
    expect(events.at(-1)).toEqual({ type: "computer-dismiss", id: 2 })
    channel.stop()
  })
})
