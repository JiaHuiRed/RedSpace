import * as PromptSections from "./prompt-sections"
import { Cause, Exit, Schema } from "effect"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import type { LLMEvent } from "@redcode-ai/llm"
import type { ModelID, ProviderID } from "@/provider/schema"
import type { MessageID, SessionID } from "./schema"
import * as Writer from "./flight-request-writer"
import { linkOutput, OutputWindow } from "./step-timing"
import { CacheComparisonTypes, CacheMissReasons, CaptureFailureReasons, tokenCount } from "./request-evidence"
import type {
  CaptureObservation,
  EventObservation,
  ObserverHooks,
  ProviderUsageObservation,
  Runtime,
} from "./request-evidence"

// 261126 Red 每会话只保留最近 128 次真实模型请求。裁剪与插入在同一个短事务里完成，
// 索引 (session_id, time_created, id) 直接服务「最新 128」子查询；结算只用 UPDATE，
// 已被裁剪或淘汰的行不会因为迟到的 finish/错误响应被复活。
export { KEEP_PER_SESSION } from "./flight-request-writer"
// provider/model/会话/消息/关联号都是短标识；超限视为不可信输入，整行跳过而不截断成另一个 ID。
const MAX_ID_BYTES = 512

export const PrefixChange = Schema.Literals(["baseline", "unchanged", "append", "rewind", "rewrite"])
type PrefixChange = typeof PrefixChange.Type

const metric = Schema.optional(Schema.Finite)
const Section = Schema.Struct({
  change: PrefixChange,
  count: Schema.Int,
  bytes: Schema.Int,
  countDelta: Schema.optional(Schema.Int),
  bytesDelta: Schema.optional(Schema.Int),
  firstDifference: Schema.optional(Schema.Int),
})
const Comparison = Schema.Literals(["baseline", "unchanged", "changed"])
const Affinity = Schema.Literals(["baseline", "unchanged", "changed", "unknown"])
const AttemptKind = Schema.Literals(["initial", "session-retry", "transport-retry", "continuation", "unknown"])
const Capture = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("captured"),
    previousRequestID: Schema.optional(Schema.String),
    system: Section,
    tools: Section,
    history: Section,
    parameters: PrefixChange,
    wire: Comparison,
    serialized: Comparison,
    affinity: Affinity,
    route: Schema.optional(Schema.Struct({
      endpoint: Comparison,
      sessionHeaders: Affinity,
      opencodeSession: Schema.optional(Schema.Literals(["matched", "different", "missing", "unknown"])),
    })),
    compacted: Schema.optional(Schema.Literal(true)),
    compression: Schema.optional(
      Schema.Struct({
        receipts: Schema.Int,
        blockCount: Schema.Finite,
        inputTokensEstimated: Schema.Finite,
        summaryTokensEstimated: Schema.Finite,
        netSavingsEstimated: Schema.Finite,
      }),
    ),
  }),
  Schema.Struct({ status: Schema.Literal("unsupported"), reason: Schema.Literals(CaptureFailureReasons) }),
])

const Assembly = Schema.Struct({
  resolveMs: Schema.Int,
  prepareMs: Schema.Int,
  beforePluginBytes: Schema.Int,
  afterPluginBytes: Schema.Int,
  environmentBytes: metric,
  instructionBytes: metric,
  companionBytes: metric,
  mcpBytes: metric,
  skillBytes: metric,
  soulBytes: metric,
  baselineBytes: metric,
  handoffBytes: metric,
  dynamicTailBytes: metric,
  userSystemBytes: metric,
  firstChangedSection: Schema.optional(Schema.Literals(PromptSections.labels)),
})
export const Diagnostics = Schema.Struct({
  version: Schema.Literal(1),
  assembly: Schema.optional(Assembly),
  responseHeadersMs: metric,
  firstContentMs: metric,
  firstOutputMs: Schema.optional(NonNegativeInt),
  generationMs: Schema.optional(NonNegativeInt),
  runtime: Schema.Literals(["ai-sdk", "native"]),
  attempt: Schema.optional(AttemptKind),
  httpStatus: Schema.optional(Schema.Int),
  capture: Schema.optional(Capture),
  cacheComparison: Schema.optional(Schema.Struct({
    type: Schema.Literals(CacheComparisonTypes),
    reason: Schema.optional(Schema.Literals(CacheMissReasons)),
    missedTokens: Schema.optional(NonNegativeInt),
    reusableTokens: Schema.optional(NonNegativeInt),
  })),
  instructions: Schema.optional(
    Schema.Struct({
      source: Schema.Literal("provider"),
      inputTokens: metric,
      cachedTokens: metric,
      cacheWriteTokens: metric,
      missTokens: metric,
    }),
  ),
  unattributedInputTokens: metric,
}).annotate({ identifier: "FlightRecorderDiagnostics" })
type Diagnostics = typeof Diagnostics.Type

// 261126 Red 行 data 的唯一契约：只允许这些白名单字段。present zero 与 missing 由键是否
// 出现区分；缺 usage/时间就是未知，不借用同一步、重试或续写的另一份数字。
export type RequestData = {
  readonly outcome: "completed" | "failed" | "cancelled" | "unknown"
  // 总输入，含缓存命中/写入。
  readonly input?: number
  readonly output?: number
  readonly cacheRead?: number
  readonly cacheWrite?: number
  // 派生值 = input - cacheRead（未从缓存读取，包含缓存写入）。两端都有且 read ≤ input 时
  // 才出现；read > input 属矛盾数据，omit 而不是钳成 0，原始 read/input 仍保留供检查。
  readonly cacheMiss?: number
  readonly durationMs?: number
  // 从调用尝试开始到首个适配后的流事件，可包含 SDK step-start。
  readonly firstEventMs?: number
  // 缺省 = 本次没有可比较的前缀证据（unsupported/首次基线之前）；compressed 只表示
  // 「本请求之前观察到新压缩」，不是「确定没有缓存」。
  readonly prefix?: {
    readonly system: PrefixChange
    readonly tools: PrefixChange
    readonly history: PrefixChange
    readonly compressed: boolean
  }
  readonly diagnostics?: Diagnostics
}

type Usage = Pick<RequestData, "input" | "output" | "cacheRead" | "cacheWrite" | "cacheMiss">
type SectionObservation = Extract<CaptureObservation, { status: "captured" }>["system"]
type UsageEvent = Extract<EventObservation, { type: "usage" }>

type Attempt = {
  readonly kind: typeof AttemptKind.Type
  readonly firstChangedSection?: PromptSections.Label
  readonly requestID: string
  readonly started: number
  readonly startedAt: number
  output?: OutputWindow
  readonly writer: ReturnType<typeof Writer.insert>
  capture?: typeof Capture.Type
  // 261129 Red 响应头到达时刻：responded - started 是「上传请求体 + 服务端排队」，
  // firstEventAt - responded 才是「等上游首 token」。不参与结算，只为把慢拆开。
  respondedAt?: number
  httpStatus?: number
  firstEventAt?: number
  firstContentAt?: number
  // 261126 Red AI SDK 只认同 ID 的原始 vendor usage；native 用共享 LLMEvent 的归一化值。
  raw?: ProviderUsageObservation
  usage?: UsageEvent
  // SDK 的 finish part（providerUsage 钩子）或 native 的 finish 事件是本请求完成的证据；
  // 不用整流退出/总量推断单次请求。
  finishedAt?: number
  error: boolean
  settled: boolean
}

export type Recorder = Required<ObserverHooks> & {
  readonly continuation: () => void
  readonly settle: (exit: Exit.Exit<unknown, unknown>) => void
}

export type CreateInput = {
  readonly sections?: ReturnType<typeof PromptSections.measure>
  readonly assembly?: typeof Assembly.Type
  readonly sessionID: SessionID
  readonly messageID: MessageID
  readonly providerID: ProviderID
  readonly modelID: ModelID
  readonly runtime: Runtime
  readonly sessionRetry?: boolean
  readonly anthropic?: boolean
}

const cacheMiss = (input: number | undefined, cacheRead: number | undefined) =>
  input === undefined || cacheRead === undefined || cacheRead > input ? undefined : input - cacheRead

// 261126 Red Anthropic 把输入拆成未缓存、缓存读取、缓存写入三项，三项齐全才能确定总量。
function splitInput(base: number | undefined, read: number | undefined, write: number | undefined) {
  return base === undefined || read === undefined || write === undefined ? undefined : tokenCount(base + read + write)
}

function reportedUsage(fields: ProviderUsageObservation["fields"], anthropic: boolean | undefined): Usage {
  const base = tokenCount(fields["input_tokens"] ?? fields["prompt_tokens"])
  const read = tokenCount(fields["cache_read_input_tokens"])
  const write = tokenCount(fields["cache_creation_input_tokens"])
  const split = anthropic || read !== undefined || write !== undefined
  const input = split ? splitInput(base, read, write) : base
  const hit = tokenCount(fields["prompt_cache_hit_tokens"])
  const miss = tokenCount(fields["prompt_cache_miss_tokens"])
  // 261126 Red 部分兼容网关的 hit 是累计值。按本次输入上限和可用的 hit+miss 分项核验。
  const validBreakdown =
    !split &&
    input !== undefined &&
    (hit === undefined || hit <= input) &&
    (miss === undefined || miss <= input) &&
    (hit === undefined || miss === undefined || hit + miss === input)
  const cacheRead = split
    ? read
    : (tokenCount(fields["input_tokens_details.cached_tokens"] ?? fields["prompt_tokens_details.cached_tokens"]) ??
      (validBreakdown ? hit : undefined))
  const cacheWrite = split
    ? write
    : tokenCount(fields["input_tokens_details.cache_write_tokens"] ?? fields["prompt_tokens_details.cache_write_tokens"])
  const output = tokenCount(fields["output_tokens"] ?? fields["completion_tokens"])
  const uncached = cacheMiss(input, cacheRead) ?? (cacheRead === undefined && validBreakdown ? miss : undefined)
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
    ...(uncached === undefined ? {} : { cacheMiss: uncached }),
  }
}

// 261126 Red native 走共享 LLMEvent 的归一化 usage：inputTokens 已是含缓存的总输入，
// 三个 breakdown 字段各自可选，缺失仍然保持缺失。
function normalizedUsage(observation: UsageEvent, anthropic: boolean | undefined): Usage {
  const usage = observation.rawUsage
  const cacheRead = tokenCount(usage?.cacheReadInputTokens)
  const cacheWrite = tokenCount(usage?.cacheWriteInputTokens)
  const input = anthropic
    ? splitInput(tokenCount(usage?.nonCachedInputTokens), cacheRead, cacheWrite)
    : tokenCount(usage?.inputTokens)
  const output = tokenCount(usage?.outputTokens)
  const miss = cacheMiss(input, cacheRead)
  return {
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
    ...(miss === undefined ? {} : { cacheMiss: miss }),
  }
}

function section(observation: SectionObservation): typeof Section.Type {
  return {
    change: observation.change,
    count: observation.count,
    bytes: observation.length,
    countDelta: observation.countDelta,
    bytesDelta: observation.lengthDelta,
    firstDifference: observation.difference?.index,
  }
}

function diagnosticsCapture(observation: CaptureObservation): typeof Capture.Type {
  if (observation.status === "unsupported") return { status: observation.status, reason: observation.reason }
  const receipts = observation.afterCompression
  return {
    status: observation.status,
    previousRequestID: observation.previousRequestID,
    system: section(observation.system),
    tools: section(observation.tools),
    history: section(observation.history),
    parameters: observation.parameters.change,
    wire: observation.wire.change,
    serialized: observation.serialized.change,
    affinity: observation.affinityChange,
    route: observation.route,
    compacted: observation.compacted === true ? true : undefined,
    compression:
      receipts.length === 0
        ? undefined
        : {
            receipts: receipts.length,
            ...receipts.reduce(
              (total, record) => ({
                blockCount: total.blockCount + record.blockCount,
                inputTokensEstimated: total.inputTokensEstimated + record.inputTokensEstimated,
                summaryTokensEstimated: total.summaryTokensEstimated + record.summaryTokensEstimated,
                netSavingsEstimated: total.netSavingsEstimated + record.netSavingsEstimated,
              }),
              { blockCount: 0, inputTokensEstimated: 0, summaryTokensEstimated: 0, netSavingsEstimated: 0 },
            ),
          },
  }
}

// 被下一次出站取代时，只有已经看到终态 finish 且没有错误的才算完成；其余保持未知。
function supersededOutcome(attempt: Attempt): RequestData["outcome"] {
  if (attempt.error) return "failed"
  return attempt.finishedAt !== undefined ? "completed" : "unknown"
}

export function create(input: CreateInput): Recorder {
  let current: Attempt | undefined
  // Same-message requests are not necessarily retries: a length continuation also starts a new stream.
  let next: typeof AttemptKind.Type = input.sessionRetry ? "session-retry" : "initial"
  const baseDiagnostics = { version: 1 as const, runtime: input.runtime }

  const settle = (attempt: Attempt, outcome: RequestData["outcome"]) => {
    if (attempt.settled) return
    attempt.settled = true
    if (!attempt.writer) return
    // 261126 Red AI SDK 只认同 ID 的原始 vendor usage；native 才用归一化的 step-finish。
    const fields = attempt.raw?.fields ?? attempt.usage?.providerFields
    const usage = fields
      ? reportedUsage(fields, input.anthropic)
      : attempt.usage
        ? normalizedUsage(attempt.usage, input.anthropic)
        : undefined
    const attribution = attempt.raw ?? attempt.usage
    const capture = attempt.capture
    // 261126 Red SDK 收到 provider finish 后可能还要等本地工具或权限；那段不是模型耗时。
    const end = attempt.finishedAt ?? (outcome === "unknown" ? undefined : performance.now())
    const data: RequestData = {
      outcome,
      ...(usage ?? {}),
      ...(end === undefined ? {} : { durationMs: Math.round(end - attempt.started) }),
      ...(attempt.firstEventAt === undefined || (end !== undefined && attempt.firstEventAt > end)
        ? {}
        : { firstEventMs: Math.round(attempt.firstEventAt - attempt.started) }),
      ...(capture?.status === "captured"
        ? {
            prefix: {
              system: capture.system.change,
              tools: capture.tools.change,
              history: capture.history.change,
              compressed: capture.compression !== undefined || capture.compacted === true,
            },
          }
        : {}),
      diagnostics: {
        ...baseDiagnostics,
        attempt: attempt.kind,
        httpStatus: attempt.httpStatus,
        ...(input.assembly && { assembly: {
          ...input.assembly,
          ...input.sections?.bytes,
          ...(attempt.firstChangedSection && { firstChangedSection: attempt.firstChangedSection }),
        } }),
        ...(attempt.respondedAt !== undefined && (end === undefined || attempt.respondedAt <= end)
          ? { responseHeadersMs: Math.round(attempt.respondedAt - attempt.started) } : {}),
        ...(attempt.firstContentAt !== undefined && (end === undefined || attempt.firstContentAt <= end)
          ? { firstContentMs: Math.round(attempt.firstContentAt - attempt.started) } : {}),
        ...attempt.output?.measure(attempt.started),
        capture,
        cacheComparison: attempt.raw?.cacheComparison,
        instructions: attribution?.instructions && { source: "provider", ...attribution.instructions },
        unattributedInputTokens: attribution?.unattributedInputTokens,
      },
    }
    Writer.update(attempt.writer, attempt.requestID, data)
  }

  const enqueue = (requestID: string, startedAt: number) => {
    const ids = [requestID, input.sessionID, input.messageID, input.providerID, input.modelID]
    if (ids.some((id) => Buffer.byteLength(id, "utf8") > MAX_ID_BYTES)) return
    return Writer.insert({
      id: requestID,
      session_id: input.sessionID,
      message_id: input.messageID,
      time_created: startedAt,
      provider_id: input.providerID,
      model_id: input.modelID,
      data: { outcome: "unknown", diagnostics: { ...baseDiagnostics, attempt: next } },
    })
  }

  return {
    continuation() {
      next = "continuation"
    },
    started(requestID, startedAt) {
      const started = performance.now()
      // 261126 Red 出站是唯一插入点。同一路流里新的出站（SDK 重试/续写）先收尾上一个
      // 未结算的尝试，后续事件与原始 usage 只归新尝试，绝不把多次尝试汇总成一行。
      if (current && !current.settled) settle(current, supersededOutcome(current))
      current = {
        kind: next,
        requestID,
        startedAt,
        output: input.runtime === "native" ? new OutputWindow() : undefined,
        firstChangedSection: input.sections?.sent(JSON.stringify([input.providerID, input.modelID, input.runtime])),
        started,
        writer: enqueue(requestID, startedAt),
        error: false,
        settled: false,
      }
      next = "unknown"
    },
    responded(requestID, respondedAt, status) {
      // 261129 Red 只认当前出站的响应头时刻；已结算/不符 ID 的尝试不写，避免把重试的
      // 响应头算到新一轮上。
      const attempt = current
      if (!attempt || attempt.settled || attempt.requestID !== requestID || attempt.respondedAt !== undefined) return
      attempt.respondedAt = performance.now()
      if (status !== undefined && Number.isInteger(status) && status >= 100 && status <= 599) {
        attempt.httpStatus = status
        if (status >= 400) next = "transport-retry"
      }
    },
    capture(observation: CaptureObservation) {
      // 261126 Red 只认与当前出站同 ID 的观察；迟到/不符 ID 的 capture 直接忽略，
      // 不抢新 current，也不会复活已淘汰的行。
      if (!current || current.requestID !== observation.requestID) return
      current.capture = diagnosticsCapture(observation)
    },
    event(event: LLMEvent, observation: EventObservation | undefined) {
      const attempt = current
      if (!attempt || attempt.settled) return
      attempt.firstEventAt ??= performance.now()
      if (event.type === "text-delta" && event.text.length) attempt.firstContentAt ??= performance.now()
      // Native emits the provider deltas directly. For AI SDK use the raw
      // middleware clock instead: adapted events can be held behind a local tool.
      if (input.runtime === "native" && "text" in event) attempt.output?.observe(event.type, event.text)
      if (event.type === "step-finish" && event.requestID === attempt.requestID && !attempt.error &&
          observation?.type === "usage" && observation.usageStatus === "reported") {
        const window = attempt.output?.measure(attempt.started)
        if (window) linkOutput(event, {
          firstOutput: attempt.startedAt + window.firstOutputMs,
          generationMs: window.generationMs,
        })
      }
      if (event.type === "provider-error") {
        attempt.error = true
        return
      }
      // AI SDK 的完成证据来自同请求的 finish part（providerUsage），整流 finish 不补账；
      // native 没有原始 usage 旁路，共享 LLMEvent 的 finish 才是本请求的终态。
      if (event.type === "finish") {
        if (input.runtime === "native") attempt.finishedAt ??= performance.now()
        return
      }
      if (input.runtime !== "native" || event.type !== "step-finish" || attempt.usage) return
      if (observation?.type === "usage" && observation.usageStatus === "reported") attempt.usage = observation
    },
    providerUsage(observation, output) {
      // 261126 Red 同 ID 的 finish part 同时是本次请求的完成证据与 usage 来源；不符 ID 忽略。
      const attempt = current
      if (!attempt || attempt.settled || attempt.requestID !== observation.requestID) return
      attempt.raw = observation
      attempt.output = output
      attempt.finishedAt ??= performance.now()
    },
    rejected(requestID) {
      // 261126 Red SDK 自动重试会吞掉 doStream 拒绝；这里按出站 ID 立即结算失败，
      // 不等整流退出，避免下一次 started 把这次记成 unknown。
      const attempt = current
      if (!attempt || attempt.settled || attempt.requestID !== requestID) return
      attempt.error = true
      settle(attempt, "failed")
      current = undefined
      next = "transport-retry"
    },
    settle(exit) {
      const attempt = current
      if (!attempt) return
      const interrupted = Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
      const failed = attempt.error || (Exit.isFailure(exit) && !interrupted)
      // 261126 Red 先判失败：SDK 在解析/传输失败时也可能先吐一个 error finish part，
      // 不能让「看到 finish」盖过整流失败。取消后已收到完成 part 的仍按完成记。
      const outcome = failed ? "failed" : attempt.finishedAt !== undefined ? "completed" : interrupted ? "cancelled" : "unknown"
      settle(attempt, outcome)
      current = undefined
    },
  }
}

export * as FlightRecording from "./flight-recording"
