import type { BabyObserver } from "./token-baby"
import { cacheBuckets } from "@redcode-ai/core/util/cache-rate"
import { Image } from "@/image/image"
import { Cause, Deferred, Duration, Effect, Exit, Layer, Context, Scope, Schema } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { FileReadRequiredError, FileTime } from "@/file/time"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { Snapshot } from "@/snapshot"
import * as Session from "./session"
import { LLM } from "./llm"
import { ToolDiscovery } from "./tool-discovery"
import { MissingFinishReasonError } from "./llm/ai-sdk"
import { MessageV2 } from "./message-v2"
import { assess } from "./overflow"
import { PartID } from "./schema"
import type { SessionID } from "./schema"
import { SessionRetry } from "./retry"
import { isQuotaExhausted, terminalRateLimitGuidance } from "@/provider/error"
import { SessionStatus } from "./status"
import { SessionSummary } from "./summary"
import { wantsStepAnchor } from "./system"
import { Canary } from "./canary"
import type { Provider } from "@/provider/provider"
import { Snippet } from "./snippet"
import { Question } from "@/question"
import { errorChain, errorMessage } from "@/util/error"
import * as Log from "@redcode-ai/core/util/log"
import { isRecord } from "@/util/record"
import { Freeform } from "@/tool/freeform"
import type { BackgroundShellReceipt } from "@/tool/tool"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EffectBridge } from "@/effect/bridge"
import { LLMEvent, Usage } from "@redcode-ai/llm"
import { NgramDetector } from "./text-loop-detection"
import * as XmlToolCall from "./xml-tool-call"
import * as InstructionEcho from "./instruction-echo"
import * as SummaryImages from "./summary-images"
import * as RepeatToolReminder from "./repeat-tool-reminder"
import * as RepeatToolResults from "./repeat-tool-results"
import { ToolInputLoop } from "./tool-input-loop"
import * as ToolFailureGuard from "./tool-failure-guard"
import { NestedReceipts } from "./nested-receipts"
import { bookOutput, ToolClock } from "./step-timing"
import type { ToolBatch } from "./tool-batch"
import { toolReceipt } from "./tool-receipt"
import * as ConfigToolFailure from "@/config/tool-failure"
import { ConfigReasoningStall } from "@/config/reasoning-stall"
import { computerNames } from "@/computer-use/tools"
import { ComputerPrivacy } from "./computer-privacy"

// 260818 Red reasoning 流级 stall 兜底：模型卡死在纯思考流里永不 finish
// （step-3.7-flash 实测——正文/工具从未产出，step-finish 永不到达，runLoop 的
// reasoningOnly 提升逻辑走不到，turn 永不结束，后续用户消息全部 QUEUED）。
// 261020 Red 判据换代：主判据是「静默时长」（Stream.timeoutOrElse，配置
// experimental.reasoningStall.idleMs）；字符量只作防无限流的高额兜底
// （maxChars）。原先硬编码 30,000 字符会把 max 推理档的正常长思考当卡死掐断——
// 261007–261020 实测 53 次，step-5/glm/deepseek 的正文分片精确停在 30,00x 字符。
// 决策与证据：docs/notes/implemented/bug-fix/2026-08-18-reasoning-stall-safety-net.md
const log = Log.create({ service: "session.processor" })
// 260930 Red 未声明币种却报了的付费模型，每模型只 warn 一次（同进程内）。
const warnedMissingCurrency = new Set<string>()

export type Result = "compact" | "stop" | "continue"
type RetryHistory = (reason: "reference" | "retry") => Effect.Effect<LLM.StreamInput["messages"] | undefined>

// 261013 Red Diagnostic-only, monotonic timestamps; never part of persisted/model-visible messages.
export interface CompactionTiming {
  firstEventAt?: number
  firstContentAt?: number
  streamCompletedAt?: number
  usageMs: number
  cleanupMs: number
  eventHandlingMs: number
  attempts: number
}

export interface Handle {
  readonly nested?: NestedReceipts
  readonly message: MessageV2.Assistant
  readonly snapshot?: string
  readonly compactionTiming?: CompactionTiming
  readonly compactionTrigger?: MessageV2.CompactionTrigger
  readonly stoppedByPermission?: boolean
  readonly stoppedByToolFailure?: boolean
  // 流内重复检测命中并停止本轮（正文、reasoning 或工具参数）：prompt.ts 据此把
  // 停止原因落成消息 error（task 子代理回执与通知靠它判失败），processor 自己不写 error。
  readonly stoppedByRepeatLoop?: boolean
  readonly guardToolCall?: (callID: string, name: string, input: unknown, builtinRead?: boolean) => Effect.Effect<void>
  readonly trackBackgroundShell?: (callID: string, receipt: Promise<BackgroundShellReceipt>) => void
  readonly beginTool?: () => () => void
  readonly updateToolCall: (
    toolCallID: string,
    name: string,
    update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
  ) => Effect.Effect<MessageV2.ToolPart | undefined>
  readonly completeToolCall: (
    toolCallID: string,
    output: {
      title: string
      metadata: Record<string, any>
      output: string
      attachments?: MessageV2.FilePart[]
    },
  ) => Effect.Effect<void>
  readonly process: (
    streamInput: LLM.StreamInput,
    onResponse?: Effect.Effect<void>,
    retryHistory?: RetryHistory,
    preflight?: MessageV2.StepFinishPart["preflight"],
    prefixTokens?: number,
  ) => Effect.Effect<Result>
  /** 261123 Red 真正下发给用户的第一个正文字片时刻（Date.now()）；首字延迟诊断只看这一个口径。 */
  readonly firstTextAt: number | undefined
  // 260728 Red 上一次 process() 从正文/思考链里打捞出的文本态工具调用（见 xml-tool-call.ts）
  readonly salvagedToolCalls: readonly XmlToolCall.ParsedCall[]
}

type Input = {
  summaryImages?: boolean
  baby?: BabyObserver
  batch?: ToolBatch
  assistantMessage: MessageV2.Assistant
  sessionID: SessionID
  model: Provider.Model
}

export interface Interface {
  readonly create: (input: Input) => Effect.Effect<Handle>
}

type ToolCall = {
  partID: MessageV2.ToolPart["id"]
  messageID: MessageV2.ToolPart["messageID"]
  sessionID: MessageV2.ToolPart["sessionID"]
  done: Deferred.Deferred<void>
  inputEnded: boolean
  privateInput?: boolean
  // 261021 Red 该 callID 的 part 已经终结（completed/error）后又被复用（中断后迟到的同一事件）：
  // 后续事件只能读、不能再改状态，否则 part 会被推回 running 且永远等不到新的 result。
  sealed?: boolean
  // 261101 Red tool-input-delta 增量缓冲：写长文档时模型流式生成 args 要几十秒到几分钟，
  // 此前 delta 全被丢弃，TUI 只能等 tool-call 一次性拿到完整 input——中间毫无反馈，看起来像卡死。
  // raw 按节流间隔推给客户端做渐进预览（纯 bus 推送不落库，完成时 state 切 running 自然丢弃 raw）。
  rawBuffer?: string
  rawFlushedAt?: number
  inputLoop?: ToolInputLoop
}

// 261028 Red 同一 text part 内连续闭合的引用标记达到该数即判复述循环（对齐 NgramDetector 的 3 次阈值）。
const REFERENCE_LOOP_LIMIT = 3

// 261113 Red n-gram 命中后的可见说明。此前复用 Loop Recovery 的 RECOVERY_PROMPTS.stop：
// 那是注入给模型的跨 step 纠偏提示，文案谎称「多次恢复尝试后」——流内检测是第一次命中就停，
// 且发给用户的说明不该是英文的模型指令。
const NGRAM_STOP_NOTICE =
  "\n\n[RedSpace] 检测到模型输出在反复重复同一段内容，已停止本轮生成以避免继续消耗额度。任务若未完成，可直接续发消息继续。"

// 261113 Red 用量估算按 UTF-8 字节计（约 4 字节/token），与 session/llm.ts 的流断估算同一口径。
// Bun 的 Buffer.byteLength 对孤立代理码元计 2 字节，先按 TextEncoder 的口径替换成 U+FFFD。
const byteLength = (text: string) => Buffer.byteLength(text.toWellFormed(), "utf8")

// 261101 Red tool-input-delta 的推送节流：≥400ms 或缓冲 ≥2048 字符才推一条 PartDelta，
// 避免每 token 一条事件（90 tok/s）把 bus/SSE 和前端 store 打爆；tool-input-end 兜底 flush 尾段。
const TOOL_INPUT_PUSH_INTERVAL = 400
const TOOL_INPUT_PUSH_CHARS = 2048

const DUPLICATE_TOOL_CALL = "Duplicate tool call ID in one assistant message. Stopped to avoid mismatched tool results."

// 261122 Red 第二批：慢轮次摘要阈值。桌面 sidecar 默认 WARN 级日志，info 的 llm.setup/ttft
// 不会落盘；超过该阈值的 step 用 warn 记一条有界摘要（关联号 + 各段耗时），默认配置就能取证。
const SLOW_TURN_MS = 30_000

interface ProcessorContext extends Input {
  toolcalls: Record<string, ToolCall>
  shouldBreak: boolean
  snapshot: string | undefined
  blocked: boolean
  toolFailureStopped: boolean
  compactionTrigger?: MessageV2.CompactionTrigger
  preflight?: MessageV2.StepFinishPart["preflight"]
  prefixTokens?: number
  currentText: MessageV2.TextPart | undefined
  reasoningMap: Record<string, MessageV2.ReasoningPart>
  // 260710 Red n-gram 文本重复检测（单 step 内）
  ngramDetector: NgramDetector
  ngramTripped: boolean
  // 261113 Red 命中时已产出的正文字符数（通知用）；currentText 在 cleanup 后已清空，不能现取。
  ngramTextLen: number
  // 261113 Red reasoning 通道的同类检测：独立 detector（不与正文混喂，避免跨通道拼出假重复）。
  // 内联 <think> 被 ThinkTagScanner 拆进 reasoning 后，整段循环只出现在 reasoning-delta 里。
  reasoningNgramDetector: NgramDetector
  reasoningNgramTripped: boolean
  reasoningNgramTextLen: number
  // 261113 Red 自动中止（重复检测）没有供应商 usage 时的估算来源：本 step 已消费的正文/思考
  // 字节，以及是否已收到实报 step-finish（实报到了就不再补估算，防双记）。见 process 出口。
  streamedTextBytes: number
  streamedReasoningBytes: number
  stepFinishBooked: boolean
  bookingEstimatedUsage: boolean
  // 260812 cc DCP reminder 泄露流式拦截：已触发标志（防同一段多次剥离）
  leakTripped: boolean
  // 260903 cc 泄露锚点的增量扫描器（原先每条 delta 扫全文，O(n²)）
  leakScanner: InstructionEcho.LeakAnchorScanner
  // 261014 Red 泄露标记暂扣缓冲：锚点命中后，从锚点起的增量暂扣到这里，等闭合 `]`
  // 出现再放行（undefined = 不在暂扣态）。见 text-delta 分支。
  leakHold: string | undefined
  leakPending: string
  // 261028 Red 连续闭合引用标记计数，达到 REFERENCE_LOOP_LIMIT 判复述循环
  referenceMarkers: number
  referenceLoop: boolean
  // 260818 Red reasoning 流级 stall 检测：本 step 累积的 reasoning 字符数 +
  // 是否已产出过 text/tool（有产出即不算 stall）+ 是否已触发兜底
  reasoningChars: number
  stepProduced: boolean
  reasoningStallTripped: boolean
  // 260728 Red 文本态工具调用打捞：本 step 注册的工具名（防误判）+ 打捞结果
  toolNames: ReadonlySet<string>
  salvaged: XmlToolCall.ParsedCall[]
  // 创建参数预览也会置位。是否能重放还要核对 SDK、执行入口和整步的工具记录。
  toolsStarted: boolean
  // 260811 cc TTFT：首个分片时刻。必须挂在 ctx 上而不是 assistantMessage.time 上——
  // 消息对象在事件之间会被替换成新对象，写在它上面的守卫会失效、导致重复记录（实测同一条
  // 消息打了 4 次、ms 递增，落库的是最后一次，把 TTFT 高估了几秒）。
  firstChunkAt: number | undefined
  // 261122 Red 第二批：首段非空正文的时刻。首事件可能是 reasoning-start 或结构事件，
  // 与「用户看到第一段字」不是同一件事，分开量才能回答"思考后卡住"还是"上游没动静"。
  firstTextAt: number | undefined
}

type StreamEvent = LLMEvent

function isModelResponse(value: StreamEvent) {
  switch (value.type) {
    case "text-start":
    case "text-delta":
    case "reasoning-start":
    case "reasoning-delta":
    case "tool-input-start":
    case "tool-input-delta":
    case "tool-call":
      return true
    case "step-finish":
    case "finish":
      return (
        value.reason === "stop" ||
        value.reason === "length" ||
        value.reason === "tool-calls" ||
        value.reason === "content-filter"
      )
    default:
      return false
  }
}

export class Service extends Context.Service<Service, Interface>()("@redcode/SessionProcessor") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const session = yield* Session.Service
    const config = yield* Config.Service
    const bus = yield* Bus.Service
    const snapshot = yield* Snapshot.Service
    const agents = yield* Agent.Service
    const llm = yield* LLM.Service
    const permission = yield* Permission.Service
    const plugin = yield* Plugin.Service
    const summary = yield* SessionSummary.Service
    const scope = yield* Scope.Scope
    const status = yield* SessionStatus.Service
    const image = yield* Image.Service
    const flags = yield* RuntimeFlags.Service

    const recordShellExit = Effect.fn("SessionProcessor.recordShellExit")(function* (
      address: Pick<ToolCall, "partID" | "messageID" | "sessionID">,
      receipt: Promise<BackgroundShellReceipt>,
    ) {
      const { exit, stopped } = yield* Effect.promise(() => receipt)
      const part = yield* session.getPart(address)
      if (part?.type !== "tool" || part.state.status !== "completed") return
      const backgroundExit = typeof exit === "string" ? `signal ${exit}` : `exit ${exit ?? "unknown"}`
      yield* session.updatePart({
        ...part,
        state: {
          ...part.state,
          metadata: {
            ...part.state.metadata, exit: typeof exit === "number" ? exit : null, backgroundExit,
            ...(stopped && { backgroundStopped: true }),
          },
        },
      })
    })

    const create = Effect.fn("SessionProcessor.create")(function* (input: Input) {
      const privateSummary = input.assistantMessage.summary && input.summaryImages
      let snapshotMs = 0
      const cfg = yield* config.get()
      const failureLimit = ConfigToolFailure.resolve(cfg.experimental?.repeated_tool_failure_limit)
      // 261108 Red 中断预算独立于失败预算：默认 5 步。见 ConfigToolFailure.InterruptLimit。
      const interruptLimit = ConfigToolFailure.resolveInterrupt(cfg.experimental?.repeated_tool_interrupt_limit)
      // 261020 Red 纯思考兜底阈值：静默时长 + 字符兜底，均由配置拥有方解析（见 config/reasoning-stall.ts）。
      const stall = ConfigReasoningStall.resolve(cfg.experimental?.reasoningStall)
      const compactionTiming: CompactionTiming | undefined = input.assistantMessage.summary
        ? { usageMs: 0, cleanupMs: 0, eventHandlingMs: 0, attempts: 0 }
        : undefined
      const ctx: ProcessorContext = {
        assistantMessage: input.assistantMessage,
        sessionID: input.sessionID,
        model: input.model,
        toolcalls: Object.create(null),
        shouldBreak: false,
        snapshot: undefined,
        blocked: false,
        toolFailureStopped: false,
        currentText: undefined,
        firstChunkAt: undefined,
        firstTextAt: undefined,
        reasoningMap: {},
        // 260710 Red n-gram 文本重复检测
        ngramDetector: new NgramDetector(),
        ngramTripped: false,
        ngramTextLen: 0,
        // 261113 Red reasoning 通道独立检测器
        reasoningNgramDetector: new NgramDetector(),
        reasoningNgramTripped: false,
        reasoningNgramTextLen: 0,
        // 261113 Red 自动中止的估算用量来源
        streamedTextBytes: 0,
        streamedReasoningBytes: 0,
        stepFinishBooked: false,
        bookingEstimatedUsage: false,
        leakTripped: false,
        leakScanner: new InstructionEcho.LeakAnchorScanner(),
        leakHold: undefined,
  leakPending: "",
  referenceMarkers: 0,
  referenceLoop: false,
        // 260818 Red reasoning 流级 stall 检测
        reasoningChars: 0,
        stepProduced: false,
        reasoningStallTripped: false,
        // 260728 Red 文本态工具调用打捞
        toolNames: new Set<string>(),
        salvaged: [],
        toolsStarted: false,
      }
      // Dispatch can precede the SDK's step-start event. Share one start part
      // and one pre-write tree between both orderings and parallel tools.
      const makeStep = Effect.fnUntraced(function* () {
        const start = yield* Effect.cached(Effect.suspend(() => session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.sessionID,
          snapshot: ctx.snapshot,
          type: "step-start" as const,
        })))
        const beforeTool = yield* Effect.cached(Effect.gen(function* () {
          const begin = performance.now()
          ctx.snapshot = yield* snapshot.track()
          snapshotMs += Math.round(performance.now() - begin)
          const part = yield* start
          if (ctx.snapshot && !part.snapshot) yield* session.updatePart({ ...part, snapshot: ctx.snapshot })
        }))
        return { start, beforeTool }
      })
      let step = yield* makeStep()
      let aborted = false
      const nested = new NestedReceipts()
      const shellExits = new Map<string, Promise<BackgroundShellReceipt>>()
      const toolClock = new ToolClock()
      // SDK execution may precede the stream declaration. Claim each ID once per
      // entry point and assistant message, even after settleToolCall forgets it.
      const dispatched = new Set<string>()
      const builtinReads = new Set<string>()
      const declared = new Set<string>()
      let previousFailures: ReturnType<typeof ToolFailureGuard.history> | undefined
      const failures = () =>
        (previousFailures ??= ToolFailureGuard.history({
          sessionID: ctx.sessionID,
          parentID: ctx.assistantMessage.parentID,
          messageID: ctx.assistantMessage.id,
        }))
      const warned = new Set<string>()
      const reminded = new Set<string>()
      const resultReminder = RepeatToolResults.tracker(ctx.sessionID, ctx.assistantMessage.parentID, ctx.assistantMessage.id)
      let inputLoop: { id: string; length: number } | undefined
      const stopInputLoop = (id: string, length: number) => {
        if (inputLoop) return
        inputLoop = { id, length }
        input.batch?.abort()
        slog.warn("ngram.repeat", { sessionID: ctx.sessionID, channel: "tool-input", textLen: length })
      }
      let priorCalls: ReturnType<typeof RepeatToolReminder.history> | undefined
      const previousCalls = () =>
        (priorCalls ??= RepeatToolReminder.history(
          MessageV2.recentToolCalls(ctx.sessionID, 24, ctx.assistantMessage.parentID, ctx.assistantMessage.id),
        ))
      const budgetChecks = new Map<string, { signature: string; decision: Effect.Effect<boolean> }>()
      // 261104 Red step-finish 已到的信号槽：process 每个 attempt 重建，handleEvent 收到
      //   step-finish 时完成——race 侧据此把「响应主体完成后的流静默」切到 idleAfterUsageMs 短窗。
      let stepFinishSeen: Deferred.Deferred<void> | undefined
      const slog = log.clone().tag("session.id", input.sessionID).tag("messageID", input.assistantMessage.id)

      const parse = (e: unknown) =>
        MessageV2.fromError(e, {
          providerID: input.model.providerID,
          aborted,
        })

      const settleToolCall = Effect.fn("SessionProcessor.settleToolCall")(function* (toolCallID: string) {
        const done = ctx.toolcalls[toolCallID]?.done
        shellExits.delete(toolCallID)
        budgetChecks.delete(toolCallID)
        delete ctx.toolcalls[toolCallID]
        if (done) yield* Deferred.succeed(done, undefined).pipe(Effect.ignore)
      })

      const readToolCall = Effect.fn("SessionProcessor.readToolCall")(function* (toolCallID: string) {
        const call = ctx.toolcalls[toolCallID]
        if (!call) return undefined
        const part = yield* session.getPart({
          partID: call.partID,
          messageID: call.messageID,
          sessionID: call.sessionID,
        })
        if (!part || part.type !== "tool") {
          delete ctx.toolcalls[toolCallID]
          return undefined
        }
        return { call, part }
      })

      // SDK metadata can arrive before the stream declaration. A late event can also
      // arrive after cleanup. Both paths must reuse a persisted call, including a sealed one.
      const registerToolCall = Effect.fn("SessionProcessor.registerToolCall")(function* (
        id: string,
        name: string,
        providerExecuted?: boolean,
      ) {
        const persisted = MessageV2.findToolPartByCallID(ctx.assistantMessage.id, id)
        const part = persisted ?? (yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.assistantMessage.sessionID,
          type: "tool",
          tool: name,
          callID: id,
          state: { status: "pending", input: {}, raw: "" },
          metadata: providerExecuted ? { providerExecuted: true } : undefined,
        } satisfies MessageV2.ToolPart))
        if (!persisted) ctx.toolsStarted = true
        ctx.toolcalls[id] = {
          done: yield* Deferred.make<void>(),
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
          inputEnded: !!persisted,
          privateInput: ComputerPrivacy.isTyping(part.tool),
          sealed: part.state.status === "completed" || part.state.status === "error",
        }
        return { call: ctx.toolcalls[id], part }
      })

      const updateToolCall = Effect.fn("SessionProcessor.updateToolCall")(function* (
        toolCallID: string,
        name: string,
        update: (part: MessageV2.ToolPart) => MessageV2.ToolPart,
      ) {
        // A registered part removed by revert or compaction must stay removed.
        const match = toolCallID in ctx.toolcalls
          ? yield* readToolCall(toolCallID)
          : yield* registerToolCall(toolCallID, name)
        if (!match) return
        if (match.call.sealed) return match.part
        const part = yield* session.updatePart(update(match.part))
        ctx.toolcalls[toolCallID] = {
          ...match.call,
          partID: part.id,
          messageID: part.messageID,
          sessionID: part.sessionID,
        }
        return part
      })

      const completeToolCall = Effect.fn("SessionProcessor.completeToolCall")(function* (
        toolCallID: string,
        output: {
          title: string
          metadata: Record<string, any>
          output: string
          attachments?: MessageV2.FilePart[]
        },
      ) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "completed",
            input: match.part.state.input,
            output: output.output,
            metadata: { ...output.metadata, ...nested.metadata(match.part.tool, toolCallID) },
            title: output.title,
            time: { start: match.part.state.time.start, end: Date.now() },
            attachments: output.attachments,
          },
        })
        input.baby?.tool(match.part.tool, "completed", match.part.state.time.start)
        // 261128 Red 先提交启动记录再领取退出结果：即使进程先退出，也不会被迟到的启动行盖掉。
        const exited = shellExits.get(toolCallID)
        if (exited) {
          const { partID, messageID, sessionID } = match.call
          yield* recordShellExit({ partID, messageID, sessionID }, exited).pipe(
            Effect.catchCause((cause) => Effect.sync(() => log.warn("background exit update failed", { partID, cause }))),
            Effect.forkIn(scope),
          )
        }
        yield* settleToolCall(toolCallID)
      })

      const failToolCall = Effect.fn("SessionProcessor.failToolCall")(function* (toolCallID: string, error: unknown) {
        const match = yield* readToolCall(toolCallID)
        if (!match || match.part.state.status !== "running") return false
        // 261021 Red 核心签名维度：参数无关字段抖动的同错重试不再重开失败预算（防红线绕过），
        // inputSignature 保留用于诊断与 guardToolCall 的执行前精确拦截。
        const inputSignature = ToolFailureGuard.inputSignature(match.part.tool, match.part.state.input)
        const typing = ComputerPrivacy.isTyping(match.part.tool)
        const argumentsRejected = typing && error instanceof ComputerPrivacy.TypingArgumentsError
        const typingBlocked = typing && error instanceof ComputerPrivacy.TypingRetryBlockedError
        const text = argumentsRejected
          ? ComputerPrivacy.typingArgumentsError
          : typingBlocked
            ? ComputerPrivacy.typingRetryBlocked
            : typing
              ? ComputerPrivacy.typingError
              : errorMessage(error)
        const errorSignature = ToolFailureGuard.signature(text)
        const coreSignature = ToolFailureGuard.coreSignature(typing ? "computer_type" : match.part.tool, text)
        const blocked = typingBlocked || text === ToolFailureGuard.BLOCKED
        const key = ToolFailureGuard.target(match.part.tool, match.part.state.input, ctx.assistantMessage.path.cwd)
        const count = blocked ? failureLimit : failures().count(key, coreSignature) + 1
        // 同一响应的同错共享次数；跨步骤修改无关参数继续撞错仍须止损。
        if (count > failureLimit) ctx.toolFailureStopped = true
        const remind = !typing && !blocked && count === failureLimit && !warned.has(coreSignature)
        if (remind) warned.add(coreSignature)
        const reminder = remind
          ? ToolFailureGuard.reminder(failureLimit)
          : !blocked && count < failureLimit
            ? resultReminder(match.part.tool, match.part.state.input, "error", text)
            : undefined
        const preview = error instanceof FileReadRequiredError ? error.editPreview : undefined
        yield* session.updatePart({
          ...match.part,
          state: {
            status: "error",
            input: match.part.state.input,
            error: [text, nested.hint(match.part.tool, toolCallID), preview, reminder].filter(Boolean).join("\n\n"),
            metadata: {
              ...nested.metadata(match.part.tool, toolCallID),
              ...(computerNames.has(match.part.tool) && match.part.state.metadata?.computer
                ? { computer: match.part.state.metadata.computer }
                : {}),
              ...(argumentsRejected && { typingFailure: count > failureLimit ? "validation-limit" : "arguments" }),
              ...(typingBlocked && { typingFailure: "retry-blocked" }),
              failureGuard: {
                inputSignature,
                coreSignature,
                errorSignature,
                count,
                blocked,
                ...(error instanceof FileReadRequiredError ? { readRequiredPath: error.filePath } : {}),
              },
            },
            time: { start: match.part.state.time.start, end: Date.now() },
          },
        })
        const rejected = error instanceof Permission.RejectedError || error instanceof Question.RejectedError
        input.baby?.tool(match.part.tool, rejected || blocked ? "rejected" : "error", match.part.state.time.start)
        if (rejected) {
          ctx.blocked = ctx.shouldBreak
        }
        yield* settleToolCall(toolCallID)
        return true
      })

      const checkFailureBudget = Effect.fn("SessionProcessor.checkFailureBudget")(function* (key: string, signature: string) {
        for (const readRequiredPath of failures().exhausted(key, signature, failureLimit)) {
          if (!readRequiredPath || !(yield* Effect.isSuccess(FileTime.assert(ctx.sessionID, readRequiredPath)))) return true
        }
        return false
      })

      // SDK 可先执行 edit、后投递 tool-call；两个入口若各查一次，后者可能把本次写入误判成外部改动。
      const exceedsToolFailureBudget = Effect.fnUntraced(function* (callID: string, name: string, input: unknown) {
        if (ComputerPrivacy.isTyping(name)) return failures().typingRetryBlocked
        const signature = ToolFailureGuard.inputSignature(name, input)
        const known = budgetChecks.get(callID)
        if (known?.signature === signature) return yield* known.decision
        const key = ToolFailureGuard.target(name, input, ctx.assistantMessage.path.cwd)
        const decision = yield* Effect.cached(checkFailureBudget(key, signature))
        budgetChecks.set(callID, { signature, decision })
        return yield* decision
      })

      // 261130 Red 补读同一个文件能解除写前条件，工具执行时仍会在写锁内再次校验。
      // 失败预算见 docs/notes/implemented/bug-fix/2026-10-15-tool-failure-budget.md。
      const guardToolCall = Effect.fn("SessionProcessor.guardToolCall")(function* (callID: string, name: string, input: unknown, builtinRead = false) {
        if (dispatched.has(callID)) return yield* Effect.die(new Error(DUPLICATE_TOOL_CALL))
        dispatched.add(callID)
        if (!ctx.assistantMessage.summary) yield* step.beforeTool
        if (builtinRead) builtinReads.add(callID)
        // The SDK can dispatch before the processor receives even the first
        // delta. Check the complete local input independently before writing.
        if (!ComputerPrivacy.isTyping(name)) {
          const check = new ToolInputLoop()
          if (check.feed(JSON.stringify(input) ?? "")) stopInputLoop(callID, check.length)
        }
        if (inputLoop) return yield* Effect.die(new Error("Stopped repetitive tool input"))
        if (ctx.assistantMessage.summary || !(yield* exceedsToolFailureBudget(callID, name, input))) return
        ctx.toolFailureStopped = true
        slog.warn("tool.failure.budget", { tool: name, limit: failureLimit })
        return yield* Effect.die(
          ComputerPrivacy.isTyping(name) ? new ComputerPrivacy.TypingRetryBlockedError() : new Error(ToolFailureGuard.BLOCKED),
        )
      })

      // 260728 Red 文本态工具调用打捞：认出 XML、从可见文本里摘掉、记到 ctx 上。
      // 只在 part 收尾时跑一次（不在 delta 上跑）——标签可能跨 delta 边界，半截的认不出来。
      // 返回 true 表示有命中，调用方据此决定是否要改写 part。
      const salvageToolCalls = (part: { text: string }, source: "text" | "reasoning") => {
        const original = part.text
        const result = XmlToolCall.detect(original, ctx.toolNames)
        part.text = result.stripped
        if (result.calls.length === 0) return part.text !== original
        ctx.salvaged.push(...result.calls)
        slog.warn("toolcall.text_form", {
          sessionID: ctx.sessionID,
          source,
          model: ctx.model.id,
          tools: result.calls.map((call) => call.name),
        })
        return true
      }

      // 260729 Red 剥掉被复述出来的注入指令（见 instruction-echo.ts）。
      // 与上面的 XML 打捞同一条缝、同一类病：模型把"给它看的"当成"要输出的"。
      // 但这里不需要打捞什么 —— 复述出来的指令没有任何执行价值，摘掉即可。
      const stripInstructionEcho = (part: { text: string }, source: "text" | "reasoning") => {
        const result = InstructionEcho.detect(part.text)
        if (result.kinds.length === 0) return false
        part.text = result.stripped
        slog.warn("instruction.echo", {
          sessionID: ctx.sessionID,
          source,
          model: ctx.model.id,
          kinds: result.kinds.join(","),
        })
        return true
      }

      const finishReasoning = Effect.fn("SessionProcessor.finishReasoning")(function* (reasoningID: string) {
        if (!(reasoningID in ctx.reasoningMap)) return
        // 260728 Red 泄漏落 reasoning 通道的情况占实测 6/14，这里也要摘
        salvageToolCalls(ctx.reasoningMap[reasoningID], "reasoning")
        stripInstructionEcho(ctx.reasoningMap[reasoningID], "reasoning")
        // oxlint-disable-next-line no-self-assign -- reactivity trigger
        ctx.reasoningMap[reasoningID].text = ctx.reasoningMap[reasoningID].text
        ctx.reasoningMap[reasoningID].time = { ...ctx.reasoningMap[reasoningID].time, end: Date.now() }
        yield* session.updatePart(ctx.reasoningMap[reasoningID])
        delete ctx.reasoningMap[reasoningID]
      })

      const ensureToolCall = Effect.fn("SessionProcessor.ensureToolCall")(function* (input: {
        id: string
        name: string
        providerExecuted?: boolean
      }) {
        const existing = yield* readToolCall(input.id)
        if (existing) {
          if (existing.call.sealed || declared.has(input.id) || !input.providerExecuted || existing.part.metadata?.providerExecuted)
            return existing
          const part = yield* session.updatePart({
            ...existing.part,
            metadata: { ...existing.part.metadata, providerExecuted: true },
          })
          ctx.toolcalls[input.id] = {
            ...existing.call,
            partID: part.id,
            messageID: part.messageID,
            sessionID: part.sessionID,
          }
          return { call: ctx.toolcalls[input.id], part }
        }
        return yield* registerToolCall(input.id, input.name, input.providerExecuted)
      })

      const isFilePart = Schema.is(MessageV2.FilePart)

      const toolResultOutput = (
        value: Extract<StreamEvent, { type: "tool-result" }>,
      ): { title: string; metadata: Record<string, any>; output: string; attachments?: MessageV2.FilePart[] } => {
        if (isRecord(value.result.value) && typeof value.result.value.output === "string") {
          return {
            title: typeof value.result.value.title === "string" ? value.result.value.title : value.name,
            metadata: isRecord(value.result.value.metadata) ? value.result.value.metadata : {},
            output: value.result.value.output,
            attachments: Array.isArray(value.result.value.attachments)
              ? value.result.value.attachments.filter(isFilePart)
              : undefined,
          }
        }
        return {
          title: value.name,
          metadata: value.result.type === "json" && isRecord(value.result.value) ? value.result.value : {},
          output:
            typeof value.result.value === "string" ? value.result.value : (JSON.stringify(value.result.value) ?? ""),
        }
      }

      // 260902 cc freeform 工具（GPT-5 的 Responses custom tool）回来的 input 是裸字符串，
      // 落库前还原成对象形状——part.state.input 和 TUI/GUI 的渲染器都按对象写的，
      // 掉进 { value } 兜底会让 apply_patch 的 diff 视图整个渲染不出来。
      const toolInput = (value: unknown, name?: string): Record<string, any> =>
        isRecord(value) ? value : ((name ? Freeform.normalizeInput(name, value) : undefined) ?? { value })

      // 261020 Red 纯思考兜底的统一出口：静默超时与字符兜底都走这里——把思考提升为可见
      // 正文（用户至少看得到东西），置 finish="stop" 正常收尾（runLoop 下一轮读落库的
      // finish 决定 break）。why: docs/notes/implemented/bug-fix/2026-08-18-reasoning-stall-safety-net.md
      const promoteReasoning = Effect.fn("SessionProcessor.promoteReasoning")(function* (
        reason: "idle" | "maxChars",
      ) {
        if (ctx.reasoningStallTripped) return
        ctx.reasoningStallTripped = true
        slog.warn("reasoning.stall", {
          sessionID: ctx.sessionID,
          reason,
          chars: ctx.reasoningChars,
          model: ctx.model.id,
        })
        // 先剥离注入指令复述（防 DCP reminder 之类的泄露跟着思考一起进正文），
        // 再拼接提升为可见正文（与 runLoop 的 reasoningOnly.promoted 同款做法）
        for (const p of Object.values(ctx.reasoningMap)) stripInstructionEcho(p, "reasoning")
        const reasoningText = Object.values(ctx.reasoningMap)
          .map((p) => p.text)
          .join("\n\n")
        const now = Date.now()
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: ctx.assistantMessage.id,
          sessionID: ctx.sessionID,
          type: "text",
          text: reasoningText,
          time: { start: now, end: now },
        })
        // 收尾 reasoning part（设 end time、落库），与正常 step-finish 行为一致
        yield* Effect.forEach(Object.keys(ctx.reasoningMap), finishReasoning)
        ctx.assistantMessage.finish = "stop"
        // 260818 Red finish 必须落库：runLoop 下一轮的 break 条件读
        // lastAssistant.finish（prompt.ts），只改内存对象会导致死循环重发
        yield* session.updateMessage(ctx.assistantMessage)
      })

      const handleEvent = Effect.fnUntraced(function* (value: StreamEvent) {
        // 261013 Red A start event is not a content token. Empty deltas must not stop the content timer.
        if (compactionTiming) {
          compactionTiming.firstEventAt ??= performance.now()
          if (
            compactionTiming.firstContentAt === undefined &&
            (value.type === "text-delta" || value.type === "reasoning-delta") &&
            value.text.length > 0
          ) {
            compactionTiming.firstContentAt = performance.now()
          }
        }
        // 260811 cc TTFT 埋点：记下第一个流式分片到达的时刻。放在 switch 之前，任何类型的
        // 首个事件都算数（reasoning-start 往往先于 text-start 到达）。只写一次，不被后续分片覆盖；
        // 重试不重置 created，所以重试场景下这里量到的是"用户视角的等待"（含前几次失败的耗时），
        // 这正是要回答"首次交互为什么慢"时该看的口径。
        if (ctx.firstChunkAt === undefined) {
          ctx.firstChunkAt = Date.now()
          // 261122 Red 第二批：带关联号，便于与 llm.setup / llm.slow / 客户端提交耗时对齐。
          slog.info("llm.ttft", {
            ms: ctx.firstChunkAt - ctx.assistantMessage.time.created,
            sessionID: ctx.sessionID,
            messageID: ctx.assistantMessage.id,
          })
        }
        // 每次都写回：消息对象可能被换成新的，只写一次会丢；值取自 ctx 所以不会漂移
        ctx.assistantMessage.time.firstChunk = ctx.firstChunkAt
        // 261123 Red 首字口径以「真正下发的正文」为准：原始 text-delta 可能整段是被
        // leakHold / 引用标记 / 指令回声过滤掉的内容，那一刻用户还没看到任何字。
        const markFirstText = () => {
          if (ctx.firstTextAt !== undefined) return
          ctx.firstTextAt = Date.now()
          ctx.assistantMessage.time.firstText = ctx.firstTextAt
          slog.info("llm.firstText", {
            ms: ctx.firstTextAt - ctx.assistantMessage.time.created,
            ...(ctx.firstChunkAt ? { sinceEventMs: ctx.firstTextAt - ctx.firstChunkAt } : {}),
            sessionID: ctx.sessionID,
            messageID: ctx.assistantMessage.id,
          })
        }
        switch (value.type) {
          case "reasoning-start":
            if (value.id in ctx.reasoningMap) return
            ctx.reasoningNgramDetector.reset()
            ctx.reasoningNgramTripped = false
            ctx.reasoningNgramTextLen = 0
            if (privateSummary) return
            ctx.reasoningMap[value.id] = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "reasoning",
              text: "",
              time: { start: Date.now() },
              metadata: value.providerMetadata,
            }
            yield* session.updatePart(ctx.reasoningMap[value.id])
            return

          case "reasoning-delta":
            // 261113 Red 估算口径按「已消费的模型输出字节」计（与 adapter 的 reasoningBytes 同义）。
            ctx.streamedReasoningBytes += byteLength(value.text)
            if (privateSummary) {
              if (ctx.reasoningNgramDetector.feed(value.text)) ctx.reasoningNgramTripped = true
              return
            }
            // Match dev: silently drop orphan deltas (no preceding reasoning-start).
            if (!(value.id in ctx.reasoningMap)) return
            ctx.reasoningMap[value.id].text += value.text
            if (value.providerMetadata) ctx.reasoningMap[value.id].metadata = value.providerMetadata
            yield* session.updatePartDelta({
              sessionID: ctx.reasoningMap[value.id].sessionID,
              messageID: ctx.reasoningMap[value.id].messageID,
              partID: ctx.reasoningMap[value.id].id,
              field: "text",
              delta: value.text,
            })
            // 261113 Red reasoning 通道的重复检测：与正文同一套 NgramDetector（80 字符 gram
            // 重复 3 次，尾部窗口有界），只认确认重复的片段，不按总字符量限制长推理——
            // 长时间思考只要不重复就不该被打断。独立 detector 保证不与正文/别的 part 混喂。
            if (!ctx.reasoningNgramTripped && ctx.reasoningNgramDetector.feed(value.text)) {
              ctx.reasoningNgramTripped = true
              ctx.reasoningNgramTextLen = ctx.reasoningMap[value.id].text.length
              slog.warn("ngram.repeat", {
                sessionID: ctx.sessionID,
                channel: "reasoning",
                textLen: ctx.reasoningNgramTextLen,
              })
              ctx.reasoningMap[value.id].text += NGRAM_STOP_NOTICE
            }
            // 261020 Red 纯思考兜底（两档，见文件头注释与 note）：主判据是静默时长
            // （Stream.timeoutOrElse 处），这里只剩防无限流的字符兜底。
            if (!ctx.reasoningStallTripped && !ctx.stepProduced) {
              ctx.reasoningChars += value.text.length
              if (ctx.reasoningChars >= stall.maxChars) yield* promoteReasoning("maxChars")
            }
            return

          case "reasoning-end":
            if (value.providerMetadata && value.id in ctx.reasoningMap) {
              ctx.reasoningMap[value.id].metadata = value.providerMetadata
            }
            yield* finishReasoning(value.id)
            return

          case "tool-input-start":
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            // 260818 Red 有工具产出了，reasoning stall 检测解除
            ctx.stepProduced = true
            yield* ensureToolCall(value)
            return

          case "tool-input-delta": {
            // 261101 Red delta 现在有消费者了：写长文档的 args 流式生成可达几十秒以上，
            // 按节流间隔把 pending part 的 raw 推给客户端做渐进预览（此前全量丢弃，
            // TUI 全程只有一行 "Preparing..."，和卡死分不开）。纯 bus 推送不落库，
            // 完成时 state 切 running 不带 raw，自然清场。
            const call = ctx.toolcalls[value.id]
            if (!call || call.inputEnded || call.sealed || declared.has(value.id) || call.privateInput || ComputerPrivacy.isTyping(value.name))
              return
            const text = value.text
            if (!text) return
            ctx.streamedTextBytes += byteLength(text)
            const check = (call.inputLoop ??= new ToolInputLoop())
            if (check.feed(text)) {
              stopInputLoop(value.id, check.length)
              return
            }
            call.rawBuffer = (call.rawBuffer ?? "") + text
            const now = Date.now()
            if (
              call.rawFlushedAt !== undefined &&
              now - call.rawFlushedAt < TOOL_INPUT_PUSH_INTERVAL &&
              call.rawBuffer.length < TOOL_INPUT_PUSH_CHARS
            )
              return
            call.rawFlushedAt = now
            yield* session.updatePartDelta({
              sessionID: call.sessionID,
              messageID: call.messageID,
              partID: call.partID,
              field: "raw",
              delta: call.rawBuffer,
            })
            call.rawBuffer = ""
            return
          }

          case "tool-input-end": {
            const toolCall = yield* ensureToolCall(value)
            if (toolCall.call.sealed || declared.has(value.id)) return
            // 261101 Red 收尾 flush：节流窗口里攒的尾段推出去，客户端预览不缺结尾
            const tail = toolCall.call.rawBuffer
            if (tail && !toolCall.call.privateInput && !ComputerPrivacy.isTyping(value.name)) {
              yield* session.updatePartDelta({
                sessionID: toolCall.call.sessionID,
                messageID: toolCall.call.messageID,
                partID: toolCall.call.partID,
                field: "raw",
                delta: tail,
              })
              toolCall.call.rawBuffer = ""
            }
            ctx.toolcalls[value.id] = { ...toolCall.call, inputEnded: true, inputLoop: undefined }
            return
          }

          case "tool-call": {
            if (ctx.assistantMessage.summary) {
              throw new Error(`Tool call not allowed while generating summary: ${value.name}`)
            }
            const toolCall = yield* ensureToolCall(value)
            if (toolCall.call.sealed) return
            // Results and errors carry no execution identity beyond the ID. Never
            // overwrite an earlier declaration or guess by completion order.
            if (declared.has(value.id)) throw new Error(DUPLICATE_TOOL_CALL)
            declared.add(value.id)
            const args = toolInput(value.input, value.name)
            const input = toolCall.call.privateInput || ComputerPrivacy.isTyping(value.name)
              ? ComputerPrivacy.typingInput(args)
              : args
            yield* updateToolCall(value.id, value.name, (match) => ({
              ...match,
              tool: value.name,
              state:
                match.state.status === "running"
                  ? { ...match.state, input }
                  : {
                      status: "running",
                      input,
                      time: { start: Date.now() },
                    },
              metadata: match.metadata?.providerExecuted
                ? { ...value.providerMetadata, providerExecuted: true }
                : value.providerMetadata,
            }))

            // 260629 Red canary leak check in tool-call arguments.
            if (Canary.check(JSON.stringify(args), ctx.sessionID)) {
              slog.error("canary.leak", { sessionID: ctx.sessionID, source: "tool-call", tool: value.name })
              throw new Error("Session terminated: canary token leaked in tool call input")
            }

            // 261015 Red 失败预算由执行入口拦截，不能再弹 doom_loop 让确认动作重开同一死循环。
            if (yield* exceedsToolFailureBudget(value.id, value.name, input)) {
              ctx.toolFailureStopped = true
              return
            }

            // Redaction preserves length, not text equality. Typing uses the
            // outcome-based guard instead of the exact-input repeat heuristics.
            if (ComputerPrivacy.isTyping(value.name)) return
            const cycleTools = RepeatToolReminder.loopTools(
              previousCalls(),
              value.name,
              RepeatToolReminder.inputKey(input),
              (ids) => MessageV2.toolOutputKeys(ctx.sessionID, ids),
            )
            if (!cycleTools) return

            // 260828 cc ctx.assistantMessage.agent 来自**落库的 assistant 消息**，可能指向一个已经
            // 删掉或改名的角色 —— 别名表只接得住内建的老名字，用户自建的 md agent 删掉后没人接。
            // 原来这里直接 `agent.permission`，被 Agent.get 那个「返回 Info」的类型谎言藏住了，真撞上
            // 就是 TypeError。回落到默认姿态的规则集：doom_loop 在 defaults 是 ask，回落只会更谨慎。
            const agent = (yield* agents.get(ctx.assistantMessage.agent)) ?? (yield* agents.defaultInfo())
            yield* permission
              .ask({
                permission: "doom_loop",
                patterns: cycleTools,
                sessionID: ctx.assistantMessage.sessionID,
                metadata: { tool: value.name, input },
                always: cycleTools,
                ruleset: agent.permission,
              })
              .pipe(
                // 261006 Red 静态规则 deny（典型：explore 子代理白名单 "*": deny 把 doom_loop 的
                // ask 档压成硬 deny，而子代理无人应答弹窗）原先一路炸到 halt —— 整个 step 失败、
                // assistant 消息挂 error、子代理临交报告被拦后整场交白卷（261006 crosspet 调研
                // 实测）。落成工具报错与普通权限拒绝对齐：模型看得见、可换路收尾。
                // 弹窗交互的 Rejected/Corrected 保持中断语义不放行——用户刚点了拒绝，
                // tap 放行后 SDK 仍会执行该调用，被拒工具不能真跑。冗余执行的结果由
                // completeToolCall 的 running 状态卫丢弃（守卫前提本就是「已确认结果相同」）。
                Effect.catchIf(
                  (error) => error instanceof Permission.DeniedError,
                  () =>
                    Effect.asVoid(
                      failToolCall(
                        value.id,
                        new Error(
                          `Tool call blocked by the doom-loop guard: the same ${value.name} call was already issued repeatedly with identical results. Do not repeat it. Use the results already in context or take a different approach, then continue your task.`,
                        ),
                      ),
                    ),
                ),
              )
            return
          }

          case "tool-result": {
            const toolCall = yield* readToolCall(value.id)
            if (!toolCall || toolCall.call.sealed) return
            const rawOutput = toolResultOutput(value)
            const normalized = yield* Effect.forEach(rawOutput.attachments ?? [], (attachment) =>
              shouldNormalizeToolImage(attachment)
                ? image.normalize(attachment).pipe(
                    Effect.catchIf(
                      (error) => error instanceof Image.ResizerUnavailableError,
                      () =>
                        Effect.succeed<{ part: MessageV2.FilePart; resize?: Image.ResizeReport }>({ part: attachment }),
                    ),
                    Effect.exit,
                  )
                : Effect.succeed(
                    Exit.succeed<{ part: MessageV2.FilePart; resize?: Image.ResizeReport }>({ part: attachment }),
                  ),
            )
            const omitted = normalized.filter(Exit.isFailure).length
            const succeeded = normalized.filter(Exit.isSuccess).map((item) => item.value)
            const attachments = succeeded.map((item) => item.part)
            // 260822 cc 被缩过的图要告诉模型缩了多少（搬自官方 harness 6e17c20804）。
            // 不说的话模型看的是缩略图却以为是原图，它报出的任何像素尺寸/坐标都对不上原文件。
            // 这条路覆盖 read / webfetch / MCP / plugin / task 全部产图来源（webqa 截图走这里）。
            // 多张图时按序号编号，否则模型分不清说的是哪张。文案由 formatResizeNotice 统一
            // 产出且完全由尺寸推导——必须确定性，理由见该函数注释。
            const resizeNotices = succeeded
              .map((item, index) =>
                item.resize ? `[attachment #${index + 1}] ${Image.formatResizeNotice(item.resize)}` : undefined,
              )
              .filter((notice): notice is string => notice !== undefined)
            const output = {
              ...rawOutput,
              output: [
                rawOutput.output,
                ...(omitted === 0
                  ? []
                  : [
                      `[${omitted} image${omitted === 1 ? "" : "s"} omitted: could not be resized below the image size limit.]`,
                    ]),
                ...resizeNotices,
              ].join("\n\n"),
              attachments: attachments.length ? attachments : undefined,
            }
            // 260814 Red 重复调用软层提醒（阈值 3/5/8 递进，纯建议不拦截）：同工具+同参
            // 连续调用即计数，不要求报错/同输出——轮询类只会走到这里，真空转另有上面
            // tool-call case 的 doom_loop 硬层弹窗兜底。贴 output 尾部，不伪装 user 角色。
            // 取舍与口径详见 repeat-tool-reminder.ts。
            if (!ComputerPrivacy.isTyping(toolCall.part.tool) && !RepeatToolReminder.EXCLUDED_TOOLS.has(toolCall.part.tool)) {
              const inputJSON = RepeatToolReminder.inputKey(toolCall.part.state.input)
              const priorParts = previousCalls()
              const consecutive = RepeatToolReminder.reminderFor(
                toolCall.part.tool,
                inputJSON,
                RepeatToolReminder.chainLength(priorParts, toolCall.part.tool, inputJSON) + 1,
              )
              const reminder =
                consecutive ??
                (!rawOutput.attachments?.length && !output.metadata.blocked
                  ? resultReminder(toolCall.part.tool, toolCall.part.state.input, "completed", output.output)
                  : undefined)
              if (reminder && !reminded.has(reminder)) {
                if (consecutive) reminded.add(consecutive)
                slog.info("repeat.reminder", { sessionID: ctx.sessionID, tool: toolCall.part.tool })
                output.output = `${output.output}\n\n${reminder}`
                output.metadata = { ...output.metadata, repeatReminder: reminder }
              }
            }
            yield* completeToolCall(value.id, output)
            return
          }

          case "tool-error": {
            yield* failToolCall(value.id, value.error ?? new Error(value.message))
            return
          }

          case "provider-error":
            throw new Error(value.message)

          case "step-start":
            // 260818 Red reasoning stall 检测按 step 重置：每个新 step 重新计数
            ctx.reasoningChars = 0
            ctx.stepProduced = false
            ctx.reasoningStallTripped = false
            yield* step.start
            return

          case "step-finish": {
            const usageStartedAt = compactionTiming ? performance.now() : undefined
            // 261113 Red 实报到了就不再补估算（防双记）；estimated 标记随 part 落库，区别于供应商实报。
            ctx.stepFinishBooked = true
            const estimated = ctx.bookingEstimatedUsage
            ctx.bookingEstimatedUsage = false
            // 260903 cc 一次 add() 同时拿「完成快照」和「相对本 step 起点的补丁」。
            //   原先是 track() 与后面那句 patch(ctx.snapshot) 两次独立调用，各自跑一遍 add()，
            //   而两者之间工作树没有任何变化（中间只有内存记账和写会话库）。等价性推导与
            //   为什么 patch() 自己那个 add() 不能删，见 snapshot/index.ts 的 finish()。
            const stepSnapshot = ctx.snapshot ? yield* snapshot.finish(ctx.snapshot) : undefined
            const completedSnapshot = stepSnapshot?.hash
            yield* Effect.forEach(Object.keys(ctx.reasoningMap), finishReasoning)
            const usage = Session.getUsage({
              model: ctx.model,
              usage: value.usage ?? new Usage({}),
              metadata: value.providerMetadata,
              // 260816 Red: 峰谷定价按 step 完成时刻查价（记账定格，历史费用不随改价跳变）
              time: Date.now(),
            })
            ctx.assistantMessage.finish = value.reason
            ctx.assistantMessage.cost += usage.cost
            // 260706 Red: 消息级 tokens 必须像 cost 一样跨 step 累加——一次 assistant 消息可能含多个
            // agentic step（每次工具调用往返算一个 step），此前直接覆盖导致只保留最后一个 step 的数据，
            // 早期 step 的 tokens/cache 读写数字全部丢失。GUI 上下文面板据此汇总缓存命中率，
            // 会和真实累加的 cost 对不上账（cost 正确但 tokens/缓存命中率被严重低估）。
            const prevTokens = ctx.assistantMessage.tokens
            bookOutput(ctx.assistantMessage, value, usage.tokens.output + usage.tokens.reasoning)
            ctx.assistantMessage.tokens = {
              total: (prevTokens.total ?? 0) + (usage.tokens.total ?? 0),
              // 260819 cc: context 是「这一刻上下文多大」，必须覆盖、不能像上面那样累加——
              // 累加出来是本轮所有 step 的提示词之和，长工具链下会是上下文的十几倍
              // （TUI 侧边栏原先拿 total 当上下文用，percentLabel 里那句 p > 200 加 ⚠
              // 就是这个问题被看见过但没改口径的痕迹）。
              context: usage.tokens.context,
              input: prevTokens.input + usage.tokens.input,
              output: prevTokens.output + usage.tokens.output,
              reasoning: prevTokens.reasoning + usage.tokens.reasoning,
              cache: {
                read: prevTokens.cache.read + usage.tokens.cache.read,
                covered: cacheBuckets(prevTokens).covered + usage.tokens.cache.covered,
                write: prevTokens.cache.write + usage.tokens.cache.write,
                miss: (prevTokens.cache.miss ?? 0) + (usage.tokens.cache.miss ?? 0),
              },
            }
            // 260930 Red 未声明币种却产生费用：按 USD 入桶且每个模型只吵一次。models.dev 未标
            // 币种的模型费率全 0，能走到这里说明是自定义 provider 报了价却没声明 currency——
            // 「没声明就当美元」正是 260615 那起 ¥69.21→¥465.12 事故的默认值，兜底可以，必须留痕。
            if (!usage.currency && usage.cost > 0) {
              const warnKey = `${ctx.model.providerID}/${ctx.model.id}`
              if (!warnedMissingCurrency.has(warnKey)) {
                warnedMissingCurrency.add(warnKey)
                log.warn("step_finish.missing_currency", {
                  providerID: ctx.model.providerID,
                  modelID: ctx.model.id,
                  cost: usage.cost,
                })
              }
            }
            yield* session.updatePart({
              id: PartID.ascending(),
              reason: value.reason,
              snapshot: completedSnapshot,
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "step-finish",
              tokens: usage.tokens,
              cost: usage.cost,
              ...(!estimated && ctx.prefixTokens !== undefined && usage.tokens.context ? { prefixTokens: ctx.prefixTokens } : {}),
              ...(!estimated && ctx.preflight && usage.tokens.context ? { preflight: ctx.preflight } : {}),
              // 261126 Red 执行链明确传递的请求关联号与 cost/tokens 同一次写入；账单是
              // 权威记录，flight_request 行之后被容量淘汰也不会影响这里的历史关联。
              ...(value.requestID === undefined ? {} : { requestID: value.requestID }),
              // 261113 Red 估算用量（自动中止拿不到供应商 usage 时的 4 字节/token 估算）；
              // 供应商实报的 step-finish 不带此标记。
              ...(estimated ? { estimated: true } : {}),
              // 260930 Red 币种与 cost 同时刻定格，session 行据此分桶记账（见 session.sql.ts）。
              // 未声明币种的模型若产生了费用，记账侧按 USD 入桶（warn 见上方）。
              ...(usage.currency ? { currency: usage.currency } : {}),
            })
            ctx.preflight = undefined
            ctx.prefixTokens = undefined
            if (!estimated && !ctx.assistantMessage.summary)
              input.baby?.step(usage.tokens, ctx.model.limit.context, value.requestID)
            yield* session.updateMessage(ctx.assistantMessage)
            if (ctx.snapshot) {
              const patch = stepSnapshot?.patch
              if (patch && (patch.files.length || patch.ignoredHash)) {
                yield* session.updatePart({
                  id: PartID.ascending(),
                  messageID: ctx.assistantMessage.id,
                  sessionID: ctx.sessionID,
                  type: "patch",
                  ...patch,
                })
              }
              ctx.snapshot = undefined
            }
            step = yield* makeStep()
            yield* summary
              .summarize({
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.parentID,
              })
              .pipe(Effect.ignore, Effect.forkIn(scope))
            if (!ctx.assistantMessage.summary) {
              const budget = assess({
                cfg: yield* config.get(),
                model: ctx.model,
                outputTokenMax: flags.outputTokenMax,
                tokens: usage.tokens,
              })
              if (budget?.level === "compact") {
                // 保留命中阈值的单步，不能用 assistant 跨步累计的 total 还原。
                ctx.compactionTrigger = {
                  source: "provider",
                  limit: budget.limit,
                  count: budget.count,
                  context: usage.tokens.context,
                }
              }
            }
            if (compactionTiming && usageStartedAt !== undefined) {
              compactionTiming.usageMs += performance.now() - usageStartedAt
            }
            return
          }

          case "text-start":
            // 260710 Red 每个新 text part 重置 n-gram 检测器
            ctx.ngramDetector.reset()
            ctx.ngramTripped = false
            ctx.ngramTextLen = 0
            ctx.leakTripped = false
            ctx.leakScanner.reset()
            ctx.leakHold = undefined
            ctx.leakPending = ""
            // 260818 Red 有正文产出了，reasoning stall 检测解除
            ctx.stepProduced = true
            if (!ctx.assistantMessage.summary) {
            }
            ctx.currentText = {
              id: PartID.ascending(),
              messageID: ctx.assistantMessage.id,
              sessionID: ctx.assistantMessage.sessionID,
              type: "text",
              text: "",
              time: { start: Date.now() },
              metadata: privateSummary ? undefined : value.providerMetadata,
            }
            if (!privateSummary) yield* session.updatePart(ctx.currentText)
            return

          case "text-delta": {
            // 261113 Red 估算口径按「已消费的模型输出字节」计（与 adapter 的 textBytes 同义）。
            ctx.streamedTextBytes += byteLength(value.text)
            if (!ctx.currentText) return
            let delta = value.text
            while (true) {
              // 261014 Red 泄露标记暂扣态：锚点已命中、标记还没闭合。此间的增量既不进正文
              // 也不推客户端，攒到闭合 `]` 出现——丢掉标记本体、放行其余正文，并重新武装
              // 扫描器（同一个 part 里可能出现第二个标记）。
              if (ctx.leakHold !== undefined) {
                // 261027 Red 整块摘要只保存常量丢弃态，正文不累积、不在标题闭合后重新放行。
                if (InstructionEcho.summaryBodyAnchor(ctx.leakHold)) return
                const hold = ctx.leakHold + delta
                const release = InstructionEcho.releaseLeakHold(hold)
                if (release === undefined) {
                  ctx.leakHold = InstructionEcho.summaryBodyAnchor(hold) ?? hold
                  return
                }
                // 261028 Red 连续闭合的引用标记累计判复述循环；阈值对齐 NgramDetector 的 3 次
                // 判定。已开始工具调用的 step 只剥离不触发（现场 13:34:07 标记串后紧跟真实
                // edit 调用），避免砍掉在途工具。
                if (InstructionEcho.startsWithHistoryMessageReference(hold) && !ctx.toolsStarted) {
                  ctx.referenceMarkers++
                  if (ctx.referenceMarkers >= REFERENCE_LOOP_LIMIT) {
                    ctx.referenceLoop = true
                    return
                  }
                }
                ctx.leakHold = undefined
                ctx.leakTripped = false
                ctx.leakScanner.reset()
                delta = release
                if (!delta) return
              }
              // 261014 Red 先扫描再落笔，命中后按锚点截断并立即下发纠偏。
              if (!ctx.leakTripped && ctx.leakScanner.feed(delta)) {
                ctx.leakTripped = true
                const cut = InstructionEcho.cutAtLeakAnchor(ctx.currentText.text + ctx.leakPending + delta)
                ctx.leakPending = ""
                const prefix = cut.text.startsWith(ctx.currentText.text) ? cut.text.slice(ctx.currentText.text.length) : ""
                ctx.currentText.text = cut.text
                ctx.leakHold = InstructionEcho.summaryBodyAnchor(cut.hold) ?? cut.hold
                if (prefix && !privateSummary) {
                  markFirstText()
                  yield* session.updatePartDelta({
                    sessionID: ctx.currentText.sessionID,
                    messageID: ctx.currentText.messageID,
                    partID: ctx.currentText.id,
                    field: "text",
                    delta: prefix,
                  })
                }
                if (!privateSummary) yield* session.updatePart(ctx.currentText)
                slog.warn("leak.dcp-reminder", { sessionID: ctx.sessionID, textLen: ctx.currentText.text.length })
                delta = ""
                continue
              }
              break
            }
            // 261028 Red 候选摘要头和引用标记先暂扣，避免跨分片命中前 PartDelta 已不可撤回。
            delta = ctx.leakPending + delta
            const pendingLength = Math.min(ctx.leakScanner.pendingLength, delta.length)
            ctx.leakPending = pendingLength ? delta.slice(-pendingLength) : ""
            delta = pendingLength ? delta.slice(0, -pendingLength) : delta
            if (!delta) return
           // 261028 Red 标记之间夹了正常正文就不算连续复述，重新计数；纯空白分隔
           // （换行分片）不算正文——标记与换行分片交替到货时不能打断连续性。
           if (/\S/.test(delta)) ctx.referenceMarkers = 0
            ctx.currentText.text += delta
            if (!privateSummary && value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            markFirstText()
            if (!privateSummary) yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta,
            })
            // 260710 Red n-gram 重复检测：流式 delta 累积，发现重复立即中断
            // 261113 Red 真正制动在 takeUntil（掐流）与 process 出口（返回 "stop"）：此前这里只置
            // ngramTripped + shouldBreak，前者没人读、后者只控权限拒绝后的循环续跑，于是供应商不
            // 关流就一直吐到它自己收尾（现场 37k 命中后继续到 79k）。通知也移到出口再发，
            // 避免流以错误收口时 GUI 误报「已停止」。
            if (!ctx.ngramTripped && ctx.ngramDetector.feed(delta)) {
              ctx.ngramTripped = true
              ctx.ngramTextLen = ctx.currentText.text.length
              slog.warn("ngram.repeat", { sessionID: ctx.sessionID, channel: "text", textLen: ctx.ngramTextLen })
              ctx.currentText.text += NGRAM_STOP_NOTICE
            }
            return
          }

          case "text-end":
            if (!ctx.currentText) return
            if (ctx.leakPending) {
              ctx.currentText.text += ctx.leakPending
              markFirstText()
              if (!privateSummary) yield* session.updatePartDelta({
                sessionID: ctx.currentText.sessionID,
                messageID: ctx.currentText.messageID,
                partID: ctx.currentText.id,
                field: "text",
                delta: ctx.leakPending,
              })
              ctx.leakPending = ""
            }
            // 260728 Red 先摘掉文本态工具调用，再交给 plugin / canary / 落库，
            // 三者看到的都应该是干净正文
            if (privateSummary) ctx.currentText.text = SummaryImages.redact(ctx.currentText.text)
            salvageToolCalls(ctx.currentText, "text")
            stripInstructionEcho(ctx.currentText, "text")
            // oxlint-disable-next-line no-self-assign -- reactivity trigger
            ctx.currentText.text = ctx.currentText.text
            ctx.currentText.text = (yield* plugin.trigger(
              "experimental.text.complete",
              {
                sessionID: ctx.sessionID,
                messageID: ctx.assistantMessage.id,
                partID: ctx.currentText.id,
              },
              { text: ctx.currentText.text },
            )).text
            if (!ctx.assistantMessage.summary) {
            }
            {
              const end = Date.now()
              ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
            }
            // 260629 Red canary leak check: if the model echoed the session marker,
            // it likely revealed the system prompt — terminate immediately.
            if (Canary.check(ctx.currentText.text, ctx.sessionID)) {
              slog.error("canary.leak", { sessionID: ctx.sessionID, source: "text" })
              throw new Error("Session terminated: canary token leaked in assistant output")
            }
            // 260630 Red restore text-part finalize accidentally dropped by canary commit 1220d25af:
            // persist final (plugin-transformed) text + text-end providerMetadata, then reset currentText.
            // Without this, interleaved text→tool→text within one step lost the first part's final text.
            if (privateSummary) ctx.currentText.text = SummaryImages.redact(ctx.currentText.text)
            else if (value.providerMetadata) ctx.currentText.metadata = value.providerMetadata
            yield* session.updatePart(ctx.currentText)
            ctx.currentText = undefined
            return

          case "finish":
            // 261104 Red 响应语义完成（usage/finishReason 已入账）：完成 race 侧信号槽，
            //   「此后的流静默」是网关不关流的收尾挂起，按 idleAfterUsageMs 短窗掐。
            //   注意不能挂在 step-finish——openai-chat 协议的 step-finish 是 EOF 时
            //   onHalt flush 的，挂起场景永远不来（mock 实测退化为等满 idleMs）。
            if (stepFinishSeen) yield* Deferred.succeed(stepFinishSeen, undefined).pipe(Effect.ignore)
            if (compactionTiming) compactionTiming.streamCompletedAt = performance.now()
            if (value.routedVia) ctx.assistantMessage.routedVia = value.routedVia
            return
        }
      })

      const cleanup = Effect.fn("SessionProcessor.cleanup")(function* () {
        const cleanupStartedAt = compactionTiming ? performance.now() : undefined
        // An interrupted image summary has not passed the whole-part filter.
        if (privateSummary) ctx.currentText = undefined
        if (ctx.currentText) {
          if (ctx.leakPending) {
            ctx.currentText.text += ctx.leakPending
            yield* session.updatePartDelta({
              sessionID: ctx.currentText.sessionID,
              messageID: ctx.currentText.messageID,
              partID: ctx.currentText.id,
              field: "text",
              delta: ctx.leakPending,
            })
            ctx.leakPending = ""
          }
          const end = Date.now()
          ctx.currentText.time = { start: ctx.currentText.time?.start ?? end, end }
          yield* session.updatePart(ctx.currentText)
          ctx.currentText = undefined
        }

        for (const part of Object.values(ctx.reasoningMap)) {
          const end = Date.now()
          yield* session.updatePart({
            ...part,
            time: { start: part.time.start ?? end, end },
          })
        }
        ctx.reasoningMap = {}

        yield* Effect.forEach(
          Object.values(ctx.toolcalls).filter((call) => !call.sealed),
          (call) => Deferred.await(call.done).pipe(Effect.timeout("250 millis"), Effect.ignore),
          { concurrency: "unbounded" },
        )

        const interruptedText = "Tool execution was interrupted before it settled; the operation may have taken effect"
        const interrupted = Object.keys(ctx.toolcalls).filter((id) => !ctx.toolcalls[id].sealed)
        // A timeout waiting for a tool is not proof that it stopped writing.
        // Only settled steps can supply a replayable end tree, without billing a second finish.
        if (ctx.snapshot) {
          const { patch, hash } = yield* snapshot.finish(ctx.snapshot)
          const ids = { messageID: ctx.assistantMessage.id, sessionID: ctx.sessionID }
          const unsettled = interrupted.some((id) => !input.batch?.notStarted(id))
          if (hash && !unsettled && (ctx.toolsStarted || hash !== ctx.snapshot)) {
            yield* session.updatePart({ ...ids, id: PartID.ascending(), type: "snapshot", snapshot: hash })
          }
          if (patch && (patch.files.length || patch.ignoredHash)) {
            yield* session.updatePart({ ...ids, id: PartID.ascending(), type: "patch", ...patch })
          }
          ctx.snapshot = undefined
        }
        if (interrupted.length > 0) {
          // 261108 Red 审计 RC-P2-05：预算单位是「连续中断的 step」，不是工具调用数。
          // 此前每个 part 各查一次库、边写边累加，同一步六个并行中断会一路涨到 6，
          // 一步就耗完五步预算；且 count > limit 要到第 6 次才停。现在整步只取一次计数、
          // 所有中断 part 共用，count >= limit 即停，和「连续 5 步停止」的契约一致。
          // 261109 Red 只继承上一工具步骤的中断计数；见 docs/notes/implemented/bug-fix/2026-10-15-tool-failure-budget.md。
          // 固定签名与普通失败预算隔离；parentID 限定当前用户轮，新用户消息自然重置。
          const interruptSignature = ToolFailureGuard.coreSignature("*", interruptedText)
          const interruptCount =
            ToolFailureGuard.interruptCount({
              sessionID: ctx.sessionID,
              parentID: ctx.assistantMessage.parentID,
              messageID: ctx.assistantMessage.id,
              coreSignature: interruptSignature,
            }) + 1
          const stopped = interruptCount >= interruptLimit
          if (stopped) ctx.toolFailureStopped = true
          for (const toolCallID of interrupted) {
            const match = yield* readToolCall(toolCallID)
            if (!match || match.part.state.status === "completed" || match.part.state.status === "error") continue
            const part = match.part
            const end = Date.now()
            const metadata = "metadata" in part.state && isRecord(part.state.metadata) ? part.state.metadata : {}
            // 261120 Red task 工具同步模式被中断时拼上子会话句柄，避免盲目重派。
            const progress = part.tool === "apply_patch" && typeof metadata.patchProgress === "string"
              ? metadata.patchProgress
              : nested.hint(part.tool, toolCallID)
            const childHint = interruptedChildHint(metadata) + (progress ? "\n" + progress : "")
            const queued = input.batch?.notStarted(toolCallID)
            const reason = inputLoop?.id === toolCallID
              ? "检测到工具参数重复循环，已停止本轮生成。请先核对已有操作结果。"
              : queued ? "Tool cancelled while queued. It did not run." : interruptedText
            yield* session.updatePart({
              ...part,
              state: {
                ...part.state,
                status: "error",
                error: `${stopped
                  ? `${reason}（第 ${interruptCount}/${interruptLimit} 次中断；达到上限，停止本轮自动续跑）`
                  : `${reason}（第 ${interruptCount}/${interruptLimit} 次中断；达到上限将停止本轮自动续跑）`}${childHint}`,
                metadata: {
                  ...metadata,
                  ...nested.metadata(part.tool, toolCallID),
                  interrupted: true,
                  ...(queued ? { notStarted: true } : {}),
                  failureGuard: { coreSignature: interruptSignature, count: interruptCount },
                },
                time: { start: "time" in part.state ? part.state.time.start : end, end },
              },
            })
          }
        }
        ctx.toolcalls = Object.create(null)
        ctx.assistantMessage.time.completed = Date.now()
        ctx.assistantMessage.time.toolMs = toolClock.ms
        yield* session.updateMessage(ctx.assistantMessage)
        if (compactionTiming && cleanupStartedAt !== undefined) {
          compactionTiming.cleanupMs += performance.now() - cleanupStartedAt
        }
        // 260629 Red DO NOT clear canary here — clearing regenerates the token next turn,
        // mutating the system prompt suffix and breaking DeepSeek prefix cache every turn.
      })

      const halt = Effect.fn("SessionProcessor.halt")(function* (e: unknown) {
        // 261111 Red 带上 cause 链：APICallError 自己的 message 是 AI SDK 的通用句，
        // 断流到底是 terminated / other side closed / ECONNRESET 全在 cause 里。
        slog.error("process", {
          error: errorMessage(e),
          chain: errorChain(e),
          stack: e instanceof Error ? e.stack : undefined,
        })
        const parsed = parse(e)
        // 261217 Red 终止型 429 在最终错误上给等待时刻或排查方向（上游 codex 618c41b905）；
        // 只在 halt 等终态处理，自动重试中的状态文字保持原样，已有额度提示不重复追加。
        const error =
          MessageV2.APIError.isInstance(parsed) && parsed.data.statusCode === 429
            ? new MessageV2.APIError(
                {
                  ...parsed.data,
                  message: terminalRateLimitGuidance(parsed.data) ?? parsed.data.message,
                },
                { cause: e },
              ).toObject()
            : parsed
        if (MessageV2.ContextOverflowError.isInstance(error)) {
          ctx.compactionTrigger = { source: "overflow" }
          yield* bus.publish(Session.Event.Error, { sessionID: ctx.sessionID, error })
          return
        }
        ctx.assistantMessage.error = error
        const notify = bus.publish(Session.Event.Error, {
          sessionID: ctx.assistantMessage.sessionID,
          error,
        })
        const pending = yield* Session.PendingQuotaFallback
        if (
          pending &&
          pending.promptID === ctx.assistantMessage.parentID &&
          !pending.notify &&
          MessageV2.APIError.isInstance(error) &&
          isQuotaExhausted(error.data)
        ) {
          pending.notify = notify
        } else {
          yield* notify
        }
        yield* status.set(ctx.sessionID, { type: "idle" })
      })

      const process = Effect.fn("SessionProcessor.process")(function* (
        streamInput: LLM.StreamInput,
        onResponse?: Effect.Effect<void>,
        retryHistory?: RetryHistory,
        preflight?: MessageV2.StepFinishPart["preflight"],
        prefixTokens?: number,
      ) {
        // 261122 Red 第二批：慢轮次摘要按 step 自身计，不把前几个 step 的时间算进来。
        const stepStartedAt = Date.now()
        slog.info("process")
        ctx.compactionTrigger = undefined
        let responseReceived = false
        let messages = streamInput.messages
        let smallerWriteRetry = false
        let sessionRetry = false
        const progress = (timeoutMs?: number) => compactionTiming
          ? { compaction: { modelID: input.model.id, attempt: compactionTiming.attempts, timeoutMs } }
          : {}
        const canWrite = ["write", "edit", "apply_patch"].some((name) => Object.hasOwn(streamInput.tools ?? {}, name))
        ctx.shouldBreak = (yield* config.get()).experimental?.continue_loop_on_deny !== true
        // 260728 Red 打捞只认本 step 真实注册的工具名，避免把讨论/日志里出现的
        // <tool_call> 字样当成真调用摘掉
        ctx.toolNames = new Set(Object.keys(streamInput.tools ?? {}))
        ctx.salvaged = []
        ctx.toolsStarted = false

        // 重放只撤回本次尝试的草稿。断流可能已有估算消耗，消息级记账仍累计。
        const baseline = new Set<PartID>()
        for (const part of MessageV2.parts(ctx.assistantMessage.id)) {
          baseline.add(part.id)
          if (part.type === "tool") dispatched.add(part.callID)
        }
        const dispatchBaseline = dispatched.size
        const sdkStarted = new Set<string>()
        const hasDispatch = () => sdkStarted.size > 0 || dispatched.size > dispatchBaseline || !!input.batch?.dispatched
        const stepCalls = () => MessageV2.parts(ctx.assistantMessage.id).filter(
          (part): part is MessageV2.ToolPart => part.type === "tool" && !baseline.has(part.id),
        )
        const interruptedStream = (error: unknown) => {
          if (error instanceof LLM.StreamIdleTimeoutError) return true
          const parsed = parse(error)
          return MessageV2.APIError.isInstance(parsed) && parsed.data.isRetryable &&
            (parsed.data.statusCode === undefined || parsed.data.statusCode === 200) &&
            !isQuotaExhausted(parsed.data)
        }
        // Only discard local argument previews. A running call, even a read, must keep its history.
        let retriedDraft = false
        const draftOnly = () => {
          if (retriedDraft || declared.size) return false
          const calls = stepCalls()
          return calls.length > 0 && calls.every((part) => {
            if (part.state.status !== "pending" || part.metadata?.providerExecuted ||
              ctx.toolcalls[part.callID]?.partID !== part.id || !Object.hasOwn(streamInput.tools, part.tool)) return false
            const tool = streamInput.tools[part.tool]
            return tool.type !== "provider" && !!tool.execute && !tool.onInputStart && !tool.onInputDelta && !tool.onInputAvailable
          })
        }
        // Let the normal prompt loop project saved receipts into the NEXT request, never replay this one.
        const canAdvance = () => {
          const calls = stepCalls()
          if (!calls.length || ctx.salvaged.length || calls.length !== dispatched.size - dispatchBaseline ||
            calls.length !== declared.size || [...sdkStarted].some((id) => !declared.has(id))) return false
          return calls.every((part) => {
            if (part.metadata?.providerExecuted || !declared.has(part.callID) || !dispatched.has(part.callID)) return false
            if (part.state.status === "completed") return toolReceipt(part.state.metadata) === "completed"
            return part.state.status === "running" && builtinReads.has(part.callID)
          })
        }
        // 重试会重跑整个请求。SDK 重放只撤回最近 step-start 之后尚未结算的内容。
        const discardOutput = Effect.fnUntraced(function* (scope: "attempt" | "step") {
          const parts = MessageV2.parts(ctx.assistantMessage.id)
          const start = scope === "step"
            ? parts.findLastIndex((part) => part.type === "step-start" || part.type === "step-finish") + 1
            : 0
          // SDK 可能先启动 execute，后送达 tool-call。已派发的工具不能撤回重跑。
          if (hasDispatch()) return yield* Effect.fail(new Error("工具已派发，无法重放当前步骤。"))
          for (const part of parts.slice(start)) {
            if (baseline.has(part.id)) continue
            yield* session.removePart({ sessionID: ctx.sessionID, messageID: ctx.assistantMessage.id, partID: part.id })
          }
          ctx.currentText = undefined
          ctx.reasoningMap = {}
          ctx.toolcalls = Object.create(null)
          ctx.toolsStarted = false
          ctx.salvaged = []
          ctx.leakHold = undefined
          ctx.leakPending = ""
          ctx.leakTripped = false
          ctx.leakScanner.reset()
          ctx.reasoningChars = 0
          ctx.stepProduced = false
          ctx.referenceMarkers = 0
          ctx.streamedTextBytes = 0
          ctx.streamedReasoningBytes = 0
        })
        // 261122 Red 第二批：step 出口的有界慢轮次摘要（WARN 级，默认桌面日志可见）。
        // 只在总耗时超过阈值时记一条，带关联号与首事件/首正文节点；中断与失败也经过这里。
        const summarizeTiming = Effect.sync(() => {
          const totalMs = Date.now() - stepStartedAt
          const preProcessMs = Math.max(0, stepStartedAt - input.assistantMessage.time.created)
          if (preProcessMs + totalMs < SLOW_TURN_MS) return
          // 首事件/首正文只在它们确实发生在本 step 时带上，避免多 step 时把上一步的旧时刻
          // 算成这一步的耗时。
          const firstEventMs = ctx.firstChunkAt && ctx.firstChunkAt >= stepStartedAt ? ctx.firstChunkAt - stepStartedAt : undefined
          const firstTextMs = ctx.firstTextAt && ctx.firstTextAt >= stepStartedAt ? ctx.firstTextAt - stepStartedAt : undefined
          slog.warn("llm.slow", {
            sessionID: ctx.sessionID,
            messageID: ctx.assistantMessage.id,
            totalMs,
            preProcessMs,
            snapshotMs,
            ...(firstEventMs !== undefined ? { firstEventMs } : {}),
            ...(firstTextMs !== undefined ? { firstTextMs } : {}),
          })
        })
        return yield* Effect.gen(function* () {
          yield* Effect.gen(function* () {
            yield* discardOutput("attempt")
            // 261129 Red 出站阶段回调来自 AI SDK 中间件的 Promise 上下文，经 bridge
            // 回到带 instance/workspace 的 Effect 运行时再写 session_status。
            const bridge = yield* EffectBridge.make()
            if (compactionTiming) compactionTiming.attempts++
            yield* status.set(ctx.sessionID, { type: "busy", phase: "preparing", ...progress() })
            for (let attempt = 0; attempt < 2; attempt++) {
              declared.clear()
              budgetChecks.clear()
              warned.clear()
              reminded.clear()
              ctx.referenceLoop = false
              // 261113 Red 每次 attempt 从头消费一条新流：上一 attempt 的重复命中标志不能带过来
              ctx.ngramDetector.reset()
              ctx.ngramTripped = false
              ctx.ngramTextLen = 0
              ctx.reasoningNgramDetector.reset()
              ctx.reasoningNgramTripped = false
              ctx.reasoningNgramTextLen = 0
              inputLoop = undefined
              if (sessionRetry && retryHistory) {
                const refreshed = yield* retryHistory(attempt === 1 ? "reference" : "retry")
                if (refreshed) {
                  messages = refreshed
                  // Only a response to the new layout can confirm its notice anchors.
                  responseReceived = false
                }
              }
              // 重试改变了历史或加了临时指令时，原预检不能拿来对比这次实报。
              ctx.preflight = !smallerWriteRetry && messages === streamInput.messages ? preflight : undefined
              ctx.prefixTokens = !smallerWriteRetry && messages === streamInput.messages ? prefixTokens : undefined
              ctx.stepFinishBooked = false
              ctx.bookingEstimatedUsage = false
              stepFinishSeen = yield* Deferred.make<void>()
              // 261126 Red 普通回复与压缩摘要的实际请求都归属这个助手消息；重试不另建消息。
              let generating = false
              const stream = llm.stream({
                ...streamInput,
                onToolExecutionStart: (id) => sdkStarted.add(id),
                compaction: ctx.assistantMessage.summary,
                sessionRetry,
                // A portable retry or late route switch no longer matches the
                // preflight estimate. Do not subtract it from the next step.
                onPrefixMismatch: () => {
                  ctx.preflight = undefined
                  ctx.prefixTokens = undefined
                },
                // A request-local tail instruction keeps the fixed prefix and stored history intact.
                messages: smallerWriteRetry
                  ? [
                      ...messages,
                      {
                        role: "system",
                        content:
                          "The previous response was interrupted. Preserve earlier confirmed tool results. " +
                          "For a large write, reread the current state if needed and make one focused tool call with roughly " +
                          "50 generated lines or a few KB. Continue in separate turns; never resend the full payload or put it in a shell command.",
                      },
                    ]
                  : messages,
                messageID: ctx.assistantMessage.id,
                // 261129 Red uploading = 请求体开始上传（大请求在窄带上行时就是几十秒），
                // awaiting = 响应头已到、等上游首 token。两者都只更新 phase，不碰计费。
                onRequestPhase: (phase) => bridge.fork(status.set(ctx.sessionID, {
                  type: "busy", phase,
                  ...progress(phase === "awaiting" ? LLM.COMPACTION_RESULT_TIMEOUT_MS : LLM.FIRST_EVENT_TIMEOUT_MS),
                })),
              })
              sessionRetry = true
              // 261104 Red 网关收尾挂起兜底：GLM 实测吐完 usage（step-finish 已到）后不关流，
              //   streamText 卡在 step 边界等 EOF，idleMs（300s）全程空转、在途工具被误标
              //   aborted（ses_ffe5e5bdeb 2026-11-04 六次实测，301s 整拍）。step-finish 到达后
              //   按 idleAfterUsageMs 短窗掐流续跑；step-finish 未到的纯思考静默不受影响，
              //   仍由管道内 timeoutOrElse（idleMs）兜底。
              // 261104 Red 必须用 raceFirst 而不是 race：v4 的 race 只认第一个**成功**，
              //   早失败会被忽略、继续等另一分支——provider 4xx 时流立刻失败，而
              //   Deferred.await(stepFinishSeen) 永不来，prompt.loop 挂死（CI 三个
              //   失败用例 30s 超时即此）。raceFirst 任一分支完成即定胜负，失败照常传播。
              yield* Effect.raceFirst(
                stream.pipe(
              // 261020 Red 静默兜底（主判据）：供应商在 idleMs 内不再吐任何分片，判定这一路流
              // 已卡住。计时只覆盖「等上游下一个分片」的时间——tap 里执行工具时上游并未拉取，
              // 长工具不会被误判成静默。有思考无正文 → 提升收尾；纯静默无思考 → 只结束流，
              // 交给 prompt.ts 的 producedNothing 恢复链（260808）出可见说明。
              Stream.timeoutOrElse({
                // Summary silence is bounded by the request watchdog. This outer timer
                // starts before headers and must not turn an overdue summary into an empty success.
                duration: compactionTiming ? Duration.infinity : stall.idleMs,
                orElse: () =>
                  Stream.unwrap(
                    Effect.gen(function* () {
                      if (!ctx.stepProduced && ctx.reasoningChars > 0) yield* promoteReasoning("idle")
                      return Stream.empty
                    }),
                  ),
              }),
              Stream.tap((event) =>
                Effect.gen(function* () {
                  if (event.type === "step-reset") return yield* discardOutput("step")
                  if (compactionTiming && !generating && (event.type === "reasoning-start" ||
                      event.type === "reasoning-delta" || event.type === "text-delta")) {
                    generating = true
                    yield* status.set(ctx.sessionID, { type: "busy", phase: "generating", ...progress() })
                  }
                  if (compactionTiming && event.type === "step-finish" && event.reason === "stop") {
                    yield* status.set(ctx.sessionID, { type: "busy", phase: "validating", ...progress() })
                  }
                  if (onResponse && !responseReceived && isModelResponse(event)) {
                    responseReceived = true
                    yield* onResponse
                  }
                  const handlingStartedAt = compactionTiming ? performance.now() : undefined
                  // Keep real tool names and arguments in the UI, receipts and
                  // task lifecycle. Replay reconstructs the wire envelope.
                  const forwarded = event.type === "tool-call" && event.name === "call_tool"
                    ? ToolDiscovery.invocation(streamInput.tools?.call_tool, event.input)
                    : undefined
                  if (event.type === "tool-call" && forwarded) {
                    yield* handleEvent({
                      ...event,
                      name: forwarded.name,
                      input: forwarded.arguments,
                      providerMetadata: { ...event.providerMetadata, viaCallTool: { name: forwarded.name } },
                    })
                  } else yield* handleEvent(event)
                  if (compactionTiming && handlingStartedAt !== undefined) {
                    compactionTiming.eventHandlingMs += performance.now() - handlingStartedAt
                  }
                }),
              ),
              Stream.takeUntil(
                () =>
                  !!ctx.compactionTrigger ||
                  ctx.reasoningStallTripped ||
                  ctx.referenceLoop ||
                  !!inputLoop ||
                  ctx.ngramTripped ||
                  ctx.reasoningNgramTripped,
              ),
              Stream.runDrain,
              ),
              Deferred.await(stepFinishSeen).pipe(Effect.flatMap(() => Effect.sleep(stall.idleAfterUsageMs))),
            )
              if (!ctx.referenceLoop) break
              // 261028 Red 能走到这里说明本 attempt 未开始过工具（trip 条件含 !toolsStarted），
              // 第二次仍复述就写入可见说明并停止本轮。
              slog.warn("reference.loop", { attempt: attempt + 1 })
              if (attempt === 1) {
                // 261028 Red 循环外有 ctx.currentText = undefined 的赋值，闭包里的重建编译器
                // 看不见，且 tsgo 会把收窄沿初始化传播进 const（连显式注解都收成 never）；
                // 过一道函数取值彻底断开。
                const tail = (): MessageV2.TextPart | undefined => ctx.currentText
                const text = tail()
                if (text && !privateSummary) {
                  text.text += "\n\n（模型连续复述历史引用标记，自动重试一次后仍未停止，本轮到此为止。可直接重发消息继续。）"
                  yield* session.updatePart(text)
                }
                break
              }
              yield* discardOutput("attempt")
            }
          }).pipe(
            Effect.onInterrupt(() =>
              Effect.gen(function* () {
                aborted = true
                input.batch?.abort()
                if (!ctx.assistantMessage.error) {
                  yield* halt(new DOMException("Aborted", "AbortError"))
                }
              }),
            ),
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterruptsOnly(cause),
              (cause) => Effect.fail(Cause.squash(cause)),
            ),
            Effect.retry(
              SessionRetry.policy({
                provider: input.model.providerID,
                parse,
                toolsStarted: (error) => {
                  if (inputLoop || hasDispatch() || ctx.blocked || ctx.toolFailureStopped) return true
                  if (!(error instanceof MissingFinishReasonError))
                    return ctx.toolsStarted && !(interruptedStream(error) && draftOnly())
                  const unexecuted = error.unexecutedCalls
                  if (!unexecuted) return true
                  if (!ctx.toolsStarted) return false
                  // A missing finish reason still needs the SDK's explicit invalid-call proof.
                  const calls = stepCalls()
                  return (
                    calls.length === 0 ||
                    calls.some(
                      (part) =>
                        part.state.status !== "error" ||
                        part.metadata?.providerExecuted === true ||
                        !unexecuted.has(part.callID),
                    )
                  )
                },
                set: (info, error) => {
                  // Called only after the replay guard and retry limit accept this error.
                  if (ctx.toolsStarted) retriedDraft = true
                  smallerWriteRetry =
                    canWrite &&
                    wantsStepAnchor(streamInput.model.api.id, streamInput.model.providerID) &&
                    error instanceof MissingFinishReasonError
                  return status.set(ctx.sessionID, {
                    type: "retry",
                    ...progress(error instanceof LLM.FirstEventTimeoutError ? error.ms : undefined),
                    attempt: info.attempt,
                    message: info.message,
                    action: info.action,
                    next: info.next,
                  })
                },
              }),
            ),
            Effect.catch((error) => {
              if (!aborted && !inputLoop && !ctx.blocked && !ctx.toolFailureStopped && ctx.toolsStarted &&
                interruptedStream(error) && canAdvance()) {
                ctx.assistantMessage.finish = "tool-calls"
                return Effect.void
              }
              return halt(error)
            }),
            Effect.ensuring(cleanup()),
          )

          // 261104 Red TEMP DIAG 网关挂起取证（ses_ffe5e5bdeb 五次 301s 静默待归因）：
          //   process 出口打点，与下一 step=loop 入口的时间差可二分「静默卡在 process
          //   内部（流消费/收尾）」还是「loop 组装段」。定位后整块删除。
          slog.info("step.exit", {
            needsCompaction: !!ctx.compactionTrigger,
            stall: ctx.reasoningStallTripped,
            blocked: ctx.blocked,
            hasError: ctx.assistantMessage.error !== undefined,
          })
          if (ctx.compactionTrigger) return "compact"
          if (ctx.referenceLoop) return "stop"
          // 260818 Red reasoning stall 兜底触发：思考已提升为正文、finish 已置 stop，
          // 与正常收尾同路径退出（runLoop 里 finish="stop" 会走正常 break 分支）
          if (ctx.reasoningStallTripped) return "stop"
          if (ctx.toolFailureStopped || ctx.blocked || ctx.assistantMessage.error) return "stop"
          // 261113 Red n-gram 命中：不返回 stop 时 runLoop 会拿着已写好的说明再发一次请求，
          // 重复内容继续烧额度。通知放在这里而不是 text-delta 里——此时 takeUntil 已掐流、
          // cleanup 已跑完，且没有别的停止原因抢先收口，流以错误收口时不会误报「已停止」。
          if (ctx.ngramTripped || ctx.reasoningNgramTripped || inputLoop) {
            // 261113 Red 自动中止收不到供应商 usage（takeUntil 是正常收尾，llm.ts 的 catchCause
            // 估算只覆盖失败路径），整段已消耗输出会被记成零费用。按既有估算口径
            // （LLM.estimatedCompletionUsage，4 字节/token）补记一次 step-finish：只估
            // output/reasoning，input 与缓存保持 0——不凭空猜；estimated 标记随 part 落库，
            // 与供应商实报区分。已收到实报时跳过（stepFinishBooked），不双记。
            // native 与 AI SDK 两条 runtime 都收敛到同一 LLMEvent 流，本估算对两者同样适用。
            if (!ctx.stepFinishBooked) {
              const estimated = LLM.estimatedCompletionUsage({
                textBytes: ctx.streamedTextBytes,
                reasoningBytes: ctx.streamedReasoningBytes,
              })
              if (estimated) {
                slog.warn("usage.estimated", {
                  sessionID: ctx.sessionID,
                  reason: "repeat-loop",
                  channel: inputLoop ? "tool-input" : ctx.ngramTripped ? "text" : "reasoning",
                  ...estimated,
                })
                ctx.bookingEstimatedUsage = true
                // 估算记账是尽力而为：step-finish 路径不可能产生权限拒绝，但 handleEvent 的
                // 错误通道带着这两类，直接 yield 会把它们泄进 process 的返回类型。记账失败
                // 只留日志，本轮仍按重复中止收尾。
                yield* handleEvent(
                  LLMEvent.stepFinish({ index: 0, reason: "unknown", usage: new Usage(estimated) }),
                ).pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() => {
                      slog.warn("usage.estimated.failed", {
                        sessionID: ctx.sessionID,
                        error: errorMessage(Cause.squash(cause)),
                      })
                    }),
                  ),
                )
                ctx.bookingEstimatedUsage = false
              }
            }
            yield* bus.publish(Session.Event.LoopDetected, {
              sessionID: ctx.sessionID,
              type: "ngram" as const,
              textLen: inputLoop?.length ?? (ctx.ngramTripped ? ctx.ngramTextLen : ctx.reasoningNgramTextLen),
            })
            return "stop"
          }
          return "continue"
        }).pipe(Effect.ensuring(summarizeTiming))
      })

      return {
        compactionTiming,
        get snapshot() {
          return ctx.snapshot
        },
        get message() {
          return ctx.assistantMessage
        },
        get compactionTrigger() {
          return ctx.compactionTrigger
        },
        get stoppedByPermission() {
          return ctx.blocked
        },
        get stoppedByToolFailure() {
          return ctx.toolFailureStopped
        },
        get stoppedByRepeatLoop() {
          return ctx.ngramTripped || ctx.reasoningNgramTripped || !!inputLoop
        },
        nested,
        guardToolCall,
        beginTool: () => toolClock.enter(),
        get firstTextAt() {
          return ctx.firstTextAt
        },
        get salvagedToolCalls() {
          return ctx.salvaged
        },
        updateToolCall,
        completeToolCall,
        trackBackgroundShell: (callID, exit) => {
          shellExits.set(callID, exit)
        },
        process,
      } satisfies Handle
    })

    return Service.of({ create })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Session.defaultLayer),
    Layer.provide(Snapshot.defaultLayer),
    Layer.provide(Agent.defaultLayer),
    Layer.provide(LLM.defaultLayer),
    Layer.provide(Permission.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(SessionSummary.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(Image.defaultLayer),
    Layer.provide(Bus.layer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(RuntimeFlags.defaultLayer),
    // 260708 Red wire Snippet.Service required by cleanup's snippet clear
    // 260820 cc 那个 construction 时获取 Snippet.Service 的写法已随双写摘除一起没了消费者，
    // 本文件不再 yield 它；这一层留着是因为下游（工具链）仍可能要求它，摘层是另一件事。
    Layer.provide(Snippet.defaultLayer),
  ),
)

// 261112 Red 工具结果图片的信任分级：MCP/plugin 等外部来源带 trust:"untrusted"，
// 跳过 CPU 解码（image.normalize）。第三方 payload 的解码/缩放是通用攻击面，
// 只保留既有字节/token 闸门与 spill。
// 决策：docs/notes/implemented/feature/2026-11-12-mcp-image-trust-tiering.md
export function shouldNormalizeToolImage(attachment: { mime: string; metadata?: Record<string, unknown> }) {
  return attachment.mime.startsWith("image/") && attachment.metadata?.trust !== "untrusted"
}

// 261120 Red task 工具同步模式被中断时，子会话已创建并可能干了活，但调用方拿不到
// 句柄就会盲目重派（当日 8 个 execute 子代理短命会话的根因）。task.ts 早把 sessionId
// 写进 part metadata，这里据此拼出句柄与查询指引；非 task 工具（无 sessionId）返回空串。
export function interruptedChildHint(metadata: Record<string, unknown>) {
  return typeof metadata.sessionId === "string"
    ? ` 子会话 ${metadata.sessionId} 已创建；用 task_status(task_id) 查其状态与结果，不要盲目重派。`
    : ""
}

export * as SessionProcessor from "./processor"
