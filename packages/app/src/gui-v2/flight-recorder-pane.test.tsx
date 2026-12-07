import { afterEach, beforeEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { render } from "solid-js/web"
import {
  FLIGHT_RECORDER_GLOBAL_PAGE_SIZE,
  type FlightRecorderGlobalRequestSummary,
  type FlightRecorderGlobalRow,
  type FlightRecorderGlobalStepSummary,
  type FlightRecorderGlobalSummary,
  type FlightRecorderGlobalUsage,
} from "@/components/flight-recorder/flight-recorder-global"
import { FlightRecorderPane } from "./flight-recorder-pane"
import { flightRecorderPaneT } from "./flight-recorder-pane.strings"

// 右栏飞行记录仪的接线测试：目录作用域、筛选重取、跳会话先解析目录、关闭回调。
// 面板本体（摘要/行/详情）已有 V1 单测覆盖，这里只验 V2 外壳传进去的东西。

const DIRECTORY = "C:\\repo\\project"
const REAL_DIRECTORY = "D:\\repo\\nested-worktree"
const NOW = 1_765_000_000_000

const cleanups: Array<() => void> = []

beforeEach(() => {
  localStorage.removeItem("RedCode.global.dat:language")
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.removeItem("RedCode.global.dat:language")
})

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 2000
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected UI state did not arrive")
    await Bun.sleep(5)
  }
}

function click(selector: string) {
  const element = document.querySelector<HTMLElement>(selector)
  if (!element) throw new Error(`missing ${selector}`)
  element.click()
}

const usage = (overrides: Partial<FlightRecorderGlobalUsage> = {}): FlightRecorderGlobalUsage => ({
  samples: 1,
  input: 100,
  output: 10,
  cacheRead: 90,
  cacheWrite: 0,
  cacheMiss: 10,
  cache: { input: 100, read: 90, samples: 1, excluded: { invalid: 0, incomplete: 0 } },
  ...overrides,
})

const steps = (overrides: Partial<FlightRecorderGlobalStepSummary> = {}): FlightRecorderGlobalStepSummary => ({
  samples: 1,
  sessions: { main: 1, sub: 0 },
  usage: usage(),
  outcomes: { booked: 1, estimated: 0 },
  cost: [{ currency: "USD", booked: 0.25, estimated: 0.1, samples: 2, missing: 1 }],
  ...overrides,
})

const requests = (overrides: Partial<FlightRecorderGlobalRequestSummary> = {}): FlightRecorderGlobalRequestSummary => ({
  samples: 1,
  sessions: { main: 1, sub: 0 },
  usage: usage({
    input: 200,
    cacheRead: 40,
    cacheMiss: 160,
    cache: { input: 200, read: 40, samples: 1, excluded: { invalid: 0, incomplete: 0 } },
  }),
  outcomes: { completed: 1, failed: 1, cancelled: 0, unknown: 0 },
  latency: { samples: 1, durationMs: { p50: 1200, p95: 2000, max: 2400 }, firstEventMs: { p50: 300, p95: 500, max: 600 } },
  ...overrides,
})

const group = () => ({ steps: steps(), requests: requests() })

function summary(): FlightRecorderGlobalSummary {
  return {
    steps: steps({ samples: 3, sessions: { main: 2, sub: 1 } }),
    requests: requests({ samples: 2, sessions: { main: 1, sub: 1 } }),
    ownership: {
      steps: { main: usage({ samples: 2, output: 20 }), sub: usage({ samples: 1, output: 5 }) },
      requests: { main: usage({ samples: 1, output: 8 }), sub: usage({ samples: 1, output: 2 }) },
    },
    models: [{ providerID: "test-provider", modelID: "test-model", ...group() }],
    workspaces: [{ workspaceID: "", ...group() }],
    daily: [{ day: "2026-12-06", ...group() }],
    coverage: {
      steps: { from: NOW - 1000, to: NOW, scanned: 4, truncated: false },
      requests: { from: NOW - 900, to: NOW, scanned: 3, truncated: false },
    },
    truncated: false,
    breakdownsTruncated: false,
    limits: { scan: 5000, pageScan: 1000, groups: 50, trendDays: 60 },
    retention: { requestsPerSession: 128 },
  }
}

function row(): FlightRecorderGlobalRow {
  return {
    id: "row-1",
    sessionID: "ses_main",
    messageID: "msg-1",
    time: NOW - 1000,
    providerID: "test-provider",
    modelID: "test-model",
    outcome: "completed",
    input: 100,
    output: 10,
    cacheRead: 50,
    cacheWrite: 0,
    cacheMiss: 50,
    durationMs: 1200,
    firstEventMs: 300,
    sub: false,
  }
}

type Calls = {
  summary: Array<Record<string, unknown>>
  rows: Array<Record<string, unknown>>
  workspaces: Array<Record<string, unknown>>
  get: Array<Record<string, unknown>>
}

function fakeClient(input: { get?: () => Promise<unknown> } = {}) {
  const calls: Calls = { summary: [], rows: [], workspaces: [], get: [] }
  const client = {
    session: {
      flightRecorderSummary: async (parameters: Record<string, unknown>) => {
        calls.summary.push({ ...parameters })
        return { data: summary() }
      },
      flightRecorderRows: async (parameters: Record<string, unknown>) => {
        calls.rows.push({ ...parameters })
        return { data: { items: [row()], scanned: 1, truncated: false } }
      },
      get: async (parameters: Record<string, unknown>) => {
        calls.get.push({ ...parameters })
        return input.get ? input.get() : { data: { directory: REAL_DIRECTORY } }
      },
    },
    experimental: {
      workspace: {
        list: async (parameters: Record<string, unknown>) => {
          calls.workspaces.push({ ...parameters })
          return { data: [] }
        },
      },
    },
  }
  return { client: client as unknown as OpencodeClient, calls }
}

function mount(client: OpencodeClient) {
  const opened: Array<[string, string]> = []
  let closed = 0
  cleanups.push(
    render(
      () => (
        <FlightRecorderPane
          client={client}
          directory={DIRECTORY}
          onClose={() => closed++}
          onOpenSession={(directory, sessionID) => opened.push([directory, sessionID])}
        />
      ),
      document.body,
    ),
  )
  return { opened, closed: () => closed }
}

async function mounted(fake: ReturnType<typeof fakeClient>) {
  const view = mount(fake.client)
  await waitFor(
    () =>
      fake.calls.summary.length === 1 &&
      fake.calls.rows.length === 1 &&
      fake.calls.workspaces.length === 1 &&
      document.querySelector('[data-row-id="row-1"]') !== null,
  )
  return view
}

async function openRowDetail() {
  click('[data-row-id="row-1"] button')
  await waitFor(() => document.querySelector('[data-testid="flight-recorder-global-open-session"]') !== null)
}

test("mounts the V1 panel against the current directory and never polls", async () => {
  const fake = fakeClient()
  await mounted(fake)
  expect(fake.calls.summary[0]).toEqual({ directory: DIRECTORY })
  expect(fake.calls.rows[0]).toEqual({
    directory: DIRECTORY,
    source: "steps",
    limit: FLIGHT_RECORDER_GLOBAL_PAGE_SIZE,
  })
  expect(fake.calls.workspaces[0]).toEqual({ directory: DIRECTORY })
  await Bun.sleep(30)
  expect(fake.calls.summary.length).toBe(1)
  expect(fake.calls.rows.length).toBe(1)
  expect(fake.calls.workspaces.length).toBe(1)
})

test("time and model filters re-request with the same directory scope", async () => {
  const fake = fakeClient()
  await mounted(fake)

  click('[data-testid="flight-recorder-global-range-7d"]')
  await waitFor(() => fake.calls.summary.length === 2 && fake.calls.rows.length === 2)
  const week = fake.calls.summary.at(-1)!
  expect(week.directory).toBe(DIRECTORY)
  expect(typeof week.from).toBe("number")
  expect(typeof week.to).toBe("number")
  expect((week.to as number) > (week.from as number)).toBe(true)
  expect(fake.calls.rows.at(-1)?.from).toBe(week.from)

  const input = document.querySelector<HTMLInputElement>('[data-testid="flight-recorder-global-model-input"]')
  if (!input) throw new Error("missing model input")
  input.value = "alt-model"
  input.dispatchEvent(new Event("input", { bubbles: true }))
  click('[data-testid="flight-recorder-global-model-apply"]')
  await waitFor(() => fake.calls.summary.length === 3 && fake.calls.rows.length === 3)
  expect(fake.calls.summary.at(-1)).toMatchObject({ directory: DIRECTORY, modelID: "alt-model" })
  expect(fake.calls.rows.at(-1)).toMatchObject({ directory: DIRECTORY, modelID: "alt-model" })
})

test("opening a row resolves the real session directory before the callback", async () => {
  const fake = fakeClient({ get: async () => ({ data: { directory: REAL_DIRECTORY } }) })
  const view = await mounted(fake)

  await openRowDetail()
  click('[data-testid="flight-recorder-global-open-session"]')
  await waitFor(() => view.opened.length === 1)
  expect(fake.calls.get[0]).toEqual({ directory: DIRECTORY, sessionID: "ses_main" })
  expect(view.opened[0]).toEqual([REAL_DIRECTORY, "ses_main"])
})

test("a failed or directory-less session lookup shows the panel error and never guesses", async () => {
  const fake = fakeClient({
    get: async () => {
      throw new Error("session lookup failed")
    },
  })
  const view = await mounted(fake)

  await openRowDetail()
  click('[data-testid="flight-recorder-global-open-session"]')
  await waitFor(() => document.querySelector('[role="alert"]') !== null)
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("session lookup failed")
  expect(view.opened.length).toBe(0)

  const missing = fakeClient({ get: async () => ({ data: {} }) })
  cleanups.splice(0).forEach((dispose) => dispose())
  document.body.replaceChildren()
  const second = await mounted(missing)
  await openRowDetail()
  click('[data-testid="flight-recorder-global-open-session"]')
  await waitFor(() => document.querySelector('[role="alert"]') !== null)
  expect(second.opened.length).toBe(0)
})

test("the header close button calls onClose", async () => {
  const fake = fakeClient()
  const view = mount(fake.client)
  const button = document.querySelector<HTMLButtonElement>('[data-action="close-flight-recorder"]')
  if (!button) throw new Error("missing close button")
  expect(button.getAttribute("aria-label")).toBe(flightRecorderPaneT("pane.close"))
  button.click()
  expect(view.closed()).toBe(1)
})
