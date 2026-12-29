import { describe, expect, test } from "bun:test"
import {
  dropSession,
  overlayToolDefs,
  recordRequest,
  PromptCaches,
  requestSnapshot,
  settlePromptCaches,
  touchSession,
} from "../../src/session/prompt-caches"
import type { RequestSnapshot } from "../../src/session/prompt-caches"
import { jsonSchema, type Tool } from "ai"

// 260811 cc audit R4: 分代结算的边界语义——只清目标会话的 msgPin/modelMsgs，
// system/tools 与别的会话不受牵连。

function sent(sessionID: string, modelKey = "p/m"): RequestSnapshot {
  return {
    sessionID,
    modelKey,
    agent: { name: "build", mode: "primary", permission: [], options: {} },
    system: ["sys"],
    tools: {},
  }
}

function seed(sessionID: string) {
  PromptCaches.msgPin.set(sessionID, {
    sessionID,
    messages: new Map([["m1", [{ type: "text", text: "hi" }]]]),
    transformed: new Set(),
    evicted: new Set(),
  })
  PromptCaches.modelMsgs.set(
    sessionID,
    new Map([["p/m", { sessionID, modelKey: "p/m", messages: [{ role: "user", content: "hi" }] }]]),
  )
  PromptCaches.system.set(
    sessionID,
    new Map([
      [
        "p/m",
        { sessionID, modelKey: "p/m", scope: "test", env: ["env"], instructions: ["ins"], mcpGuide: undefined },
      ],
    ]),
  )
  PromptCaches.tools.set(sessionID, { sessionID, defs: new Map() })
  recordRequest(sent(sessionID))
  PromptCaches.souls.set(sessionID, {
    id: "karina",
    info: undefined,
    prompt: "pinned soul",
    commitPrefix: "Test",
    missingWarned: false,
  })
}

describe("session.prompt-caches", () => {
  test("settle drops msgPin and modelMsgs for the session, keeps system/tools", () => {
    seed("ses_a")
    const dropped = settlePromptCaches("ses_a", "test")
    expect(dropped).toBe(2)
    expect(PromptCaches.msgPin.has("ses_a")).toBe(false)
    expect(PromptCaches.modelMsgs.has("ses_a")).toBe(false)
    expect(PromptCaches.system.get("ses_a")?.get("p/m")?.sessionID).toBe("ses_a")
    expect(PromptCaches.tools.get("ses_a")?.sessionID).toBe("ses_a")
  })

  test("settle for another session is a no-op", () => {
    seed("ses_b")
    const dropped = settlePromptCaches("ses_other", "test")
    expect(dropped).toBe(0)
    expect(PromptCaches.msgPin.get("ses_b")?.sessionID).toBe("ses_b")
    expect(PromptCaches.modelMsgs.get("ses_b")?.get("p/m")?.sessionID).toBe("ses_b")
  })

  test("settle is idempotent", () => {
    seed("ses_c")
    settlePromptCaches("ses_c", "test")
    expect(settlePromptCaches("ses_c", "test")).toBe(0)
  })

  test("keeps concurrent sessions and model variants isolated", () => {
    seed("ses_parent")
    seed("ses_child")
    PromptCaches.modelMsgs.set(
      "ses_parent",
      new Map([
        ["p/m", { sessionID: "ses_parent", modelKey: "p/m", messages: [{ role: "user", content: "parent" }] }],
        ["q/n", { sessionID: "ses_parent", modelKey: "q/n", messages: [{ role: "user", content: "other model" }] }],
      ]),
    )

    settlePromptCaches("ses_parent", "test")
    expect(PromptCaches.msgPin.has("ses_parent")).toBe(false)
    expect(PromptCaches.msgPin.get("ses_child")?.sessionID).toBe("ses_child")
    expect(PromptCaches.modelMsgs.has("ses_parent")).toBe(false)
    expect(PromptCaches.modelMsgs.get("ses_child")?.get("p/m")?.sessionID).toBe("ses_child")
    expect(PromptCaches.system.get("ses_parent")?.get("p/m")?.sessionID).toBe("ses_parent")
    expect(PromptCaches.system.get("ses_child")?.get("p/m")?.sessionID).toBe("ses_child")
    expect(PromptCaches.tools.get("ses_parent")?.sessionID).toBe("ses_parent")
    expect(PromptCaches.tools.get("ses_child")?.sessionID).toBe("ses_child")
  })

  // 260819 cc audit：会话维度回收。此前四个 Map 只增不减——settle 只管 msgPin/modelMsgs，
  // system/tools 无删除点，全仓也没人订阅 Session.Event.Deleted 清缓存。
  describe("冷会话回收", () => {
    const HOUR = 60 * 60 * 1000

    function fresh() {
      for (const m of [
        PromptCaches.system,
        PromptCaches.msgPin,
        PromptCaches.modelMsgs,
        PromptCaches.tools,
        PromptCaches.request,
        PromptCaches.souls,
      ])
        m.clear()
      PromptCaches.seen.clear()
    }

    test("dropSession 五个缓存一起摘干净（settle 只摘两个）", () => {
      fresh()
      seed("ses_x")
      expect(dropSession("ses_x")).toBe(6)
      expect(PromptCaches.msgPin.has("ses_x")).toBe(false)
      expect(PromptCaches.modelMsgs.has("ses_x")).toBe(false)
      expect(PromptCaches.system.has("ses_x")).toBe(false)
      expect(PromptCaches.tools.has("ses_x")).toBe(false)
      expect(PromptCaches.request.has("ses_x")).toBe(false)
      expect(PromptCaches.souls.has("ses_x")).toBe(false)
      expect(PromptCaches.seen.has("ses_x")).toBe(false)
    })

    test("超过 TTL 的会话被回收，未超过的原样留着", () => {
      fresh()
      const t0 = 1_000_000_000_000
      seed("ses_cold")
      touchSession("ses_cold", t0)
      seed("ses_warm")
      touchSession("ses_warm", t0 + HOUR / 2)
      seed("ses_now")

      // 回收发生在「有人来 touch」的那一刻：这一轮里 ses_cold 已冷 90 分钟（超 TTL），
      // ses_warm 冷 60 分钟——恰好卡在边界上（<= TTL 判留），用来钉住边界不是 <。
      const evicted = touchSession("ses_now", t0 + HOUR * 1.5)

      expect(evicted).toEqual(["ses_cold"])
      expect(PromptCaches.system.has("ses_cold")).toBe(false)
      expect(PromptCaches.tools.has("ses_cold")).toBe(false)
      expect(PromptCaches.system.has("ses_warm")).toBe(true)
      expect(PromptCaches.system.has("ses_now")).toBe(true)
    })

    test("当前会话在 72 小时内保留热缓存，超过 72 小时直接续聊也要过期", () => {
      fresh()
      const t0 = 1_000_000_000_000
      seed("ses_self")
      touchSession("ses_self", t0)
      const evicted = touchSession("ses_self", t0 + 72 * HOUR)
      expect(evicted).toEqual([])
      expect(PromptCaches.system.has("ses_self")).toBe(true)
      expect(PromptCaches.msgPin.has("ses_self")).toBe(true)

      const now = t0 + 144 * HOUR + 1
      touchSession("ses_self", now)
      expect(PromptCaches.system.has("ses_self")).toBe(false)
      expect(PromptCaches.tools.has("ses_self")).toBe(false)
      expect(PromptCaches.msgPin.has("ses_self")).toBe(false)
      expect(PromptCaches.modelMsgs.has("ses_self")).toBe(false)
      expect(PromptCaches.request.has("ses_self")).toBe(false)
      expect(PromptCaches.souls.has("ses_self")).toBe(false)
      expect(PromptCaches.seen.get("ses_self")).toBe(now)
    })

    test("数量上限兜底：同一时刻堆到 33 个会话，最冷的被挤掉", () => {
      fresh()
      const t0 = 1_000_000_000_000
      for (let i = 0; i < 33; i++) {
        seed(`ses_${i}`)
        touchSession(`ses_${i}`, t0) // 同一时刻 => TTL 永远不触发，只能靠数量兜底
      }
      expect(PromptCaches.seen.size).toBe(32)
      expect(PromptCaches.system.has("ses_0")).toBe(false) // 最先进来的被挤掉
      expect(PromptCaches.system.has("ses_1")).toBe(true)
      expect(PromptCaches.system.has("ses_32")).toBe(true)
    })

    test("反复 touch 同一会话不会把别人挤掉", () => {
      fresh()
      const t0 = 1_000_000_000_000
      seed("ses_a")
      touchSession("ses_a", t0)
      seed("ses_b")
      for (let i = 0; i < 100; i++) touchSession("ses_b", t0 + i)
      expect(PromptCaches.seen.size).toBe(2)
      expect(PromptCaches.system.has("ses_a")).toBe(true)
    })
  })
})

// 261104 Red 压缩请求前缀复用的判据：只有同一会话、同一模型的主请求快照才可用；
// 快照缺失（冷启动/被回收）或模型切换时必须退回独立请求。
describe("request snapshot", () => {
  test("native compaction cannot borrow an expired request before the first touch", () => {
    const sessionID = "ses_expired_request"
    touchSession(sessionID, Date.now() - 73 * 3_600_000)
    recordRequest(sent(sessionID))
    expect(requestSnapshot(sessionID, "p/m")).toBeUndefined()
  })

  test("returns the snapshot only for the matching model", () => {
    const sessionID = "ses_snapshot_match"
    recordRequest({ ...sent(sessionID, "opencode-go/deepseek-v4.1-flash"), system: ["sys-a"] })
    expect(requestSnapshot(sessionID, "opencode-go/deepseek-v4.1-flash")?.system).toEqual(["sys-a"])
    expect(requestSnapshot(sessionID, "openai/gpt-6.1-sol")).toBeUndefined()
    PromptCaches.request.delete(sessionID)
  })

  test("dropSession clears the snapshot", () => {
    const sessionID = "ses_snapshot_drop"
    recordRequest(sent(sessionID, "m"))
    dropSession(sessionID)
    expect(requestSnapshot(sessionID, "m")).toBeUndefined()
  })
})

describe("sent request generation", () => {
  // 261104 回归：生产上 agent/tools 带函数与运行时内部结构，深拷贝会让每个请求
  // 都以「The object can not be cloned」失败。保留 schema 引用，不复制执行器。
  test("keeps the agent and tool schema without cloning live callbacks", () => {
    const sessionID = "ses_live_objects"
    const agent = { name: "build", mode: "primary", permission: [], options: {}, prompt: () => "runtime" } as unknown as RequestSnapshot["agent"]
    const tool = { description: "run", inputSchema: {}, execute: async () => "ok" } as unknown as Tool
    recordRequest({ ...sent(sessionID, "m"), agent, tools: { run: tool } })
    const snapshot = requestSnapshot(sessionID, "m")
    expect(snapshot?.agent.prompt).toBe(agent.prompt)
    expect(snapshot?.tools.run?.inputSchema).toBe(tool.inputSchema)
    expect(snapshot?.tools.run?.execute).toBeUndefined()
    expect(tool.execute).toBeDefined()
    expect(snapshot?.tools.run).not.toBe(tool)
    dropSession(sessionID)
  })

  test("never borrows the next-turn assembly cache", () => {
    const sessionID = "ses_generation"
    recordRequest(sent(sessionID, "m"))
    PromptCaches.modelMsgs.set(sessionID, new Map([
      ["m", { sessionID, modelKey: "m", messages: [{ role: "user", content: "unsent" }] }],
    ]))
    expect(requestSnapshot(sessionID, "m")).toBeDefined()
    expect("messages" in (requestSnapshot(sessionID, "m") ?? {})).toBe(false)
    expect(requestSnapshot(sessionID, "other")).toBeUndefined()
    dropSession(sessionID)
  })

  test("requires the same reasoning variant", () => {
    const sessionID = "ses_variant"
    recordRequest({ ...sent(sessionID, "m"), variant: "max" })
    expect(requestSnapshot(sessionID, "m", "max")).toBeDefined()
    expect(requestSnapshot(sessionID, "m", "high")).toBeUndefined()
    expect(requestSnapshot(sessionID, "m")).toBeUndefined()
    dropSession(sessionID)
  })
})

describe("overlayToolDefs", () => {
  test("a pinned JSON tool cannot replace the current provider's freeform input", () => {
    const current = { apply_patch: { type: "provider", inputSchema: { type: "string" } } }
    overlayToolDefs(current, new Map([["apply_patch", { description: "json", inputSchema: { type: "object" } }]]))
    expect(current.apply_patch).toEqual({ type: "provider", inputSchema: { type: "string" } })
  })

  test("read ranges follow PDF and media support on cold resume without unpinning compatible definitions", () => {
    const base = jsonSchema({ type: "object", properties: { filePath: { type: "string" } } })
    const media = jsonSchema({ type: "object", properties: { filePath: { type: "string" }, media: { type: "object" } } })
    const pages = jsonSchema({ type: "object", properties: { filePath: { type: "string" }, pages: { type: "string" } } })
    const both = jsonSchema({ type: "object", properties: { media: { type: "object" }, pages: { type: "string" } } })
    for (const [before, now] of [[base, media], [media, base], [base, base], [media, media], [base, pages], [media, both], [both, pages], [pages, pages]] as const) {
      const current = { read: { description: "live", inputSchema: now } }
      overlayToolDefs(current, new Map([["read", { description: "pinned", inputSchema: before }]]))
      expect(current.read.inputSchema).toBe(now)
      expect(current.read.description).toBe(before === now ? "pinned" : "live")
    }
  })

  test("run_code bindings and search_tools signature follow the same request across SDK size changes", () => {
    const defs = (compact: boolean) => ({
      run_code: { description: compact ? "lookup signature" : "inline bindings", inputSchema: {} },
      search_tools: { description: "search", inputSchema: { properties: compact ? { signature: {} } : {} } },
    })
    for (const compact of [true, false]) {
      const current = defs(compact)
      overlayToolDefs(current, new Map(Object.entries(defs(!compact))))
      expect(current).toEqual(defs(compact))
    }
  })

  test("pins static tool definitions from the first step", () => {
    const tools: Record<string, { description?: unknown; inputSchema?: unknown }> = {
      read: { description: "fresh read", inputSchema: { fresh: true } },
    }
    const cached = new Map([["read", { description: "pinned read", inputSchema: { pinned: true } }]])

    overlayToolDefs(tools, cached)

    expect(tools.read.description).toBe("pinned read")
    expect(tools.read.inputSchema).toEqual({ pinned: true })
  })

  // 261017 Red 回归：同一会话先要 answer:number、再要 name:string，第二次仍必须看到本轮 schema。
  test("keeps the current StructuredOutput schema from the request", () => {
    const current = { type: "object", properties: { name: { type: "string" } } }
    const tools: Record<string, { description?: unknown; inputSchema?: unknown }> = {
      StructuredOutput: { description: "fresh", inputSchema: current },
      read: { description: "fresh read", inputSchema: { fresh: true } },
    }
    const cached = new Map([
      ["StructuredOutput", { description: "pinned", inputSchema: { type: "object", properties: { answer: { type: "number" } } } }],
      ["read", { description: "pinned read", inputSchema: { pinned: true } }],
    ])

    overlayToolDefs(tools, cached)

    expect(tools.StructuredOutput.inputSchema).toEqual(current)
    // description 是静态字符串，仍然钉住
    expect(tools.StructuredOutput.description).toBe("pinned")
    // 普通工具的 schema 缓存行为不变
    expect(tools.read.inputSchema).toEqual({ pinned: true })
  })

  test("is a no-op for a session without cached defs", () => {
    const tools: Record<string, { description?: unknown; inputSchema?: unknown }> = {
      read: { description: "d", inputSchema: { a: 1 } },
    }
    overlayToolDefs(tools, undefined)
    expect(tools.read.inputSchema).toEqual({ a: 1 })
  })
})

test("a changed live contract replaces the pin without touching the execution binding", () => {
  const old = jsonSchema({ type: "object", required: ["query"] })
  const now = jsonSchema({ type: "object", required: ["path"] })
  const cached = new Map([["docs_lookup", { description: "old", inputSchema: old }]])
  const execute = (arg: { path: string }) => arg.path
  const current = { docs_lookup: { description: "live", inputSchema: now, execute } }
  expect(overlayToolDefs(current, cached, () => true)).toBe(true)
  expect(cached.get("docs_lookup")?.inputSchema).toBe(now)
  expect(current.docs_lookup.inputSchema).toBe(now)
  expect(current.docs_lookup.execute({ path: "a" })).toBe("a")
  expect(overlayToolDefs(current, cached, () => true)).toBe(false)
})

test("projection wrappers around a shared schema do not reserialize it on each continuation", () => {
  let reads = 0
  const schema = Object.freeze({ toJSON() { reads++; return { type: "object" } } })
  const tool = () => ({ description: "live", inputSchema: { jsonSchema: schema } })
  const cached = new Map([["docs", tool()]])
  expect(overlayToolDefs({ docs: tool() }, cached, () => true)).toBe(false)
  expect(reads).toBe(0)
})
