import { describe, expect, test } from "bun:test"
import type { AssistantMessage, Message } from "@redcode-ai/sdk/v2/client"
import {
  contextUsageTier,
  getSessionContextMetrics,
  sessionTokenTotals,
} from "./session-context-metrics"

describe("contextUsageTier", () => {
  test.each([
    [undefined, 0],
    [319_999, 0],
    [320_000, 1],
    [359_999, 1],
    [360_000, 2],
    [399_999, 2],
    [400_000, 3],
  ] as const)("maps %s tokens to tier %s", (window, expected) => {
    expect(contextUsageTier(window)).toBe(expected)
  })
})

const assistant = (
  id: string,
  tokens: { input: number; output: number; reasoning: number; read: number; write: number },
  cost: number,
  providerID = "openai",
  modelID = "gpt-4.1",
) => {
  return {
    id,
    role: "assistant",
    providerID,
    modelID,
    cost,
    tokens: {
      input: tokens.input,
      output: tokens.output,
      reasoning: tokens.reasoning,
      cache: {
        read: tokens.read,
        write: tokens.write,
      },
    },
    time: { created: 1 },
  } as unknown as AssistantMessage
}

const user = (id: string) => {
  return {
    id,
    role: "user",
    cost: 0,
    time: { created: 1 },
  } as unknown as Message
}

describe("getSessionContextMetrics", () => {
  test("total、cost 和显示名来自有累计用量、无真实窗口的历史", () => {
    const messages = [
      user("u1"),
      assistant("a1", { input: 0, output: 0, reasoning: 0, read: 0, write: 0 }, 0.5),
      assistant("a2", { input: 300, output: 100, reasoning: 50, read: 25, write: 25 }, 1.25),
    ]
    const providers = [
      {
        id: "openai",
        name: "OpenAI",
        models: {
          "gpt-4.1": {
            name: "GPT-4.1",
            limit: { context: 1000 },
          },
        },
      },
    ]

    const metrics = getSessionContextMetrics(messages, providers)

    expect(metrics.totalCost).toBe(1.75)
    expect(metrics.context?.message.id).toBe("a2")
    expect(metrics.context?.total).toBe(500) // 累计：两条 assistant 的各项之和
    // 260819 cc 这里原来断言 usage===50，即 total(500)/limit(1000)——那是「会话累计 / 窗口」，
    // 长会话下会到几百上千 %。现在 usage 只认最后一条的 tokens.context；本用例的 fixture
    // 没有该字段，所以是 null（UI 侧整块不显示，等下一轮请求写入）。
    expect(metrics.context?.window).toBeUndefined()
    expect(metrics.context?.usage).toBeNull()
    expect(metrics.context?.providerLabel).toBe("OpenAI")
    expect(metrics.context?.modelLabel).toBe("GPT-4.1")
  })

  test("preserves fallback labels and null usage when model metadata is missing", () => {
    const messages = [assistant("a1", { input: 40, output: 10, reasoning: 0, read: 0, write: 0 }, 0.1, "p-1", "m-1")]
    const providers = [{ id: "p-1", models: {} }]

    const metrics = getSessionContextMetrics(messages, providers)

    expect(metrics.context?.providerLabel).toBe("p-1")
    expect(metrics.context?.modelLabel).toBe("m-1")
    expect(metrics.context?.limit).toBeUndefined()
    expect(metrics.context?.usage).toBeNull()
  })

  test("recomputes when message array is mutated in place", () => {
    const messages = [assistant("a1", { input: 10, output: 10, reasoning: 10, read: 10, write: 10 }, 0.25)]
    const providers = [{ id: "openai", models: {} }]

    const one = getSessionContextMetrics(messages, providers)
    messages.push(assistant("a2", { input: 100, output: 20, reasoning: 0, read: 0, write: 0 }, 0.75))
    const two = getSessionContextMetrics(messages, providers)

    expect(one.context?.message.id).toBe("a1")
    expect(two.context?.message.id).toBe("a2")
    expect(two.totalCost).toBe(1)
  })

  test("returns empty metrics when inputs are undefined", () => {
    const metrics = getSessionContextMetrics(undefined, undefined)

    expect(metrics.totalCost).toBe(0)
    expect(metrics.context).toBeUndefined()
  })
})

// 260930 Red 币种按贡献金额判定 + 会话行聚合覆盖。真实事故：step5（人民币计价）与
// GLM 套餐（cost 恒 0、无币种标记）混用，最后一条是 GLM → 按 USD 兜底，
// ¥69.21 被显示成 ¥465.12（×6.72）。
describe("费用币种与全量聚合", () => {
  const providers = [
    {
      id: "stepfun-step-plan",
      name: "Step Plan",
      models: {
        "step-5-preview": {
          name: "Step 5",
          limit: { context: 1_000_000 },
          cost: { currency: "CNY" },
        },
      },
    },
    {
      id: "zhipuai-coding-plan",
      name: "GLM Plan",
      models: {
        "glm-5.3-flash": {
          name: "GLM Flash",
          limit: { context: 200_000 },
        },
      },
    },
  ] as any[]

  test("免费套餐模型是最后一条时，币种仍按真实花费的贡献者判定", () => {
    const messages = [
      assistant(
        "a1",
        { input: 2_000, output: 500, reasoning: 0, read: 90_000, write: 0 },
        69.21,
        "stepfun-step-plan",
        "step-5-preview",
      ),
      assistant(
        "a2",
        { input: 100, output: 50, reasoning: 0, read: 1_000, write: 0 },
        0,
        "zhipuai-coding-plan",
        "glm-5.3-flash",
      ),
    ]

    const metrics = getSessionContextMetrics(messages, providers)

    expect(metrics.totalCost).toBe(69.21)
    expect(metrics.costCurrency).toBe("CNY")
    // 最后一轮的模型展示不跟着变：context 仍描述最近一条（GLM）
    expect(metrics.context?.message.id).toBe("a2")
    expect(metrics.context?.modelLabel).toBe("GLM Flash")
  })

  test("会话行聚合覆盖子集：费用与累计 token 用全量账", () => {
    const messages = [assistant("a1", { input: 300, output: 100, reasoning: 50, read: 25, write: 25 }, 1.25)]
    const aggregate = {
      cost: 69.2146,
      tokens: { input: 2_884_114, output: 674_975, reasoning: 0, cache: { read: 101_503_744, write: 0 } },
    }

    const metrics = getSessionContextMetrics(messages, providers, aggregate)

    expect(metrics.totalCost).toBe(69.2146)
    expect(metrics.context?.total).toBe(105_062_833)
    // 窗口/速率仍来自已加载消息（聚合行没有这些字段）
    expect(metrics.context?.message.id).toBe("a1")
  })

  test("消息尚未加载时聚合费用仍走早退路径", () => {
    const metrics = getSessionContextMetrics([], providers, {
      cost: 12.34,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 0 } },
    })

    expect(metrics.totalCost).toBe(12.34)
    expect(metrics.context).toBeUndefined()
  })

  // 260930 Red 聚合桶是新的唯一权威。三个用例对应旧启发式的三个死法：
  // 窗口为空、窗口只剩免费模型（无币种标记 → 旧代码兜底 USD）、双币种混算。
  test("窗口为空时聚合桶定币种，不退回 USD 兜底", () => {
    const metrics = getSessionContextMetrics([], providers, {
      cost: 69.21,
      costCny: 69.21,
      costUsd: 0,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 0 } },
    })

    expect(metrics.totalCost).toBe(69.21)
    expect(metrics.costBuckets).toEqual({ cny: 69.21, usd: 0 })
    expect(metrics.context).toBeUndefined()
  })

  test("窗口只剩免费模型时，聚合桶 CNY 优先于消息窗口启发式", () => {
    // 旧路径：窗口内唯一模型无 currency 标记 → 兜底 USD → ¥69.21 显示成 ¥465.12。
    // 事故发生在会话中途换模型之后，这一步就是那次事故本身。
    const messages = [
      assistant(
        "a1",
        { input: 2_000, output: 500, reasoning: 0, read: 90_000, write: 0 },
        0,
        "zhipuai-coding-plan",
        "glm-5.3-flash",
      ),
    ]
    const metrics = getSessionContextMetrics(messages, providers, {
      cost: 69.21,
      costCny: 69.21,
      costUsd: 0,
      tokens: { input: 2, output: 3, reasoning: 0, cache: { read: 4, write: 0 } },
    })

    expect(metrics.costCurrency).toBe("USD") // 旧启发式的答案（留着证明它仍然是兜底）
    expect(metrics.costBuckets).toEqual({ cny: 69.21, usd: 0 }) // 桶优先，展示层走桶
  })

  test("双币种分桶保留两桶原值，不合并成单一数字", () => {
    const metrics = getSessionContextMetrics([], providers, {
      cost: 69.51,
      costCny: 69.21,
      costUsd: 0.3,
      tokens: { input: 1, output: 2, reasoning: 0, cache: { read: 3, write: 0 } },
    })

    expect(metrics.costBuckets).toEqual({ cny: 69.21, usd: 0.3 })
    // 总和仍与总账一致，展示层据此渲染「¥69.21 + $0.30」
    expect(metrics.costBuckets!.cny + metrics.costBuckets!.usd).toBeCloseTo(metrics.totalCost, 10)
  })

  test("未回填的旧行（两桶皆 undefined）才走旧启发式", () => {
    const messages = [
      assistant(
        "a1",
        { input: 100, output: 50, reasoning: 0, read: 1_000, write: 0 },
        69.21,
        "stepfun-step-plan",
        "step-5-preview",
      ),
    ]
    const metrics = getSessionContextMetrics(messages, providers, { cost: 69.21 })

    expect(metrics.costBuckets).toBeUndefined()
    expect(metrics.costCurrency).toBe("CNY")
  })
})

// 261203 Red GUI Context 胶囊折叠摘要与展开 stats 共用 sessionTokenTotals：本会话读会话行
// 聚合（全量账），子代理读 session.children 全量行。回归钉住两者相加，以及聚合缺失时不
// 拿子代理单独冒充总量（已加载消息子集不参与总量）。
describe("sessionTokenTotals", () => {
  const aggregate = {
    tokens: { input: 1_000, output: 500, reasoning: 0, cache: { read: 10_000, write: 0 } },
  }
  const children = [
    { tokens: { input: 100, output: 50, reasoning: 0, cache: { read: 200, write: 0 } } },
    { tokens: { input: 10, output: 5, reasoning: 5, cache: { read: 20, write: 10 } } },
    {},
  ]

  test("子代理行并入合计，本会话仍用会话行聚合而不是已加载消息", () => {
    const messages = [assistant("a1", { input: 10, output: 10, reasoning: 0, read: 0, write: 0 }, 0)]
    const ctx = getSessionContextMetrics(messages, [], aggregate).context!
    expect(ctx.total).toBe(11_500) // 不是已加载消息的 20
    expect(sessionTokenTotals(ctx.total, children)).toEqual({
      session: 11_500,
      subagent: 400,
      total: 11_900,
    })
  })

  test("没有子代理行时合计就是本会话", () => {
    expect(sessionTokenTotals(1_234, [])).toEqual({ session: 1_234, subagent: 0, total: 1_234 })
  })

  test("本会话聚合缺失时 total 保持 undefined，不把子代理单独当成总量", () => {
    expect(sessionTokenTotals(undefined, children)).toEqual({ session: undefined, subagent: 400, total: undefined })
  })
})

// 260819 cc audit：usage 原来是「会话累计 / 窗口」，长会话下能到 1500%，而 ProgressCircle
// 内部钳到 [0,100]，那个圈从超过一个窗口起就永远是满的。改用 tokens.context。
describe("上下文窗口口径", () => {
  const withContext = (id: string, ctx: number | undefined, read: number) =>
    ({
      id,
      role: "assistant",
      providerID: "openai",
      modelID: "gpt-4.1",
      cost: 0,
      tokens: {
        input: 1_000,
        output: 500,
        reasoning: 0,
        ...(ctx === undefined ? {} : { context: ctx }),
        cache: { read, write: 0 },
      },
      time: { created: 1 },
    }) as unknown as Message

  const providers = [{ id: "openai", models: { "gpt-4.1": { limit: { context: 100_000 } } } }] as any[]

  test("usage 用最后一条的 tokens.context，不随会话累计涨", () => {
    // 三轮累计远超窗口（每轮 input+output+read = 41.5k，三轮 124.5k > 100k），
    // 但每一刻真实上下文只有 40k
    const msgs = [withContext("a", 40_000, 40_000), withContext("b", 40_000, 40_000), withContext("c", 40_000, 40_000)]
    const m = getSessionContextMetrics(msgs, providers).context!
    expect(m.window).toBe(40_000)
    expect(m.usage).toBe(40) // 修复前是 (124500/100000)*100 = 125
    expect(m.total).toBeGreaterThan(100_000) // total 仍是累计，标签本来就对，不动
  })

  // 260819 cc 档位由服务端算好随消息发来，metrics 只负责透传（GUI 的圈按它着色，纯装饰）
  test("level 透传自最后一条 assistant 的 contextLevel", () => {
    const withLevel = { ...(withContext("a", 40_000, 10_000) as any), contextLevel: "prune" }
    expect(getSessionContextMetrics([withLevel], providers).context!.level).toBe("prune")
  })

  test("历史消息没有 contextLevel 时 level 为空（圈保持默认色）", () => {
    expect(getSessionContextMetrics([withContext("a", 40_000, 10_000)], providers).context!.level).toBeUndefined()
  })

  test("窗口数缺失时 usage 为空但 window 仍给出", () => {
    const noLimit = [{ id: "openai", models: { "gpt-4.1": { limit: {} } } }] as any[]
    const m = getSessionContextMetrics([withContext("a", 40_000, 10_000)], noLimit).context!
    expect(m.window).toBe(40_000)
    expect(m.usage).toBeNull()
  })
})

describe("getSessionContextMetrics — 最近完成的一步", () => {
  const tokens = { input: 10, output: 60, reasoning: 40, read: 0, write: 0 }
  const detailed = {
    ...assistant("a1", tokens, 0),
    time: {
      created: 1_000, firstChunk: 1_100, firstOutput: 1_500, firstText: 2_000,
      generationMs: 1_000, toolMs: 1_800, completed: 4_000,
    },
  }

  test("跳过摘要、无输出和流式消息；生成与整步都含推理，工具重叠不扣减", () => {
    const ctx = getSessionContextMetrics([
      detailed,
      { ...assistant("summary", tokens, 0), summary: true, time: { created: 4_000, completed: 5_000 } },
      { ...assistant("empty", { ...tokens, output: 0, reasoning: 0 }, 0), time: { created: 5_000, completed: 6_000 } },
      { ...assistant("streaming", tokens, 0), time: { created: 6_000 } },
    ]).context
    expect(ctx?.message.id).toBe("streaming")
    expect(ctx?.speed).toEqual({
      firstEventMs: 100, firstOutputMs: 500, firstTextMs: 1_000,
      generationMs: 1_000, generationRate: 100, toolMs: 1_800, stepMs: 3_000, stepRate: 33.3,
    })
  })

  test("最近一步只有总耗时，也不从上一条借用细分数据", () => {
    const ctx = getSessionContextMetrics([
      detailed,
      { ...assistant("legacy", tokens, 0), time: { created: 4_000, completed: 6_000 } },
    ]).context
    expect(ctx?.speed?.stepRate).toBe(50)
    expect(ctx?.speed?.firstEventMs).toBeUndefined()
    expect(ctx?.speed?.generationRate).toBeUndefined()
    expect(ctx?.speed?.toolMs).toBeUndefined()
  })

  test("没有完成时间时不显示速度", () => {
    expect(getSessionContextMetrics([assistant("a1", tokens, 0)]).context?.speed).toBeUndefined()
  })
})
