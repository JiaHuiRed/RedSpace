import crypto from "crypto"
import { AsyncLocalStorage } from "node:async_hooks"
import { CACHE_STREAK_ALERT_TURNS, CACHE_STREAK_MIN_CONTEXT_TOKENS } from "@redcode-ai/core/util/cache-streak"
import * as Log from "@redcode-ai/core/util/log"
import { LLMEvent, type Usage } from "@redcode-ai/llm"
import type { Provider } from "@/provider/provider"
import { MAX_SESSIONS, SESSION_TTL_MS, sessionEvictor } from "@/util/session-evictor"
import { ConfigRequestEvidence } from "@/config/request-evidence"
import { OutputWindow } from "./step-timing"
import * as SummaryImages from "./summary-images"

const log = Log.create({ service: "request-evidence" })
// 261012 Red 中间件与 native 只强制 capture；transport 与 providerUsage 是按观察器
// 实现装配的可选钩子，capture-only 的测试替身因此保持可用。
// 261126 Red started 是 Flight Recorder 的计时接缝：只传本次请求的关联号与起始时刻。
type ScopedObserver = Pick<Observer, "capture"> &
  Partial<Pick<Observer, "transport" | "providerUsage" | "started" | "responded" | "rejected">>
export type ParsedBody = { readonly text: string; readonly value: unknown }
const transportScope = new AsyncLocalStorage<{
  observer: ScopedObserver
  requestID: string
  actualCapture?: CaptureObservation
  route?: RouteFingerprint
  headersObserved?: boolean
  dispatch?: { init: RequestInit; parsed?: ParsedBody }
}>()

// HTTP fetch resolves before an SDK consumes an error body. Custom
// transports may only expose doStream, so keep that fallback idempotent.
export function observeHeaders(status?: number) {
  const scope = transportScope.getStore()
  if (!scope || scope.headersObserved) return
  scope.headersObserved = true
  notify(() => scope.observer.responded?.(scope.requestID, Date.now(), status))
}

// Only the exact fetch init dispatched by the provider can claim the parsed JSON.
// Drop unclaimed bodies synchronously, even if a custom fetch holds the init until streaming ends.
export function withParsedBody<T>(init: RequestInit, parsed: ParsedBody, send: () => T): T {
  const scope = transportScope.getStore()
  if (!scope) return send()
  const previous = scope.dispatch
  scope.dispatch = { init, parsed }
  try {
    return send()
  } finally {
    scope.dispatch = previous
  }
}

export function claimParsedBody(init?: RequestInit) {
  const scope = transportScope.getStore()
  if (!scope?.dispatch || scope.dispatch.init !== init) return
  // Read after OAuth. An async frame can hold its pre-await locals until the server replies.
  const claim = scope.dispatch
  scope.dispatch = undefined
  return () => {
    const parsed = claim.parsed
    claim.parsed = undefined
    if (parsed?.text === init?.body) return parsed
  }
}

// 261007 Red 进程内匿名关联：不保存账号、端点或缓存亲和键原文，也不跨重启追踪身份。
const identitySalt = crypto.randomBytes(32)
// 261126 Red FR-06 AI SDK 默认路径的尝试关联：middleware 在每次实际 doStream 响应上把
// headers 换成同内容独立对象并按对象身份绑定本次 requestID；适配层只在 finish-step 拿到的
// headers 仍是这个对象时挂关联号。SDK 克隆对象、缺 headers 或其它身份不贯通时保持未关联，
// 不按 current/FIFO/时间猜。
let responseCorrelation = new WeakMap<object, string>()

export function bindResponseHeaders(headers: object, requestID: string): void {
  responseCorrelation.set(headers, requestID)
}

export function correlatedResponseRequestID(headers: unknown): string | undefined {
  return headers !== null && typeof headers === "object" ? responseCorrelation.get(headers) : undefined
}

export type Runtime = "ai-sdk" | "native"

export type Context = {
  readonly onImageReceipt?: (receipt: SummaryImages.Receipt | undefined) => void
  readonly sessionID: string
  readonly modelKey: string
  readonly runtime: Runtime
  readonly model?: Provider.Model
  // 261126 Red Flight Recorder 的本地压缩标记（nativeBlocks 最近 committedAt）。只做
  // 同桶前后比较，不进入 wire，也不改变模型可见输入。
  readonly lastCompactionAt?: number
}

type Affinity = Readonly<Record<string, string>>

function compareAffinity(previous: Affinity | undefined, current: Affinity) {
  if (!previous) return "baseline"
  const keys = Object.keys(current)
  const previousCount = Object.keys(previous).length
  if (keys.length === 0 && previousCount === 0) return "unknown"
  return keys.length === previousCount && keys.every((key) => current[key] === previous[key]) ? "unchanged" : "changed"
}

type Entry = {
  readonly sha256: string
  readonly length: number
}

type Sequence = {
  readonly entries: readonly Entry[]
  readonly sha256: string
  readonly length: number
}

type SectionObservation = {
  readonly sha256: string
  readonly count: number
  readonly length: number
  readonly change: "baseline" | "unchanged" | "append" | "rewind" | "rewrite"
  readonly countDelta?: number
  readonly lengthDelta?: number
  readonly difference?: {
    readonly index: number
    readonly previous?: Entry
    readonly current?: Entry
  }
}

type Compression = {
  readonly blockCount: number
  readonly inputTokensEstimated: number
  readonly summaryTokensEstimated: number
  readonly netSavingsEstimated: number
}

type Fingerprint = {
  readonly requestID: string
  readonly affinity: Readonly<Record<string, string>>
  readonly route?: RouteFingerprint
  readonly system: Sequence
  readonly tools: Sequence
  readonly history: Sequence
  readonly parameters: Sequence
  readonly serialized: Entry
  // 261006 Red whole-wire 只留 sha256 + length：跨段相对顺序变了但两段各自不变时，
  // section diff 全是 unchanged，只有这条能证明重排真的发生过
  readonly wire: {
    readonly sha256: string
    readonly length: number
  }
}

type Bucket = {
  fingerprint?: Fingerprint
  pending: Map<string, Compression>
  // 261126 Red 上一次观察到的本地压缩标记（同桶比较用）。undefined = 未知；0 = 明确没有
  // 已提交的压缩块。只在调用方提供 lastCompactionAt 的请求上更新，标题/无消息调用不污染。
  compactionAt?: number
  // 261013 Red 连续零命中计数（口径见 core/util/cache-streak.ts）。桶按 会话×模型×runtime
  // 键控且跨请求延续。undefined 是「边界后等待首根」态：边界后的首根 miss 是合法冷启动，
  // 置 0 跳过不计，之后连续计数 —— 与客户端的边界跳过同口径，服务端不会早一轮报警。
  missStreak?: number
}

export const CaptureFailureReasons = [
  "body-too-large",
  "body-unavailable",
  "invalid-json",
  "unsupported-shape",
  "message-limit",
  "field-limit",
] as const

export type CaptureObservation =
  | {
      readonly status: "captured"
      readonly requestID: string
      readonly previousRequestID?: string
      readonly system: SectionObservation
      readonly tools: SectionObservation
      readonly history: SectionObservation
      readonly parameters: SectionObservation
      readonly serialized: Entry & { readonly change: "baseline" | "unchanged" | "changed" }
      readonly affinity: Readonly<Record<string, string>>
      readonly affinityChange: "baseline" | "unchanged" | "changed" | "unknown"
      readonly route?: ReturnType<typeof compareRoute>
      readonly wire: {
        readonly sha256: string
        readonly length: number
        readonly change: "baseline" | "unchanged" | "changed"
      }
      readonly afterCompression: readonly Compression[]
      // 261126 Red 同桶前次本地标记可比且本次更新 → true；首次基线/缺标记/不确定时不出现。
      readonly compacted?: boolean
    }
  | {
      readonly status: "unsupported"
      readonly requestID: string
      readonly reason: (typeof CaptureFailureReasons)[number]
    }

export type EventObservation =
  | {
      readonly type: "usage"
      readonly usageStatus: "reported" | "output-only-estimated" | "missing"
      readonly rawUsage?: Readonly<Record<string, number>>
      readonly providerFields?: Readonly<Record<string, number>>
      // 261118 Red native 路径的同一套派生：原始 usage 在 Usage.providerMetadata.openai。
      readonly uncachedInputTokens?: number
      readonly instructions?: InstructionAttribution
      readonly unattributedInputTokens?: number
      readonly cache: {
        readonly status: "reported" | "unknown"
        readonly cacheReadInputTokens?: number
        readonly cacheWriteInputTokens?: number
      }
      readonly lastCompression?: Compression
    }
  | ({
      readonly type: "compression"
      readonly status: "recorded"
    } & Compression)
  | {
      readonly type: "compression"
      readonly status: "invalid" | "metadata-unavailable"
    }

export type Observer = {
  readonly limits: ConfigRequestEvidence.Limits
  capture(body: unknown, source?: "adapter" | "transport", parsed?: ParsedBody): CaptureObservation
  event(event: LLMEvent): EventObservation | undefined
  transport(input: TransportInput, requestID: string): TransportObservation
  // 261012 Red AI SDK finish 事件的原始 vendor usage（归一化之前）经中间件旁路观察；
  // 保持可选，capture-only 的替身与 native 路径无需实现。
  providerUsage?(observation: ProviderUsageObservation, output?: OutputWindow): void
  // 261126 Red Flight Recorder 计时接缝：withRequest 在真实出站前调用一次。
  started?(requestID: string, startedAt: number): void
  // 261129 Red 响应头到达（doStream resolve，上传必然已完成）。started→responded 是
  // 上传+服务端排队，responded→首块是等上游开口；两者混在一起时界面只能显示一个转圈。
  responded?(requestID: string, respondedAt: number, status?: number): void
  // 261126 Red 出站被拒绝（HTTP/网络失败）且 SDK 可能自行重试：按同一关联号留给调用方结算，
  // 不能等整流退出——那时 current 可能已经换成重试后的尝试。
  rejected?(requestID: string): void
}

// 261126 Red Flight Recorder 只消费观察器已经算好的有界指纹与白名单数值，不重新序列化
// 请求体。回调内任何失败都必须被吞掉：采集失败不能改变请求、流或计费。
export type ObserverHooks = {
  readonly started?: (requestID: string, startedAt: number) => void
  readonly responded?: (requestID: string, respondedAt: number, status?: number) => void
  readonly capture?: (observation: CaptureObservation) => void
  readonly event?: (event: LLMEvent, observation: EventObservation | undefined) => void
  readonly providerUsage?: Observer["providerUsage"]
  readonly rejected?: (requestID: string) => void
}

// 261012 Red finish 事件里原始 vendor usage 的白名单投影。@ai-sdk/openai 的 Responses
// converter 用 `cached_tokens ?? 0` 把「字段缺失」与「显式 0」归一成同一个 0，下游
// LLMAISDK.usage 再也分不开；只有归一化之前的原始 usage 能给出显式在场判定。
// 原始对象本身从不入日志，只收下列白名单数值。
// 261118 Red attribution 是 Codex OAuth 端点按字段返回的缓存归因（codex#62109）：
// AI SDK 的 Responses usage schema 对未知键透传，orchestration_* 字段已证明这点。
// 口径与验证步骤见 docs/notes/implemented/feature/2026-11-18-cache-attribution-diagnostics.md。
// 261126 Red Flight Recorder 需要按同 ID 的原始 vendor usage 判定「显式 0 vs 缺失」；
// Chat 用 prompt_tokens/completion_tokens，Anthropic 用 cache_read/creation_input_tokens。
// 仍然只收下列有限数值标量（字段数上界 = 白名单长度）。
const PROVIDER_USAGE_FIELDS = [
  "input_tokens",
  "output_tokens",
  "total_tokens",
  "prompt_tokens",
  "completion_tokens",
  "input_tokens_details.cached_tokens",
  "input_tokens_details.cache_write_tokens",
  "prompt_tokens_details.cached_tokens",
  "prompt_tokens_details.cache_write_tokens",
  "prompt_cache_hit_tokens",
  "prompt_cache_miss_tokens",
  "cache_read_input_tokens",
  "cache_creation_input_tokens",
  "input_tokens_details.orchestration_input_tokens",
  "input_tokens_details.orchestration_input_cached_tokens",
  "output_tokens_details.reasoning_tokens",
  "output_tokens_details.orchestration_output_tokens",
  "attribution.request_fields.instructions.input_tokens",
  "attribution.request_fields.instructions.cached_tokens",
  "attribution.request_fields.instructions.cache_write_tokens",
] as const

const CACHED_TOKENS_FIELD = "input_tokens_details.cached_tokens"
const INSTRUCTION_INPUT_FIELD = "attribution.request_fields.instructions.input_tokens"
const INSTRUCTION_CACHED_FIELD = "attribution.request_fields.instructions.cached_tokens"
const INSTRUCTION_WRITE_FIELD = "attribution.request_fields.instructions.cache_write_tokens"

export type InstructionAttribution = {
  readonly inputTokens?: number
  readonly cachedTokens?: number
  readonly cacheWriteTokens?: number
  readonly missTokens?: number
}

export const CacheComparisonTypes = ["cache_hit", "cache_miss", "comparison_response_not_found", "unavailable"] as const
// Responses PromptCacheDiagnosticsCacheMiss. The SDK itself accepts any string.
export const CacheMissReasons = [
  "model_changed",
  "prompt_cache_key_changed",
  "tools_changed",
  "text_format_changed",
  "reasoning_effort_changed",
  "verbosity_changed",
  "context_compacted",
  "input_changed",
  "service_tier_changed",
] as const

export type ProviderUsageObservation = {
  readonly requestID: string
  readonly cachedTokens: "reported" | "reported-zero" | "missing"
  readonly fields: Readonly<Record<string, number>>
  readonly cacheComparison?: ReturnType<typeof cacheComparison>
  // 261118 Red 缓存缺口诊断：本轮未从缓存读取的输入，以及服务端按字段给出的顶层指令
  // 归因。字段缺失时键不出现（未知），显式 0 保留为 0；剩余差额不自动记在工具名下。
  readonly uncachedInputTokens?: number
  readonly instructions?: InstructionAttribution
  readonly unattributedInputTokens?: number
}

type QuotaInterval = { readonly deltaPp: number; readonly intervalMs: number }

export type TransportInput = {
  readonly quota5h?: QuotaInterval
  readonly accountID?: string
  readonly endpoint: string
  readonly responseRequestID?: string
  readonly status?: number
  readonly body?: unknown
  // 261012 Red 可选路由指纹来源：最终生效的请求头与响应 turn-state 令牌。
  readonly headers?: Headers | Readonly<Record<string, unknown>>
  readonly turnState?: string
}

export type TransportObservation = {
  readonly quota5h?: QuotaInterval
  readonly requestID: string
  readonly accountHash?: string
  readonly endpointHash: string
  readonly responseRequestHash?: string
  readonly status?: number
  readonly headerHashes?: Readonly<Record<string, string>>
  readonly turnStateHash?: string
}

type RecordValue = Record<string, unknown>

const buckets = new Map<string, Bucket>()
const evictor = sessionEvictor({
  ttlMs: SESSION_TTL_MS,
  max: MAX_SESSIONS,
  drop: (key) => (buckets.delete(key) ? 1 : 0),
})

function record(message: string, fields: Record<string, unknown>) {
  try {
    // 261012 Red GUI sidecar 默认 WARN；有界脱敏取证必须在该门槛下落盘，不提升全局日志级别。
    log.warn(message, fields)
  } catch {
    // 261004 Red Log sink failures must not change provider request or stream behavior.
  }
}

function notify(run: () => void) {
  try {
    run()
  } catch {
    // 261126 Red Flight Recorder hooks are best-effort; capture failures must not affect the request.
  }
}

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function serialize(value: unknown): string | undefined {
  // 261004 Red Diagnostic serialization must never interfere with provider dispatch.
  try {
    return JSON.stringify(value)
  } catch {
    // 261004 Red Cyclic or throwing non-wire values are unsupported; the request still proceeds untouched.
    return undefined
  }
}

function parse(text: string): unknown {
  // 261004 Red Invalid diagnostic JSON must not change request behavior.
  try {
    return JSON.parse(text) as unknown
  } catch {
    // 261004 Red Unparseable provider bodies are unsupported without retaining their contents.
    return undefined
  }
}

function hash(text: string): string {
  return crypto.createHash("sha256").update(text).digest("hex")
}

function identity(text: string): string {
  return crypto.createHmac("sha256", identitySalt).update(text).digest("hex")
}

function entry(value: unknown): Entry | undefined {
  const text = serialize(value)
  if (text === undefined) return undefined
  return { sha256: hash(text), length: Buffer.byteLength(text, "utf8") }
}

function sequence(values: readonly unknown[], cache: Map<unknown, Entry>): Sequence | undefined {
  // 261007 Red section 与 wire 共用条目；只在本次捕获内缓存 hash，避免长消息重复序列化。
  const entries = values.map((value) => {
    const known = cache.get(value) ?? entry(value)
    if (known) cache.set(value, known)
    return known
  })
  if (entries.some((value) => value === undefined)) return undefined
  const known = entries as Entry[]
  return {
    entries: known,
    sha256: hash(known.map((value) => value.sha256).join("")),
    length: known.reduce((total, value) => total + value.length, 0),
  }
}

function transition(previous: Sequence | undefined, current: Sequence): SectionObservation {
  if (!previous)
    return {
      sha256: current.sha256,
      count: current.entries.length,
      length: current.length,
      change: "baseline",
    }

  let index = 0
  while (
    index < Math.min(previous.entries.length, current.entries.length) &&
    previous.entries[index]?.sha256 === current.entries[index]?.sha256
  ) {
    index++
  }
  const same = index === previous.entries.length && index === current.entries.length
  const change = same
    ? "unchanged"
    : index === previous.entries.length
      ? "append"
      : index === current.entries.length
        ? "rewind"
        : "rewrite"
  const before = previous.entries[index]
  const after = current.entries[index]
  return {
    sha256: current.sha256,
    count: current.entries.length,
    length: current.length,
    change,
    countDelta: current.entries.length - previous.entries.length,
    lengthDelta: current.length - previous.length,
    ...(same
      ? {}
      : {
          difference: {
            index,
            ...(before ? { previous: before } : {}),
            ...(after ? { current: after } : {}),
          },
        }),
  }
}

function project(body: RecordValue):
  | {
      readonly system: readonly unknown[]
      readonly tools: readonly unknown[]
      readonly history: readonly unknown[]
      readonly messageCount: number
      readonly wire: readonly unknown[]
    }
  | undefined {
  const system: unknown[] = []
  const history: unknown[] = []
  // 261006 Red wire 与 system/history 共享同一批 {field, value} 条目、按遭遇顺序排列：
  // system 字段在前，messages 按原数组序（无论落进哪段），tools 在末。分家进 section 之后
  // 相对顺序就丢了，wire 补的正是这部分信息；只参与 hash，不额外存正文
  const wire: unknown[] = []
  for (const field of ["system", "instructions", "system_instruction", "systemInstruction"]) {
    if (!Object.hasOwn(body, field) || body[field] === undefined) continue
    const value = body[field]
    if (Array.isArray(value)) {
      if (value.length === 0) system.push({ field, empty: true })
      else system.push(...value.map((item) => ({ field, value: item })))
      continue
    }
    system.push({ field, value })
  }
  wire.push(...system)

  let source: unknown
  let sourceField: string
  if (Object.hasOwn(body, "messages")) {
    source = body.messages
    sourceField = "messages"
  } else if (Object.hasOwn(body, "input")) {
    source = body.input
    sourceField = "input"
  } else if (Object.hasOwn(body, "contents")) {
    source = body.contents
    sourceField = "contents"
  } else return

  const messageCount = Array.isArray(source) ? source.length : 1
  if (typeof source === "string") {
    const item = { field: sourceField, value: source }
    history.push(item)
    wire.push(item)
  } else if (Array.isArray(source)) {
    for (const item of source) {
      const role = isRecord(item) ? item.role : undefined
      const projected = { field: sourceField, value: item }
      if (role === "system" || role === "developer") system.push(projected)
      else history.push(projected)
      wire.push(projected)
    }
  } else return

  let tools: unknown[] = []
  if (body.tools !== undefined) {
    const definitions = body.tools
    if (Array.isArray(definitions)) tools = definitions
    else if (isRecord(definitions)) {
      tools = Object.keys(definitions)
        .map((name) => ({ name, definition: definitions[name] }))
    } else return
  }

  wire.push(...tools)

  return {
    system,
    tools,
    history,
    messageCount,
    wire,
  }
}

function compression(value: unknown): Compression | undefined {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    // 261004 Red DCP allocateRunId 返回数字；校验口径必须与插件实际回执一致。
    !Number.isSafeInteger(value.runId) ||
    (value.runId as number) < 0
  )
    return
  const blockCount = value.blockCount
  const inputTokensEstimated = value.inputTokensEstimated
  const summaryTokensEstimated = value.summaryTokensEstimated
  const netSavingsEstimated = value.netSavingsEstimated
  if (
    !Number.isSafeInteger(blockCount) ||
    !Number.isSafeInteger(inputTokensEstimated) ||
    !Number.isSafeInteger(summaryTokensEstimated) ||
    !Number.isSafeInteger(netSavingsEstimated) ||
    (blockCount as number) < 0 ||
    (inputTokensEstimated as number) < 0 ||
    (summaryTokensEstimated as number) < 0 ||
    (netSavingsEstimated as number) !== (inputTokensEstimated as number) - (summaryTokensEstimated as number)
  )
    return
  return {
    blockCount: blockCount as number,
    inputTokensEstimated: inputTokensEstimated as number,
    summaryTokensEstimated: summaryTokensEstimated as number,
    netSavingsEstimated: netSavingsEstimated as number,
  }
}

function usageFields(usage: Usage | undefined): Readonly<Record<string, number>> | undefined {
  if (!usage) return
  const fields = (
    [
      "inputTokens",
      "outputTokens",
      "totalTokens",
      "nonCachedInputTokens",
      "cacheReadInputTokens",
      "cacheWriteInputTokens",
      "reasoningTokens",
    ] as const
  ).reduce<Record<string, number>>((result, key) => {
    const value = usage[key]
    if (value !== undefined) result[key] = value
    return result
  }, {})
  return Object.keys(fields).length > 0 ? fields : undefined
}

// 261013 Red 路由指纹白名单补 routing-hint：只对这 5 个传输层头做 identity() HMAC，authorization /
// cookie 等 opaque 头永不在列；值原文从不入日志，超限值直接跳过。
const ROUTE_HEADERS = ["session-id", "thread-id", "x-redcode-turn", "x-codex-turn-state", "x-codex-routing-hint"] as const
const ROUTE_VALUE_MAX_BYTES = 1024

// Session routing is distinct from the body's cache options and from per-turn Codex headers.
// Only keep salted fingerprints until the next capture; no URL, header or digest goes in the ledger.
const SESSION_HEADERS = ["x-opencode-session", "x-session-affinity", "session-id", "x-redcode-session"] as const
type RouteFingerprint = { endpoint: string; sessions?: Affinity; opencode: boolean }

// Capture in dispatch order, not when the SDK receives headers. The adapter reuses
// actualCapture, so a slow response cannot rewind the baseline set by a later request.
export function observeDispatch(input: RequestInfo | URL, headers: HeadersInit | undefined, body: unknown, parsed?: ParsedBody) {
  const scope = transportScope.getStore()
  if (!scope || scope.actualCapture || !(typeof body === "string" || body instanceof Uint8Array)) return
  notify(() => {
    const url = input instanceof URL ? input : new URL(typeof input === "string" ? input : input.url)
    const endpoint = url.origin + url.pathname
    if (Buffer.byteLength(endpoint) > 8192) return
    const actual = headers ?? (input instanceof Request ? input.headers : undefined)
    const fields = actual instanceof Headers ? actual : new Headers(actual)
    const sessions: Record<string, string> = {}
    let complete = true
    for (const name of SESSION_HEADERS) {
      const value = fields.get(name)
      if (value === null) continue
      if (Buffer.byteLength(value) > ROUTE_VALUE_MAX_BYTES) complete = false
      else sessions[name] = identity(value)
    }
    scope.route = {
      endpoint: identity(endpoint),
      sessions: complete ? sessions : undefined,
      opencode: url.hostname === "opencode.ai" || fields.has("x-opencode-session"),
    }
  })
  notify(() => {
    scope.actualCapture = scope.observer.capture(body, "transport", parsed)
  })
}

function compareRoute(previous: RouteFingerprint | undefined, current: RouteFingerprint, sessionID: string) {
  const gateway = current.sessions?.["x-opencode-session"]
  return {
    endpoint: !previous ? "baseline" : previous.endpoint === current.endpoint ? "unchanged" : "changed",
    sessionHeaders: !current.sessions || (previous && !previous.sessions)
      ? "unknown" : compareAffinity(previous?.sessions, current.sessions),
    opencodeSession: !current.opencode ? undefined
      : !current.sessions ? "unknown"
      : gateway === undefined ? "missing"
      : gateway === identity(sessionID) ? "matched" : "different",
  } as const
}

function headerEntries(headers: TransportInput["headers"]): ReadonlyArray<readonly [string, unknown]> {
  if (headers instanceof Headers) return [...headers.entries()]
  if (isRecord(headers)) return Object.entries(headers)
  return []
}

function routeHashes(input: TransportInput): Pick<TransportObservation, "headerHashes" | "turnStateHash"> {
  const entries = headerEntries(input.headers)
  const headerHashes = ROUTE_HEADERS.reduce<Record<string, string>>((result, name) => {
    const value = entries.find(([key]) => key.toLowerCase() === name)?.[1]
    const text = typeof value === "string" ? value : value == null ? undefined : String(value)
    // 261012 Red 体积校验：超限头值不入指纹，防病态响应把 HMAC 输入放大。
    if (text !== undefined && Buffer.byteLength(text, "utf8") <= ROUTE_VALUE_MAX_BYTES) result[name] = identity(text)
    return result
  }, {})
  const turnState = input.turnState
  const turnStateHash =
    typeof turnState === "string" && Buffer.byteLength(turnState, "utf8") <= ROUTE_VALUE_MAX_BYTES
      ? identity(turnState)
      : undefined
  return {
    ...(Object.keys(headerHashes).length > 0 ? { headerHashes } : {}),
    ...(turnStateHash === undefined ? {} : { turnStateHash }),
  }
}

export function tokenCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

// 261012 Red finish part 的原始 vendor usage 投影：只走白名单路径。
function providerFields(raw: unknown) {
  return PROVIDER_USAGE_FIELDS.reduce<Record<string, number>>((result, field) => {
    const value = field.split(".").reduce<unknown>((cursor, key) => (isRecord(cursor) ? cursor[key] : undefined), raw)
    const count = tokenCount(value)
    if (count !== undefined) result[field] = count
    return result
  }, {})
}

// 261118 Red 派生值只由数值算出：未读缓存 = input - cached；指令未命中 = 指令输入 -
// 指令命中；剩余未归因 = 未读缓存 - 指令未命中。任一输入缺失时对应键不出现，
// 显式 0 保留为 0，剩余差额不自动记在工具名下。
function usageDerivation(fields: Readonly<Record<string, number>>) {
  const input = fields["input_tokens"]
  const cached = fields[CACHED_TOKENS_FIELD]
  const written = fields["input_tokens_details.cache_write_tokens"]
  const instructionInput = fields[INSTRUCTION_INPUT_FIELD]
  const instructionCached = fields[INSTRUCTION_CACHED_FIELD]
  const instructionWrite = fields[INSTRUCTION_WRITE_FIELD]
  const uncached =
    input !== undefined && cached !== undefined && cached + (written ?? 0) <= input
      ? input - cached - (written ?? 0)
      : undefined
  const comparable =
    input !== undefined &&
    cached !== undefined &&
    instructionInput !== undefined &&
    instructionCached !== undefined &&
    instructionInput <= input &&
    instructionCached <= cached
  const miss =
    instructionInput !== undefined && instructionCached !== undefined && instructionCached <= instructionInput
      ? instructionInput - instructionCached
      : undefined
  const instructions =
    instructionInput === undefined && instructionCached === undefined && instructionWrite === undefined
      ? undefined
      : {
          ...(instructionInput === undefined ? {} : { inputTokens: instructionInput }),
          ...(instructionCached === undefined ? {} : { cachedTokens: instructionCached }),
          ...(instructionWrite === undefined ? {} : { cacheWriteTokens: instructionWrite }),
          ...(miss === undefined ? {} : { missTokens: miss }),
        }
  return {
    ...(uncached === undefined ? {} : { uncachedInputTokens: uncached }),
    ...(instructions === undefined ? {} : { instructions }),
    ...(comparable && uncached !== undefined && miss !== undefined && miss <= uncached
      ? { unattributedInputTokens: uncached - miss }
      : {}),
  }
}

// Responses comparisons describe a particular prior response, not the number
// of tokens billed as cached. Never persist arbitrary provider text or IDs.
function cacheComparison(metadata: unknown) {
  if (!isRecord(metadata) || !isRecord(metadata.openai)) return
  const data = metadata.openai.promptCacheDiagnostics
  if (!isRecord(data)) return
  const type = CacheComparisonTypes.find((value) => value === data.type)
  if (!type) return
  if (type !== "cache_miss") return { type }
  const reason = CacheMissReasons.find((value) => value === data.reason)
  const missedTokens = tokenCount(data.cache_missed_tokens)
  const reusableTokens = tokenCount(data.comparison_reusable_tokens)
  return {
    type,
    ...(reason && { reason }),
    ...(missedTokens === undefined ? {} : { missedTokens }),
    ...(reusableTokens === undefined ? {} : { reusableTokens }),
  }
}

function providerUsage(part: StreamPart, requestID: string): ProviderUsageObservation {
  const usage = part.usage
  const fields = providerFields(isRecord(usage) ? usage.raw : undefined)
  const cached = fields[CACHED_TOKENS_FIELD]
  const comparison = cacheComparison(part.providerMetadata)
  return {
    requestID,
    cachedTokens: cached === undefined ? "missing" : cached === 0 ? "reported-zero" : "reported",
    fields,
    ...(comparison && { cacheComparison: comparison }),
    ...usageDerivation(fields),
  }
}

// 261004 Red 收窄返回类型，status 才能作为可判别字段（usage 变体没有 status）。
type CompressionObservation = Extract<EventObservation, { type: "compression" }>

function observeCompression(
  bucket: Bucket,
  event: Extract<LLMEvent, { type: "tool-result" }>,
  maxPending: number,
): CompressionObservation | undefined {
  const wrapped = event.result.value
  const metadata = isRecord(wrapped) ? wrapped.metadata : undefined
  const candidate = isRecord(metadata) ? (metadata.nativeCompression ?? metadata.dcpCompression) : undefined
  if (!candidate) return { type: "compression", status: "metadata-unavailable" }
  const value = compression(candidate)
  if (!value) return { type: "compression", status: "invalid" }
  bucket.pending.delete(event.id)
  bucket.pending.set(event.id, value)
  while (bucket.pending.size > maxPending) {
    const oldest = bucket.pending.keys().next().value
    if (oldest === undefined) break
    bucket.pending.delete(oldest)
  }
  return { type: "compression", status: "recorded", ...value }
}

export function create(
  context: Context,
  limits = ConfigRequestEvidence.resolve(),
  hooks?: ObserverHooks,
): Observer {
  const sessionID = context.sessionID
  const modelKey = context.modelKey
  const runtime = context.runtime
  const id = JSON.stringify([sessionID, modelKey, runtime])
  let requestID = ""
  let lastCompression: Compression | undefined
  const common = () => ({
    sessionID,
    modelKey,
    runtime,
    requestID,
  })

  // 261126 Red 原 event 方法体抽成纯函数，Flight Recorder 的钩子统一在包装层触发——
  // 包括 finish / provider-error 这类原来提前 return 的事件。usage 口径与日志不变。
  const observe = (event: LLMEvent): EventObservation | undefined => {
    if (event.type === "tool-result") {
      if (event.name !== "compress" || event.providerExecuted) return
      const bucket = buckets.get(id) ?? { pending: new Map<string, Compression>() }
      buckets.set(id, bucket)
      evictor.touch(id)
      const observed = observeCompression(bucket, event, limits.maxPendingCompressions)
      if (!observed) return
      if (observed.status === "recorded") {
        lastCompression = {
          blockCount: observed.blockCount,
          inputTokensEstimated: observed.inputTokensEstimated,
          summaryTokensEstimated: observed.summaryTokensEstimated,
          netSavingsEstimated: observed.netSavingsEstimated,
        }
        // 261013 Red 压缩后前缀重置，其后首根 miss 是合法冷启动：回到边界等待态
        // （undefined），口径同 core/util/cache-streak.ts 的边界跳过。
        bucket.missStreak = undefined
      }
      record("request.compression", { ...common(), ...observed })
      return observed
    }
    if (event.type !== "step-finish") return

    const usageStatus = event.usage?.inputTokens !== undefined
      ? "reported"
      : event.usage?.outputTokens !== undefined
        ? "output-only-estimated"
        : "missing"
    const rawUsage = usageFields(event.usage)
    // 261118 Red native 路径把原始 usage 放在 Usage.providerMetadata.openai，
    // 与 AI SDK 的 usage.raw 共用同一套白名单投影与派生。
    const providerRaw = isRecord(event.usage?.providerMetadata) ? event.usage.providerMetadata["openai"] : undefined
    const fields = providerFields(providerRaw)
    const derivation = usageDerivation(fields)
    const cacheReadInputTokens = event.usage?.cacheReadInputTokens
    const cacheWriteInputTokens = event.usage?.cacheWriteInputTokens
    const observation: EventObservation = {
      type: "usage",
      usageStatus,
      ...(rawUsage ? { rawUsage } : {}),
      ...(fields["prompt_cache_hit_tokens"] !== undefined || fields["prompt_cache_miss_tokens"] !== undefined
        ? { providerFields: fields }
        : {}),
      ...derivation,
      cache:
        cacheReadInputTokens === undefined && cacheWriteInputTokens === undefined
          ? { status: "unknown" }
          : {
              status: "reported",
              ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
              ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
            },
      ...(lastCompression ? { lastCompression } : {}),
    }
    // 261013 Red 连续零命中预警（口径同 core/util/cache-streak.ts）：同桶（会话×模型×
    // runtime）内，边界后首根实报 cacheRead=0 的 miss 是合法冷启动（undefined → 0 跳过
    // 不计），其后连续 ≥2 轮且 inputTokens 超阈值 → 独立 WARN 一次。命中清零回边界等待
    // 态之后的正常计数；usage 缺失或小请求跳过（不计数也不清零）。只在恰好到达报警线的
    // 这一轮打点，长 streak 由逐请求 reported-zero 行延续，不刷屏。
    if (usageStatus === "reported" && cacheReadInputTokens !== undefined) {
      const streakBucket = buckets.get(id) ?? { pending: new Map<string, Compression>() }
      buckets.set(id, streakBucket)
      evictor.touch(id)
      if (cacheReadInputTokens > 0) streakBucket.missStreak = 0
      else {
        const inputTokens = event.usage?.inputTokens ?? 0
        if (inputTokens > CACHE_STREAK_MIN_CONTEXT_TOKENS) {
          if (streakBucket.missStreak === undefined) streakBucket.missStreak = 0
          else {
            streakBucket.missStreak++
            if (streakBucket.missStreak === CACHE_STREAK_ALERT_TURNS)
              record("request.cache-miss-streak", {
                ...common(),
                streak: streakBucket.missStreak,
                inputTokens,
              })
          }
        }
      }
    }
    record("request.usage", {
      ...common(),
      ...observation,
      costObservation: "delegated-to-session-processor",
      costSource: "Session.getUsage",
      costReason: "The processor owns model rates, cache rules, and currency normalization.",
    })
    return observation
  }

  const observer: Observer = {
    limits,
    capture(body, source = "adapter", parsed) {
      const scoped = transportScope.getStore()
      if (scoped?.observer === observer && scoped.actualCapture && source !== "transport") return scoped.actualCapture
      requestID = scoped?.observer === observer ? scoped.requestID : crypto.randomUUID()
      const bucket = buckets.get(id) ?? { pending: new Map<string, Compression>() }
      buckets.set(id, bucket)
      evictor.touch(id)
      const unsupported = (reason: (typeof CaptureFailureReasons)[number]): CaptureObservation => {
        const observation: CaptureObservation = { status: "unsupported", requestID, reason }
        record("request.prefix", { ...common(), ...observation })
        notify(() => hooks?.capture?.(observation))
        return observation
      }
      if (body instanceof Uint8Array && body.byteLength > limits.maxBodyBytes) return unsupported("body-too-large")
      const bodyText =
        typeof body === "string" ? body : body instanceof Uint8Array ? new TextDecoder().decode(body) : serialize(body)
      if (bodyText === undefined) return unsupported("body-unavailable")
      if (bodyText.length > limits.maxBodyBytes || Buffer.byteLength(bodyText, "utf8") > limits.maxBodyBytes) {
        return unsupported("body-too-large")
      }
      const decoded = source === "transport" && parsed?.text === bodyText ? parsed.value : parse(bodyText)
      if (!isRecord(decoded)) return unsupported("invalid-json")
      const fields = Object.keys(decoded)
      if (fields.length > limits.maxMessages) return unsupported("field-limit")
      const projected = project(decoded)
      if (!projected) return unsupported("unsupported-shape")
      if (projected.messageCount > limits.maxMessages) return unsupported("message-limit")
      if (projected.system.length > limits.maxMessages || projected.tools.length > limits.maxMessages) {
        return unsupported("field-limit")
      }
      const model = context.model
      if (source === "transport" && scoped?.observer === observer && context.onImageReceipt && model?.api.url &&
          scoped.route?.endpoint === identity(model.api.url.replace(/\/$/, "") + "/chat/completions")) {
        notify(() => context.onImageReceipt?.(SummaryImages.receipt(model, decoded)))
      }
      const cache = new Map<unknown, Entry>()
      const system = sequence(projected.system, cache)
      const tools = sequence(projected.tools, cache)
      const history = sequence(projected.history, cache)
      const wire = sequence(projected.wire, cache)
      const parameters = sequence(
        fields.filter((field) => ![
          "system", "instructions", "system_instruction", "systemInstruction", "messages", "input", "contents", "tools",
        ].includes(field)).map((field) => ({ field, value: decoded[field] })),
        cache,
      )
      if (!system || !tools || !history || !wire || !parameters) return unsupported("unsupported-shape")
      const affinity = Object.fromEntries(
        ["model", "prompt_cache_key", "prompt_cache_options", "prompt_cache_retention", "service_tier", "reasoning"]
          .filter((field) => Object.hasOwn(decoded, field))
          .map((field) => [field, identity(serialize(decoded[field]) ?? "")]),
      )
      const current: Fingerprint = {
        requestID,
        affinity,
        route: scoped?.observer === observer ? scoped.route : undefined,
        system,
        tools,
        history,
        parameters,
        serialized: { sha256: hash(bodyText), length: Buffer.byteLength(bodyText, "utf8") },
        wire: { sha256: wire.sha256, length: wire.length },
      }

      const previous = bucket.fingerprint
      const afterCompression = [...bucket.pending.values()]
      bucket.pending.clear()
      bucket.fingerprint = current
      const historyObservation = transition(previous?.history, current.history)
      // 261013 Red 压缩/回卷边界：history 段被截短（rewind）或改写（rewrite）= 前缀重置，
      // 旧 streak「前缀稳定却整轮 miss」的前提不再成立，置回 undefined 重新等待边界首根。
      // 原生 Compaction 不走 compress 工具事件，这条是它唯一的重置信号。
      if (historyObservation.change === "rewind" || historyObservation.change === "rewrite")
        bucket.missStreak = undefined
      // 261126 Red 压缩标记同桶比较：只有前次与本次都有明确标记、且本次提交更晚才算
      // 「本请求之前发生过新压缩」。首次基线、缺标记、标记回退都不猜。标题/压缩摘要等
      // 没有本地标记的调用不更新它，避免无消息请求污染 handle.process 的序列。
      const compactionAt = context.lastCompactionAt
      const compacted =
        compactionAt !== undefined && bucket.compactionAt !== undefined && compactionAt > bucket.compactionAt
      if (compactionAt !== undefined) bucket.compactionAt = compactionAt
      const observation: CaptureObservation = {
        status: "captured",
        requestID,
        previousRequestID: previous?.requestID,
        system: transition(previous?.system, current.system),
        tools: transition(previous?.tools, current.tools),
        history: historyObservation,
        parameters: transition(previous?.parameters, current.parameters),
        serialized: {
          ...current.serialized,
          change: previous
            ? previous.serialized.sha256 === current.serialized.sha256 ? "unchanged" : "changed"
            : "baseline",
        },
        affinity,
        affinityChange: compareAffinity(previous?.affinity, affinity),
        ...(current.route && { route: compareRoute(previous?.route, current.route, sessionID) }),
        wire: {
          sha256: current.wire.sha256,
          length: current.wire.length,
          change: previous ? (previous.wire.sha256 === current.wire.sha256 ? "unchanged" : "changed") : "baseline",
        },
        afterCompression,
        ...(compacted ? { compacted: true } : {}),
      }

      record("request.prefix", {
        ...common(),
        status: observation.status,
        system: observation.system,
        tools: observation.tools,
        history: observation.history,
        parameters: observation.parameters,
        serialized: observation.serialized,
        affinity: observation.affinity,
        wire: observation.wire,
        afterCompression: observation.afterCompression,
        ...(observation.compacted === undefined ? {} : { compacted: observation.compacted }),
      })
      notify(() => hooks?.capture?.(observation))
      return observation
    },
    event(event) {
      const observation = observe(event)
      notify(() => hooks?.event?.(event, observation))
      return observation
    },
    transport(input, scopedRequestID) {
      const observation: TransportObservation = {
        requestID: scopedRequestID,
        ...(input.accountID === undefined ? {} : { accountHash: identity(input.accountID) }),
        endpointHash: identity(input.endpoint),
        ...(input.responseRequestID === undefined ? {} : { responseRequestHash: identity(input.responseRequestID) }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.quota5h && Number.isFinite(input.quota5h.deltaPp) &&
          input.quota5h.deltaPp >= 0 && input.quota5h.deltaPp <= 100 &&
          Number.isSafeInteger(input.quota5h.intervalMs) && input.quota5h.intervalMs >= 0
          ? { quota5h: { deltaPp: input.quota5h.deltaPp, intervalMs: input.quota5h.intervalMs } }
          : {}),
        ...routeHashes(input),
      }
      record("request.transport", { sessionID, modelKey, runtime, ...observation })
      return observation
    },
    providerUsage(observation, output) {
      record("request.provider-usage", { ...common(), ...observation })
      notify(() => hooks?.providerUsage?.(observation, output))
    },
    started(requestID, startedAt) {
      notify(() => context.onImageReceipt?.(undefined))
      notify(() => hooks?.started?.(requestID, startedAt))
    },
    responded(requestID, respondedAt, status) {
      notify(() => hooks?.responded?.(requestID, respondedAt, status))
    },
    rejected(requestID) {
      notify(() => hooks?.rejected?.(requestID))
    },
  }
  return observer
}

// 261007 Red 只传播诊断关联号，不加 HTTP header，也不修改 SDK 参数或实际 body。
// 261126 Red 出站方需要拿到同一个关联号做本地传递（native 的响应关联），但仍不进入请求本身。
export function withRequest<T>(observer: ScopedObserver, work: (requestID: string) => T): T {
  const requestID = crypto.randomUUID()
  const startedAt = Date.now()
  // 261126 Red Flight Recorder 在真实出站前拿到同一关联号与起始时刻；钩子失败不得中断请求。
  notify(() => observer.started?.(requestID, startedAt))
  return transportScope.run({ observer, requestID }, () => work(requestID))
}

// 261126 Red native 出站拒绝使用同一关联号通知观察器；SDK 中间件在自己的 reject 分支调用
// hooks.rejected，native-runtime 在 fetch 失败时调用这里。
export function observeRequestFailure(): void {
  const scoped = transportScope.getStore()
  if (!scoped?.observer.rejected) return
  try {
    scoped.observer.rejected(scoped.requestID)
  } catch {
    // 261126 Red 取证失败不得改变 fetch 错误本身。
  }
}

export function observeTransport(input: TransportInput, parsed?: ParsedBody): TransportObservation | undefined {
  const scoped = transportScope.getStore()
  if (!scoped?.observer.transport) return
  try {
    // OAuth rewrites both the SDK URL and headers. Only this final dispatch is authoritative.
    observeDispatch(input.endpoint, input.headers instanceof Headers ? input.headers : undefined, input.body, parsed)
    return scoped.observer.transport(input, scoped.requestID)
  } catch {
    // 261007 Red 诊断 sink 失败不影响认证、路由及 fetch；账号/端点原文从不落日志。
    return undefined
  }
}

// Read the common V3/V4 finish fields before SDK normalization.
type StreamPart = { readonly type: string; readonly delta?: unknown; readonly usage?: unknown; readonly providerMetadata?: unknown }

// 261126 Red FR-06：只复制普通 record 形态的 headers；Headers 实例 spread 后会丢内容，
// 宁可不关联也不改变响应字段值。拷贝与请求体、provider headers 无关，只活在内存里。
function correlateResponseHeaders<T>(result: T, requestID: string | undefined): T {
  if (requestID === undefined) return result
  const response = (result as { response?: { headers?: unknown } }).response
  const original = response?.headers
  if (!isRecord(original) || original instanceof Headers) return result
  const headers = { ...original }
  bindResponseHeaders(headers, requestID)
  return { ...(result as object), response: { ...response, headers } } as T
}
export function middleware(observer: ScopedObserver) {
  return {
    specificationVersion: "v3" as const,
    async wrapStream<T>({ doStream }: { readonly doStream: () => PromiseLike<T> }): Promise<T> {
      return withRequest(observer, async () => {
        let result: T
        try {
          result = await doStream()
        } catch (error) {
          // 261126 Red SDK 可能在内部重试并吞掉这次的拒绝；同一关联号上先留失败证据。
          // 取消（AbortError，含被包装成 cause 的形态）不是失败尝试，交给调用方取消。
          const aborted =
            error instanceof Error &&
            (error.name === "AbortError" || (error.cause instanceof Error && error.cause.name === "AbortError"))
          const scoped = transportScope.getStore()
          if (!aborted && scoped?.observer === observer) notify(() => observer.rejected?.(scoped.requestID))
          throw error
        }
        // 261012 Red requestID 在 wrapStream 当刻定影：流的消费发生在 ALS 之外，
        // 关联号必须先于流对象存活下来。
        const scoped = transportScope.getStore()
        const requestID = scoped?.observer === observer ? scoped.requestID : undefined
        // 261129 Red 响应头已经拿到：请求体上传完成，服务端开始应答。之后到首个流块
        // 才是真正的「等上游开口」，两者分开计时。
        if (requestID) observeHeaders()
        try {
          observer.capture((result as { request?: { body?: unknown } }).request?.body)
        } catch {
          // 261004 Red Evidence logging is best-effort and must not fail the provider stream.
        }

        // 261126 Red FR-06：copy 在返回给 SDK 前完成，finish-step.response.headers 才能拿到
        // 同一个对象身份；无 headers 时 result 原样返回（undefined 绝不改成 {}）。
        result = correlateResponseHeaders(result, requestID)
        // 261012 Red 原始 vendor usage 在 AI SDK 归一化（cached_tokens ?? 0）之前旁路观察：
        // 旁路 transform 逐 part 原样透传——不缓冲、不改 parts、不动 token 语义，
        // 错误/取消/背压经 pipeThrough 原样传播。
        const stream = (result as { stream?: ReadableStream<StreamPart> }).stream
        if (!requestID || !observer.providerUsage || !stream) return result
        const output = new OutputWindow()
        const observed = stream.pipeThrough(
          new TransformStream<StreamPart, StreamPart>({
            transform(part, controller) {
              output.observe(part.type, part.delta)
              if (part.type === "finish") {
                try {
                  observer.providerUsage?.(providerUsage(part, requestID), output)
                } catch {
                  // 261012 Red 观察失败不得改变流内容或中止传输。
                }
              }
              controller.enqueue(part)
            },
          }),
        )
        return { ...(result as object), stream: observed } as unknown as T
      })
    },
  }
}

export function reset() {
  buckets.clear()
  evictor.clear()
  responseCorrelation = new WeakMap()
}

export function size() {
  return buckets.size
}

export * as RequestEvidence from "./request-evidence"
