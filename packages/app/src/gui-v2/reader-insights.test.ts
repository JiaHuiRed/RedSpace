import { expect, spyOn, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { AssistantMessage, Part, Provider, Session, ToolPart, UserMessage } from "@redcode-ai/sdk/v2/client"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import {
  buildReaderTurns,
  createReaderTurns,
  loadReaderProviders,
  readerCumulativeUsage,
  readerContextView,
  readerQuotaPeak,
  readerTurnCache,
  readerTurnCacheHit,
  readerTurnCost,
  readerTurnEndingAt,
  readerTurnStats,
} from "./reader-insights"
import type { SessionFeedRow } from "./session-feed"

const directory = "D:/gui-v2-insights-test"
const sessionID = "ses_insights_test"

function user(id: string, created: number, text = ""): SessionFeedRow {
  return {
    info: {
      id,
      sessionID,
      role: "user",
      time: { created },
    } as unknown as UserMessage,
    parts: text
      ? [{ id: `${id}_text`, sessionID, messageID: id, type: "text", text } as Part]
      : [],
  }
}

function assistant(input: {
  id: string
  parentID: string
  created: number
  completed?: number
  firstChunk?: number
  finish?: string
  output?: number
  reasoning?: number
  context?: number
  input?: number
  read?: number
  covered?: number
  miss?: number
  write?: number
  modelID?: string
  providerID?: string
  tools?: Array<{ id: string; tool: string; title: string; status?: ToolPart["state"]["status"] }>
}): SessionFeedRow {
  const toolParts: ToolPart[] = (input.tools ?? []).map((tool) => {
    const status = tool.status ?? "completed"
    const state =
      status === "completed"
        ? { status, input: {}, output: "ok", title: tool.title, metadata: {}, time: { start: 1, end: 2 } }
        : status === "running"
          ? { status, input: {}, title: tool.title, time: { start: 1 } }
          : status === "error"
            ? { status, input: {}, error: "boom", time: { start: 1, end: 2 } }
            : { status, input: {}, time: { start: 1 } }
    return {
      id: tool.id,
      sessionID,
      messageID: input.id,
      type: "tool",
      callID: `${tool.id}_call`,
      tool: tool.tool,
      state,
    } as unknown as ToolPart
  })
  return {
    info: {
      id: input.id,
      sessionID,
      role: "assistant",
      parentID: input.parentID,
      modelID: input.modelID ?? "model-x",
      providerID: input.providerID ?? "provider-x",
      time: {
        created: input.created,
        ...(input.firstChunk === undefined ? {} : { firstChunk: input.firstChunk }),
        ...(input.completed === undefined ? {} : { completed: input.completed }),
      },
      ...(input.finish === undefined ? {} : { finish: input.finish }),
      tokens: {
        input: input.input ?? 0,
        output: input.output ?? 0,
        reasoning: input.reasoning ?? 0,
        ...(input.context === undefined ? {} : { context: input.context }),
        cache: {
          read: input.read ?? 0,
          covered: input.covered,
          write: input.write ?? 0,
          ...(input.miss === undefined ? {} : { miss: input.miss }),
        },
      },
      cost: 0,
    } as unknown as AssistantMessage,
    parts: toolParts,
  }
}

function provider(context: number): Provider {
  return {
    id: "provider-x",
    name: "Provider X",
    models: {
      "model-x": { name: "Model X", limit: { context }, cost: { currency: "CNY" } },
    },
  } as unknown as Provider
}

test("turns group steps by assistant.parentID even when another user arrives first", () => {
  const rows = [
    user("msg_a", 1_000, "first"),
    user("msg_b", 2_000, "second"),
    assistant({ id: "asst_a1", parentID: "msg_a", created: 1_100, completed: 1_500, finish: "tool-calls" }),
    assistant({ id: "asst_b1", parentID: "msg_b", created: 2_100, completed: 2_500, finish: "tool-calls" }),
    assistant({ id: "asst_a2", parentID: "msg_a", created: 3_000, completed: 3_500, finish: "stop" }),
    assistant({ id: "asst_b2", parentID: "msg_b", created: 4_000, completed: 4_800, finish: "stop" }),
  ]
  const turns = buildReaderTurns(rows)
  expect(turns.map((turn) => turn.user.id)).toEqual(["msg_a", "msg_b"])
  expect(turns[0]!.assistants.map((step) => step.id)).toEqual(["asst_a1", "asst_a2"])
  expect(turns[1]!.assistants.map((step) => step.id)).toEqual(["asst_b1", "asst_b2"])
  expect(turns[0]!.durationMs).toBe(2_500)
  expect(turns[1]!.durationMs).toBe(2_800)
})

test("updates the active turn without rebuilding a completed turn on the same page", () => {
  createRoot((dispose) => {
    const rows = [
      user("msg_old", 1_000, "old"),
      assistant({ id: "asst_old", parentID: "msg_old", created: 1_100, completed: 1_500, finish: "stop" }),
      user("msg_live", 2_000, "live"),
      assistant({ id: "asst_live", parentID: "msg_live", created: 2_100 }),
    ]
    const [current, setCurrent] = createSignal(rows)
    const turns = createReaderTurns(current)
    const [old, active] = turns()
    setCurrent([
      ...rows.slice(0, 3),
      assistant({ id: "asst_live", parentID: "msg_live", created: 2_100, completed: 2_500, finish: "stop" }),
    ])
    expect(turns()[0]).toBe(old)
    expect(turns()[1]).not.toBe(active)
    expect(turns()[1]?.complete).toBe(true)
    dispose()
  })
})

test("a paged-out user row never becomes a fabricated turn", () => {
  const turns = buildReaderTurns([
    assistant({ id: "asst_orphan", parentID: "msg_missing", created: 1_000, completed: 1_800, finish: "stop" }),
  ])
  expect(turns).toEqual([])
})

test("tool-calls is not treated as a finished turn even after every loaded step completed", () => {
  const rows = [
    user("msg_turn", 1_000),
    assistant({ id: "asst_1", parentID: "msg_turn", created: 1_100, completed: 1_300, finish: "tool-calls" }),
  ]
  const [turn] = buildReaderTurns(rows)
  expect(turn).toBeDefined()
  expect(turn!.complete).toBe(false)
  expect(turn!.running).toBe(true)
  expect(turn!.durationMs).toBeUndefined()
  expect(turn!.finish).toBe("tool-calls")
  expect(readerTurnStats(turn!).durationMs).toBeUndefined()
})

test("turn duration and tools span all assistant steps, not only the last step", () => {
  const rows = [
    user("msg_tools", 1_000, "do the thing"),
    assistant({
      id: "asst_tools_1",
      parentID: "msg_tools",
      created: 1_100,
      completed: 2_000,
      finish: "tool-calls",
      tools: [
        { id: "tool_read", tool: "read", title: "read file" },
        { id: "tool_todo", tool: "todowrite", title: "internal" },
      ],
    }),
    assistant({
      id: "asst_tools_2",
      parentID: "msg_tools",
      created: 2_100,
      completed: 4_500,
      finish: "stop",
      tools: [{ id: "tool_bash", tool: "bash", title: "run tests" }],
    }),
  ]
  const turns = buildReaderTurns(rows)
  const turn = turns[0]!
  expect(turn.durationMs).toBe(3_500)
  expect(turn.complete).toBe(true)
  expect(turn.tools.map((tool) => tool.id)).toEqual(["tool_read", "tool_bash"])
  expect(readerTurnStats(turn).tools).toBe(2)
  expect(readerTurnEndingAt(turns, "asst_tools_2")?.user.id).toBe("msg_tools")
  expect(readerTurnEndingAt(turns, "asst_tools_1")).toBeUndefined()
})

test("the context ring uses the last recorded window/limit, not the cumulative total", () => {
  const rows = [
    assistant({
      id: "asst_old",
      parentID: "msg_old",
      created: 1_000,
      completed: 2_000,
      firstChunk: 1_500,
      finish: "stop",
      input: 900_000,
      output: 100,
      context: 900_000,
      read: 0,
      miss: 900_000,
    }),
    assistant({
      id: "asst_new",
      parentID: "msg_new",
      created: 3_000,
      completed: 5_500,
      firstChunk: 3_500,
      finish: "stop",
      input: 100_000,
      output: 100,
      reasoning: 0,
      context: 100_000,
      read: 90_000,
      miss: 10_000,
    }),
  ]
  const view = readerContextView(rows, [provider(200_000)])
  expect(view.message?.id).toBe("asst_new")
  expect(view.window).toBe(100_000)
  expect(view.limit).toBe(200_000)
  expect(view.usage).toBe(50)
  expect(view.firstChunkMs).toBe(500)
  expect(view.decodeRate).toBe(50)
})

test("cumulative usage comes from the session ledger and reports unknown subagents explicitly", () => {
  const session = {
    id: sessionID,
    tokens: {
      input: 1_000,
      output: 500,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    costCny: 1,
    costUsd: 0.5,
  } as unknown as Session
  const child = {
    id: "ses_child",
    tokens: {
      input: 100,
      output: 50,
      reasoning: 0,
      cache: { read: 0, write: 0 },
    },
    costCny: 0.25,
  } as unknown as Session

  const known = readerCumulativeUsage(session, [child], "CNY")
  expect(known.subagentsKnown).toBe(true)
  expect(known.tokens).toEqual({ session: 1_500, subagent: 150, total: 1_650 })
  expect(known.cost).toEqual({ buckets: { cny: 1.25, usd: 0.5 } })

  const unknown = readerCumulativeUsage(session, undefined, "CNY")
  expect(unknown.subagentsKnown).toBe(false)
  expect(unknown.tokens.session).toBe(1_500)
  expect(unknown.tokens.subagent).toBeUndefined()
  expect(unknown.tokens.total).toBeUndefined()
  expect(unknown.cost?.unknownSubagents).toBe(true)

  const missing = readerCumulativeUsage(undefined, undefined, "USD")
  expect(missing.tokens).toEqual({ session: undefined, subagent: undefined, total: undefined })
  expect(missing.cost?.unknownSubagents).toBe(true)
  expect(missing.cache).toBeUndefined()
})

test("quota peak ignores missing usage without losing a reported zero", () => {
  const quota = {
    providerID: "provider-x",
    planType: "Plus",
    capturedAt: 1,
    primary: { usedPercent: 10, windowMinutes: 300, resetAfterSeconds: 0, resetAt: 0 },
    secondary: { usedPercent: 72, windowMinutes: 10080, resetAfterSeconds: 0, resetAt: 0 },
  }
  expect(readerQuotaPeak([quota])).toBe(72)
  const missing = { ...quota, primary: { ...quota.primary, usedPercent: "NaN" as const }, secondary: undefined }
  expect(readerQuotaPeak([missing])).toBeUndefined()
  expect(readerQuotaPeak([{ ...missing, monthly: { ...quota.primary, windowMinutes: 0, usedPercent: 0 } }])).toBe(0)
})

test("cache reads distinguish missing, explicit zero, legacy, write-only and uneven partial input", () => {
  const known = assistant({ id: "hit", parentID: "u", created: 3, input: 100, read: 900, covered: 1000 })
  const zero = assistant({ id: "zero", parentID: "u", created: 4, input: 1000, covered: 1000 })
  const unknown = assistant({ id: "missing", parentID: "u", created: 5, input: 1000, covered: 0 })
  const write = assistant({ id: "write", parentID: "u", created: 6, input: 2800, write: 200, covered: 0 })
  const legacy = assistant({ id: "old", parentID: "u", created: 7, input: 1000 })
  const turn = (...rows: SessionFeedRow[]) => buildReaderTurns([user("u", 1), ...rows])[0]
  expect(readerTurnCacheHit(turn(unknown))).toBeUndefined()
  expect(readerTurnCacheHit(turn(legacy))).toBeUndefined()
  expect(readerTurnCacheHit(turn(write))).toBeUndefined()
  expect(readerTurnCacheHit(turn(zero))).toBe(0)
  expect(readerTurnCacheHit(turn(known, zero))).toBe(45)
  expect(readerTurnCacheHit(turn(known, unknown))).toBeUndefined()
  expect(readerTurnCache(turn(known, unknown))).toMatchObject({ reportedPercent: 90, coverage: 50 })
  expect(readerTurnCache(turn(known, write))).toMatchObject({ reportedPercent: 90, coverage: 25 })
  const ledger = { tokens: { input: 1100, output: 1, reasoning: 0, cache: { read: 900, write: 0, covered: 1000 } } }
  expect(readerCumulativeUsage(ledger as Session, []).cache).toMatchObject({ reportedPercent: 90, coverage: 50 })
})

test("Conn weights this turn's steps by token count and excludes interleaved steps of other turns", () => {
  const turns = buildReaderTurns([
    user("first", 1),
    user("second", 2),
    assistant({ id: "a", parentID: "second", created: 3, read: 50, input: 40, write: 10 }),
    assistant({ id: "b", parentID: "first", created: 4, read: 4_000 }),
    assistant({ id: "c", parentID: "second", created: 5, read: 810, miss: 90 }),
    assistant({ id: "pending", parentID: "second", created: 6 }),
  ])
  expect(readerTurnCacheHit(turns.at(-1))).toBe(86)
  expect(readerTurnCacheHit(buildReaderTurns([user("empty", 7)])[0])).toBeUndefined()
  expect(readerTurnCacheHit(undefined)).toBeUndefined()
})

test("provider catalog is reused inside its TTL and failures are retried", async () => {
  let calls = 0
  const client = {
    config: {
      providers: async () => {
        calls++
        return { data: { providers: [provider(200_000)] } }
      },
    },
  } as unknown as OpencodeClient
  expect(await loadReaderProviders(client, directory)).toHaveLength(1)
  expect(await loadReaderProviders(client, directory)).toHaveLength(1)
  expect(calls).toBe(1)

  let failing = 0
  const failingClient = {
    config: {
      providers: async () => {
        failing++
        throw new Error("rejected")
      },
    },
  } as unknown as OpencodeClient
  expect(await loadReaderProviders(failingClient, directory)).toBeUndefined()
  expect(await loadReaderProviders(failingClient, directory)).toBeUndefined()
  expect(failing).toBe(2)
})

test("expired catalogs do not return after loading another worktree and adjusting the clock", async () => {
  using clock = spyOn(Date, "now").mockReturnValue(0)
  let calls = 0
  const client = {
    config: { providers: async () => ({ data: { providers: [provider(++calls)] } }) },
  } as unknown as OpencodeClient
  const original = await loadReaderProviders(client, directory)
  clock.mockReturnValue(30_000)
  const recent = await loadReaderProviders(client, "D:/other")
  clock.mockReturnValue(60_000)
  expect(await loadReaderProviders(client, "D:/other")).toBe(recent)
  // 校时回拨一秒，已过期的目录不能再次命中，刚读完的目录仍可复用。
  clock.mockReturnValue(59_000)
  expect(await loadReaderProviders(client, directory)).not.toBe(original)
  expect(await loadReaderProviders(client, "D:/other")).toBe(recent)
  clock.mockReturnValue(90_000)
  expect(await loadReaderProviders(client, "D:/other")).not.toBe(recent)
  expect(calls).toBe(4)
})

test("catalog cleanup keeps a slow read shared and a forced refresh supersedes its late failure", async () => {
  using clock = spyOn(Date, "now").mockReturnValue(0)
  const slow = Promise.withResolvers<never>()
  let calls = 0
  const client = {
    config: { providers: async () => ++calls === 1 ? slow.promise : { data: { providers: [provider(calls)] } } },
  } as unknown as OpencodeClient
  const pending = loadReaderProviders(client, directory)
  await loadReaderProviders(client, "D:/old")
  clock.mockReturnValue(36_000_000)
  await loadReaderProviders(client, "D:/new")
  expect(loadReaderProviders(client, directory)).toBe(pending)
  const changed = await loadReaderProviders(client, directory, true)
  slow.reject(new Error("offline"))
  expect(await pending).toBeUndefined()
  expect(await loadReaderProviders(client, directory)).toBe(changed)
  expect(calls).toBe(4)
})

test("turn cost keeps the recorded currencies separate and never guesses a missing model", () => {
  const [turn] = buildReaderTurns([
    user("request", 1, "run"),
    assistant({ id: "a", parentID: "request", created: 2, completed: 3, modelID: "cny" }),
    assistant({ id: "b", parentID: "request", created: 4, completed: 5, modelID: "usd", finish: "stop" }),
  ])
  const paid = {
    ...turn!,
    assistants: turn!.assistants.map((step, i) => ({ ...step, cost: i + 1 })),
  }
  const catalog = [{ id: "provider-x", models: { usd: { cost: {} }, cny: { cost: { currency: "CNY" } } } }] as unknown as Provider[]
  expect(readerTurnCost(paid, catalog)).toEqual({ cny: 1, usd: 2 })
  expect(readerTurnCost({ ...paid, complete: false }, catalog)).toBeUndefined()
  expect(readerTurnCost(paid, [])).toBeUndefined()
})
