import { afterEach, beforeEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { cacheStalls } from "@/components/flight-recorder/cache-stalls"
import {
  FLIGHT_RECORDER_GLOBAL_PAGE_SIZE,
  type FlightRecorderGlobalRequestSummary,
  type FlightRecorderGlobalRow,
  type FlightRecorderGlobalStepSummary,
  type FlightRecorderGlobalSummary,
  type FlightRecorderGlobalUsage,
} from "@/components/flight-recorder/flight-recorder-global"
import { FlightRecorderPane } from "./flight-recorder-pane"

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
  samples: 1, input: 100, output: 10, cacheRead: 90,
  cacheWrite: 0, cacheMiss: 10,
  cache: { input: 100, read: 90, samples: 1, excluded: { invalid: 0, incomplete: 0 } },
  ...overrides,
})

const steps = (overrides: Partial<FlightRecorderGlobalStepSummary> = {}): FlightRecorderGlobalStepSummary => ({
  samples: 1, sessions: { main: 1, sub: 0 }, usage: usage(), outcomes: { booked: 1, estimated: 0 },
  cost: [{ currency: "USD", booked: 0.25, estimated: 0.1, samples: 2, missing: 1 }],
  ...overrides,
})

const requests = (overrides: Partial<FlightRecorderGlobalRequestSummary> = {}): FlightRecorderGlobalRequestSummary => ({
  samples: 1, sessions: { main: 1, sub: 0 },
  usage: usage({
    input: 200, cacheRead: 40, cacheMiss: 160,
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
    workspaces: [{ workspaceID: "", ...group() }], daily: [{ day: "2026-12-06", ...group() }],
    coverage: {
      steps: { from: NOW - 1000, to: NOW, scanned: 4, truncated: false },
      requests: { from: NOW - 900, to: NOW, scanned: 3, truncated: false },
    },
    truncated: false, breakdownsTruncated: false,
    limits: { scan: 5000, pageScan: 1000, groups: 50, trendDays: 60 }, retention: { requestsPerSession: 128 },
  }
}

function row(): FlightRecorderGlobalRow {
  return {
    id: "row-1", sessionID: "ses_main", messageID: "msg-1", time: NOW - 1000,
    providerID: "test-provider", modelID: "test-model", outcome: "completed", input: 100,
    output: 10, cacheRead: 50, cacheWrite: 0, cacheMiss: 50,
    durationMs: 1200, firstEventMs: 300, sub: false,
  }
}

function stalledRows() {
  const section = { change: "unchanged", count: 1, bytes: 20 } as const
  return Array.from({ length: 14 }, (_, i): FlightRecorderGlobalRow => {
    const change = i === 0 ? "baseline" : i === 4 ? "append" : "rewrite"
    const previousCount = 100 + i * 2
    const input = 140085 + Math.round((39026 * i) / 13)
    return {
      ...row(), id: `req-${i}`, messageID: `msg-${i}`, time: NOW + i,
      input, cacheRead: 132041, cacheMiss: input - 132041,
      prefix: { system: "unchanged", tools: "unchanged", history: change, compressed: false },
      diagnostics: {
        version: 1, runtime: "native", attempt: "initial",
        assembly: {
          resolveMs: 1, prepareMs: 2, beforePluginBytes: 20, afterPluginBytes: 20,
          dynamicTailBytes: i === 13 || i === 1 ? 0 : 78,
        },
        capture: {
          status: "captured", previousRequestID: i ? `req-${i - 1}` : undefined,
          system: section, tools: section, parameters: "unchanged", wire: "changed",
          serialized: "changed", affinity: "unchanged",
          history: {
            change, count: previousCount + 2, bytes: input * 3,
            firstDifference: !i ? undefined : i === 7 ? 21 : i === 4 ? previousCount : previousCount - 1,
          },
        },
      },
    }
  }).reverse()
}

type Calls = {
  summary: Array<Record<string, unknown>>
  rows: Array<Record<string, unknown>>
  workspaces: Array<Record<string, unknown>>
  get: Array<Record<string, unknown>>
}

function fakeClient(input: { get?: () => Promise<unknown>; rowID?: string; rows?: FlightRecorderGlobalRow[] } = {}) {
  const signals: AbortSignal[] = []
  const calls: Calls = { summary: [], rows: [], workspaces: [], get: [] }
  const client = {
    session: {
      flightRecorderSummary: async (parameters: Record<string, unknown>, options: { signal?: AbortSignal }) => {
        if (options.signal) signals.push(options.signal)
        calls.summary.push({ ...parameters })
        return { data: summary() }
      },
      flightRecorderRows: async (parameters: Record<string, unknown>, options: { signal?: AbortSignal }) => {
        if (options.signal) signals.push(options.signal)
        calls.rows.push({ ...parameters })
        const items = input.rows ?? [{ ...row(), id: input.rowID ?? "row-1" }]
        return { data: { items, scanned: items.length, truncated: false } }
      },
      get: async (parameters: Record<string, unknown>, options: { signal?: AbortSignal }) => {
        if (options.signal) signals.push(options.signal)
        calls.get.push({ ...parameters })
        return input.get ? input.get() : { data: { directory: REAL_DIRECTORY } }
      },
    },
    experimental: {
      workspace: {
        list: async (parameters: Record<string, unknown>, options: { signal?: AbortSignal }) => {
          if (options.signal) signals.push(options.signal)
          calls.workspaces.push({ ...parameters })
          return { data: [] }
        },
      },
    },
  }
  return { client: client as unknown as OpencodeClient, calls, signals }
}

function mount(client: OpencodeClient, directory = DIRECTORY) {
  const [scope, setScope] = createSignal({ client, directory })
  const opened: Array<[string, string]> = []
  cleanups.push(
    render(
      () => (
        <FlightRecorderPane
          client={scope().client}
          directory={scope().directory}
          onOpenSession={(directory, sessionID) => opened.push([directory, sessionID])}
        />
      ),
      document.body,
    ),
  )
  return { opened, setScope }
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

test("shows a single stall only on actual requests and opens the latest example of each change", async () => {
  const fake = fakeClient({ rows: stalledRows() })
  mount(fake.client)
  const stall = () => document.querySelector('[data-testid="flight-cache-stall"]')
  await waitFor(() => !!document.querySelector('[data-row-id="req-13"]'))
  expect(stall()).toBeNull()
  click('[data-testid="flight-recorder-global-source-requests"]')
  await waitFor(() => !!stall())
  expect(document.querySelectorAll('[data-testid="flight-cache-stall"]')).toHaveLength(1)
  for (const n of ["14", "132041", "140085", "179111"]) expect(stall()?.textContent?.replaceAll(",", "")).toContain(n)
  expect(stall()?.querySelector('[data-stall-example="notice"]')?.textContent).toContain("78 B")
  for (const [kind, id] of Object.entries({ notice: 13, earlier: 7, append: 4, last: 2 })) {
    click(`[data-stall-example="${kind}"]`)
    await waitFor(() => !!document.querySelector(`[data-detail-id="req-${id}"]`))
  }
  expect(fake.calls.rows).toHaveLength(2)
})

test("counts loaded, strictly linked runs and compares against the previous tail, not this one", () => {
  const rows = stalledRows()
  const run = cacheStalls([rows[0], { ...row(), sessionID: "other" }, ...rows.slice(1)]).get("req-13")!
  expect(run.count).toBe(14)
  expect(run.examples.get("notice")).toMatchObject({ times: 10, bytes: 78, index: 125 })
  expect(run.examples.get("earlier")).toMatchObject({ times: 1, index: 21 })
  expect(run.examples.get("last")?.times).toBe(1)
  expect(run.examples.get("append")?.times).toBe(1)
  expect(cacheStalls(rows.slice(0, 3)).get("req-13")?.count).toBe(3)
  expect(cacheStalls(rows.slice(0, 2)).size).toBe(0)
  expect(cacheStalls([rows[0], rows[1], rows[3], rows[4]]).size).toBe(0)
  expect(cacheStalls([rows[0], rows[1], row(), rows[2]]).size).toBe(0)
})

test("invalid usage, incomplete evidence, retries, compaction and identity changes break a run", () => {
  const [end, mid, start] = stalledRows()
  const d = mid.diagnostics!
  const c = d.capture!
  if (c.status !== "captured") throw Error("missing fixture capture")
  const changes: Partial<FlightRecorderGlobalRow>[] = [
    { outcome: "estimated" }, { outcome: "failed" }, { outcome: "unknown" }, { summary: true },
    { input: 0 }, { input: undefined }, { input: start.input }, { cacheRead: undefined }, { cacheRead: 123 },
    { sessionID: "other" }, { modelID: "other" }, { providerID: "other" }, { time: end.time },
    { prefix: undefined }, { diagnostics: undefined }, { diagnostics: { ...d, runtime: "ai-sdk" } },
    { diagnostics: { ...d, attempt: "session-retry" } }, { diagnostics: { ...d, attempt: "transport-retry" } },
    { diagnostics: { ...d, capture: { status: "unsupported", reason: "message-limit" } } },
    { diagnostics: { ...d, capture: { ...c, compacted: true } } },
    { diagnostics: { ...d, capture: { ...c, previousRequestID: undefined } } },
    { diagnostics: { ...d, capture: { ...c, history: { ...c.history, firstDifference: undefined } } } },
  ]
  for (const patch of changes) expect(cacheStalls([end, { ...mid, ...patch }, start]).size).toBe(0)
  for (const read of [0, -1, NaN, Infinity, 200000]) {
    expect(cacheStalls([end, mid, start].map((r) => ({ ...r, cacheRead: read }))).size).toBe(0)
  }
})

test("uses the current directory on mount and after changing filters, without polling", async () => {
  const fake = fakeClient()
  await mounted(fake)
  expect(fake.calls.summary[0]).toEqual({ directory: DIRECTORY })
  expect(fake.calls.rows[0]).toEqual({ directory: DIRECTORY, source: "steps", limit: FLIGHT_RECORDER_GLOBAL_PAGE_SIZE })
  expect(fake.calls.workspaces[0]).toEqual({ directory: DIRECTORY })
  await Bun.sleep(30)
  expect(fake.calls.summary.length).toBe(1)
  expect(fake.calls.rows.length).toBe(1)
  expect(fake.calls.workspaces.length).toBe(1)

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

test("row opening rejects failed and directory-less lookups, then retries in the resolved directory", async () => {
  let attempt = 0
  const fake = fakeClient({
    get: async () => {
      attempt++
      if (attempt === 1) throw new Error("session lookup failed")
      if (attempt === 2) return { data: {} }
      return { data: { directory: REAL_DIRECTORY } }
    },
  })
  const view = await mounted(fake)

  await openRowDetail()
  const target = '[data-testid="flight-recorder-global-open-session"]'
  const error = () => document.querySelector('[role="alert"]')?.textContent
  click(target)
  await waitFor(() => error()?.includes("session lookup failed") === true)
  expect(view.opened).toEqual([])

  click(target)
  await waitFor(() => attempt === 2 && !!error() && !error()?.includes("session lookup failed"))
  expect(view.opened).toEqual([])

  click(target)
  await waitFor(() => view.opened.length === 1)
  expect(error()).toBeUndefined()
  expect(fake.calls.get).toEqual(Array.from({ length: 3 }, () => ({ directory: DIRECTORY, sessionID: "ses_main" })))
  expect(view.opened[0]).toEqual([REAL_DIRECTORY, "ses_main"])
})

test("an unresolved project waits for a directory without querying the default server project", async () => {
  const fake = fakeClient()
  const view = mount(fake.client, "")
  expect(document.querySelector('[data-slot="flight-recorder-empty"]')?.textContent?.trim()).toBeTruthy()
  expect(fake.calls).toEqual({ summary: [], rows: [], workspaces: [], get: [] })
  view.setScope({ client: fake.client, directory: DIRECTORY })
  await waitFor(() => !!document.querySelector('[data-row-id="row-1"]'))
  view.setScope({ client: fake.client, directory: "  " })
  expect(document.querySelector("[data-row-id]")).toBeNull()
  expect(fake.calls.summary).toEqual([{ directory: DIRECTORY }])
  expect(fake.signals).toHaveLength(3)
  expect(fake.signals.every((signal) => signal.aborted)).toBe(true)
})

test("same scope keeps filters, a directory change resets and reloads all three queries", async () => {
  const fake = fakeClient()
  const view = await mounted(fake)
  click('[data-testid="flight-recorder-global-range-7d"]')
  await waitFor(() => fake.calls.rows.length === 2)
  view.setScope({ client: fake.client, directory: DIRECTORY })
  expect(fake.calls.rows).toHaveLength(2)
  expect(fake.signals.every((signal) => !signal.aborted)).toBe(true)
  view.setScope({ client: fake.client, directory: REAL_DIRECTORY })
  await waitFor(() => fake.calls.workspaces.length === 2)
  expect(fake.calls.summary.at(-1)).toEqual({ directory: REAL_DIRECTORY })
  expect(fake.calls.rows.at(-1)).toEqual({
    directory: REAL_DIRECTORY, source: "steps", limit: FLIGHT_RECORDER_GLOBAL_PAGE_SIZE,
  })
  expect(fake.calls.workspaces.at(-1)).toEqual({ directory: REAL_DIRECTORY })
  expect(fake.signals.slice(0, 5).every((signal) => signal.aborted)).toBe(true)
  expect(fake.signals.slice(5).every((signal) => !signal.aborted)).toBe(true)
})

test("replacing a client in the same directory discards the old detail and its late jump", async () => {
  const lookup = Promise.withResolvers<unknown>()
  const first = fakeClient({ get: () => lookup.promise })
  const next = fakeClient({ rowID: "row-2" })
  const view = await mounted(first)
  await openRowDetail()
  click('[data-testid="flight-recorder-global-open-session"]')
  expect(first.calls.get).toHaveLength(1)
  view.setScope({ client: next.client, directory: DIRECTORY })
  lookup.resolve({ data: { directory: REAL_DIRECTORY } })
  await waitFor(() => !!document.querySelector('[data-row-id="row-2"]'))
  expect(document.querySelector('[data-row-id="row-1"]')).toBeNull()
  expect(first.signals).toHaveLength(4)
  expect(first.signals.every((signal) => signal.aborted)).toBe(true)
  expect(view.opened).toEqual([])
})

test("switching projects in runtime view cancels the old history and defers the new one", async () => {
  const fake = fakeClient()
  const view = await mounted(fake)
  click('[data-action="flight-runtime"]')
  view.setScope({ client: fake.client, directory: REAL_DIRECTORY })
  expect(fake.signals.every((signal) => signal.aborted)).toBe(true)
  expect(document.querySelector("[data-row-id]")).toBeNull()
  expect(fake.calls.summary).toEqual([{ directory: DIRECTORY }])
  click('[data-action="flight-history"]')
  await waitFor(() => fake.calls.summary.length === 2)
  expect(fake.calls.summary.at(-1)).toEqual({ directory: REAL_DIRECTORY })
})
