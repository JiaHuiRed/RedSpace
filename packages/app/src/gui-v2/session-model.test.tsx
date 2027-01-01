import { afterEach, expect, test } from "bun:test"
import type { Event as SessionEvent, OpencodeClient, ProviderQuota } from "@redcode-ai/sdk/v2/client"
import { createRoot } from "solid-js"
import { createSessionQuota } from "./session-quota"
import { render } from "solid-js/web"
import type { SessionFeed } from "./session-feed"
import { SessionModelPicker, type ModelSelection } from "./session-model"

const directory = "D:/gui-v2-session-model-test"
const visibilityKey = "RedCode.global.dat:model"
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.removeItem(visibilityKey)
})

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function quotaSnapshot(providerID: string, usedPercent: number): ProviderQuota {
  return {
    providerID,
    capturedAt: 1,
    planType: "pro",
    primary: { usedPercent, windowMinutes: 300, resetAfterSeconds: 0, resetAt: 0 },
  }
}

function fakeFeed() {
  const listeners = new Set<(event: SessionEvent) => void>()
  const connected = new Set<() => void>()
  const feed = {
    subscribe(listener: (event: SessionEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    subscribeConnected(listener: () => void) {
      connected.add(listener)
      return () => connected.delete(listener)
    },
  } as unknown as SessionFeed
  return {
    feed,
    push(event: SessionEvent) {
      for (const listener of listeners) listener(event)
    },
    reconnect() {
      for (const listener of connected) listener()
    },
  }
}

function mountPicker(
  client: OpencodeClient,
  onSelect: (model: ModelSelection | undefined, variant?: string) => void,
  extra: { feed?: SessionFeed; initialModel?: ModelSelection } = {},
) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(
    () => (
      <SessionModelPicker
        client={client}
        directory={directory}
        initialModel={extra.initialModel ?? { providerID: "p", modelID: "a" }}
        initialVariant="high"
        onSelect={onSelect}
        feed={extra.feed}
      />
    ),
    root,
  )
  cleanups.push(dispose)
  return { root, dispose }
}

function openPicker(root: HTMLElement) {
  const details = root.querySelector("details") as HTMLDetailsElement
  details.open = true
  details.dispatchEvent(new Event("toggle"))
  return details
}

async function compactionPicker(available: number, override?: number) {
  const writes: unknown[] = []
  const model = {
    id: "a", name: "A",
    autoCompaction: { enabled: true, available, override, limit: Math.min(override ?? 400_000, available) },
  }
  const client = {
    config: { providers: async () => ({ data: { providers: [{ id: "p", name: "P", models: { a: model } }] } }) },
    provider: { quota: async () => ({ data: [] }) },
    global: { config: { update: async (input: unknown) => { writes.push(input) } } },
  } as unknown as OpencodeClient
  const { root } = mountPicker(client, () => {})
  openPicker(root)
  const toggle = () => root.querySelector<HTMLButtonElement>('[data-action="model-compaction"]')!
  await waitFor(() => !!toggle(), "auto-compaction setting")
  toggle().click()
  const range = root.querySelector<HTMLInputElement>('.model-compaction-custom input[type="range"]')!
  const field = root.querySelector<HTMLInputElement>('.model-compaction-custom input[inputmode="numeric"]')!
  const apply = root.querySelector<HTMLButtonElement>(".model-compaction-custom button")!
  function input(el: HTMLInputElement, value: string) {
    el.value = value
    el.dispatchEvent(new Event("input", { bubbles: true }))
  }
  return { root, toggle, range, field, apply, input, writes }
}

test("auto-compaction edits whole K in either control and writes tokens only on confirmation", async () => {
  const { range, field, input, apply, writes } = await compactionPicker(902_650, 400_000)
  expect([range.min, range.max, range.step, range.value, field.value]).toEqual(["128", "902", "1", "400", "400"])
  input(range, "349")
  expect(field.value).toBe("349")
  input(field, "350")
  expect(range.value).toBe("350")
  expect(writes).toBeEmpty()
  apply.click()
  expect(writes).toEqual([{ config: { compaction: { model_thresholds: { "p/a": 350_000 } } } }])
})

test("auto-compaction rejects out-of-range input and never reinterprets raw token counts", async () => {
  const { field, input, apply, range, writes } = await compactionPicker(1_500_000)
  expect(range.max).toBe("1024")
  for (const draft of ["", "0", "127", "1025", "350000"]) {
    input(field, draft)
    expect(apply.disabled).toBe(true)
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  }
  input(field, "")
  for (const draft of ["350K", "3e2", "3.5", "-350"]) {
    input(field, draft)
    expect(field.value).toBe("")
  }
  input(field, "300")
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true }))
  expect(writes).toBeEmpty()
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  expect(writes).toEqual([{ config: { compaction: { model_thresholds: { "p/a": 300_000 } } } }])
})

test("small windows keep a usable slider and resetting a fractional K override never rounds it into storage", async () => {
  const { root, toggle, range, field, input, writes } = await compactionPicker(84_800, 65_500)
  expect(toggle().textContent).toContain("65.5K")
  expect([range.min, range.max]).toEqual(["32", "84"])
  input(field, "72")
  expect(range.value).toBe("72")
  field.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(toggle().getAttribute("aria-expanded")).toBe("false")
  expect(writes).toBeEmpty()
  toggle().click()
  root.querySelector<HTMLButtonElement>('[data-threshold="0"]')!.click()
  expect(writes).toEqual([{ config: { compaction: { model_thresholds: { "p/a": 0 } } } }])
})

test("settings catalog changes and model preferences reappear on the same picker without remounting", async () => {
  localStorage.setItem(visibilityKey, JSON.stringify({ user: [{ providerID: "p", modelID: "b", visibility: "hide" }] }))
  type FixtureModel = { id: string; name: string; variants?: Record<string, object> }
  type FixtureProvider = { id: string; name: string; models: Record<string, FixtureModel> }
  const models: Record<string, FixtureModel> = {
    a: { id: "a", name: "A", variants: { low: {}, high: {} } },
    b: { id: "b", name: "B" },
    c: { id: "c", name: "C" },
  }
  let providers: FixtureProvider[] = [{ id: "p", name: "P", models: { a: models.a, b: models.b } }]
  let loads = 0
  const client = {
    config: {
      providers: async () => {
        loads += 1
        return { data: { providers } }
      },
    },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const picked: Array<ModelSelection | undefined> = []
  const view = mountPicker(client, (model) => picked.push(model))
  const details = openPicker(view.root)
  await waitFor(() => !!view.root.querySelector('[data-model-id="a"]'), "initial model row")
  // 明确隐藏的模型不进选择器，目录请求只发生一次。
  expect(view.root.querySelector('[data-model-id="b"]')).toBeNull()
  expect(loads).toBe(1)
  expect(picked).toBeEmpty()

  // 设置页新增供应商 q、放开 b 后发同窗口事件；弹层保持打开，就地换目录。
  providers = [
    { id: "p", name: "P", models: { a: models.a, b: models.b } },
    { id: "q", name: "Q", models: { c: models.c } },
  ]
  localStorage.setItem(visibilityKey, JSON.stringify({ user: [{ providerID: "p", modelID: "b", visibility: "show" }] }))
  window.dispatchEvent(new Event("gui-v2:catalog-changed"))
  await waitFor(() => !!view.root.querySelector('[data-model-id="b"]'), "updated preference")
  expect(view.root.querySelector("details")).toBe(details)
  expect(details.open).toBe(true)

  ;(view.root.querySelector(".mep-provider-row") as HTMLButtonElement).click()
  await waitFor(() => !!view.root.querySelector('.mep-fly-row[data-provider-id="q"]'), "new provider row")
  expect(picked).toBeEmpty()

  // 再次打开（关闭后）从缓存失效后的新目录加载，不靠重挂编辑器。
  details.open = false
  details.dispatchEvent(new Event("toggle"))
  openPicker(view.root)
  await waitFor(() => !!view.root.querySelector('[data-model-id="a"]'), "reopened catalog")
  expect(loads).toBeGreaterThanOrEqual(2)
  expect(picked).toBeEmpty()
})

test("a catalog switch retires old options immediately and preserves the chosen message model", async () => {
  const catalog = (id: string) => ({ data: { providers: [
    { id: "p", name: "P", models: { [id]: { id, name: id } } },
  ] } })
  const next = Promise.withResolvers<ReturnType<typeof catalog>>()
  let reads = 0
  const client = {
    config: { providers: () => ++reads === 1 ? Promise.resolve(catalog("a")) : next.promise },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const picked: Array<ModelSelection | undefined> = []
  const view = mountPicker(client, (model) => picked.push(model))
  openPicker(view.root)
  const option = (id: string) => view.root.querySelector('[data-model-id="' + id + '"]')
  await waitFor(() => !!option("a"), "first account")
  window.dispatchEvent(new Event("gui-v2:catalog-changed"))
  expect(option("a")).toBeNull()
  next.resolve(catalog("b"))
  await waitFor(() => !!option("b"), "second account")
  expect(picked).toBeEmpty()
  expect(view.root.querySelector("[data-action=choose-model]")?.getAttribute("aria-label")).toContain("a · high")
})

test("composer button shows the catalog display name for the selected model", async () => {
  const client = {
    config: {
      providers: async () => ({
        data: {
          providers: [
            { id: "p", name: "P", models: { "hy4-flash": { id: "hy4-flash", name: "Hy4.1 flash" } } },
          ],
        },
      }),
    },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const view = mountPicker(client, () => {}, { initialModel: { providerID: "p", modelID: "hy4-flash" } })
  await waitFor(() => view.root.querySelector(".gui-v2-model-name")?.textContent === "Hy4.1 flash", "display name")
  expect(view.root.querySelector(".gui-v2-model-name")?.textContent).toBe("Hy4.1 flash")
  expect(view.root.querySelector("[data-action=choose-model]")?.getAttribute("aria-label")).toContain("Hy4.1 flash · high")
})

test("a catalog change aborts the old quota read and its late response cannot replace a new login", async () => {
  const requests: Array<ReturnType<typeof Promise.withResolvers<{ data: ProviderQuota[] }>>> = []
  const signals: AbortSignal[] = []
  const client = { provider: { quota: (_: unknown, options: { signal: AbortSignal }) => {
    const read = Promise.withResolvers<{ data: ProviderQuota[] }>()
    requests.push(read)
    signals.push(options.signal)
    return read.promise
  } } } as unknown as OpencodeClient
  const quota = createRoot((dispose) => {
    cleanups.push(dispose)
    return createSessionQuota(client, directory)
  })
  window.dispatchEvent(new Event("gui-v2:catalog-changed"))
  expect(requests).toHaveLength(0)
  const first = quota.load(0)
  window.dispatchEvent(new Event("gui-v2:catalog-changed"))
  expect(signals[0]?.aborted).toBe(true)
  expect(requests).toHaveLength(2)
  requests[1]!.resolve({ data: [{ ...quotaSnapshot("openai", 22), accountID: "B" }] })
  await requests[1]!.promise
  requests[0]!.resolve({ data: [{ ...quotaSnapshot("openai", 90), accountID: "A" }] })
  await first
  expect(quota.forProvider("openai").map((q) => q.accountID)).toEqual(["B"])
})

test("hover reads real quota once, never submits, and the mounted feed keeps it current", async () => {
  let quotaCalls = 0
  const client = {
    config: {
      providers: async () => ({
        data: {
          providers: [
            {
              id: "p",
              name: "P",
              models: { a: { id: "a", name: "A", variants: { low: {}, high: {} } } },
            },
          ],
        },
      }),
    },
    provider: {
      quota: async () => {
        quotaCalls += 1
        return { data: [quotaSnapshot("opencode-go", 66), quotaSnapshot("p", 12)] }
      },
    },
  } as unknown as OpencodeClient
  const feed = fakeFeed()
  const picked: Array<ModelSelection | undefined> = []
  const view = mountPicker(client, (model) => picked.push(model), { feed: feed.feed })
  const summary = view.root.querySelector('[data-action="choose-model"]') as HTMLElement
  summary.dispatchEvent(new MouseEvent("mouseenter"))
  await waitFor(
    () => view.root.querySelector('[data-slot="model-quota"]')?.textContent?.includes("12%") === true,
    "hover quota",
  )
  expect(view.root.querySelector(".gui-v2-model-quota-title")?.textContent).toStartWith("P · ")
  expect(view.root.querySelector('[data-slot="model-quota"]')?.textContent).not.toContain("66%")
  expect(quotaCalls).toBe(1)
  expect(picked).toBeEmpty()

  // 悬停不重复打请求；额度只在 TTL 到期或真实事件里更新。
  summary.dispatchEvent(new MouseEvent("mouseenter"))
  await new Promise((resolve) => setTimeout(resolve, 30))
  expect(quotaCalls).toBe(1)

  // 键盘聚焦走同一个额度面板（不依赖鼠标）。
  summary.dispatchEvent(new MouseEvent("mouseleave"))
  await waitFor(() => !view.root.querySelector(".gui-v2-model-quota-hint"), "hover hint hidden")
  summary.dispatchEvent(new FocusEvent("focus"))
  await waitFor(() => !!view.root.querySelector('.gui-v2-model-quota-hint [data-slot="model-quota"]'), "focus quota")

  const labels = () => [...view.root.querySelectorAll(".gui-v2-model-quota-row span")].map((el) => el.textContent)
  const update = (properties: ProviderQuota) => feed.push({ id: "quota", type: "provider.quota.updated", properties })
  const plus = { ...quotaSnapshot("p", 40), planType: "plus" }
  const week = { ...plus.primary!, usedPercent: 2.35, windowMinutes: 10080 }
  const pro = { ...quotaSnapshot("p", 2), primary: week }
  update(pro)
  expect(labels()).toEqual(["7d quota"])
  expect(view.root.querySelector(".gui-v2-model-quota-row b")?.textContent).toBe("Used 2.4% · 97.6% left")
  update({ ...plus, secondary: week })
  expect(labels()).toEqual(["5h quota", "7d quota"])
  update(pro)
  expect(labels()).toEqual(["7d quota"])
  expect(quotaCalls).toBe(1)
  expect(picked).toBeEmpty()
})

test("picker disposal aborts a pending quota read started by reconnect", () => {
  const pending = Promise.withResolvers<{ data: [] }>()
  const signals: AbortSignal[] = []
  const client = {
    provider: {
      quota: (_params: unknown, options?: { signal: AbortSignal }) => {
        if (options?.signal) signals.push(options.signal)
        return pending.promise
      },
    },
  } as unknown as OpencodeClient
  const feed = fakeFeed()
  const view = mountPicker(client, () => {}, feed)
  try {
    feed.reconnect()
    expect(signals[0]?.aborted).toBe(false)
  } finally {
    view.dispose()
    pending.resolve({ data: [] })
  }
  expect(signals[0].aborted).toBe(true)
})

test("an older quota read cannot erase the first live response for the current provider", async () => {
  const pending = Promise.withResolvers<{ data: ProviderQuota[] }>()
  const client = { provider: { quota: () => pending.promise } } as unknown as OpencodeClient
  const feed = fakeFeed()
  const view = mountPicker(client, () => {}, { feed: feed.feed })
  const summary = view.root.querySelector('[data-action="choose-model"]')!
  summary.dispatchEvent(new MouseEvent("mouseenter"))
  const hint = () => view.root.querySelector('[data-slot="model-quota"]')?.textContent
  const send = (capturedAt: number, used: number) => feed.push({
    id: "quota", type: "provider.quota.updated", properties: { ...quotaSnapshot("p", used), capturedAt },
  })
  send(3, 23)
  send(2, 17)
  pending.resolve({ data: [quotaSnapshot("opencode-go", 66)] })
  await pending.promise
  expect(hint()).toContain("23%")
  expect(hint()).not.toContain("66%")
})

test("manage and connect entries use the same-window settings event and close the picker", async () => {
  const client = {
    config: {
      providers: async () => ({
        data: { providers: [{ id: "p", name: "P", models: { a: { id: "a", name: "A" } } }] },
      }),
    },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const picked: Array<ModelSelection | undefined> = []
  const view = mountPicker(client, (model) => picked.push(model))
  const events: Array<unknown> = []
  const listen = (event: Event) => events.push((event as CustomEvent).detail)
  window.addEventListener("gui-v2:settings", listen)
  try {
    openPicker(view.root)
    await waitFor(() => !!view.root.querySelector(".mep-provider-row"), "provider row")
    ;(view.root.querySelector(".mep-provider-row") as HTMLButtonElement).click()
    await waitFor(() => !!view.root.querySelector('[data-action="manage-models"]'), "manage entry")
    ;(view.root.querySelector('[data-action="manage-models"]') as HTMLButtonElement).click()
    expect(events).toEqual([{ section: "models" }])
    expect((view.root.querySelector("details") as HTMLDetailsElement).open).toBe(false)

    openPicker(view.root)
    await waitFor(() => !!view.root.querySelector(".mep-provider-row"), "provider row again")
    ;(view.root.querySelector(".mep-provider-row") as HTMLButtonElement).click()
    await waitFor(() => !!view.root.querySelector('[data-action="connect-provider"]'), "connect entry")
    ;(view.root.querySelector('[data-action="connect-provider"]') as HTMLButtonElement).click()
    expect(events).toEqual([{ section: "models" }, { section: "providers", action: "connect" }])
    expect(picked).toBeEmpty()
  } finally {
    window.removeEventListener("gui-v2:settings", listen)
  }
})
