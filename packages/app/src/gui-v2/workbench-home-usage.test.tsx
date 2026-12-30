import { afterEach, beforeEach, expect, test } from "bun:test"
import type { OpencodeClient, SessionUsageResponse } from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { USD_TO_CNY } from "@redcode-ai/core/currency"
import { sumCostCNY, todayCostCNY, type CurrencyDirectory } from "./workbench-home-data"
import { WorkbenchUsage } from "./workbench-home-usage"

const directory = "D:/workbench-usage"
const cleanups: Array<() => void> = []

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem("RedCode.gui-v2.home-usage-collapsed", "0")
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

function usageData(overrides: Partial<SessionUsageResponse> = {}): SessionUsageResponse {
  return {
    range: "all",
    sessions: 1,
    messages: 2,
    tokens: { input: 1, output: 2, reasoning: 0, cacheRead: 3, cacheWrite: 0 },
    cost: 0,
    activeDays: 1,
    currentStreak: 1,
    longestStreak: 1,
    peakHour: 9,
    daily: [{ day: "2026-12-05", messages: 2, output: 2, cost: 0 }],
    models: [],
    dailyByModel: [],
    ...overrides,
  } as SessionUsageResponse
}

function createUsageClient(input: {
  usage: SessionUsageResponse | Promise<{ data: SessionUsageResponse }>
  providers?: unknown[]
  providerError?: unknown
}) {
  const calls = { usage: [] as { directory?: string; range?: string }[], providers: 0 }
  const client = {
    session: {
      usage: async (params: { directory?: string; range?: string }) => {
        calls.usage.push(params)
        return input.usage instanceof Promise ? input.usage : { data: input.usage }
      },
    },
    provider: {
      list: async () => {
        calls.providers++
        if (input.providerError) throw input.providerError
        return { data: { all: input.providers ?? [] } }
      },
    },
  } as unknown as OpencodeClient
  return { client, calls }
}

async function waitFor(check: () => boolean, label = "usage state") {
  const limit = Date.now() + 3000
  while (!check()) {
    if (Date.now() >= limit) throw Error(`Expected ${label} did not arrive`)
    await Bun.sleep(5)
  }
}

const mount = (client: OpencodeClient) =>
  cleanups.push(render(() => <WorkbenchUsage client={client} directory={directory} locale="en" />, document.body))

test("respects an expanded panel and never invents a ¥0 while usage is pending", async () => {
  const pending = Promise.withResolvers<{ data: SessionUsageResponse }>()
  const { client } = createUsageClient({ usage: pending.promise })
  mount(client)

  await waitFor(() => !!document.querySelector(".workbench-home-usage-skeleton"))
  expect(document.querySelector('[data-usage-tab="overview"]')).not.toBeNull()
  expect(document.querySelector('[data-action="home-usage-expand"]')).toBeNull()
  expect(document.querySelector(".workbench-home-usage-panel")!.textContent).not.toContain("0.00")
})

test("the default compact panel shows — instead of a fabricated ¥0 before loading", async () => {
  localStorage.removeItem("RedCode.gui-v2.home-usage-collapsed")
  const pending = Promise.withResolvers<{ data: SessionUsageResponse }>()
  const { client } = createUsageClient({ usage: pending.promise })
  mount(client)

  await waitFor(() => !!document.querySelector(".workbench-home-usage-compact"))
  const compact = document.querySelector(".workbench-home-usage-compact")!
  expect(compact.textContent).toContain("—")
  expect(compact.textContent).not.toContain("0.00")
})

test("does not guess CNY when the currency directory fails", async () => {
  const usage = usageData({
    tokens: { input: 10, output: 20, reasoning: 0, cacheRead: 30, cacheWrite: 0 },
    models: [{ providerID: "prov", modelID: "m", messages: 1, input: 10, output: 20, cost: 3 }],
  })
  const { client } = createUsageClient({ usage, providerError: new Error("provider list failed") })
  mount(client)

  await waitFor(() => document.querySelectorAll(".workbench-home-tile").length === 8)
  await waitFor(() => !!document.querySelector(".workbench-home-usage-cost strong")?.textContent?.includes("—"))
  expect(document.querySelector(".workbench-home-usage-cost strong")!.textContent).not.toContain("3.00")
})

test("converts a CNY-priced model through the provider directory", async () => {
  const usage = usageData({
    models: [{ providerID: "prov", modelID: "m", messages: 1, input: 10, output: 20, cost: 3 }],
    cost: 3,
  })
  const { client } = createUsageClient({
    usage,
    providers: [{ id: "prov", models: { m: { cost: { currency: "CNY" } } } }],
  })
  mount(client)

  await waitFor(() => document.querySelectorAll(".workbench-home-tile").length === 8)
  await waitFor(() => !!document.querySelector(".workbench-home-usage-cost strong")?.textContent?.includes("3.00"))
})

test("missing aggregate structures render as empty reading instead of crashing", async () => {
  // 旧服务/半截响应：只有 sessions/messages，tokens/daily/models 全缺。
  const usage = { range: "all", sessions: 1, messages: 2 } as unknown as SessionUsageResponse
  const { client } = createUsageClient({ usage, providers: [] })
  mount(client)

  await waitFor(() => document.querySelectorAll(".workbench-home-tile").length === 8)
  const text = document.querySelector(".workbench-home-usage-panel")!.textContent!
  expect(text).not.toContain("NaN")
  expect(text).not.toContain("undefined")
})

test("range buttons request the same all / 30d / 7d buckets as V1", async () => {
  const { client, calls } = createUsageClient({ usage: usageData(), providers: [] })
  mount(client)
  await waitFor(() => calls.usage.length === 1)
  expect(calls.usage[0]).toMatchObject({ directory, range: "all" })

  document.querySelector<HTMLButtonElement>('[data-usage-range="30d"]')!.click()
  await waitFor(() => calls.usage.some((call) => call.range === "30d"), "30d request")

  document.querySelector<HTMLButtonElement>('[data-usage-range="7d"]')!.click()
  await waitFor(() => calls.usage.some((call) => call.range === "7d"), "7d request")
})

test("presentation follows server and project while response data is read again", async () => {
  const { client, calls } = createUsageClient({ usage: usageData() })
  const [server, setServer] = createSignal("first")
  const [project, setProject] = createSignal("A")
  cleanups.push(render(() => <WorkbenchUsage serverKey={server()} projectID={project()} client={client}
    directory={directory} locale="en" />, document.body))
  const models = () => document.querySelector<HTMLButtonElement>('[data-usage-tab="models"]')!
  models().click()
  document.querySelector<HTMLButtonElement>('[data-usage-range="7d"]')!.click()
  setProject("B")
  expect(models().getAttribute("aria-selected")).toBe("false")
  setProject("A")
  expect(models().getAttribute("aria-selected")).toBe("true")
  setServer("second")
  expect(models().getAttribute("aria-selected")).toBe("false")
  expect(calls.usage.at(-1)?.range).toBe("all")
  setServer("first")
  expect(calls.usage.at(-1)?.range).toBe("7d")
})

test("today uses server dates and model currency, including billed zero-output requests", () => {
  const currencies: CurrencyDirectory = new Map([["prov", {
    yuan: { cost: { currency: "CNY" } },
    dollar: { cost: { currency: "USD" } },
  }]])
  const usage = usageData({
    today: "2026-12-06",
    daily: [{ day: "2026-12-06", messages: 2, output: 30, cost: 4 }],
    dailyByModel: [
      { day: "2026-12-06", providerID: "prov", modelID: "yuan", output: 30, cost: 3 },
      { day: "2026-12-06", providerID: "prov", modelID: "dollar", output: 0, cost: 1 },
      { day: "2026-12-05", providerID: "prov", modelID: "dollar", output: 10, cost: 9 },
    ],
  })
  expect(todayCostCNY(usage, currencies)).toBe(3 + USD_TO_CNY)
  expect(todayCostCNY(usage, new Map())).toBeUndefined()
  expect(todayCostCNY({ ...usage, today: undefined }, currencies)).toBeUndefined()
  expect(todayCostCNY({ ...usage, dailyByModel: usage.dailyByModel.slice(0, 1) }, currencies)).toBeUndefined()
})

test("historical CNY and USD on one model keep their original prices without loading providers", async () => {
  const model = { providerID: "prov", modelID: "m", output: 0 }
  const today = "2026-12-06"
  const usage = usageData({
    today,
    cost: 4,
    models: [{ ...model, messages: 2, input: 10, cost: 4, costBuckets: { cny: 3, usd: 1 } }],
    daily: [{ day: today, messages: 1, output: 0, cost: 1 }],
    dailyByModel: [{ ...model, day: today, cost: 1, costBuckets: { cny: 0, usd: 1 } }],
  })
  const { client, calls } = createUsageClient({ usage, providerError: new Error("model removed") })
  mount(client)
  await waitFor(() => !!document.querySelector('[data-slot="home-primary-cost"]')?.textContent?.includes("6.72"))
  expect(document.querySelector(".workbench-home-usage-cost strong")?.textContent).toContain("9.72")
  expect(calls.providers).toBe(0)
})

test("only legacy amounts follow the directory, and missing or inconsistent totals stay unavailable", () => {
  const currencies: CurrencyDirectory = new Map([["prov", { m: { cost: { currency: "CNY" } } }]])
  const usage = usageData({
    cost: 5,
    models: [
      {
        providerID: "prov",
        modelID: "m",
        messages: 3,
        input: 10,
        output: 1,
        cost: 5,
        costBuckets: { cny: 3, usd: 1 },
      },
    ],
  })
  expect(sumCostCNY(usage, currencies)).toBeCloseTo(4 + USD_TO_CNY)
  expect(sumCostCNY(usage, new Map())).toBeUndefined()
  expect(sumCostCNY({ ...usage, cost: 6 }, currencies)).toBeUndefined()
})
