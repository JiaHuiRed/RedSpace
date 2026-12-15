import { afterEach, expect, test } from "bun:test"
import type { ComputerBridge, ComputerCommand, ComputerReply, ComputerState } from "@redcode-ai/core/computer-use"
import { render } from "solid-js/web"
import { ComputerAccessory, ComputerContext, ComputerControls, createComputerUse } from "./computer-use"

let dispose: (() => void) | undefined
afterEach(() => {
  dispose?.()
  dispose = undefined
  document.body.replaceChildren()
})

const sessionID = "ses_owner"
const target = { sessionID, label: "Window A", mode: "click", shortcut: "Ctrl+Alt+F10" } as const
const active: ComputerState = { ...target, phase: "active" }
const paused: ComputerState = { ...target, phase: "paused" }
const button = (action: string) => document.querySelector<HTMLButtonElement>(`[data-action="computer-${action}"]`)
const tick = () => new Promise<void>((done) => setTimeout(done, 0))
async function click(action: string) {
  button(action)!.click()
  await tick()
}
async function select(field: string, value: string) {
  const el = document.querySelector<HTMLSelectElement>(`[data-field="${field}"]`)!
  el.value = value
  el.dispatchEvent(new Event("change", { bubbles: true }))
  await tick()
}

function mount(command: ComputerBridge["command"], initial: ComputerState = { phase: "off" }) {
  const calls: ComputerCommand[] = []
  let publish!: (state: ComputerState) => void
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
    })
    return (
      <ComputerContext.Provider value={computer}>
        <ComputerControls computer={computer} />
        <ComputerAccessory sessionID={sessionID} />
        <ComputerAccessory sessionID="ses_other" />
      </ComputerContext.Provider>
    )
  }, document.body)
  return { calls, publish }
}

test("no desktop bridge exposes no computer control", () => {
  dispose = render(() => <ComputerAccessory sessionID={sessionID} />, document.body)
  expect(button("use")).toBeNull()
})

test("requires a window, defaults to observe, and sends only the explicit selection", async () => {
  const setup: ComputerState = { phase: "setup", sessionID, shortcut: target.shortcut }
  const { calls } = mount(async (input) => {
    if (input.type === "apps") return { state: setup, choices: [{ id: "app", label: "App" }] }
    if (input.type === "windows") return { state: setup, choices: [{ id: "win", label: target.label }] }
    return { state: active }
  })
  expect(calls).toEqual([])
  await click("use")
  expect(button("start")?.disabled).toBe(true)
  expect(document.querySelector<HTMLInputElement>('input[value="observe"]')?.checked).toBe(true)
  expect(document.querySelector("dialog")?.textContent).toContain(target.shortcut)
  await select("app", "app")
  expect(button("start")?.disabled).toBe(true)
  await select("window", "win")
  document.querySelector<HTMLInputElement>('input[value="click"]')!.click()
  await click("start")
  expect(calls).toEqual([
    { type: "apps", sessionID },
    { type: "windows", sessionID, appID: "app" },
    { type: "start", sessionID, windowID: "win", mode: "click" },
  ])
  expect(document.querySelector("dialog")).toBeNull()
  expect(document.querySelectorAll('[data-action="computer-use"]')).toHaveLength(1)
})

test("one click pauses, a separate panel resumes, and ending needs explicit confirmation", async () => {
  const { calls } = mount(
    async ({ type }) => ({
      state: type === "pause" ? paused : type === "resume" ? active : { phase: "off" },
    }),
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
  expect(document.querySelectorAll('[data-action="computer-use"]')).toHaveLength(2)
})

test("surfaces desktop errors and prevents authorization", async () => {
  mount(async () => ({ state: { phase: "off" }, error: "DSH unavailable" }))
  await click("use")
  expect(document.querySelector('[role="alert"]')?.textContent).toBe("DSH unavailable")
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
    if (input.type === "windows") return { state: setup, choices: [{ id: input.appID + "-win", label: "Window" }] }
    return { state: { phase: "off" } }
  })
  await click("use")
  await select("app", "a")
  await select("window", "a-win")
  expect(button("start")?.disabled).toBe(false)
  await select("app", "b")
  expect(button("start")?.disabled).toBe(true)
  document.querySelector("dialog")!.dispatchEvent(new Event("cancel", { cancelable: true }))
  await tick()
  expect(calls.at(-1)).toEqual({ type: "close", sessionID })
  expect(document.querySelector("dialog")).toBeNull()
})
