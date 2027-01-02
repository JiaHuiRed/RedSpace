import type { ApiError, AssistantMessage, EventSessionError } from "@redcode-ai/sdk/v2/client"
import { describe, expect, test } from "bun:test"
import { guiV2Locale } from "./strings"
import { turnFailure } from "./turn-failure"

function api(data: Partial<ApiError["data"]>): ApiError {
  return { name: "APIError", data: { message: "Request failed", isRetryable: false, ...data } }
}

describe("turnFailure", () => {
  test("live and stored failures share localized guidance without diagnostic data", () => {
    const cases = [
      [{ name: "ProviderAuthError", data: { providerID: "private", message: "sk-private" } }, "auth", /登录|sign in/i],
      [api({ statusCode: 402, message: "Insufficient Balance" }), "balance", /充值|top up/i],
      [api({ statusCode: 429, isRetryable: true }), "rate", /稍后|later/i],
      [
        api({ statusCode: 429, responseBody: '{"error":{"type":"usage_limit_reached"}}' }),
        "quota",
        /重置|reset/i,
      ],
      [{ name: "ContextOverflowError", data: { message: "private" } }, "context", /新会话|new session/i],
    ] as const satisfies readonly (readonly [NonNullable<AssistantMessage["error"]>, string, RegExp])[]
    for (const [error, kind, action] of cases) {
      const live: EventSessionError["properties"] = { sessionID: "ses_test", error }
      const failure = turnFailure(live.error)
      expect(failure?.kind).toBe(kind)
      expect(failure?.title).toMatch(guiV2Locale === "zh" ? /[\u4e00-\u9fff]/ : /[A-Za-z]/)
      expect(failure?.hint).toMatch(action)
      expect(JSON.stringify(failure)).not.toMatch(/private|Request failed|usage_limit_reached/)
    }
  })

  test("uses provider status and business fields, not a dump of the response", () => {
    const error = api({
      statusCode: 401,
      message: "Incorrect API key: sk-private",
      responseHeaders: { authorization: "Bearer test" },
      responseBody: '{"error":{"message":"private"}}',
      metadata: { url: "https://private.test" },
    })
    expect(turnFailure(error)).toEqual(turnFailure(api({ statusCode: 401 })))
    expect(turnFailure(error)?.kind).toBe("auth")
    expect(turnFailure(api({ responseBody: '{"error":{"code":"invalid_api_key"}}' }))?.kind).toBe("auth")
    expect(turnFailure(api({ responseBody: '{"error":{"message":"Insufficient Balance"}}' }))?.kind).toBe("balance")
    expect(turnFailure(api({ message: "账户余额不足" }))?.kind).toBe("balance")
    expect(turnFailure(api({ responseBody: '{"code":"insufficient_balance"}' }))?.kind).toBe("balance")
    expect(turnFailure(api({ responseBody: '{"error":{"code":"1113"}}' }))?.kind).toBe("balance")
  })

  test("window and plan limits outrank balance wording and HTTP 429", () => {
    for (const detail of [{ type: "FreeUsageLimitError" }, { code: "insufficient_quota" }, { code: "1316" }]) {
      const responseBody = JSON.stringify({ error: { ...detail, message: "额度耗尽且余额不足" } })
      expect(turnFailure(api({ statusCode: 429, responseBody }))?.kind).toBe("quota")
    }
    expect(turnFailure(api({ statusCode: 429, message: "ChatGPT 订阅5 小时窗口额度已用完" }))?.kind).toBe("quota")
    expect(turnFailure(api({ statusCode: 429, message: "usage_limit_reached: try again tomorrow" }))?.kind).toBe("quota")
    expect(turnFailure(api({ statusCode: 429, responseBody: "<html>" }))?.kind).toBe("rate")
    expect(turnFailure(api({ message: "rate_limit_exceeded: Slow down" }))?.kind).toBe("rate")
  })

  test("keeps the server's terminal reset and retry times, not the raw plan or provider text", () => {
    for (const [message, expected] of [
      ["ChatGPT 订阅5 小时窗口额度已用完（private 套餐），将于 18:25 重置（约 2 小时 后）。已停止自动重试，请切换模型或等待重置后继续。", /18:25/],
      ["免费额度已用尽，约 15 分钟后重置。已停止自动重试。", /15 (?:分钟|min)/],
      ["免费额度已用尽，约 不到 1 分钟后重置。已停止自动重试。", /不到 1 分钟|less than a minute/],
      ["ChatGPT 订阅额度已用完，将于 18:25 重置（约 不到 1 分钟 后）。已停止自动重试。", /18:25.*(?:不到 1 分钟|less than a minute)/],
      ["ChatGPT 订阅7 天窗口额度已用完，约 1 天 2 小时 后重置。已停止自动重试，请切换模型或等待重置后继续。", /1 (?:天|d) 2 (?:小时|h)/],
      ["private 请于 2027-01-01 08:00:30 UTC 后重试，或切换模型。", /2027-01-01 08:00:30 UTC/],
      ["您已达到每周/每月使用上限，您的限额将在 2027-01-02 23:29:52 重置。", /2027-01-02 23:29:52/],
    ] as const) {
      const result = turnFailure(api({ statusCode: 429, message }))
      expect(result?.hint).toMatch(expected)
      expect(result?.hint).not.toContain("private")
    }
    const message = "ChatGPT 订阅7 天窗口额度已用完，将于 18:25 重置（约 3 天 2 小时 后）。已停止自动重试。"
    const failure = turnFailure(api({ message, statusCode: 429 }))
    expect(failure?.title).toMatch(/7 天窗口|7-day window/)
    expect(failure?.hint).toMatch(/18:25.*3 (?:天|d) 2 (?:小时|h)/)
    expect(failure?.hint).toMatch(/停止自动重试|Automatic retries stopped/)
  })

  test("does not infer a cause from unrelated statuses, numbers, cancellations or arbitrary text", () => {
    for (const error of [
      undefined,
      null,
      "401",
      { cause: { status: 401 } },
      { name: "MessageAbortedError", data: { message: "Insufficient Balance" } },
      { name: "UnknownError", data: { message: "401 invalid_api_key" } },
      { name: "MessageOutputLengthError", data: {} },
      api({ message: "request 401 failed at line 1113; 429 tokens" }),
      api({ statusCode: 403, message: "Permission denied" }),
      api({ statusCode: 401, responseBody: '{"error":{"type":"permission_error"}}' }),
      api({ statusCode: 402, message: "Payment Required" }),
      api({ statusCode: 413, message: "Request body too large" }),
      api({ responseBody: '{"request":{"message":"Insufficient Balance"}}' }),
    ]) expect(turnFailure(error)).toBeUndefined()
  })
})
