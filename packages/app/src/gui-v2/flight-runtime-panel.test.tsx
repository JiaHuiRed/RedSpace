import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import { FlightRecorderPane } from "./flight-recorder-pane"
import { summarizeDesktop, type DesktopRuntimeSnapshot, type DesktopSampler } from "./flight-runtime"

const MiB = 1024 * 1024
function tree(at: number): DesktopRuntimeSnapshot {
  return {
    sampledAt: at,
    scope: "tree",
    treeAvailable: true,
    processes: [
      { role: "main", pid: 42, workingSetBytes: 90 * MiB, privateWorkingSetBytes: 29 * MiB, privateBytes: 94 * MiB },
      { role: "node", pid: 43, parentPid: 42, workingSetBytes: 56 * MiB, privateWorkingSetBytes: 28 * MiB, privateBytes: 72 * MiB },
      { role: "node", pid: 44, parentPid: 42, workingSetBytes: 18 * MiB, privateWorkingSetBytes: 15 * MiB, privateBytes: 26 * MiB },
    ],
  }
}

test("desktop totals use one counter for the whole tree and do not treat a missing counter as zero", () => {
  const data = tree(1)
  const summary = summarizeDesktop(data)
  expect(summary).toMatchObject({ count: 3, bytes: 72 * MiB, privateWS: 72 * MiB, committed: 192 * MiB })
  expect(summary.groups[0]).toMatchObject({ role: "node", bytes: 43 * MiB })
  data.processes[0].privateWorkingSetBytes = undefined
  expect(summarizeDesktop(data)).toMatchObject({
    field: "workingSetBytes", bytes: 164 * MiB, privateWS: undefined, committed: 192 * MiB,
  })
  data.processes[0].privateWorkingSetBytes = 0
  data.processes[1].privateBytes = undefined
  expect(summarizeDesktop(data)).toMatchObject({ bytes: 43 * MiB, committed: undefined })
})

const element = (name: string) => document.querySelector<HTMLElement>(`[data-testid="flight-${name}"]`)
const click = (name: string) => document.querySelector<HTMLButtonElement>(`[data-action="flight-${name}"]`)!.click()

let dispose: () => void
afterEach(() => {
  dispose?.()
  document.body.replaceChildren()
})

function mount(desktopSampler?: DesktopSampler) {
  const signals: AbortSignal[] = []
  const client = {
    global: {
      runtimeStats: async ({ signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        return { data: {} }
      },
    },
  } as unknown as OpencodeClient
  dispose = render(() => (
    <FlightRecorderPane client={client} directory="" desktopSampler={desktopSampler} onOpenSession={() => {}} />
  ), document.body)
  return signals
}

test("runtime works without a project, isolates old servers, and takes a Windows sample only on explicit request", async () => {
  const modes: string[] = []
  const first = tree(1000)
  const signals = mount(async (mode) => {
    modes.push(mode)
    if (mode === "electron") {
      return { scope: mode, sampledAt: 500, treeAvailable: true, processes: [{ role: "main", pid: 42, workingSetBytes: 90 * MiB }] }
    }
    return first
  })
  click("history")
  expect(signals).toHaveLength(0)
  expect(modes).toEqual([])
  click("runtime")
  await Bun.sleep(0)
  expect(element("server-error")).toBeTruthy()
  expect(element("ws")?.textContent).toBe("90.0 MiB")
  expect(modes).toEqual(["electron"])
  click("tree")
  click("tree")
  await Bun.sleep(0)
  expect(modes).toEqual(["electron", "tree"])
  expect(element("private-ws")?.textContent).toBe("72.0 MiB")
  expect(element("desktop")?.textContent).not.toContain("-18.0 MiB")
  expect(element("desktop")?.querySelectorAll("details")).toHaveLength(2)
  click("history")
  click("runtime")
  click("refresh")
  await Bun.sleep(0)
  expect(signals).toHaveLength(2)
  expect(modes).toEqual(["electron", "tree"])
  dispose()
  expect(signals.every((s) => s.aborted)).toBe(true)
})

test("a failed tree probe keeps the last sample without exposing the native error or mixing scopes", async () => {
  let calls = 0
  mount(async (mode) => {
    if (mode === "electron") return { ...tree(100), scope: mode }
    calls++
    if (calls === 3) throw Error("sensitive native diagnostics")
    const data = tree(1000 * calls)
    data.processes[0].privateWorkingSetBytes = (29 + calls) * MiB
    return data
  })
  click("runtime")
  await Bun.sleep(0)
  for (let i = 0; i < 3; i++) {
    click("tree")
    await Bun.sleep(0)
  }
  expect(element("private-ws")?.textContent).toBe("74.0 MiB")
  expect(element("desktop")?.textContent).toContain("+1.0 MiB")
  expect(document.body.textContent).not.toContain("sensitive native diagnostics")
})

test("compares PID membership even at a constant count and can switch back to Electron", async () => {
  let samples = 0
  mount(async (mode) => {
    const data = tree(1000)
    if (mode === "electron") return { ...data, scope: mode, processes: data.processes.slice(0, 1) }
    if (samples++ > 0) {
      data.sampledAt += 12000
      data.processes[2] = { ...data.processes[2], pid: 99, role: "git" }
    }
    return data
  })
  click("runtime")
  await Bun.sleep(0)
  for (const expected of [false, true, true]) {
    click("tree")
    await Bun.sleep(0)
    expect(element("desktop")?.dataset.scope).toBe("tree")
    expect(!!element("process-changes")).toBe(expected)
  }
  const changes = element("process-changes")!
  expect(changes.textContent).toContain("PID 99")
  expect(changes.textContent).toContain("PID 44")
  expect(changes.textContent).not.toContain("PID 42")
  click("electron")
  await Bun.sleep(0)
  expect(element("desktop")?.dataset.scope).toBe("electron")
  expect(element("process-changes")).toBeNull()
})
