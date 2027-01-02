import { errorDetail } from "./session-error"
import { createTranslator, guiV2Locale } from "./strings"

const t = createTranslator({
  en: {
    auth: "Model provider authentication failed",
    authHint: "Sign in to the provider again or check your API key.",
    balance: "Insufficient provider balance",
    balanceHint: "Check your provider account and top up if needed, or switch models.",
    quota: "Usage limit reached",
    quotaHint: "Check your plan and when your quota resets, or switch models.",
    quotaAt: "Your quota resets at {time}. Wait for the reset or switch models.",
    quotaIn: "Your quota resets in about {time}. You can also switch models.",
    quotaSoon: "Your quota resets in less than a minute. You can also switch models.",
    stopped: "Automatic retries stopped. ",
    rate: "Too many requests to the model provider",
    rateHint: "Try again later or switch models.",
    rateAt: "Try again after {time} or switch models.",
    context: "This conversation exceeds the model’s context window",
    contextHint: "Shorten your message, start a new session, or choose a model with a larger context window.",
  },
  zh: {
    auth: "模型供应商鉴权失败",
    authHint: "请重新登录供应商账号，或检查 API 密钥。",
    balance: "供应商账户余额不足",
    balanceHint: "请核对账户余额并按需充值，或切换模型。",
    quota: "已达到用量上限",
    quotaHint: "请查看套餐额度和重置时间，或切换模型。",
    quotaAt: "额度将于 {time} 重置。请等待重置或切换模型。",
    quotaIn: "额度将在约 {time} 后重置。也可以切换模型。",
    quotaSoon: "额度将在不到 1 分钟后重置。也可以切换模型。",
    stopped: "已停止自动重试。",
    rate: "模型请求过于频繁",
    rateHint: "请稍后重试，或切换模型。",
    rateAt: "请于 {time} 后重试，或切换模型。",
    context: "对话超出模型的上下文长度",
    contextHint: "请缩短消息、新建会话，或切换到支持更长上下文的模型。",
  },
})

type Kind = "auth" | "balance" | "quota" | "rate" | "context"

export function turnFailure(error: unknown) {
  const kind = classify(error)
  if (!kind) return
  const raw = record(error) && record(error.data) ? error.data.message : undefined
  const message = typeof raw === "string" ? raw : ""
  const window = kind === "quota" && /^ChatGPT 订阅\s*(\d{1,6}) (天|小时|分钟)窗口/.exec(message)
  let title = t(kind)
  if (window) {
    const unit = window[2] === "小时" ? "hour" : window[2] === "天" ? "day" : "minute"
    title += guiV2Locale === "zh" ? `（${window[1]} ${window[2]}窗口）` : ` (${window[1]}-${unit} window)`
  }
  const stopped = (kind === "quota" || kind === "balance") && message.includes("已停止自动重试")
  const hint = timingHint(kind, message) ?? t(`${kind}Hint`)
  return { kind, title, hint: stopped ? t("stopped") + hint : hint }
}

// Keep the send receipt's plain-text detail in sync with the two visible alerts.
export function describeTurnError(error: unknown) {
  const failure = turnFailure(error)
  const message = failure ? `${failure.title} ${failure.hint}` : errorDetail(error) ?? ""
  return { failure, message }
}

// provider/error.ts computes these once when the request stops. Do not replay
// Retry-After against today's clock or echo the surrounding provider text.
function timingHint(kind: Kind, message: string) {
  if (kind === "rate") {
    const time = /请于 (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC) 后重试/.exec(message)?.[1]
    if (time) return t("rateAt", { time })
  }
  if (kind !== "quota") return
  const time = /(?:将于|将在) ((?:\d{4}-\d\d-\d\d )?\d\d:\d\d(?::\d\d)?) 重置/.exec(message)?.[1]
  if (/约 不到 1 分钟 ?后(?:重置|）)/.test(message)) {
    if (!time) return t("quotaSoon")
    return t("quotaAt", { time: time + (guiV2Locale === "zh" ? "（不到 1 分钟后）" : " (in less than a minute)") })
  }
  const raw = /约 (\d{1,6} (?:天|小时|分钟)(?: \d{1,6} (?:小时|分钟))?) ?后(?:重置|）)/.exec(message)?.[1]
  const duration = guiV2Locale === "zh" ? raw : raw?.replace("天", "d").replace("小时", "h").replace("分钟", "min")
  if (time) {
    const offset = !duration ? "" : guiV2Locale === "zh" ? `（约 ${duration} 后）` : ` (in about ${duration})`
    return t("quotaAt", { time: time + offset })
  }
  if (duration) return t("quotaIn", { time: duration })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// Only inspect a small error envelope. Provider messages can themselves contain the raw body or a key.
function providerDetail(body: unknown) {
  if (typeof body !== "string" || body.length > 64 * 1024) return
  try {
    const value: unknown = JSON.parse(body)
    if (record(value)) return record(value.error) ? value.error : value
  } catch {
    // Gateways also return HTML or truncated JSON.
  }
}

function classify(error: unknown): Kind | undefined {
  if (!record(error)) return
  if (error.name === "ProviderAuthError") return "auth"
  if (error.name === "ContextOverflowError") return "context"
  if (error.name !== "APIError" || !record(error.data)) return

  const data = error.data
  const detail = providerDetail(data.responseBody)
  const message = typeof detail?.message === "string" ? detail.message : data.message
  // OpenAI Responses streams can retain just "code: message" rather than a JSON envelope.
  const prefix = typeof message === "string" ? /^([a-z_]+):/.exec(message)?.[1] : undefined
  const codes = [detail?.code, detail?.type, record(data.metadata) ? data.metadata.code : undefined, prefix]
  const has = (...values: string[]) => codes.some((code) => typeof code === "string" && values.includes(code))
  if (data.statusCode === 403 || has("permission_error", "permission_denied", "insufficient_permissions")) return
  // Match provider/error.ts: some GLM window limits also mention a lack of extra balance.
  if (has("usage_limit_reached", "GoUsageLimitError", "FreeUsageLimitError", "insufficient_quota", "quota_exceeded"))
    return "quota"
  if (has("1308", "1310", "1316", "1317", "1318", "1319", "1320", "1321")) return "quota"
  if (has("1113", "insufficient_balance")) return "balance"
  if (has("context_length_exceeded", "model_context_window_exceeded")) return "context"
  if (has("rate_limit_exceeded", "rate_limit_error")) return "rate"
  if (data.statusCode === 401 || has("invalid_api_key", "authentication_error")) return "auth"

  if (typeof message === "string") {
    if (
      /usage limit (?:has been )?(?:reached|exceeded)|exceeded your current quota|使用上限|额度已?(?:用完|用尽|耗尽)/i.test(message)
    )
      return "quota"
    if (/^(?:Payment Required:\s*)?(?:insufficient balance\b|(?:账户|账号)?余额不足)/i.test(message.trim())) return "balance"
    if (/^(?:rate_limit_exceeded|rate limit exceeded|too many requests)\b/i.test(message)) return "rate"
  }
  if (data.statusCode === 429) return "rate"
}
