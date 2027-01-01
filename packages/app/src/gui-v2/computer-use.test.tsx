import { afterEach, expect, test } from "bun:test"
import type {
  ComputerBridge,
  ComputerCommand,
  ComputerPrompt,
  ComputerReply,
  ComputerState,
} from "@redcode-ai/core/computer-use"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { ComputerAccessory, ComputerContext, ComputerDialogs, createComputerUse } from "./computer-use"
import { approveKey, setWorkspaceKeybinds } from "./workspace-shortcuts"

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})

const sessionID = "ses_owner"
const target = {
  sessionID, label: "Window A", mode: "redmind", requested: "redmind",
  shortcut: "Ctrl+Alt+F10",
} as const
const active: ComputerState = { ...target, phase: "active" }
const paused: ComputerState = { ...target, phase: "paused" }
const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="computer-${action}"]`)
const tick = () => new Promise<void>((done) => setTimeout(done, 0))
async function click(action: string) {
  button(action)!.click()
  await tick()
}
async function select(field: string, value: string) {
  document.querySelector<HTMLInputElement>(`[data-field="${field}"] input[value="${value}"]`)!.click()
  await tick()
}

function mount(
  command: ComputerBridge["command"],
  initial: ComputerState = { phase: "off" },
  initialAgent = "redmind",
  prompts?: {
    subscribePrompt: NonNullable<ComputerBridge["subscribePrompt"]>
    answerPrompt: NonNullable<ComputerBridge["answerPrompt"]>
  },
) {
  const [agent, setAgent] = createSignal(initialAgent)
  const [otherAgent, setOtherAgent] = createSignal("redmind")
  const [current, setCurrent] = createSignal(sessionID)
  const calls: ComputerCommand[] = []
  let publish!: (state: ComputerState) => void
  let restoredAgent!: ReturnType<typeof createComputerUse>["restoredAgent"]
  dispose = render(() => {
    const computer = createComputerUse({
      subscribe(cb) {
        publish = cb
        cb(initial)
        return () => {}
      },
      command(input) {
        calls.push(input)
        return command(input)
      },
      ...prompts,
    })
    restoredAgent = computer.restoredAgent
    return (
      <ComputerContext.Provider value={computer}>
        <ComputerDialogs computer={computer} currentSessionID={current()} />
        <ComputerAccessory sessionID={sessionID} agent={agent()} />
        <ComputerAccessory sessionID="ses_other" agent={otherAgent()} />
      </ComputerContext.Provider>
    )
  }, document.body)
  return { calls, publish, setAgent, setOtherAgent, setCurrent, restoredAgent }
}

test("no setup entry without a trusted bridge", () => {
  dispose = render(() => <ComputerAccessory sessionID={sessionID} />, document.body)
  expect(button("open")).toBeNull()
  expect(button("use")).toBeNull()
})

function mountPrompts(mode: "redmind" | "auto" = "redmind") {
  let show!: (prompt: ComputerPrompt | undefined) => void
  const answers: [number, number | undefined][] = []
  const state = { ...active, mode, requested: mode }
  const { setCurrent, publish } = mount(async () => ({ state }), state, mode, {
    subscribePrompt(listener) {
      show = listener
      return () => {}
    },
    answerPrompt(id, answer) {
      answers.push([id, answer])
    },
  })
  return { show, answers, setCurrent, publish }
}

test("generic approval prompts use the in-app dialog and default to cancel", async () => {
  const { show, answers } = mountPrompts()
  show({
    id: 7,
    message: "Allow one background action?\nWindow  A\nControl  Button\nClick (1, 1)",
    options: ["Allow once", "Deny"],
  })
  await tick()
  const dialog = document.querySelector<HTMLDialogElement>(".computer-prompt-dialog")
  expect(dialog?.open).toBe(true)
  expect(dialog?.textContent).toContain("Approval required")
  expect(dialog?.querySelector(".computer-prompt-question")?.textContent).toBe("Allow one background action?")
  expect(dialog?.querySelector(".computer-prompt-details")?.textContent).toContain("Window  A")
  const options = [...document.querySelectorAll<HTMLButtonElement>('[data-action="computer-prompt-option"]')]
  expect(options.map((option) => option.textContent)).toEqual(["Allow once", "Deny"])
  expect(options[0]?.getAttribute("data-tone")).toBe("primary")
  expect(dialog?.querySelector<HTMLButtonElement>('[data-action="computer-prompt-cancel"]')?.textContent).toBe("Cancel")
  options[0]!.click()
  await tick()
  expect(answers).toEqual([[7, 0]])
  expect(document.querySelector(".computer-prompt-dialog")).toBeNull()
  show({ id: 8, message: "Allow elevation?", options: ["Allow", "Keep"] })
  await tick()
  document.querySelector<HTMLButtonElement>('[data-action="computer-prompt-cancel"]')!.click()
  await tick()
  expect(answers).toEqual([[7, 0], [8, undefined]])
  show({ id: 9, message: "Allow?", options: ["Allow", "Deny"] })
  await tick()
  document
    .querySelector<HTMLDialogElement>(".computer-prompt-dialog")
    ?.dispatchEvent(new Event("cancel", { cancelable: true }))
  await tick()
  expect(answers.at(-1)).toEqual([9, undefined])
  show(undefined)
  await tick()
  expect(document.querySelector(".computer-prompt-dialog")).toBeNull()
})

for (const mode of ["redmind", "auto"] as const) {
  test(`${mode} edit approval prioritizes denial without changing host answer indices`, async () => {
    const { show, answers } = mountPrompts(mode)
    const options = ["仅允许这一次", "拒绝", "本轮允许此输入框"]
    const prompt = (id: number, choices = options) =>
      show({ id, message: "允许一次后台操作？\n控件　Edit", options: choices })
    const buttons = () => [
      ...document.querySelectorAll<HTMLButtonElement>('dialog [data-action="computer-prompt-option"]'),
    ]
    prompt(20)
    await tick()
    expect(buttons().map((option) => option.querySelector("span")?.textContent)).toEqual([options[1], options[0], options[2]])
    expect(
      buttons()
        .filter((option) => option.hasAttribute("autofocus"))
        .map((option) => option.dataset.index),
    ).toEqual(["1"])
    expect(
      buttons()
        .filter((option) => option.dataset.tone === "primary")
        .map((option) => option.dataset.index),
    ).toEqual(["0"])
    for (const [id, position, index] of [[20, 0, 1], [21, 1, 0], [22, 2, 2]] as const) {
      if (id !== 20) {
        prompt(id)
        await tick()
      }
      buttons()[position]!.click()
      await tick()
      expect(answers.at(-1)).toEqual([id, index])
      expect(buttons()).toHaveLength(0)
    }
    prompt(23, options.slice(0, 2))
    await tick()
    expect(buttons().map((option) => option.dataset.index)).toEqual(["1", "0"])
    show(undefined)
    await tick()
    expect(buttons()).toHaveLength(0)
    expect(answers).toHaveLength(3)
  })
}

test("computer action approval follows the current session and its Allow once binding", async () => {
  const { show, answers, setCurrent, publish } = mountPrompts()
  const bind = (key: string) =>
    setWorkspaceKeybinds({ get: (id) => id === approveKey.id ? key : "", set() {}, reset() {}, resetAll() {} })
  const press = (key: string) =>
    button("prompt-option")!.dispatchEvent(new KeyboardEvent("keydown", { key, ctrlKey: true, bubbles: true, cancelable: true }))
  try {
    bind("none")
    show({ id: 1, message: "Click", options: ["仅允许这一次", "拒绝"] })
    await tick()
    expect(document.querySelector('[data-index="0"] kbd')).toBeNull()
    press("Enter")
    bind("mod+j")
    expect(document.querySelector('[data-index="0"] kbd')?.textContent).toBe("Ctrl+J")
    press("Enter")
    setCurrent("ses_other")
    press("j")
    setCurrent(sessionID)
    publish(paused)
    press("j")
    expect(answers).toEqual([])
    publish(active)
    press("j")
    expect(answers).toEqual([[1, 0]])
  } finally {
    setWorkspaceKeybinds(undefined)
  }
})

test("setup is only available beside the current Code composer", async () => {
  const { calls, setCurrent, setAgent } = mount(async () => ({ state: { phase: "setup", sessionID } }))
  expect(button("open")).toBeNull()
  expect(document.querySelector("dialog")).toBeNull()
  setCurrent("ses_new")
  expect(button("use")).toBeNull()
  setCurrent(sessionID)
  setAgent("custom")
  expect(button("use")).toBeNull()
  expect(calls).toEqual([])
  setAgent("plan")
  await click("use")
  expect(calls).toEqual([{ type: "apps", sessionID }])
  expect(document.querySelector(".computer-scope")?.textContent).toContain("Plan")
  expect(button("start")?.disabled).toBe(true)
})

test("requires a window and uses the current RedMind role without an independent permission picker", async () => {
  const setup: ComputerState = { phase: "setup", sessionID, shortcut: target.shortcut }
  const { calls } = mount(async (input) => {
    if (input.type === "apps") return { state: setup, choices: [{ id: "app", label: "App" }] }
    if (input.type === "windows") return { state: setup, choices: [{ id: "win", label: target.label }] }
    return { state: active }
  })
  expect(calls).toEqual([])
  await click("use")
  expect(button("start")?.disabled).toBe(true)
  expect(document.querySelector("dialog input:checked")).toBeNull()
  expect(document.querySelector("dialog small")?.textContent).toBe("Experimental · 1.3")
  expect(document.querySelector("dialog")?.textContent).toContain(
    "names of visible controls may be sent to the selected model",
  )
  expect(document.querySelector("dialog")?.textContent).toContain("RedMind")
  expect(document.querySelector("dialog")?.textContent).toContain("50")
  expect(document.querySelector("dialog")?.textContent).toContain(target.shortcut)
  await select("app", "app")
  expect(button("start")?.disabled).toBe(false)
  expect(document.querySelector<HTMLInputElement>('[value="win"]')?.checked).toBe(true)
  expect(calls.map((command) => command.type)).toEqual(["apps", "windows"])
  await click("start")
  expect(calls).toEqual([
    { type: "apps", sessionID },
    { type: "windows", sessionID, appID: "app" },
    { type: "start", sessionID, windowID: "win", mode: "redmind" },
  ])
  expect(document.querySelector("dialog")).toBeNull()
  expect(button("open")).toBeNull()
  expect(button("use")).toBeNull()
  expect(document.querySelectorAll('[data-action="computer-manage"]')).toHaveLength(1)
})

test("one click pauses, a separate panel resumes, and ending needs explicit confirmation", async () => {
  const { calls } = mount(
    async ({ type }) => ({ state: type === "pause" ? paused : type === "resume" ? active : { phase: "off" } }),
    active,
  )
  button("pause")!.click()
  button("pause")!.click()
  await tick()
  expect(calls).toEqual([{ type: "pause", sessionID }])
  expect(button("resume")).toBeNull()
  await click("manage")
  expect(document.querySelector("dialog")?.textContent).toContain(target.label)
  await click("resume")
  await click("manage")
  await click("end")
  await click("cancel")
  await click("dismiss")
  expect(calls.map((call) => call.type)).toEqual(["pause", "resume"])
  await click("manage")
  await click("end")
  await click("close")
  expect(calls.map((call) => call.type)).toEqual(["pause", "resume", "close"])
  expect(button("manage")).toBeNull()
})

test("a tray pause wins over a delayed resume reply", async () => {
  const response = Promise.withResolvers<ComputerReply>()
  const { publish } = mount(() => response.promise, paused)
  await click("manage")
  await click("resume")
  publish({ ...paused, reason: "User took over" })
  response.resolve({ state: active })
  await tick()
  expect(button("pause")).toBeNull()
  expect(document.querySelector("dialog")?.textContent).toContain("User took over")
})

test("cancelling an in-flight setup releases it and drops its stale result", async () => {
  const response = Promise.withResolvers<ComputerReply>()
  const { calls } = mount(async ({ type }) => (type === "apps" ? response.promise : { state: { phase: "off" } }))
  await click("use")
  await click("dismiss")
  response.resolve({ state: { phase: "setup", sessionID } })
  await tick()
  expect(calls.map((call) => call.type)).toEqual(["apps", "close"])
  expect(document.querySelector("dialog")).toBeNull()
  expect(document.querySelectorAll('[data-action="computer-use"]')).toHaveLength(1)
})

test("surfaces desktop errors and prevents authorization", async () => {
  mount(async () => ({ state: { phase: "off" }, error: "Window unavailable" }))
  await click("use")
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Window unavailable")
  expect(button("start")?.disabled).toBe(true)
})

test("pausing from the management dialog never swaps in a resume button under the pointer", async () => {
  const { calls } = mount(async () => ({ state: paused }), active)
  await click("manage")
  document.querySelector<HTMLButtonElement>('dialog [data-action="computer-pause"]')!.click()
  await tick()
  expect(document.querySelector("dialog")).toBeNull()
  expect(button("resume")).toBeNull()
  expect(calls).toEqual([{ type: "pause", sessionID }])
})

test("losing desktop access while pausing cannot implicitly start setup again", async () => {
  const { calls } = mount(async () => ({ state: { phase: "off" }, error: "Disconnected" }), active)
  await click("pause")
  expect(calls).toEqual([{ type: "pause", sessionID }])
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Disconnected")
})

test("changing the selected app invalidates its previous window and Escape releases setup", async () => {
  const setup: ComputerState = { phase: "setup", sessionID }
  const { calls } = mount(async (input) => {
    if (input.type === "apps")
      return {
        state: setup,
        choices: [
          { id: "a", label: "A" },
          { id: "b", label: "B" },
        ],
      }
    if (input.type === "windows")
      return {
        state: setup,
        choices: [
          { id: input.appID + "-win", label: "Window" },
          { id: input.appID + "-win2", label: "Other" },
        ],
      }
    return { state: { phase: "off" } }
  })
  await click("use")
  await select("app", "a")
  await select("window", "a-win")
  expect(button("start")?.disabled).toBe(false)
  expect(document.querySelector(".computer-target")?.textContent).toBe("Window")
  await click("refresh")
  expect(button("start")?.disabled).toBe(true)
  expect(document.querySelector(".computer-target")).toBeNull()
  expect(calls.at(-1)).toEqual({ type: "apps", sessionID })
  await select("app", "a")
  await select("window", "a-win")
  await select("app", "b")
  expect(button("start")?.disabled).toBe(true)
  expect(document.querySelector(".computer-target")).toBeNull()
  document.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }))
  await tick()
  expect(calls.at(-1)).toEqual({ type: "close", sessionID })
  expect(document.querySelector("dialog")).toBeNull()
})

test("only the owner changes the ceiling, and raising it requires an explicit request in that session", async () => {
  const limited: ComputerState = { ...active, requested: "auto" }
  const { calls, setAgent, setOtherAgent, setCurrent } = mount(
    async (input) => ({ state: input.type === "elevate" ? { ...limited, mode: "auto" } : limited }),
    active,
  )
  setOtherAgent("plan")
  expect(calls).toEqual([])
  setAgent("auto")
  expect(calls).toEqual([{ type: "mode", sessionID, mode: "auto" }])
  await tick()
  expect(button("manage")?.textContent).toContain("RedMind")
  setCurrent("ses_other")
  await click("manage")
  expect(button("elevate")).toBeNull()
  await click("dismiss")
  setCurrent(sessionID)
  await click("manage")
  expect(button("elevate")?.textContent).toContain("Auto")
  expect(calls).toHaveLength(1)
  await click("elevate")
  expect(calls.at(-1)).toEqual({ type: "elevate", sessionID, mode: "auto" })
  expect(button("manage")?.textContent).toContain("Auto")
  expect(button("elevate")).toBeNull()
})

test("switching while paused lowers access immediately and cannot resume or elevate", async () => {
  const { calls, setAgent } = mount(
    async (input) => ({ state: { ...paused, mode: "plan", requested: input.type === "mode" ? input.mode : "plan" } }),
    paused,
  )
  setAgent("plan")
  expect(calls[0]).toEqual({ type: "mode", sessionID, mode: "plan" })
  await tick()
  setAgent("auto")
  await tick()
  await click("manage")
  expect(button("elevate")).toBeNull()
  expect(button("resume")).not.toBeNull()
  expect(document.querySelector("dialog")?.textContent).toContain("Plan")
  expect(document.querySelector("dialog")?.textContent).toContain("Auto")
  expect(calls.map((c) => c.type)).toEqual(["mode", "mode"])
})

test("custom roles cannot set up access and switching to one drops the grant to Plan", async () => {
  const { calls, publish, setAgent, setOtherAgent } = mount(
    async () => ({ state: { ...active, mode: "plan", requested: "plan" } }),
    { phase: "off" },
    "custom",
  )
  setOtherAgent("my-reviewer")
  expect(button("use")).toBeNull()
  setAgent("build")
  expect(button("use")).not.toBeNull()
  publish(active)
  expect(calls).toEqual([])
  setAgent("custom")
  expect(calls).toEqual([{ type: "mode", sessionID, mode: "plan" }])
  expect(button("use")).toBeNull()
  await tick()
  expect(button("manage")?.textContent).toContain("Plan")
})

test("a quick reversal still sends the second role and drops the stale first reply", async () => {
  const first = Promise.withResolvers<ComputerReply>()
  const { calls, setAgent } = mount(
    async (input) => (input.type === "mode" && input.mode === "auto" ? first.promise : { state: active }),
    active,
  )
  setAgent("auto")
  setAgent("redmind")
  expect(calls).toEqual([
    { type: "mode", sessionID, mode: "auto" },
    { type: "mode", sessionID, mode: "redmind" },
  ])
  first.resolve({ state: { ...active, requested: "auto" } })
  await tick()
  await click("manage")
  expect(button("elevate")).toBeNull()
})

test("a rejected mode synchronization pauses the grant and reports the error", async () => {
  const { calls, setAgent } = mount(
    async (input) => (input.type === "mode" ? { state: active, error: "Mode unavailable" } : { state: paused }),
    active,
  )
  setAgent("plan")
  await tick()
  expect(calls.map((c) => c.type)).toEqual(["mode", "pause"])
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("Mode unavailable")
  expect(button("pause")).toBeNull()
  await click("resume")
  expect(calls.filter((call) => call.type === "resume")).toHaveLength(0)
})

test("only the same unchanged session row restores an unsent role while the grant is live", async () => {
  const { restoredAgent, setAgent, publish } = mount(async () => ({ state: { ...active, requested: "auto" } }), active)
  setAgent("auto")
  await tick()
  expect(restoredAgent(sessionID, undefined)).toBe("auto")
  expect(restoredAgent("ses_other", undefined)).toBeUndefined()
  expect(restoredAgent(sessionID, "plan")).toBeUndefined()
  publish({ phase: "off" })
  expect(restoredAgent(sessionID, undefined)).toBeUndefined()
})

for (const [agent, mode] of [["plan", "plan"], ["auto", "auto"], ["build", "redmind"]] as const) {
  test(`the ${agent} role starts in ${mode} with matching action limits`, async () => {
    const { calls } = mount(
      async ({ type }) => {
        if (type === "start") return { state: { ...active, mode, requested: mode } }
        return { state: { phase: "setup", sessionID }, choices: [{ id: "a", label: "Target" }] }
      },
      { phase: "off" },
      agent,
    )
    await click("use")
    await select("app", "a")
    await select("window", "a")
    const dialog = document.querySelector("dialog")!.textContent!
    expect(dialog.includes("50")).toBe(mode !== "plan")
    expect(dialog.includes("the same identified Edit field for this turn")).toBe(mode !== "plan")
    expect(dialog.includes("pause, switch modes or start a new turn")).toBe(mode !== "plan")
    expect(dialog.includes("Sensitive actions, Enter, text selection, double-clicks and right-clicks")).toBe(
      mode !== "plan",
    )
    if (mode === "plan") expect(dialog).toContain("visible controls only. No actions.")
    await click("start")
    expect(calls.at(-1)).toEqual({ type: "start", sessionID, windowID: "a", mode })
  })
}

test("Plan local finder displays duplicate choices, marks the selected control, and clears on session switch", async () => {
  const plan = { ...active, mode: "plan", requested: "plan" } as const
  const { calls, setCurrent } = mount(
    async (cmd) => ({
      state: plan,
      ...(cmd.type === "guide-find" && {
        guide: {
          candidates: [
            { id: "first", label: "Export", role: "Button", x: 200, y: 100 },
            { id: "second", label: "Export", role: "Button", x: 800, y: 900 },
          ],
        },
      }),
      ...(cmd.type === "guide-show" && { guide: { marked: true as const } }),
    }),
    plan,
    "plan",
  )
  await click("manage")
  const input = document.querySelector<HTMLInputElement>('[data-action="computer-guide-name"]')!
  expect(input).toBeDefined()
  input.value = "Export"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.closest("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))
  await tick()
  const choices = [...document.querySelectorAll<HTMLButtonElement>('[data-action="computer-guide-candidate"]')]
  expect(choices).toHaveLength(2)
  expect(choices[1]!.textContent).toContain("80%, 90%")
  choices[1]!.click()
  await tick()
  expect(calls.filter((call) => call.type.startsWith("guide-"))).toEqual([
    { type: "guide-find", sessionID, name: "Export" },
    { type: "guide-show", sessionID, candidate: "second" },
  ])
  expect(button("guide-clear")).not.toBeNull()
  setCurrent("ses_other")
  await tick()
  expect(calls).toContainEqual({ type: "guide-clear", sessionID })
  expect(document.querySelector('[data-action="computer-guide-candidate"]')).toBeNull()
  expect(calls.some((call) => call.type === "preview")).toBe(false)
})

test("a new Plan lookup hides the old preview pointer and marked status even if revalidation fails", async () => {
  const plan = { ...active, mode: "plan", requested: "plan" } as const
  let marked = false
  const retry = Promise.withResolvers<ComputerReply>()
  mount(
    async (cmd) => {
      if (cmd.type === "guide-find")
        return { state: plan, guide: { candidates: [{ id: "id", label: "Export", role: "Button", x: 100, y: 100 }] } }
      if (cmd.type === "guide-show") {
        if (marked) return retry.promise
        marked = true
        return { state: plan, guide: { marked: true } }
      }
      if (cmd.type === "preview" && marked)
        return {
          state: plan,
          preview: {
            width: 10, height: 10, data: "AA==",
            point: { x: 0.1, y: 0.1, pending: false, guide: true, sequence: 1 },
          },
        }
      return { state: plan }
    },
    plan,
    "plan",
  )
  await click("manage")
  const input = document.querySelector<HTMLInputElement>('[data-action="computer-guide-name"]')!
  input.value = "Export"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.closest("form")!.dispatchEvent(new SubmitEvent("submit", { bubbles: true, cancelable: true }))
  await tick()
  await click("guide-candidate")
  await click("preview")
  expect(document.querySelector(".computer-pointer")).not.toBeNull()
  expect(button("guide-clear")).not.toBeNull()
  await click("guide-candidate")
  expect(document.querySelector(".computer-pointer")).toBeNull()
  expect(button("guide-clear")).toBeNull()
  marked = false
  retry.resolve({ state: plan, error: "stale selection" })
  await tick()
  expect(document.querySelector(".computer-pointer")).toBeNull()
  expect(button("guide-clear")).toBeNull()
})
