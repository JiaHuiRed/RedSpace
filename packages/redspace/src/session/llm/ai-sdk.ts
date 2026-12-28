import { InvalidResponseDataError } from "@ai-sdk/provider"
import { FinishReason, LLMEvent, ProviderMetadata, ToolResultValue } from "@redcode-ai/llm"
import { responsesIncompleteErrorMessage } from "@redcode-ai/llm/protocols/openai-responses"
import { Effect, Schema } from "effect"
import { InvalidToolInputError, type streamText } from "ai"
import { errorMessage } from "@/util/error"
import { ThinkTagScanner } from "./think-split"
import { RequestEvidence } from "../request-evidence"
import { ComputerPrivacy } from "../computer-privacy"
// 261020 Red 参数解析失败的 tool call 不执行：llm.ts 的 repair 钩子把它改投这个哨兵工具名，
// 让 AI SDK 停在 NoSuchToolError，而不是拿残参数去真跑工具。原生消息只回
// 「unavailable tool 'invalid'」并把**整张可用工具表**塞回上下文——原工具名和真正原因全丢，
// 模型无从修改（261020 mimo 因此连发 6 次同样的残废参数，每次都撞同一个无解报错）。
// 适配层把哨兵调用翻译成一句话：原工具名 + 截断后的原因 + 该怎么重发。
export const INVALID_TOOL_CALL = "invalid"
const MAX_UNPARSED_REASON = 300

export function noteUnparsedToolCall(state: ReturnType<typeof adapterState>, id: string, tool: string, reason: string, invalidArguments = false) {
  // 只留最近 32 条未消费的记录：tool-error 缺席时不能无限攒。
  const unparsedCalls = state.unparsedCalls
  const oldest = unparsedCalls.keys().next()
  if (unparsedCalls.size >= 32 && !oldest.done) unparsedCalls.delete(oldest.value)
  unparsedCalls.set(id, { tool, reason: ComputerPrivacy.isTyping(tool) ? "" : reason, invalidArguments })
}

export function unparsedToolCallMessage(tool: string, reason: string) {
  if (ComputerPrivacy.isTyping(tool)) return ComputerPrivacy.typingError
  const text = reason.replace(/\s+/g, " ").trim()
  const clipped = text.length > MAX_UNPARSED_REASON ? `${text.slice(0, MAX_UNPARSED_REASON)}…` : text
  const detail = clipped ? ` Reason: ${clipped}` : ""
  return `Tool call to \`${tool}\` was NOT executed: its arguments could not be parsed (usually truncated or malformed JSON).${detail} Re-send \`${tool}\` with complete JSON arguments.`
}

type Result = Awaited<ReturnType<typeof streamText>>
type AISDKEvent = Result["fullStream"] extends AsyncIterable<infer T> ? T : never

export class MissingFinishReasonError extends Error {
  constructor(cause: Error, readonly unexecutedCalls: ReadonlySet<string> | undefined) {
    super("模型响应在收到结束标记前中断。", { cause })
    this.name = "MissingFinishReasonError"
  }
}

export function adapterState() {
  return {
    unparsedCalls: new Map<string, { tool: string; reason: string; invalidArguments: boolean }>(),
    step: 0,
    text: 0,
    reasoning: 0,
    textBytes: 0,
    reasoningBytes: 0,
    currentTextID: undefined as string | undefined,
    currentReasoningID: undefined as string | undefined,
    toolNames: {} as Record<string, string>,
    invalidToolCallIDs: new Set<string>(),
    sawRunnableToolCall: false,
    routedVia: undefined as string | undefined,
    routedViaPromise: undefined as Promise<void> | undefined,
    // 261014 Red 终态未完成追踪：当前 step 是否已有实报 step-finish（llm.ts 的估算
    // 守卫用，防双重记账）；以及最后一步的终态未完成 raw reason（finish 时消费，
    // 追加 provider-error，与 native 协议同语义）。
    sawStepFinish: false,
    terminalIncomplete: undefined as string | undefined,
    // 261024 Red 内联 <think> 拆分器（step-5-preview 实测：推理以 <think>…</think> 内联在
    // content 通道输出，协议层只认 reasoning_content，漏进正文）。text-delta 逐段喂它；
    // thinkPartID 是拆分器自己开的推理块 id——与原生 reasoning-* 事件（reasoning_content
    // 通道）各自独立，两者不会同时开启。
    think: new ThinkTagScanner(),
    thinkPartID: undefined as string | undefined,
  }
}

// 260803 Red byte counters feed the interrupted-stream usage estimate in llm.ts.
const byteLength = (text: string) => Buffer.byteLength(text.toWellFormed(), "utf8")

function finishReason(value: string | undefined): FinishReason {
  return Schema.is(FinishReason)(value) ? value : "unknown"
}

function providerMetadata(value: unknown): ProviderMetadata | undefined {
  if (value == null) return undefined
  return Schema.is(ProviderMetadata)(value) ? value : undefined
}

function usage(value: unknown) {
  if (!value || typeof value !== "object") return undefined
  const item = value as {
    inputTokens?: number
    outputTokens?: number
    totalTokens?: number
    reasoningTokens?: number
    cachedInputTokens?: number
    inputTokenDetails?: { cacheReadTokens?: number; cacheWriteTokens?: number }
    outputTokenDetails?: { reasoningTokens?: number }
    raw?: Record<string, unknown>
  }
  // DeepSeek returns prompt_cache_hit_tokens at usage top level, but
  // @ai-sdk/openai-compatible only reads prompt_tokens_details.cached_tokens.
  // The AI SDK preserves the original response as raw, so we check it as fallback.
  // 261126 Red FR-02: prompt_cache_miss_tokens is ordinary uncached input (prompt_tokens
  // already includes it), not a cache write. Only a real cacheWriteTokens is a write.
  const maxCacheRead = item.inputTokens ?? Infinity
  const raw = item.raw
  const validCount = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0
  const cached = (details: unknown) =>
    details && typeof details === "object" && "cached_tokens" in details && validCount(details.cached_tokens)
      ? details.cached_tokens
      : undefined
  // OpenAI-compatible, Responses and Anthropic replace an absent raw count
  // with zero. Only accept that zero when the original usage confirms it.
  // Preserve explicit normalized counts when the provider supplies no raw usage.
  const mapped = item.inputTokenDetails?.cacheReadTokens ?? item.cachedInputTokens
  const deepSeek = raw?.prompt_cache_hit_tokens
  const reported =
    cached(raw?.prompt_tokens_details) ??
    cached(raw?.input_tokens_details) ??
    (validCount(raw?.cache_read_input_tokens) ? raw.cache_read_input_tokens : undefined) ??
    (validCount(raw?.cachedContentTokenCount) ? raw.cachedContentTokenCount : undefined) ??
    (validCount(raw?.cacheReadInputTokens) ? raw.cacheReadInputTokens : undefined) ??
    (validCount(deepSeek) && deepSeek <= maxCacheRead ? deepSeek : undefined)
  const cacheRead = validCount(mapped) && (mapped > 0 || !raw) ? mapped : reported
  // 261223 Red: @ai-sdk/openai-compatible 不映射 prompt_tokens_details.cache_write_tokens
  // （只读 cached_tokens）。Moonshot/Kimi Chat Completions 把缓存写单独报在这里；缺了它，
  // 缓存写会落进普通输入，session.getUsage 按 input 计价还把它算成 miss。按同口径从 raw 兜底。
  const rawPromptDetails = item.raw?.prompt_tokens_details
  const rawCacheWrite =
    rawPromptDetails && typeof rawPromptDetails === "object"
      ? (rawPromptDetails as { cache_write_tokens?: unknown }).cache_write_tokens
      : undefined
  const safeRawCacheWrite =
    typeof rawCacheWrite === "number" &&
    Number.isSafeInteger(rawCacheWrite) &&
    rawCacheWrite >= 0 &&
    rawCacheWrite <= maxCacheRead
      ? rawCacheWrite
      : undefined
  const entries = Object.entries({
    inputTokens: item.inputTokens,
    outputTokens: item.outputTokens,
    totalTokens: item.totalTokens,
    reasoningTokens: item.outputTokenDetails?.reasoningTokens ?? item.reasoningTokens,
    cacheReadInputTokens: cacheRead,
    cacheWriteInputTokens: item.inputTokenDetails?.cacheWriteTokens ?? safeRawCacheWrite,
  }).filter((entry) => entry[1] !== undefined)
  return entries.length === 0 ? undefined : Object.fromEntries(entries)
}

function currentTextID(state: ReturnType<typeof adapterState>, id: string | undefined) {
  state.currentTextID = id ?? state.currentTextID ?? `text-${state.text++}`
  return state.currentTextID
}

function currentReasoningID(state: ReturnType<typeof adapterState>, id: string | undefined) {
  state.currentReasoningID = id ?? state.currentReasoningID ?? `reasoning-${state.reasoning++}`
  return state.currentReasoningID
}

export function toLLMEvents(
  state: ReturnType<typeof adapterState>,
  event: AISDKEvent,
): Effect.Effect<ReadonlyArray<LLMEvent>, unknown> {
  switch (event.type) {
    case "start":
    case "ping":
    // 插话由会话层作为用户消息保存，不能再当作模型输出。
    case "steering-message":
      return Effect.succeed([])

    case "reset-step":
      if (state.sawStepFinish) return Effect.succeed([])
      if (state.sawRunnableToolCall) return Effect.fail(new Error("工具已执行，无法重放当前步骤。"))
      return Effect.sync(() => {
        // 撤回当前输出与估算字节，保留已结算的步骤编号和本次请求的路由。
        Object.assign(state, adapterState(), {
          step: state.step,
          routedVia: state.routedVia,
          routedViaPromise: state.routedViaPromise,
        })
        return [LLMEvent.stepReset({ index: state.step })]
      })

    case "start-step":
      return Effect.sync(() => {
        // 261014 Red 新 step 开始：上一 step 的终态追踪作废（估算守卫按当前 step 判定）。
        state.sawStepFinish = false
        state.terminalIncomplete = undefined
        const events: LLMEvent[] = []
        // 261024 Red think 状态不跨 step：上一 step 未收口的内联推理块在此收口，
        // 拆分器复位（各 step 是独立补全，<think> 开闭不会跨 step 配对）。
        if (state.thinkPartID !== undefined) {
          events.push(LLMEvent.reasoningEnd({ id: state.thinkPartID }))
          state.thinkPartID = undefined
        }
        state.think = new ThinkTagScanner()
        events.push(LLMEvent.stepStart({ index: state.step }))
        return events
      })

    case "finish-step":
      return Effect.sync(() => {
        // 261014 Red 终态未完成检测（value-scoped）：rawFinishReason 只有 OpenAI
        // Responses 会发这两个字面量（chat=finish_reason、Anthropic=stop_reason、
        // Gemini 大写枚举，均不撞）。AI SDK 接缝拿不到「这是 Responses API」的标记，
        // 未知 reason 无法安全判定、交由 native 协议路径按事件类型精确识别；
        // `interrupted` 不入——官方语义可续接，保持 unknown finish 自然续跑。
        if (event.rawFinishReason === "max_output_tokens" || event.rawFinishReason === "content_filter")
          state.terminalIncomplete = event.rawFinishReason
        state.sawStepFinish = true
        // 261126 Red FR-06：只认 middleware 在本次实际 doStream 响应上绑定的 headers 对象；
        // SDK 克隆对象、缺 headers 或身份不贯通时保持 undefined，不按当前/顺序猜测。
        const requestID = RequestEvidence.correlatedResponseRequestID(event.response?.headers)
        return [
          LLMEvent.stepFinish({
            index: state.step++,
            reason: finishReason(event.finishReason),
            usage: usage(event.usage),
            providerMetadata: providerMetadata(event.providerMetadata),
            ...(requestID === undefined ? {} : { requestID }),
          }),
        ]
      })

    case "finish":
      return Effect.promise(async () => {
        await state.routedViaPromise
        const events: LLMEvent[] = []
        // 261024 Red 流结束先收尾 think 拆分器：悬挂尾窗按状态放行，未闭合的内联
        // 推理块在 finish 上补 reasoningEnd——TUI/GUI 的思考块不能悬着不收口。
        const split = state.think.flush()
        if (split.reasoning) {
          if (state.thinkPartID === undefined) {
            state.thinkPartID = currentReasoningID(state, undefined)
            events.push(LLMEvent.reasoningStart({ id: state.thinkPartID }))
          }
          events.push(LLMEvent.reasoningDelta({ id: state.thinkPartID, text: split.reasoning }))
        }
        if (state.thinkPartID !== undefined) {
          events.push(LLMEvent.reasoningEnd({ id: state.thinkPartID }))
          state.thinkPartID = undefined
        }
        if (split.text) {
          // 正常流里 finish 前必有 text-end（已 flush 过），这里只剩 currentTextID
          // 未定义的残尾形态——独立小 part 呈现，避免丢字。
          const id = state.currentTextID ?? currentTextID(state, undefined)
          if (state.currentTextID === undefined) events.push(LLMEvent.textStart({ id }))
          events.push(LLMEvent.textDelta({ id, text: split.text }))
          if (state.currentTextID === undefined) events.push(LLMEvent.textEnd({ id }))
        }
        events.push(
          LLMEvent.finish({
            reason: finishReason(event.finishReason),
            usage: usage(event.totalUsage),
            providerMetadata: "providerMetadata" in event ? providerMetadata(event.providerMetadata) : undefined,
            routedVia: state.routedVia,
          }),
        )
        // 261014 Red 终态未完成：finish（实报 usage 已记账、只此一次）之后补
        // provider-error，会话层以可见错误收尾而不是把截断当成功。
        if (state.terminalIncomplete)
          events.push(LLMEvent.providerError({ message: responsesIncompleteErrorMessage(state.terminalIncomplete) }))
        // Reset so the adapter can be reused for a follow-up stream without leaking
        // counters or block IDs. adapterState() is the single source of truth for shape.
        Object.assign(state, adapterState())
        return events
      })

    case "text-start":
      return Effect.sync(() => {
        state.currentTextID = currentTextID(state, event.id)
        return [
          LLMEvent.textStart({
            id: state.currentTextID,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "text-delta":
      return Effect.sync(() => {
        const events: LLMEvent[] = []
        // 261024 Red content 通道过 think 拆分器：内联 <think> 段落转为推理事件。
        const split = state.think.feed(event.text)
        if (split.reasoning) {
          if (state.thinkPartID === undefined) {
            state.thinkPartID = currentReasoningID(state, undefined)
            events.push(LLMEvent.reasoningStart({ id: state.thinkPartID }))
          }
          state.reasoningBytes += byteLength(split.reasoning)
          events.push(LLMEvent.reasoningDelta({ id: state.thinkPartID, text: split.reasoning }))
        }
        if (split.text) {
          if (state.thinkPartID !== undefined) {
            events.push(LLMEvent.reasoningEnd({ id: state.thinkPartID }))
            state.thinkPartID = undefined
          }
          state.textBytes += byteLength(split.text)
          events.push(
            LLMEvent.textDelta({
              id: currentTextID(state, event.id),
              text: split.text,
              providerMetadata: providerMetadata(event.providerMetadata),
            }),
          )
        }
        return events
      })

    case "text-end":
      return Effect.sync(() => {
        const id = currentTextID(state, event.id)
        const events: LLMEvent[] = []
        // 261024 Red part 收尾先放行拆分器悬挂尾窗（文本进当前 part；推理挂到
        // think 块上——跨 part 的内联思考合法，块保持开启等后续 part 或 finish 收口）。
        const split = state.think.flush()
        if (split.reasoning) {
          if (state.thinkPartID === undefined) {
            state.thinkPartID = currentReasoningID(state, undefined)
            events.push(LLMEvent.reasoningStart({ id: state.thinkPartID }))
          }
          state.reasoningBytes += byteLength(split.reasoning)
          events.push(LLMEvent.reasoningDelta({ id: state.thinkPartID, text: split.reasoning }))
        } else if (split.text) {
          if (state.thinkPartID !== undefined) {
            events.push(LLMEvent.reasoningEnd({ id: state.thinkPartID }))
            state.thinkPartID = undefined
          }
          state.textBytes += byteLength(split.text)
          events.push(LLMEvent.textDelta({ id, text: split.text }))
        }
        state.currentTextID = undefined
        events.push(
          LLMEvent.textEnd({
            id,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        )
        return events
      })

    case "reasoning-start":
      return Effect.sync(() => {
        state.currentReasoningID = currentReasoningID(state, event.id)
        return [
          LLMEvent.reasoningStart({
            id: state.currentReasoningID,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "reasoning-delta":
      return Effect.sync(() => {
        state.reasoningBytes += byteLength(event.text)
        return [
          LLMEvent.reasoningDelta({
            id: currentReasoningID(state, event.id),
            text: event.text,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "reasoning-end":
      return Effect.sync(() => {
        const id = currentReasoningID(state, event.id)
        state.currentReasoningID = undefined
        return [
          LLMEvent.reasoningEnd({
            id,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "tool-input-start":
      return Effect.sync(() => {
        state.toolNames[event.id] = event.toolName
        return [
          LLMEvent.toolInputStart({
            id: event.id,
            name: event.toolName,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "tool-input-delta":
      return Effect.succeed([
        LLMEvent.toolInputDelta({
          id: event.id,
          name: state.toolNames[event.id] ?? "unknown",
          text: event.delta ?? "",
        }),
      ])

    case "tool-input-end":
      return Effect.succeed([
        LLMEvent.toolInputEnd({
          id: event.id,
          name: state.toolNames[event.id] ?? "unknown",
          providerMetadata: providerMetadata(event.providerMetadata),
        }),
      ])

    case "tool-call":
      return Effect.sync(() => {
        if ("invalid" in event && event.invalid && !event.providerExecuted) {
          state.invalidToolCallIDs.add(event.toolCallId)
        } else {
          state.sawRunnableToolCall = true
        }
        // The repair sentinel never executes. Retain the original typing
        // identity so malformed input and its error stay private as well.
        const failed = event.toolName === INVALID_TOOL_CALL && state.unparsedCalls.get(event.toolCallId)
        const name = failed && ComputerPrivacy.isTyping(failed.tool) ? failed.tool : event.toolName
        state.toolNames[event.toolCallId] = name
        return [
          LLMEvent.toolCall({
            id: event.toolCallId,
            name,
            input: event.input,
            providerExecuted: "providerExecuted" in event ? event.providerExecuted : undefined,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "tool-result":
      return Effect.sync(() => {
        state.sawRunnableToolCall = true
        const name = state.toolNames[event.toolCallId] ?? "unknown"
        delete state.toolNames[event.toolCallId]
        return [
          LLMEvent.toolResult({
            id: event.toolCallId,
            name,
            result: ToolResultValue.make(event.output),
            providerExecuted: "providerExecuted" in event ? event.providerExecuted : undefined,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "tool-error":
      return Effect.sync(() => {
        if ("providerExecuted" in event && event.providerExecuted) state.sawRunnableToolCall = true
        // 261020 Red 哨兵调用（repair 钩子登记的未解析参数）换成可操作错误；原工具名优先取
        // tool-input-start 记下的名字（repair 不覆盖它），其余错误保持原样。
        const unparsed = state.unparsedCalls.get(event.toolCallId)
        state.unparsedCalls.delete(event.toolCallId)
        const name =
          state.toolNames[event.toolCallId] ?? unparsed?.tool ?? ("toolName" in event ? event.toolName : "unknown")
        delete state.toolNames[event.toolCallId]
        const typing = unparsed?.tool ?? name
        if (ComputerPrivacy.isTyping(typing)) {
          const invalidArguments =
            unparsed?.invalidArguments ||
            event.error instanceof ComputerPrivacy.TypingArgumentsError ||
            (state.invalidToolCallIDs.has(event.toolCallId) && InvalidToolInputError.isInstance(event.error))
          // Never forward SDK exceptions: even their nested causes can quote the input.
          const error = invalidArguments
            ? new ComputerPrivacy.TypingArgumentsError()
            : event.error instanceof ComputerPrivacy.TypingRetryBlockedError
              ? new ComputerPrivacy.TypingRetryBlockedError()
              : undefined
          return [
            LLMEvent.toolError({
              id: event.toolCallId,
              name: typing,
              message: error?.message ?? ComputerPrivacy.typingError,
              error,
            }),
          ]
        }
        return [
          LLMEvent.toolError({
            id: event.toolCallId,
            name,
            message: unparsed
              ? unparsedToolCallMessage(unparsed.tool, unparsed.reason || errorMessage(event.error))
              : errorMessage(event.error),
            error: event.error,
            providerMetadata: providerMetadata(event.providerMetadata),
          }),
        ]
      })

    case "error":
      if (
        InvalidResponseDataError.isInstance(event.error) &&
        event.error.message === "Response stream ended without a finish reason."
      ) {
        return Effect.fail(
          new MissingFinishReasonError(event.error, state.sawRunnableToolCall ? undefined : state.invalidToolCallIDs),
        )
      }
      return Effect.fail(event.error)

    case "abort":
    case "source":
    case "file":
    case "raw":
    case "tool-output-denied":
    case "tool-approval-request":
    // 260807 Red v7 新增分片：reasoning-file（模型产出的推理附件）/ tool-approval-response /
    // custom。Codex V2 的 custom 在 codex-compaction.ts 中先行消费，密文不进入通用事件。
    case "reasoning-file":
    case "tool-approval-response":
    case "custom":
      return Effect.succeed([])

    default: {
      const _exhaustive: never = event
      void _exhaustive
      return Effect.succeed([])
    }
  }
}

export * as LLMAISDK from "./ai-sdk"
