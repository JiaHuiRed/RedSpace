import { describe, expect, test } from "bun:test"
import type { NamedError } from "@redcode-ai/core/util/error"
import { APICallError } from "ai"
import { Effect, Fiber, Schedule, Schema } from "effect"
import * as TestClock from "effect/testing/TestClock"
import { SessionRetry } from "../../src/session/retry"
import { MessageV2 } from "../../src/session/message-v2"
import { ProviderID } from "../../src/provider/schema"
import { StreamIdleTimeoutError } from "../../src/session/llm"
import { it } from "../lib/effect"

const providerID = ProviderID.make("test")
const retryProvider = "test"

function apiError(headers?: Record<string, string>): MessageV2.APIError {
  return Schema.decodeUnknownSync(MessageV2.APIError.Schema)(
    new MessageV2.APIError({
      message: "boom",
      isRetryable: true,
      responseHeaders: headers,
    }).toObject(),
  )
}

function wrap(message: unknown): ReturnType<NamedError["toObject"]> {
  return { name: "", data: { message } }
}

describe("session.retry.delay", () => {
  // 261107 Red 退避定版：首 3s、封顶 15s——瞬时容量拒绝快快重试，不再越等越久。
  test("caps exponential delay at 15 seconds with or without unrelated headers", () => {
    for (const error of [apiError(), apiError({ "content-type": "application/json" })]) {
      const delays = Array.from({ length: 5 }, (_, index) => SessionRetry.delay(index + 1, error))
      expect(delays).toEqual([3000, 6000, 12000, 15000, 15000])
    }
  })

  test("prefers retry-after-ms when shorter than exponential", () => {
    const error = apiError({ "retry-after-ms": "1500" })
    expect(SessionRetry.delay(4, error)).toBe(1500)
  })

  test("uses retry-after seconds when reasonable", () => {
    const error = apiError({ "retry-after": "30" })
    expect(SessionRetry.delay(3, error)).toBe(30000)
  })

  test("respects zero and decimal delays, but never accepts a numeric prefix", () => {
    expect(SessionRetry.delay(1, apiError({ "Retry-After-Ms": "0", "Retry-After": "5" }))).toBe(0)
    expect(SessionRetry.delay(1, apiError({ "retry-after": "0" }))).toBe(0)
    expect(SessionRetry.delay(1, apiError({ "retry-after-ms": "10ms", "retry-after": " 0.5001 " }))).toBe(501)
    for (const raw of ["10junk", "-1", "1e2", "9".repeat(400), " "]) {
      expect(SessionRetry.delay(1, apiError({ "retry-after": raw }))).toBe(3000)
    }
  })

  test("accepts http-date retry-after values", () => {
    const date = new Date(Date.now() + 20000).toUTCString()
    const error = apiError({ "retry-after": date })
    const d = SessionRetry.delay(1, error)
    expect(d).toBeGreaterThanOrEqual(19000)
    expect(d).toBeLessThanOrEqual(20000)
  })

  test("ignores invalid retry hints", () => {
    const error = apiError({ "retry-after": "not-a-number" })
    expect(SessionRetry.delay(1, error)).toBe(3000)
  })

  test("ignores malformed date retry hints", () => {
    const error = apiError({ "retry-after": "Invalid Date String" })
    expect(SessionRetry.delay(1, error)).toBe(3000)
  })

  test("ignores past date retry hints", () => {
    const pastDate = new Date(Date.now() - 5000).toUTCString()
    const error = apiError({ "retry-after": pastDate })
    expect(SessionRetry.delay(1, error)).toBe(3000)
  })

  // 260811 cc audit Y1：行为变更——retry-after 不再照单全收。此前上限是 2^31-1
  // （≈24.8 天），retry-after: 604800 会让会话静默睡一周；现在一律钳到
  // RETRY_MAX_DELAY（5 分钟，261107 Red 从 10 分钟收紧），更长的等待交给
  // RETRY_MAX_ATTEMPTS 尽早放弃。
  test("honors retry-after below the cap, clamps above it", () => {
    const error = apiError({ "retry-after": "50" })
    expect(SessionRetry.delay(1, error)).toBe(50000)

    const longError = apiError({ "retry-after-ms": "700000" })
    expect(SessionRetry.delay(1, longError)).toBe(SessionRetry.RETRY_MAX_DELAY)
  })

  it.effect("retries stop at the cap or as soon as a tool could have side effects", () =>
    Effect.gen(function* () {
      const error = apiError({ "retry-after-ms": "0" })
      const attempts: number[] = []
      const policy = (started: boolean) =>
        Schedule.toStepWithMetadata(SessionRetry.policy({
          provider: retryProvider,
          parse: Schema.decodeUnknownSync(MessageV2.APIError.Schema),
          toolsStarted: () => started,
          set: ({ attempt }) => Effect.sync(() => { attempts.push(attempt) }),
        }))
      const afterTool = yield* policy(true)
      expect((yield* Effect.exit(afterTool(error)))._tag).toBe("Failure")
      const beforeTool = yield* policy(false)
      for (let i = 0; i < SessionRetry.RETRY_MAX_ATTEMPTS; i++) yield* beforeTool(error)
      expect((yield* Effect.exit(beforeTool(error)))._tag).toBe("Failure")
      expect(attempts).toEqual(Array.from({ length: SessionRetry.RETRY_MAX_ATTEMPTS }, (_, i) => i + 1))
    }),
  )

  it.effect("the original stream timeout retries even when normalization loses its type", () =>
    Effect.gen(function* () {
      const timeout = new StreamIdleTimeoutError(120_000)
      const updates: { attempt: number; message: string }[] = []
      const step = yield* Schedule.toStepWithMetadata(
        SessionRetry.policy({
          provider: retryProvider,
          parse: (error) => MessageV2.fromError(error, { providerID }),
          set: (info) => Effect.sync(() => { updates.push(info) }),
        }),
      )
      const retry = yield* Effect.forkChild(step(timeout))
      yield* TestClock.adjust("3 seconds")
      yield* Fiber.join(retry)
      expect(updates).toEqual([expect.objectContaining({ attempt: 1, message: expect.stringContaining("重试") })])
    }),
  )
})

describe("session.retry.messagePreview", () => {
  test("exposes expand affordance at the same boundary as the preview", () => {
    expect(SessionRetry.messagePreview("x".repeat(80))).toEqual({
      message: "x".repeat(80),
      truncated: false,
    })
    expect(SessionRetry.messagePreview("x".repeat(81))).toEqual({
      message: `${"x".repeat(80)}...`,
      truncated: true,
    })
  })
})

describe("session.retry.retryable", () => {
  test("maps too_many_requests json messages", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { type: "too_many_requests" } }))
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "请求过于频繁" })
  })

  test("maps overloaded provider codes", () => {
    const error = wrap(JSON.stringify({ code: "resource_exhausted" }))
    expect(SessionRetry.retryable(error, retryProvider)).toEqual({ message: "供应商负载过高" })
  })

  test("does not retry unknown json messages", () => {
    const error = wrap(JSON.stringify({ error: { message: "no_kv_space" } }))
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("does not throw on numeric error codes", () => {
    const error = wrap(JSON.stringify({ type: "error", error: { code: 123 } }))
    const result = SessionRetry.retryable(error, retryProvider)
    expect(result).toBeUndefined()
  })

  test("returns undefined for non-json message", () => {
    const error = wrap("not-json")
    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  // 261108 Red RC 审计合并：三条明文限流用例形状全同（各自命中不同匹配分支），
  // test.each 一次覆盖三条分支。
  test.each([
    ["alibaba", "Upstream error from Alibaba: Request rate increased too quickly. To ensure system stability, please adjust your client logic to scale requests more smoothly over time."],
    ["generic rate limit", "Rate limit exceeded, please try again later"],
    ["too many requests", "Too many requests, please slow down"],
  ])("retries plain text rate limit errors (%s)", (_name, msg) => {
    expect(SessionRetry.retryable(wrap(msg), retryProvider)).toEqual({ message: msg })
  })

  test("does not retry context overflow errors", () => {
    const error = new MessageV2.ContextOverflowError({
      message: "Input exceeds context window of this model",
      responseBody: '{"error":{"code":"context_length_exceeded"}}',
    }).toObject()

    expect(SessionRetry.retryable(error, retryProvider)).toBeUndefined()
  })

  test("server failures override a false retry hint, bad requests do not", () => {
    for (const statusCode of [400, 500, 502, 503]) {
      const message = String(statusCode)
      const error = new MessageV2.APIError({
        message,
        statusCode,
        isRetryable: false,
        responseBody: statusCode === 500 ? JSON.stringify({ type: "api_error", message }) : undefined,
      }).toObject()
      expect(SessionRetry.retryable(error, retryProvider)).toEqual(statusCode === 400 ? undefined : { message })
    }
  })

  test.each(["FreeUsageLimitError", "GoUsageLimitError"])(
    "stops on %s even when the SDK marks 429 retryable",
    (type) => {
      const error = new MessageV2.APIError({
        message: "Usage exceeded",
        isRetryable: true,
        statusCode: 429,
        responseBody: JSON.stringify({ type: "error", error: { type } }),
      }).toObject()
      expect(SessionRetry.retryable(error, "opencode-go")).toBeUndefined()
    },
  )
})

describe("session.message-v2.fromError", () => {
  test("transport failures retain their cause and retry message", () => {
    for (const code of ["ECONNRESET", "ZlibError"]) {
      const error = Object.assign(new Error("upstream disconnected"), { code })
      const result = MessageV2.fromError(error, { providerID })
      if (!MessageV2.APIError.isInstance(result)) throw new Error("expected APIError")
      expect(result.data.metadata).toMatchObject({ code, message: error.message })
      expect(result.data.isRetryable).toBe(true)
      expect(SessionRetry.retryable(result, retryProvider)).toEqual({ message: result.data.message })
    }
  })

  test("marks OpenAI 404 status codes as retryable", () => {
    const error = new APICallError({
      message: "boom",
      url: "https://api.openai.com/v1/chat/completions",
      requestBodyValues: {},
      statusCode: 404,
      responseHeaders: { "content-type": "application/json" },
      responseBody: '{"error":"boom"}',
      isRetryable: false,
    })
    const result = MessageV2.fromError(error, { providerID: ProviderID.make("openai") })
    if (!MessageV2.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(true)
  })

  // 261103 Red 订阅额度耗尽：旧逻辑对 429 一路自动重试（真机一条消息空转 27 分钟），
  // 这里守住「归一化即不可重试」这条链，避免上游 parse 改动又把重试放回来。
  test("converts exhausted ChatGPT usage limits to a non-retryable APIError", () => {
    const error = new APICallError({
      message: "The usage limit has been reached",
      url: "https://chatgpt.com/backend-api/codex/responses",
      requestBodyValues: {},
      statusCode: 429,
      isRetryable: true,
      responseHeaders: {
        "x-codex-primary-window-minutes": "300",
        "x-codex-primary-reset-after-seconds": "12640",
      },
      responseBody: JSON.stringify({
        error: {
          type: "usage_limit_reached",
          message: "The usage limit has been reached",
          plan_type: "plus",
          limit_window_minutes: 300,
          resets_at: 1793423554,
          resets_in_seconds: 12640,
        },
      }),
    })
    const result = MessageV2.fromError(error, { providerID: ProviderID.make("openai") })

    if (!MessageV2.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(false)
    expect(result.data.message).toContain("5 小时窗口")
    expect(result.data.message).toContain("已停止自动重试")
    // 生产路径先拿原始错误判一次，再拿归一化结果判；两边都必须拒绝重试。
    expect(SessionRetry.retryable(error, "openai")).toBeUndefined()
    expect(SessionRetry.retryable(result, "openai")).toBeUndefined()
  })

  test("converts OpenAI server_error stream chunks to retryable APIError", () => {
    const result = MessageV2.fromError(
      {
        message: JSON.stringify({
          type: "error",
          sequence_number: 2,
          error: {
            type: "server_error",
            code: "server_error",
            message: "An error occurred while processing your request.",
            param: null,
          },
        }),
      },
      { providerID: ProviderID.make("openai") },
    )

    if (!MessageV2.APIError.isInstance(result)) throw new Error("expected APIError")
    expect(result.data.isRetryable).toBe(true)
    expect(SessionRetry.retryable(result, retryProvider)).toEqual({
      message: "An error occurred while processing your request.",
    })
  })
})
