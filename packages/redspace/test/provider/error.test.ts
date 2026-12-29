import { describe, expect, test } from "bun:test"
import { APICallError, streamText } from "ai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { parseAPICallError, parseStreamError, terminalRateLimitGuidance } from "@/provider/error"
import { MessageV2 } from "@/session/message-v2"
import { SessionRetry } from "@/session/retry"
import { ProviderID } from "../../src/provider/schema"

const parse = (message: string) =>
  parseAPICallError({
    providerID: ProviderID.make("openai"),
    error: new APICallError({ message, url: "https://example.com/v1/chat", requestBodyValues: {} }),
  })

describe("parseAPICallError overflow detection", () => {
  test("recognizes established overflow messages", () => {
    expect(parse("prompt is too long: 210000 tokens > 200000 maximum").type).toBe("context_overflow")
    expect(parse("This model's maximum context length is 128000 tokens").type).toBe("context_overflow")
  })

  test("recognizes newer provider overflow wordings", () => {
    for (const msg of [
      "request_too_large",
      "Input exceeds the model's maximum context length of 32,768 tokens",
      "tokens in request more than max tokens allowed",
      "exceeds the maximum allowed input length of 65,536 tokens",
      "input (40000 tokens) is longer than the model's context length (32768 tokens)",
      "prompt has 12,345 tokens, but the configured context size is 8,192 tokens",
      "too many tokens",
      "token limit exceeded",
    ]) {
      expect(parse(msg).type).toBe("context_overflow")
    }
  })

  test("rate-limit style errors are not overflow even when they mention tokens", () => {
    for (const msg of [
      "rate limit: too many tokens per minute",
      "Too many requests, token limit exceeded for this minute",
      "throttling error: too many tokens",
      "service unavailable: token limit exceeded",
    ]) {
      expect(parse(msg).type).toBe("api_error")
    }
  })
})

// 260822 cc 网关请求体积超限 vs 上下文溢出
describe("parseAPICallError request-body limit", () => {
  const parse413 = (message: string, responseBody?: string) =>
    parseAPICallError({
      providerID: ProviderID.make("openai"),
      error: new APICallError({
        message,
        url: "https://example.com/v1/chat",
        requestBodyValues: {},
        statusCode: 413,
        responseBody,
      }),
    })

  // 官方 deepseek-harness 记录的线上措辞。压缩帮不上忙（图片载荷占大头），
  // 原样重发同一个超限请求体也不可能成功，所以必须归不可重试而不是 context_overflow。
  test("gateway body-size 413 is a non-retryable api_error, not context overflow", () => {
    const r = parse413("Failed to buffer the request body: length limit exceeded")
    expect(r.type).toBe("api_error")
    if (r.type === "api_error") {
      expect(r.isRetryable).toBe(false)
      expect(r.statusCode).toBe(413)
    }
  })

  test("other body-limit phrasings are recognized too", () => {
    for (const msg of ["Request body too large", "request payload too large", "body size limit exceeded"]) {
      expect(parse413(msg).type).toBe("api_error")
    }
  })

  // 明说了上下文的 413 仍按溢出处理——压缩确实是对的补救
  test("a 413 that names the context length is still context overflow", () => {
    expect(parse413("Request entity too large: context length exceeded").type).toBe("context_overflow")
  })

  // 裸 413（无 body，Cerebras/Mistral 常见）没有信息可判，维持原来的溢出启发式
  test("a bare 413 keeps the existing overflow heuristic", () => {
    expect(parse413("Payload Too Large").type).toBe("context_overflow")
  })
})

// 261103 Red 订阅额度耗尽是终止信号，不是可重试的限流。
describe("parseAPICallError subscription usage limits", () => {
  const parseBody = (opts: {
    message?: string
    statusCode?: number
    isRetryable?: boolean
    responseBody?: string
    responseHeaders?: Record<string, string>
    providerID?: string
  }) =>
    parseAPICallError({
      providerID: ProviderID.make(opts.providerID ?? "openai"),
      error: new APICallError({
        message: opts.message ?? "The usage limit has been reached",
        url: "https://example.com/v1/responses",
        requestBodyValues: {},
        statusCode: opts.statusCode,
        isRetryable: opts.isRetryable,
        responseBody: opts.responseBody,
        responseHeaders: opts.responseHeaders,
      }),
    })

  test("codex usage_limit_reached is terminal and carries the reset window", () => {
    const result = parseBody({
      statusCode: 429,
      isRetryable: true,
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
      responseHeaders: { "x-codex-primary-window-minutes": "300" },
    })

    expect(result.type).toBe("api_error")
    if (result.type !== "api_error") throw new Error("expected api_error")
    expect(result.isRetryable).toBe(false)
    expect(result.message).toContain("5 小时窗口")
    expect(result.message).toContain("重置")
    expect(result.message).toContain("已停止自动重试")
  })

  test("zhipu coding-plan usage-limit codes are terminal", () => {
    for (const code of ["1113", "1308", "1310", "1316", "1317", "1318", "1319", "1320", "1321"]) {
      const result = parseBody({
        providerID: "zhipuai-coding-plan",
        message: "您已达到使用上限",
        statusCode: 429,
        isRetryable: true,
        responseBody: JSON.stringify({ error: { code, message: "您已达到使用上限" } }),
      })
      expect(result.type).toBe("api_error")
      if (result.type !== "api_error") throw new Error("expected api_error")
      expect(result.isRetryable).toBe(false)
      expect(result.message).toContain("已停止自动重试")
    }
  })

  test("OpenCode quota windows retain the reset time and stop both HTTP and stream retries", () => {
    const body = {
      type: "error",
      error: { type: "GoUsageLimitError", message: "Subscription quota exceeded" },
      metadata: { limitName: "5 hour" },
    }
    const http = parseBody({
      statusCode: 429,
      isRetryable: true,
      responseBody: JSON.stringify(body),
      responseHeaders: { "retry-after": "19380" },
    })
    expect(http).toMatchObject({
      type: "api_error",
      isRetryable: false,
      message: expect.stringContaining("5 小时 23 分钟"),
    })
    expect(parseBody({
      statusCode: 429,
      responseBody: JSON.stringify(body),
      responseHeaders: { "Retry-After-Ms": "120000", "Retry-After": "19380" },
    })).toMatchObject({ isRetryable: false, message: expect.stringContaining("2 分钟后重置") })
    expect(parseStreamError(body)).toMatchObject({
      type: "api_error",
      isRetryable: false,
      message: expect.stringContaining("5 hour 额度已用尽"),
    })
    expect(parseStreamError({ type: "error", error: { type: "FreeUsageLimitError" } })).toMatchObject({
      type: "api_error",
      isRetryable: false,
      message: expect.stringContaining("免费额度已用尽"),
    })
  })

  test.each(["1302", 1305])("GLM code %s is retryable even when SDK marks the HTTP error terminal", (code) => {
    const responseBody = JSON.stringify({ error: { code, message: "Temporary upstream capacity" } })
    const result = parseBody({
      providerID: "zhipuai-coding-plan",
      message: "Temporary upstream capacity",
      statusCode: 400,
      isRetryable: false,
      responseBody,
      responseHeaders: { "retry-after": "4" },
    })

    expect(result).toMatchObject({
      type: "api_error",
      isRetryable: true,
      statusCode: 400,
      responseBody,
      responseHeaders: { "retry-after": "4" },
    })
    expect(parseBody({ providerID: "openai-compatible", statusCode: 400, isRetryable: false, responseBody })).toMatchObject({
      isRetryable: false,
    })
  })

  test("plain usage-limit wording on a 429 is terminal even without a code", () => {
    const result = parseBody({
      statusCode: 429,
      isRetryable: true,
      responseBody: JSON.stringify({ error: { message: "Usage limit reached for the past 5 hours" } }),
    })

    expect(result.type).toBe("api_error")
    if (result.type !== "api_error") throw new Error("expected api_error")
    expect(result.isRetryable).toBe(false)
  })
})

test.each([1302, "1305"])("GLM stream code %s survives SDK parsing and reaches the retry policy", async (code) => {
  const message = "Temporary upstream capacity"
  const provider = createOpenAICompatible({
    name: "zai",
    baseURL: "https://example.com/v1",
    fetch: Object.assign(
      async () =>
        new Response(`data: ${JSON.stringify({ error: { code, message } })}\n\ndata: [DONE]\n\n`, {
          headers: { "Content-Type": "text/event-stream" },
        }),
      { preconnect: () => undefined },
    ),
  })
  const stream = streamText({
    model: provider.chatModel("glm-fixture"),
    prompt: "hello",
    maxRetries: 0,
    onError: () => undefined,
  })
  for await (const event of stream.fullStream) {
    if (event.type !== "error") continue
    expect(event.error).toMatchObject({ code, message })
    const providerID = ProviderID.make("zai")
    expect(SessionRetry.retryable(MessageV2.fromError(event.error, { providerID }), providerID)).toEqual({ message })
    const other = ProviderID.make("openai-compatible")
    expect(SessionRetry.retryable(MessageV2.fromError(event.error, { providerID: other }), other)).toBeUndefined()
    return
  }
  throw new Error("expected an SDK stream error")
})

describe("parseAPICallError transient capacity refusals", () => {
  test("classifies prefill capacity refusal separately from quota exhaustion", () => {
    const result = parseAPICallError({
      providerID: ProviderID.make("openai"),
      error: new APICallError({
        message: "Upstream request failed: [prefill_cap_refused] the cell is at capacity; retry shortly",
        url: "https://example.com/v1/chat",
        requestBodyValues: {},
        statusCode: 429,
        isRetryable: true,
        responseBody: JSON.stringify({
          error: {
            code: "prefill_cap_refused",
            message: "the cell is at capacity; retry shortly",
          },
        }),
      }),
    })

    expect(result.type).toBe("api_error")
    if (result.type !== "api_error") throw new Error("expected api_error")
    expect(result.isRetryable).toBe(true)
    expect(result.message).toBe("Upstream model prefill capacity is temporarily full.")
    expect(result.message).not.toContain("quota")
  })

  test("preserves transient retry behavior for matching stream errors", () => {
    const result = parseStreamError({
      type: "error",
      error: {
        code: "prefill_cap_refused",
        message: "the cell is at capacity; retry shortly",
      },
    })

    expect(result).toMatchObject({
      type: "api_error",
      isRetryable: true,
      message: "Upstream model prefill capacity is temporarily full.",
    })
  })
})

// 261111 Red 流读到一半断开时 AI SDK 只给一句英文，用户看不出能不能重发。
describe("parseAPICallError stream failure wording", () => {
  test("rewrites the AI SDK stream-broken message", () => {
    const result = parse("Failed to process successful response")
    expect(result.type).toBe("api_error")
    if (result.type !== "api_error") throw new Error("expected api_error")
    expect(result.message).toContain("流式响应中断")
    expect(result.message).toContain("可直接重发")
  })

  test("rewrites the unreachable-API message", () => {
    const result = parse("Cannot connect to API: connect ECONNREFUSED 127.0.0.1:7897")
    expect(result.type).toBe("api_error")
    if (result.type !== "api_error") throw new Error("expected api_error")
    expect(result.message).toContain("无法连接 API")
    expect(result.message).toContain("ECONNREFUSED")
  })

  test("leaves provider business wording untouched", () => {
    const result = parse("Free usage exceeded")
    expect(result.type).toBe("api_error")
    if (result.type !== "api_error") throw new Error("expected api_error")
    expect(result.message).toBe("Free usage exceeded")
  })
})

// 261217 Red 终止型 429 给等待时刻或排查方向（上游 codex 618c41b905）。
describe("terminalRateLimitGuidance", () => {
  const now = Date.UTC(2026, 11, 17, 8, 0, 0)

  test("adds a UTC retry time from Retry-After seconds", () => {
    expect(
      terminalRateLimitGuidance(
        { message: "Too Many Requests", statusCode: 429, responseHeaders: { "retry-after": "125" } },
        now,
      ),
    ).toBe("Too Many Requests 请于 2026-12-17 08:02:05 UTC 后重试，或切换模型。")
  })

  test("honors millisecond headers and HTTP dates", () => {
    expect(
      terminalRateLimitGuidance(
        { message: "rate limited", statusCode: 429, responseHeaders: { "retry-after-ms": "2500" } },
        now,
      ),
    ).toBe("rate limited 请于 2026-12-17 08:00:03 UTC 后重试，或切换模型。")
    expect(
      terminalRateLimitGuidance(
        { message: "rate limited", statusCode: 429, responseHeaders: { "retry-after": "Thu, 17 Dec 2026 08:05:00 GMT" } },
        now,
      ),
    ).toBe("rate limited 请于 2026-12-17 08:05:00 UTC 后重试，或切换模型。")
  })

  test("falls back to generic advice without a usable Retry-After", () => {
    expect(terminalRateLimitGuidance({ message: "Too Many Requests", statusCode: 429 }, now)).toBe(
      "Too Many Requests 请稍后重试；若持续出现，请检查该供应商的速率限制。",
    )
    expect(
      terminalRateLimitGuidance(
        { message: "Too Many Requests", statusCode: 429, responseHeaders: { "retry-after": "not-a-date" } },
        now,
      ),
    ).toBe("Too Many Requests 请稍后重试；若持续出现，请检查该供应商的速率限制。")
  })

  test("keeps the original 429 when a retry deadline cannot be displayed", () => {
    for (const raw of ["10junk", "-1", "Infinity", "1e308", "9999999999999", "315576000000", "Thu, 17 Dec 2026 07:00:00 GMT"]) {
      const input = { message: "slow down", statusCode: 429, responseHeaders: { "retry-after": raw } }
      expect(terminalRateLimitGuidance(input, now)).toBe(terminalRateLimitGuidance({ ...input, responseHeaders: {} }, now))
    }
    expect(
      terminalRateLimitGuidance(
        { message: "slow down", statusCode: 429, responseHeaders: { "retry-after-ms": "Infinity", "retry-after": "5" } },
        now,
      ),
    ).toContain("08:00:05 UTC")
  })

  test("leaves non-429 and already-actionable quota messages untouched", () => {
    expect(terminalRateLimitGuidance({ message: "Server Error", statusCode: 500 }, now)).toBeUndefined()
    expect(
      terminalRateLimitGuidance(
        {
          message: "ChatGPT 订阅 5 小时窗口额度已用完。已停止自动重试，请切换模型或等待重置后继续。",
          statusCode: 429,
          responseHeaders: { "retry-after": "60" },
        },
        now,
      ),
    ).toBeUndefined()
  })
})
