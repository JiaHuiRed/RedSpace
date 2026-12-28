import { describe, expect, test } from "bun:test"
import { assess, isOverflow, level, usable } from "../../src/session/overflow"
import { maxOutputTokens, OUTPUT_TOKEN_CAP, OUTPUT_TOKEN_MAX } from "../../src/provider/transform"
import type { Config } from "../../src/config/config"
import type { Provider } from "../../src/provider/provider"

const cfg = {} as Config.Info

const model = (context: number, output: number, input?: number) =>
  ({
    id: "test-model",
    api: { id: "test-model" },
    limit: { context, output, ...(input ? { input } : {}) },
  }) as unknown as Provider.Model

const tokens = (total: number) => ({ input: total, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 }, total })

describe("overflow.isOverflow 触发边界", () => {
  test("无 total 时，cache.read 让用量从 67,999 达到 68,000", () => {
    const m = model(100_000, 32_000)
    const usage = (read: number) => ({ input: 60_000, output: 7_999, reasoning: 0, cache: { read, write: 0, miss: 0 } })
    expect(isOverflow({ cfg, model: m, tokens: usage(0) })).toBe(false)
    expect(isOverflow({ cfg, model: m, tokens: usage(1) })).toBe(true)
  })

  for (const [m, limit] of [
    [model(200_000, 10_000, 120_000), 110_000],
    [model(400_000, 128_000, 272_000), 252_000],
    [model(200_000, 32_000, 200_000), 180_000],
  ] as const) {
    test(`limit.input=${m.limit.input}、output=${m.limit.output} 时在 ${limit} 触发`, () => {
      expect(isOverflow({ cfg, model: m, tokens: tokens(limit - 1) })).toBe(false)
      expect(isOverflow({ cfg, model: m, tokens: tokens(limit) })).toBe(true)
    })
  }
})

describe("overflow.level 分级", () => {
  const m = model(116_000, 16_000)

  test("扣除输出预留后，在 60%、80%、100% 依次提示、裁剪和压缩", () => {
    for (const [count, expected] of [
      [0, "ok"],
      [59_999, "ok"],
      [60_000, "soft"],
      [79_999, "soft"],
      [80_000, "prune"],
      [99_999, "prune"],
      [100_000, "compact"],
      [120_000, "compact"],
    ] as const) {
      const input = { cfg, model: m, tokens: tokens(count) }
      expect(level(input), `${count} tokens`).toBe(expected)
      expect(isOverflow(input), `${count} tokens`).toBe(expected === "compact")
    }
  })

  test("auto:false 一律 ok，不做任何提示或裁剪", () => {
    const off = { compaction: { auto: false } } as Config.Info
    for (const count of [60_000, 80_000, 120_000]) {
      expect(level({ cfg: off, tokens: tokens(count), model: m })).toBe("ok")
    }
  })
})

describe("overflow.level 退化情形", () => {
  test("窗口未知时使用配置上限，未设上限时跳过压缩", () => {
    const m = model(0, 0)
    expect(level({ cfg, tokens: tokens(999_999), model: m })).toBe("ok")
    const capped = { compaction: { threshold: 400_000 } }
    expect(level({ cfg: capped, tokens: tokens(399_999), model: m })).toBe("prune")
    expect(assess({ cfg: capped, tokens: tokens(400_001), model: m })).toEqual({
      level: "compact", limit: 400_000, count: 400_001,
    })
  })

  test("已知窗口被预留量耗尽时立即触发压缩", () => {
    const m = model(100_000, 32_000, 10_000)
    expect(level({ cfg, tokens: tokens(1), model: m })).toBe("compact")
  })
})

// 260824 cc 输出预算改为按目录推导后的回归。数字取自实际模型目录，不是构造的。
describe("maxOutputTokens 按目录推导", () => {
  test("有 limit.input 时不夹 fraction —— step-3.7-flash 256K/256K 拿满 CAP", () => {
    // usable() 从 limit.input 中最多预留 20,000，不按上下文比例限制输出。
    expect(maxOutputTokens(model(256_000, 256_000, 256_000))).toBe(OUTPUT_TOKEN_CAP)
  })

  test("无 limit.input 但窗口够大时也拿满 —— x-preview-f-free 1M/131072", () => {
    expect(maxOutputTokens(model(1_000_000, 131_072))).toBe(OUTPUT_TOKEN_CAP)
  })

  test("不超过模型自己声明的 output —— deepseek-v4-flash 1048560/65536", () => {
    expect(maxOutputTokens(model(1_048_560, 65_536))).toBe(65_536)
  })

  test("context≈output 的模型被 fraction 夹住 —— kimi-k2.7-code 256K/256K 无 input", () => {
    expect(maxOutputTokens(model(256_000, 256_000))).toBe(64_000)
  })

  test("声明 output 低于下限时以声明值为准，绝不超发", () => {
    expect(maxOutputTokens(model(32_000, 8_000))).toBe(8_000)
  })

  test("目录没声明 output 时落到下限", () => {
    expect(maxOutputTokens(model(200_000, 0))).toBe(OUTPUT_TOKEN_MAX)
  })

  test("MiMo 的输出预算按模型目录和统一上限计算", () => {
    expect(maxOutputTokens(model(1_048_576, 131_072))).toBe(OUTPUT_TOKEN_CAP)
  })

  test("提高输出上限不会缩小 step 的 usable（limit.input 分支对其免疫）", () => {
    const step = model(256_000, 256_000, 256_000)
    expect(usable({ cfg, model: step })).toBe(256_000 - 20_000)
  })
})
