import { expect, test } from "bun:test"
import type {
  AssistantMessage,
  Event as SessionEvent,
  Goal,
  Message,
  OpencodeClient,
  Part,
  Provider,
  ProviderQuota,
  Session,
  Todo,
  UserMessage,
} from "@redcode-ai/sdk/v2/client"
import { createSessionContextFormatter } from "@/components/session/session-context-format"
import { createSignal } from "solid-js"
import { render } from "solid-js/web"
import { ReaderCapsules, ReaderContextUsage, ReaderTurnStats } from "./reader-insights-view"
import { createReaderTurns } from "./reader-insights"
import type { SessionFeedRow } from "./session-feed"
import { guiV2Locale } from "./strings"

const directory = "D:/gui-v2-view-test"
const sessionID = "ses_view_test"

function user(id: string, text: string, created = 1_000): SessionFeedRow {
  return {
    info: { id, sessionID, role: "user", time: { created } } as unknown as UserMessage,
    parts: [{ id: `${id}_text`, sessionID, messageID: id, type: "text", text } as Part],
  }
}

function assistant(input: {
  id: string
  parentID: string
  output?: number
  reasoning?: number
  input?: number
  context?: number
  read?: number
  miss?: number
  write?: number
  created?: number
  firstChunk?: number
  firstOutput?: number
  firstText?: number
  generationMs?: number
  toolMs?: number
  completed?: number
  finish?: string
  tools?: Array<{ id: string; tool: string; title: string; status?: "completed" | "running" | "pending" | "error" }>
}): SessionFeedRow {
  const created = input.created ?? 3_000
  const firstChunk = input.firstChunk ?? created + 500
  const completed = input.completed ?? firstChunk + 2_000
  return {
    info: {
      id: input.id, sessionID, role: "assistant", parentID: input.parentID,
      modelID: "model-x", providerID: "provider-x", finish: input.finish ?? "stop",
      time: {
        created, firstChunk, completed,
        firstOutput: input.firstOutput, firstText: input.firstText, generationMs: input.generationMs,
        toolMs: input.toolMs,
      },
      tokens: {
        input: input.input ?? 0, output: input.output ?? 100, reasoning: input.reasoning ?? 0,
        context: input.context,
        cache: { read: input.read ?? 0, miss: input.miss ?? 0, write: input.write ?? 0 },
      },
      cost: 0,
    } as unknown as AssistantMessage,
    parts: (input.tools ?? []).map(
      (tool) =>
        ({
          id: tool.id, sessionID, messageID: input.id, type: "tool",
          callID: `${tool.id}_call`, tool: tool.tool,
          state: {
            status: tool.status ?? "completed", input: {}, output: "ok", title: tool.title,
            metadata: {}, time: { start: 1, end: 2 },
          },
        }) as unknown as Part,
    ),
  }
}

function provider(): Provider {
  return {
    id: "provider-x", name: "Provider X",
    models: { "model-x": { id: "model-x", name: "Model X", limit: { context: 200_000 }, cost: { currency: "CNY" } } },
  } as unknown as Provider
}

function session(extra: Record<string, unknown> = {}): Session {
  return {
    id: sessionID, directory, title: "Test session", time: { created: 1_000, updated: 9_000 },
    model: { id: "model-x", providerID: "provider-x" },
    tokens: { input: 1_000, output: 500, reasoning: 0, cache: { read: 0, write: 0 } },
    costCny: 1, costUsd: 0.5, summary: { additions: 3, deletions: 1, files: 2 },
    ...extra,
  } as unknown as Session
}

function client(overrides: Record<string, unknown> = {}): OpencodeClient {
  return {
    config: {
      providers: async () => ({ data: { providers: [provider()] } }),
      get: async () => ({ data: { plugin: ["my-plugin"] } }),
    },
    session: {
      children: async () => ({ data: [] }),
      todo: async () => ({ data: [] }),
      goal: async () => ({ data: undefined }),
      summarize: async () => ({ data: true }),
    },
    provider: { quota: async () => ({ data: [] }) },
    mcp: { status: async () => ({ data: {} }) },
    lsp: { status: async () => ({ data: [] }) },
    ...overrides,
  } as unknown as OpencodeClient
}

function mount(ui: () => unknown) {
  const root = document.createElement("div")
  document.body.append(root)
  const dispose = render(ui as never, root)
  return { root, dispose }
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 8000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function openCapsules(root: HTMLElement) {
  if (root.querySelector('[data-component="reader-capsules"][data-open="false"]')) {
    ;(root.querySelector('[data-action="open-capsules"]') as HTMLButtonElement).click()
  }
}

test("context usage separates provider output, visible text and full step, then confirms real compression", async () => {
  const calls: unknown[] = []
  const fake = client({
    session: {
      summarize: async (params: unknown) => {
        calls.push(params)
        return { data: true }
      },
    },
  })
  const rows = [
    assistant({
      id: "asst_ring", parentID: "msg_ring", firstOutput: 3_600, firstText: 3_900,
      generationMs: 1_000, toolMs: 1_200, input: 100_000, output: 100,
      context: 100_000, read: 90_000, miss: 10_000,
    }),
  ]
  const view = mount(() => (
    <ReaderContextUsage
      client={fake}
      directory={directory}
      sessionID={sessionID}
      rows={rows}
      session={session()}
    />
  ))
  try {
    const trigger = view.root.querySelector<HTMLButtonElement>('[data-slot="reader-context-trigger"]')!
    await waitFor(() => trigger.getAttribute("data-limit") === "200000", "provider limit")
    expect(trigger.getAttribute("data-window")).toBe("100000")
    expect(trigger.getAttribute("data-usage")).toBe("50")
    expect(view.root.querySelector('[data-slot="context-vitals"]')).toBeNull()
    expect(view.root.textContent).not.toContain("tok/s")

    trigger.click()
    const windowValue = view.root.querySelector('[data-slot="context-window-value"]')!
    expect(windowValue.getAttribute("data-v2-tooltip")).toContain("100,000")
    expect(windowValue.getAttribute("data-v2-tooltip")).toContain("200,000")
    expect(windowValue.getAttribute("data-v2-tooltip")).toContain("50%")
    expect(windowValue.textContent).toBe("100k")
    expect(view.root.querySelector(".reader-weather-bar")?.textContent).toBe("100k")
    const metric = (slot: string) => view.root.querySelector(`[data-slot="context-${slot}"]`)?.textContent
    expect(metric("first-event")).toBe("500ms")
    expect(metric("first-output")).toBe("600ms")
    expect(metric("first-text")).toBe("900ms")
    expect(metric("generation-time")).toBe("1s")
    expect(metric("generation-rate")).toBe("100 tok/s")
    expect(metric("tool-time")).toBe("1.2s")
    expect(metric("step-time")).toBe("2.5s")
    expect(metric("step-rate")).toBe("40 tok/s")

    ;(view.root.querySelector('[data-action="compact-context"]') as HTMLButtonElement).click()
    expect(view.root.textContent).toContain("Confirm compaction")
    ;(view.root.querySelector('[data-action="cancel-compact-context"]') as HTMLButtonElement).click()
    expect(calls).toHaveLength(0)

    ;(view.root.querySelector('[data-action="compact-context"]') as HTMLButtonElement).click()
    ;(view.root.querySelector('[data-action="confirm-compact-context"]') as HTMLButtonElement).click()
    await waitFor(() => calls.length === 1, "summarize call")
    expect(calls[0]).toEqual({ sessionID, directory, providerID: "provider-x", modelID: "model-x", background: true })
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("the context card never borrows missing timings from another step", () => {
  const [rows, setRows] = createSignal([assistant({ id: "a1", parentID: "u", firstOutput: 3_700, toolMs: 0 })])
  const view = mount(() => (
    <ReaderContextUsage client={client()} directory={directory} sessionID={sessionID} rows={rows()} session={session()} />
  ))
  try {
    view.root.querySelector<HTMLButtonElement>('[data-slot="reader-context-trigger"]')!.click()
    expect(view.root.querySelector('[data-slot="context-first-output"]')?.textContent).toBe("700ms")
    expect(view.root.querySelector('[data-slot="context-tool-time"]')?.textContent).toBe("0ms")
    setRows([assistant({ id: "a2", parentID: "u" })])
    expect(view.root.querySelector('[data-slot="context-first-event"]')?.textContent).toBe("500ms")
    expect(view.root.querySelector('[data-slot="context-step-rate"]')?.textContent).toBe("40 tok/s")
    for (const slot of ["first-output", "first-text", "generation-rate", "generation-time", "tool-time"]) {
      expect(view.root.querySelector(`[data-slot="context-${slot}"]`)?.textContent).toBe("N/A")
    }
    setRows([])
    expect(view.root.querySelector('[data-slot="context-step-rate"]')?.textContent).toBe("N/A")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("a rejected provider catalog reports an unknown limit instead of inventing one", async () => {
  const fake = client({
    config: {
      providers: async () => {
        throw new Error("rejected")
      },
      get: async () => ({ data: {} }),
    },
  })
  const view = mount(() => (
    <ReaderContextUsage
      client={fake}
      directory={directory}
      sessionID={sessionID}
      rows={[assistant({ id: "asst_unknown", parentID: "msg_unknown", context: 100_000 })]}
      session={session()}
    />
  ))
  try {
    const trigger = view.root.querySelector<HTMLButtonElement>('[data-slot="reader-context-trigger"]')!
    await waitFor(() => trigger.getAttribute("data-limit-unknown") === "true", "unknown limit")
    trigger.click()
    expect(view.root.querySelector('[data-slot="context-window-value"]')?.getAttribute("data-v2-tooltip")).toContain("Limit unknown")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("a catalog-changed event refreshes the visible window limit", async () => {
  let contextLimit = 200_000
  const fake = client({
    config: {
      providers: async () => ({
        data: {
          providers: [
            {
              id: "provider-x", name: "Provider X",
              models: { "model-x": { name: "Model X", limit: { context: contextLimit }, cost: { currency: "CNY" } } },
            },
          ],
        },
      }),
      get: async () => ({ data: {} }),
    },
  })
  const view = mount(() => (
    <ReaderContextUsage
      client={fake}
      directory={directory}
      sessionID={sessionID}
      rows={[assistant({ id: "asst_catalog", parentID: "msg_catalog", context: 100_000 })]}
      session={session()}
    />
  ))
  try {
    const trigger = view.root.querySelector<HTMLButtonElement>('[data-slot="reader-context-trigger"]')!
    await waitFor(() => trigger.getAttribute("data-limit") === "200000", "initial limit")
    contextLimit = 400_000
    window.dispatchEvent(new Event("gui-v2:catalog-changed"))
    await waitFor(() => trigger.getAttribute("data-limit") === "400000", "refreshed limit")
    expect(trigger.getAttribute("data-usage")).toBe("25")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("session information starts collapsed and follows conversation activity, not metadata or history pages", () => {
  const created = 1_700_000_000_000
  const updated = created + 60_000
  const [rows, setRows] = createSignal<SessionFeedRow[]>([])
  const [newer, setNewer] = createSignal(false)
  let emit!: (event: SessionEvent) => void
  const feed = {
    get rows() { return rows() },
    get newer() { return newer() },
    subscribe(listener: typeof emit) {
      emit = listener
      return () => {}
    },
    subscribeConnected: () => () => {},
  }
  const view = mount(() => (
    <ReaderCapsules
      client={client()}
      directory={directory}
      sessionID={sessionID}
      feed={feed}
      session={session({ time: { created } })}
    />
  ))
  try {
    openCapsules(view.root)
    const section = view.root.querySelector<HTMLDetailsElement>('details[data-slot="context-session-info"]')!
    expect(section.parentElement?.firstElementChild).toBe(section)
    expect(section.open).toBe(false)
    expect(section.querySelector("summary")?.textContent).toBe("Session information")
    section.open = true
    const id = section.querySelector('[data-slot="context-session-id"] code')
    const timestamps = () => [...section.querySelectorAll("time")].map((time) => time.dateTime)
    const lastActivity = section.querySelector('[data-slot="context-session-active"]')!
    expect(id?.textContent).toBe(sessionID)
    expect(timestamps()).toEqual([new Date(created).toISOString()])
    expect(lastActivity.textContent).toBe("None yet")
    expect(lastActivity.getAttribute("data-empty")).toBe("true")

    emit({
      id: "evt_metadata", type: "session.updated",
      properties: { sessionID, info: session({ time: { created, updated: updated + 100_000 } }) },
    })
    expect(lastActivity.textContent).toBe("None yet")
    const prompt = user("msg_visible", "hello", created + 1_000)
    const reply = assistant({ id: "msg_reply", parentID: "msg_visible", created: created + 2_000, completed: updated })
    const summary = assistant({ id: "msg_summary", parentID: "msg_visible", completed: updated + 10_000 })
    const hidden = user("msg_hidden", "internal", updated + 20_000)
    Object.assign(summary.info, { summary: true })
    Object.assign(hidden.parts[0]!, { synthetic: true })
    setRows([prompt, reply, summary, hidden])
    expect(timestamps()).toEqual([new Date(created).toISOString(), new Date(updated).toISOString()])
    expect(lastActivity.textContent).toBe(createSessionContextFormatter(guiV2Locale).time(updated))
    expect(lastActivity.hasAttribute("data-empty")).toBe(false)
    expect(section.open).toBe(true)

    setNewer(true)
    setRows([prompt])
    expect(timestamps().at(-1)).toBe(new Date(updated).toISOString())
    setNewer(false)
    expect(timestamps().at(-1)).toBe(new Date(created + 1_000).toISOString())
    setRows([])
    emit({ id: "evt_missing", type: "session.updated", properties: { sessionID, info: session({ time: { created: 0 } }) } })
    expect(timestamps()).toEqual([])
    expect(section.querySelectorAll('[data-empty="true"]')).toHaveLength(2)
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("quota follows the composer across providers and keeps the selected provider's accounts separate", async () => {
  const window = (usedPercent: number) => ({ usedPercent, windowMinutes: 300, resetAfterSeconds: 0, resetAt: 0 })
  const go = { providerID: "opencode-go", capturedAt: 1, planType: "OpenCode Go", monthly: window(66) }
  const pro = {
    providerID: "openai", accountID: "a", capturedAt: 2, planType: "pro",
    primary: window(1), secondary: { ...window(23), windowMinutes: 10080 },
  }
  const [providerID, select] = createSignal<string | undefined>("openai")
  const listeners = new Set<(event: SessionEvent) => void>()
  const feed = {
    rows: [],
    subscribe(listener: (event: SessionEvent) => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const fake = client({ provider: { quota: async () => ({ data: [go, pro] }) } })
  const view = mount(() => (
    <ReaderCapsules client={fake} directory={directory} sessionID={sessionID} session={session()}
      providerID={providerID()} feed={feed} />
  ))
  const summary = () => view.root.querySelector('[data-slot="quota-peak"]')!
  const details = () => [...view.root.querySelectorAll(".reader-quota")].map((row) => row.textContent)
  try {
    openCapsules(view.root)
    await waitFor(() => details().length > 0, "plan quota")
    expect(summary().textContent).toBe("23%")
    expect(details()).toHaveLength(1)
    expect(details()[0]).toContain("pro")
    expect(details()[0]).not.toContain("OpenCode Go")
    select("opencode-go")
    expect(summary().textContent).toBe("66%")
    expect(details()[0]).toContain("OpenCode Go")
    const update = (properties: ProviderQuota) => {
      for (const receive of listeners) receive({ type: "provider.quota.updated", properties } as SessionEvent)
    }
    update({ ...pro, accountID: "b", primary: window(89) })
    update({ ...pro, capturedAt: 3, primary: window(8) })
    expect(summary().textContent).toBe("66%")
    select("openai")
    expect(summary().textContent).toBe("89%")
    expect(details()).toHaveLength(2)
    expect(details()[0]).toContain("8%")
    update({ ...pro, capturedAt: 4, primary: window(0.002), secondary: { ...window(99.998), windowMinutes: 10080 } })
    expect(summary().textContent).toBe(">99.9%")
    expect(details()[0]).toContain("<0.1%")
    expect(details()[0]).toContain(">99.9%")
    select("without-plan")
    expect(summary().getAttribute("data-empty")).toBe("true")
    expect(details()).toHaveLength(0)
    select(undefined)
    expect(details()).toHaveLength(0)
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("capsules read cumulative usage from the session ledger, not the loaded rows", async () => {
  const child = {
    id: "ses_child",
    tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    costCny: 0.25,
  } as unknown as Session
  const todos: Todo[] = [
    { content: "First", status: "completed", priority: "high" },
    { content: "Second", status: "in_progress", priority: "medium" },
  ]
  const goal: Goal = { text: "Ship it", status: "active", tokens_used: 1_234, turn_count: 2 }
  const quota: ProviderQuota = {
    providerID: "provider-x", planType: "Plus", capturedAt: 1,
    primary: { usedPercent: 10, windowMinutes: 300, resetAfterSeconds: 0, resetAt: new Date(2027, 0, 2, 0, 5).getTime() / 1000 },
    secondary: { usedPercent: 72, windowMinutes: 10080, resetAfterSeconds: 0, resetAt: 0 },
  }
  const jumps: string[] = []
  const fake = client({
    config: {
      providers: async () => ({ data: { providers: [provider()] } }),
      get: async () => ({ data: { plugin: ["my-plugin"] } }),
    },
    session: {
      children: async () => ({ data: [child] }),
      todo: async () => ({ data: todos }),
      goal: async () => ({ data: goal }),
      summarize: async () => ({ data: true }),
    },
    provider: { quota: async () => ({ data: [quota] }) },
    mcp: { status: async () => ({ data: { one: { status: "connected" }, two: { status: "failed" } } }) },
    lsp: { status: async () => ({ data: [{ id: "lsp", name: "LSP", status: "connected" }] }) },
  })
  const rows = [
    user("msg_user", "hello"),
    assistant({
      id: "asst_reply", parentID: "msg_user", input: 9_999_999, context: 9_999_999,
      output: 1, read: 0, miss: 9_999_999,
    }),
  ]
  const view = mount(() => (
    <ReaderCapsules
      client={fake}
      directory={directory}
      sessionID={sessionID}
      rows={rows}
      session={session()}
      onJump={(messageID) => jumps.push(messageID)}
      renderReview={() => <p data-test-review="">Review content</p>}
    />
  ))
  try {
    openCapsules(view.root)
    const total = () => view.root.querySelector('[data-slot="cumulative-total"]')
    await waitFor(() => total() !== null && total()!.getAttribute("data-empty") === null, "cumulative total")
    const totalDetails = total()!.closest("details")!
    expect(totalDetails.textContent).toContain("1,500")
    expect(totalDetails.textContent).toContain("150")
    expect(totalDetails.textContent).not.toContain("9,999,999")

    await waitFor(
      () => view.root.querySelector('[data-slot="total-cost"]')?.getAttribute("data-empty") === null,
      "cost",
    )
    expect(view.root.querySelector('[data-slot="total-cost"]')?.textContent).toContain("1.25")
    await waitFor(
      () => view.root.querySelector('[data-slot="quota-peak"]')?.getAttribute("data-empty") === null,
      "quota",
    )
    expect(view.root.querySelector('[data-slot="quota-peak"]')?.textContent).toBe("72%")
    expect([...view.root.querySelectorAll(".reader-quota-window span:first-child")].map((label) => label.textContent))
      .toEqual(["5h quota", "7d quota"])
    const resets = view.root.querySelectorAll(".reader-quota-window time")
    expect(resets).toHaveLength(1)
    expect(resets[0]?.textContent).toMatch(/Resets Jan 2.*00:05/)

    ;(view.root.querySelector('[data-tab="outline"]') as HTMLButtonElement).click()
    await waitFor(() => view.root.querySelector('[data-action="jump-turn"]') !== null, "outline")
    ;(view.root.querySelector('[data-action="jump-turn"]') as HTMLButtonElement).click()
    expect(jumps).toEqual(["msg_user"])

    // 窄窗跳转后胶囊会收回入口；测试 DOM 没有真实宽度，显式再打开。
    openCapsules(view.root)
    ;(view.root.querySelector('[data-tab="plan"]') as HTMLButtonElement).click()
    await waitFor(() => view.root.textContent?.includes("Ship it") ?? false, "plan goal")
    expect(view.root.textContent).toContain("First")

    ;(view.root.querySelector('[data-tab="review"]') as HTMLButtonElement).click()
    expect(view.root.querySelector('[data-slot="review-panel"] [data-test-review]')?.textContent).toBe("Review content")

    ;(view.root.querySelector('[data-tab="context"]') as HTMLButtonElement).click()
    const raw = Array.from(view.root.querySelectorAll("details")).find((entry) =>
      entry.textContent?.includes("Raw messages"),
    )!
    raw.open = true
    raw.dispatchEvent(new Event("toggle"))
    await waitFor(() => (raw.textContent?.includes("msg_user") ?? false), "raw message content")

    ;(view.root.querySelector('[data-tab="status"]') as HTMLButtonElement).click()
    await waitFor(
      () => view.root.querySelector('[data-slot="status-mcp"]')?.textContent?.includes("1 / 2") ?? false,
      "mcp status",
    )
    expect(view.root.querySelector('[data-slot="status-lsp"]')?.textContent).toContain("1")
    expect(view.root.querySelector('[data-slot="status-plugins"]')?.textContent).toContain("1")

    await waitFor(() => view.root.querySelector('[data-tab="plan"] [data-slot="plan-tab-indicator"]') !== null, "plan tab")
    expect(view.root.querySelector('[data-slot="plan-capsule"]')).toBeNull()
    ;(view.root.querySelector('[data-tab="plan"]') as HTMLButtonElement).click()
    expect(view.root.querySelector('[data-slot="plan-panel"]')).not.toBeNull()
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("cache panel shows input coverage and distinguishes a reported zero from no data", () => {
  const rows = [
    user("msg_user", "go"),
    assistant({ id: "hit", parentID: "msg_user", read: 900, miss: 100 }),
    assistant({ id: "absent", parentID: "msg_user", miss: 1000 }),
  ]
  for (const [read, covered, expected] of [[900, 1000, "90%"], [0, 2000, "0%"], [0, 0, "—"]] as const) {
    const ledger = session({ tokens: { input: 2000 - read, output: 1, reasoning: 0, cache: { read, write: 0, covered } } })
    const view = mount(() => (
      <ReaderCapsules client={client({})} directory={directory} sessionID={sessionID} feed={{ rows, subscribe: () => () => {} }} session={ledger} />
    ))
    try {
      openCapsules(view.root)
      const rate = view.root.querySelector('[data-slot="cache-hit"]')!
      const details = rate.closest("details")!.textContent!
      expect(details).not.toContain("45%")
      expect(details).toContain("50%")
      expect(details).toContain("90%")
      if (read) {
        expect(rate.textContent).toMatch(/数据不完整|Partial data/)
        expect(details.match(/50%/g)).toHaveLength(2)
      } else expect(rate.textContent).toBe(expected)
    } finally {
      view.dispose()
      view.root.remove()
    }
  }
})

test("cache hit and expanded counters follow the session ledger, even without a session.updated after a step", async () => {
  const ledger = (read: number) => session({
    tokens: { input: 700, output: 2_000, reasoning: 100, cache: { read, write: 300 } },
  })
  const reads: AbortSignal[] = []
  const fake = client({
    session: {
      children: async () => ({ data: [ledger(50_000)] }),
      get: async (_: unknown, options: { signal: AbortSignal }) => {
        reads.push(options.signal)
        return { data: ledger(9_000) }
      },
    },
  })
  let emit!: (event: SessionEvent) => void
  const feed = {
    rows: [
      user("msg_user", "go"),
      assistant({ id: "asst_1", parentID: "msg_user", read: 26_624, miss: 94_628 }),
      assistant({ id: "asst_2", parentID: "msg_user", read: 121_600, miss: 4_281 }),
      assistant({ id: "asst_latest", parentID: "msg_user", read: 125_952, miss: 2_247 }),
    ],
    subscribe: (listener: typeof emit) => {
      emit = listener
      return () => {}
    },
  }
  const view = mount(() => (
    <ReaderCapsules client={fake} directory={directory} sessionID={sessionID} feed={feed} session={ledger(4_000)} />
  ))
  try {
    openCapsules(view.root)
    const rate = () => view.root.querySelector('[data-slot="cache-hit"]')!
    const counts = () => Array.from(rate().closest("details")!.querySelectorAll(".reader-insight-detail-line"), (line) =>
      line.lastElementChild?.textContent,
    )
    expect(rate().textContent).toBe("80%")
    expect(counts()).toEqual(["73.05%", "4,000", "1,000"])
    const finish = (id: string) => emit({
      type: "message.part.updated", properties: { part: { type: "step-finish", sessionID: id } },
    } as SessionEvent)
    finish("ses_other")
    expect(reads).toHaveLength(0)
    finish(sessionID)
    await waitFor(() => rate().textContent === "90%", "post-step ledger")
    expect(counts()).toEqual(["73.05%", "9,000", "1,000"])
    view.root.querySelector<HTMLButtonElement>('[data-tab="plan"]')!.click()
    finish(sessionID)
    finish(sessionID)
    expect(reads).toHaveLength(1)
    view.root.querySelector<HTMLButtonElement>('[data-tab="context"]')!.click()
    expect(reads).toHaveLength(2)
    emit({ type: "session.updated", properties: { info: session({ tokens: undefined }) } } as SessionEvent)
    expect(reads[1]?.aborted).toBe(true)
    await Promise.resolve()
    expect(rate().getAttribute("data-empty")).toBe("true")
    expect(rate().textContent).not.toContain("98.25%")
    expect(counts()).toEqual(["73.05%", "—", "—"])
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("an open capsule and first connection wait for the transcript before loading optional details", async () => {
  const [status, setStatus] = createSignal<"loading" | "ready">("loading")
  const reads: string[] = []
  let connected!: () => void
  const feed = {
    rows: [], get status() { return status() },
    subscribe: () => () => {},
    subscribeConnected: (fn: () => void) => { connected = fn; return () => {} },
  }
  const fake = client({
    session: {
      children: async () => { reads.push("children"); return { data: [] } },
      todo: async () => { reads.push("todo"); return { data: [] } },
      goal: async () => { reads.push("goal"); return { data: undefined } },
    },
  })
  const view = mount(() => (
    <ReaderCapsules client={fake} directory={directory} sessionID={sessionID} feed={feed} session={session()} />
  ))
  try {
    openCapsules(view.root)
    connected()
    expect(reads).toEqual([])
    setStatus("ready")
    await waitFor(() => reads.length >= 3, "optional detail reads")
    expect(reads.sort()).toEqual(["children", "goal", "todo"])
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("capsules report unknown subagents instead of presenting a session-only total", async () => {
  const fake = client({
    session: {
      children: async () => {
        throw new Error("rejected")
      },
      todo: async () => ({ data: [] }),
      goal: async () => ({ data: undefined }),
      summarize: async () => ({ data: true }),
    },
  })
  const view = mount(() => (
    <ReaderCapsules client={fake} directory={directory} sessionID={sessionID} rows={[]} session={session()} />
  ))
  try {
    openCapsules(view.root)
    const total = () => view.root.querySelector('[data-slot="cumulative-total"]')
    await waitFor(() => total() !== null, "cumulative row")
    expect(total()!.getAttribute("data-empty")).toBe("true")
    expect(view.root.textContent).toContain("Subagent usage is unknown")
    expect(view.root.querySelector('[data-slot="total-cost"]')?.getAttribute("data-empty")).toBe("true")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("turn stats carry rounded seconds into minutes and hide the default effort marker", () => {
  const rows = [user("u", "go", 1_000), assistant({ id: "a", parentID: "u", completed: 120_600 })]
  const view = mount(() => {
    const turn = createReaderTurns(() => rows)()[0]!
    return <ReaderTurnStats turn={{ ...turn, model: { ...turn.model!, variant: "default" } }} />
  })
  try {
    expect(view.root.querySelector('[data-slot="turn-duration"]')?.textContent).toBe("2m 0s")
    expect(view.root.querySelector(".reader-turn-stats-model")?.textContent).toBe("model-x")
  } finally {
    view.dispose()
    view.root.remove()
  }
})

test("turn stats use the whole turn duration and let a tool jump to its original record", () => {
  const rows = [
    user("msg_turn", "go", 1_000),
    assistant({
      id: "asst_one", parentID: "msg_turn", created: 1_100, completed: 1_500,
      finish: "tool-calls", tools: [{ id: "tool_one", tool: "read", title: "read file" }],
    }),
    assistant({
      id: "asst_two", parentID: "msg_turn", created: 2_000, completed: 4_500,
      finish: "stop", tools: [{ id: "tool_two", tool: "bash", title: "run tests" }],
    }),
  ]
  const jumps: Array<[string, string]> = []
  const view = mount(() => {
    const turns = createReaderTurns(() => rows)
    return <ReaderTurnStats turn={turns()[0]!} onTool={(messageID, partID) => jumps.push([messageID, partID])} />
  })
  try {
    expect(view.root.textContent).toContain("3.5s")
    expect(view.root.textContent).toContain("2 tool calls")
    expect(view.root.querySelector('[data-action="open-turn-tool"]')).toBeNull()
    const details = view.root.querySelector<HTMLDetailsElement>('details[data-slot="turn-stats"]')!
    details.open = true
    details.dispatchEvent(new Event("toggle"))
    const buttons = view.root.querySelectorAll<HTMLButtonElement>('[data-action="open-turn-tool"]')
    expect(buttons).toHaveLength(2)
    buttons[1]!.click()
    expect(jumps).toEqual([["asst_two", "tool_two"]])
  } finally {
    view.dispose()
    view.root.remove()
  }
})
