import { Provider } from "@/provider/provider"
import { declareTool } from "./tool-batch"
import { serviceUse } from "@/effect/service-use"
import * as Log from "@redcode-ai/core/util/log"
import { Clock, Context, Duration, Effect, Layer } from "effect"
import * as Arr from "effect/Array"
import * as Stream from "effect/Stream"
import * as Cause from "effect/Cause"
import * as Deferred from "effect/Deferred"
import {
  APICallError,
  InvalidToolInputError,
  experimental_streamTextLowMemory as streamText,
  wrapLanguageModel,
  type AssistantContent,
  type ModelMessage,
  type Tool,
} from "ai"
import { LLMEvent, Usage } from "@redcode-ai/llm"
import { LLMClient, RequestExecutor, WebSocketExecutor } from "@redcode-ai/llm/route"
import type { LLMClientService } from "@redcode-ai/llm/route"
import { GitLabWorkflowLanguageModel } from "gitlab-ai-provider"
import { ProviderTransform } from "@/provider/transform"
import { hasAstraAudio, voiceRoute } from "@/provider/astra-media"
import { Config } from "@/config/config"
import { ConfigRequestEvidence } from "@/config/request-evidence"
import { ConfigToolInputGuard } from "@/config/tool-input-guard"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "./message-v2"
import { Plugin } from "@/plugin"
import { Permission } from "@/permission"
import { PermissionID } from "@/permission/schema"
import { Bus } from "@/bus"
import { Wildcard } from "@/util/wildcard"
import { SessionID, MessageID } from "@/session/schema"
import { Auth } from "@/auth"
import { authRevision } from "@/auth/revision"
import * as SummaryImages from "./summary-images"
import { EffectBridge } from "@/effect/bridge"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LLMAISDK } from "./llm/ai-sdk"
import { LLMNativeRuntime } from "./llm/native-runtime"
import { LLMRequestPrep } from "./llm/request"
import { providerFor } from "./llm/tool-search"
import * as CodexCompaction from "./llm/codex-compaction"
import { RequestEvidence } from "./request-evidence"
import * as PromptSections from "./prompt-sections"
import { FlightRecording } from "./flight-recording"
import { ComputerPrivacy } from "./computer-privacy"

const log = Log.create({ service: "llm" })
export const OUTPUT_TOKEN_MAX = ProviderTransform.OUTPUT_TOKEN_MAX

// 261122 Red 第二批：本地准备（provider/config/auth 解析 + 请求组装）的慢阈值。
// 超过即 warn，供默认 WARN 级日志区分本地管线与上游等待。
const SLOW_SETUP_MS = 5_000

export type StreamInput = {
  readonly sections?: PromptSections.Sections
  user: MessageV2.User
  sessionID: string
  parentSessionID?: string
  // 261122 Red 第二批：本次流对应的助手消息 ID，进日志关联号（llm.setup / llm.ttft / llm.slow）。
  messageID?: string
  // 261126 Red Flight Recorder 的本地压缩标记（最近 native compaction committedAt）。
  // 只用于同桶前后比较，不进入 wire、不改变模型可见输入。
  lastCompactionAt?: number
  /** Summary requests can reuse the main agent; neither agent.name nor checkpoint replay identifies them. */
  compaction?: boolean
  codexTrigger?: CodexCompaction.Trigger
  codexReplay?: CodexCompaction.Replay
  voiceRoute?: string
  model: Provider.Model
  agent: Agent.Info
  permission?: Permission.Ruleset
  system: string[]
  messages: ModelMessage[]
  small?: boolean
  tools: Record<string, Tool>
  prefixRoute?: LLMRequestPrep.PrefixRoute
  onPrefixMismatch?: () => void
  onPreparedTools?: (prepared: LLMRequestPrep.PreparedTools) => void
  onImageReceipt?: RequestEvidence.Context["onImageReceipt"]
  summaryImageRoute?: string
  // The SDK can start execution before the processor consumes the corresponding tool-call.
  onToolExecutionStart?: (id: string) => void
  retries?: number
  // The processor is replaying this step; distinct from the SDK's configured retry limit.
  sessionRetry?: boolean
  toolChoice?: "auto" | "required" | "none"
  // 261129 Red 出站阶段回调：uploading = 请求即将发出（body 开始上传），awaiting =
  // 响应头已到（上传完成、服务端开始应答）。processor 用它把 session_status 的 phase
  // 推给界面，让一分钟的「等待响应」能分辨卡在上传还是卡在等模型。
  onRequestPhase?: (phase: "uploading" | "awaiting") => void
}

// One per stream, restarted by actual outbound attempts (including retries).
// Control events such as step-start do not prove that the provider sent data.
export class AttemptClock {
  private current?: { id: string; since: number; phase: "headers" | "first" | "stream" }
  constructor(private readonly notify?: StreamInput["onRequestPhase"]) {}

  hooks(flight?: RequestEvidence.ObserverHooks): RequestEvidence.ObserverHooks {
    return {
      ...flight,
      started: (id, at) => {
        this.current = { id, since: at, phase: "headers" }
        flight?.started?.(id, at)
        this.notify?.("uploading")
      },
      responded: (id, at, status) => {
        if (this.current?.id !== id || this.current.phase !== "headers") return
        this.current = { id, since: at, phase: "first" }
        flight?.responded?.(id, at, status)
        this.notify?.("awaiting")
      },
    }
  }

  content() {
    if (this.current) this.current.phase = "stream"
  }

  waiting() {
    if (!this.current || this.current.phase === "stream") return
    return this.current
  }
}

export type StreamRequest = StreamInput & {
  abort: AbortSignal
}

export interface Interface {
  readonly prefixRoute: (model: Provider.Model) => Effect.Effect<LLMRequestPrep.PrefixRoute>
  readonly stream: (input: StreamInput) => Stream.Stream<LLMEvent, unknown>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/LLM") {}

export const use = serviceUse(Service)

// 标题、承诺和记忆只消费最终正文。重放时丢弃当前步骤的草稿，保留前面的续写。
export function collectText<E, R>(stream: Stream.Stream<LLMEvent, E, R>) {
  return Stream.runFold(stream, () => ({ text: "", boundary: 0 }), (state, event) => {
    if (event.type === "text-delta") state.text += event.text
    if (event.type === "step-start" || event.type === "step-finish") state.boundary = state.text.length
    if (event.type === "step-reset") state.text = state.text.slice(0, state.boundary)
    return state
  }).pipe(Effect.map((state) => state.text))
}

// Scrub only known credential values in model content, never transport authentication.
function credentialRedactor(values: unknown[]) {
  const keys = [
    ...new Set(
      values.flatMap((value) => {
        if (typeof value !== "string") return []
        const key = value.trim()
        // Avoid replacing short, commonly occurring strings or the OAuth SDK placeholder.
        return key.length >= 8 && key !== Auth.OAUTH_DUMMY_KEY ? [key] : []
      }),
    ),
  ].sort((a, b) => b.length - a.length)
  if (keys.length === 0) return <T>(value: T) => value
  const pattern = new RegExp(keys.map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
  const text = (value: string) => value.replace(pattern, "[REDACTED]")
  function redact<T>(value: T): T {
    if (typeof value === "string") return text(value) as T
    if (Array.isArray(value)) {
      const items = value.map(redact)
      return items.some((item, index) => item !== value[index]) ? (items as T) : value
    }
    // Attachment payloads can be URLs or byte arrays. Leave non-JSON objects intact.
    if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value
    let changed = false
    const entries = Object.entries(value).map(([key, item]) => {
      const name = text(key)
      const next = redact(item)
      changed ||= name !== key || next !== item
      return [name, next]
    })
    return changed ? (Object.fromEntries(entries) as T) : value
  }
  return redact
}

export function modelContentRedactor(
  credentials: Record<string, Auth.Info>,
  cfg: Config.Info,
  providers: Record<string, Provider.Info>,
) {
  return credentialRedactor([
    ...Object.values(credentials).flatMap((credential) => {
      if (credential.type === "oauth") return [credential.access, credential.refresh]
      return [credential.type === "api" ? credential.key : credential.token]
    }),
    ...Object.values(cfg.provider ?? {}).map((entry) => entry.options?.apiKey),
    ...Object.values(providers).flatMap((entry) => [
      entry.key,
      entry.options.apiKey,
      ...entry.env.map((name) => process.env[name]),
    ]),
  ])
}

const live: Layer.Layer<
  Service,
  never,
  | Auth.Service
  | Config.Service
  | Provider.Service
  | Plugin.Service
  | Permission.Service
  | LLMClientService
  | RuntimeFlags.Service
> = Layer.effect(
  Service,
  Effect.gen(function* () {
    const auth = yield* Auth.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const plugin = yield* Plugin.Service
    const perm = yield* Permission.Service
    const llmClient = yield* LLMClient.Service
    const flags = yield* RuntimeFlags.Service

    // The budget and snapshot need capabilities, not credentials. Recheck at
    // dispatch: a login can change while a request is being assembled.
    const prefixRoute = Effect.fn("LLM.prefixRoute")(function* (model: Provider.Model) {
      if (model.providerID !== "openai" && model.providerID !== "anthropic") return {}
      const info = yield* auth.get(model.providerID).pipe(Effect.orDie)
      if (info?.type === "oauth") return { codex: flags.disableCodexCompaction ? undefined : CodexCompaction.scope(model, info) }
      return { search: providerFor(model, info, (yield* provider.getProvider(model.providerID)).options.baseURL) } as const
    })

    const run = Effect.fn("LLM.run")(function* (input: StreamRequest & { clock: AttemptClock }) {
      const base = log
        .clone()
        .tag("providerID", input.model.providerID)
        .tag("modelID", input.model.id)
        .tag("session.id", input.sessionID)
        .tag("small", (input.small ?? false).toString())
        .tag("agent", input.agent.name)
        .tag("mode", input.agent.mode)
      // 261122 Red 第二批：消息级关联号。缺省（标题/压缩等无消息上下文的调用）保持原样。
      const l = input.messageID ? base.tag("messageID", input.messageID) : base
      l.info("stream", {
        modelID: input.model.id,
        providerID: input.model.providerID,
      })

      const tResolveStart = performance.now()
      const login = authRevision("openai")
      const imageRoute = input.onImageReceipt && SummaryImages.route(input.model)

      const [language, cfg, item, credentials, providers] = yield* Effect.all(
        [
          provider.getLanguage(input.model),
          config.get(),
          provider.getProvider(input.model.providerID),
          auth.all(),
          provider.list(),
        ],
        { concurrency: "unbounded" },
      )
      const info = credentials[input.model.providerID]
      if (input.summaryImageRoute && (input.summaryImageRoute !== SummaryImages.route(input.model) ||
          (item.options.baseURL && item.options.baseURL !== input.model.api.url)))
        return yield* Effect.fail(new Error("Summary image recipient changed before dispatch."))
      if (input.voiceRoute && (login !== authRevision("openai") || voiceRoute(item.models[input.model.id]) !== input.voiceRoute))
        return yield* Effect.fail(new Error("Voice recipient changed before dispatch."))
      const scope = !flags.disableCodexCompaction && (input.codexTrigger || input.codexReplay)
        ? CodexCompaction.scope(input.model, info) : undefined
      const toolInputGuard = ConfigToolInputGuard.resolve(cfg.experimental?.toolInputGuard)

      const tResolveEnd = performance.now()
      // 260727 Red 每次请求记录 resolve/prep 耗时到日志，排查 LLM 延迟时区分本地管线与服务端耗时
      l.info("llm.setup", {
        phase: "resolve",
        providerID: input.model.providerID,
        modelID: input.model.id,
        ms: Math.round(tResolveEnd - tResolveStart),
      })

      const isWorkflow = language instanceof GitLabWorkflowLanguageModel
      const prepared = yield* LLMRequestPrep.prepare({
        ...input,
        provider: item,
        auth: info,
        plugin,
        flags,
        isWorkflow,
      })
      const redact = modelContentRedactor(credentials, cfg, providers)
      const messages = redact(prepared.messages)
      const replay = scope && input.codexReplay?.item.scope === scope
        ? CodexCompaction.inHistory(messages, input.codexReplay) : undefined
      if (input.codexReplay && !replay) input.onPrefixMismatch?.()
      const codex = input.codexTrigger || replay ? scope : undefined
      const options = prepared.params.options
      const instructions = redact(options.instructions)
      const providerOptions = instructions === options.instructions ? options : { ...options, instructions }

      const tPrepEnd = performance.now()
      l.info("llm.setup", {
        phase: "prep",
        providerID: input.model.providerID,
        modelID: input.model.id,
        ms: Math.round(tPrepEnd - tResolveEnd),
      })
      // 261122 Red 第二批：桌面默认 WARN 级，上面两条 info 不落盘。本地准备（resolve+prep）
      // 超过慢阈值时用 warn 记一条，默认配置也能区分"本地管线慢"与"上游没响应"。
      const setupMs = Math.round(tPrepEnd - tResolveStart)
      const assembly = {
        resolveMs: Math.round(tResolveEnd - tResolveStart),
        prepareMs: Math.round(tPrepEnd - tResolveEnd),
        beforePluginBytes: prepared.beforePluginBytes,
        afterPluginBytes: prepared.system.reduce((size, block) => size + Buffer.byteLength(block), 0),
        baselineBytes: Buffer.byteLength(prepared.baseline),
      }
      const sections = input.messageID && input.sections
        ? PromptSections.measure(input.sections, prepared.baseline, input.system, input.user.system, prepared.system)
        : undefined
      if (setupMs >= SLOW_SETUP_MS) {
        l.warn("llm.setup.slow", {
          providerID: input.model.providerID,
          modelID: input.model.id,
          ms: setupMs,
          resolveMs: Math.round(tResolveEnd - tResolveStart),
          prepMs: Math.round(tPrepEnd - tResolveEnd),
        })
      }

      // Wire up toolExecutor for DWS workflow models so that tool calls
      // from the workflow service are executed via redcode's tool system
      // and results sent back over the WebSocket.
      if (language instanceof GitLabWorkflowLanguageModel) {
        const workflowModel = language as GitLabWorkflowLanguageModel & {
          sessionID?: string
          sessionPreapprovedTools?: string[]
          approvalHandler?: (approvalTools: { name: string; args: string }[]) => Promise<{ approved: boolean }>
        }
        workflowModel.sessionID = input.sessionID
        workflowModel.systemPrompt = redact(prepared.system.join("\n"))
        workflowModel.toolExecutor = async (toolName, argsJson, _requestID) => {
          const t = prepared.tools[toolName]
          if (!t || !t.execute) {
            return { result: "", error: `Unknown tool: ${toolName}` }
          }
          try {
            const args = JSON.parse(argsJson)
            declareTool(t.execute, _requestID, args, input.abort)
            const result = await t.execute!(args, {
              toolCallId: _requestID,
              messages: input.messages,
              abortSignal: input.abort,
              // DWS builds its own history. Its additional context omits local tool results.
              context: { toolResultsOmitted: true },
            })
            const output = typeof result === "string" ? result : (result?.output ?? JSON.stringify(result))
            return {
              result: redact(output),
              metadata: typeof result === "object" ? redact(result?.metadata) : undefined,
              title: typeof result === "object" ? redact(result?.title) : undefined,
            }
          } catch (e: any) {
            return {
              result: "",
              error: ComputerPrivacy.isTyping(toolName)
                ? e instanceof ComputerPrivacy.TypingArgumentsError
                  ? ComputerPrivacy.typingArgumentsError
                  : ComputerPrivacy.typingError
                : redact(e.message ?? String(e)),
            }
          }
        }

        const ruleset = Permission.merge(input.agent.permission ?? [], input.permission ?? [])
        workflowModel.sessionPreapprovedTools = Object.keys(prepared.tools).filter((name) => {
          const match = ruleset.findLast((rule) => Wildcard.match(name, rule.permission))
          return !match || match.action !== "ask"
        })

        const bridge = yield* EffectBridge.make()
        const approvedToolsForSession = new Set<string>()
        workflowModel.approvalHandler = bridge.bind(async (approvalTools) => {
          const uniqueNames = [...new Set(approvalTools.map((t: { name: string }) => t.name))] as string[]
          // Auto-approve tools that were already approved in this session
          // (prevents infinite approval loops for server-side MCP tools)
          if (uniqueNames.every((name) => approvedToolsForSession.has(name))) {
            return { approved: true }
          }

          const id = PermissionID.ascending()
          let unsub: (() => void) | undefined
          try {
            unsub = Bus.subscribe(Permission.Event.Replied, (evt) => {
              if (evt.properties.requestID === id) void evt.properties.reply
            })
            const toolPatterns = approvalTools.map((t: { name: string; args: string }) => {
              if (ComputerPrivacy.isTyping(t.name)) return t.name
              try {
                const parsed = JSON.parse(t.args) as Record<string, unknown>
                const title = (parsed?.title ?? parsed?.name ?? "") as string
                return title ? `${t.name}: ${title}` : t.name
              } catch {
                return t.name
              }
            })
            const uniquePatterns = [...new Set(toolPatterns)] as string[]
            await bridge.promise(
              perm.ask({
                id,
                sessionID: SessionID.make(input.sessionID),
                permission: "workflow_tool_approval",
                patterns: uniquePatterns,
                metadata: {
                  tools: approvalTools.map((tool) =>
                    ComputerPrivacy.isTyping(tool.name) ? { name: tool.name, args: "{}" } : tool,
                  ),
                },
                always: uniquePatterns,
                ruleset: [],
              }),
            )
            for (const name of uniqueNames) approvedToolsForSession.add(name)
            workflowModel.sessionPreapprovedTools = [...(workflowModel.sessionPreapprovedTools ?? []), ...uniqueNames]
            return { approved: true }
          } catch {
            return { approved: false }
          } finally {
            unsub?.()
          }
        })
      }

      // Runtime seam: native is an opt-in adapter over @redcode-ai/llm. It
      // either returns a ready LLMEvent stream or a concrete fallback reason.
      const evidenceLimits = ConfigRequestEvidence.resolve(cfg.experimental?.requestEvidence)
      // 261126 Red Flight Recorder：只录明确绑定实际会话助手消息的调用。标题/无消息的调用
      // 不建立 recorder，也就不产生无法确定归属的行；ID 在这里一次性收窄成品牌类型。
      if (flags.experimentalNativeLlm && !codex) {
        const flight = input.messageID
          ? FlightRecording.create({
              assembly,
              sections,
              sessionRetry: input.sessionRetry,
              sessionID: SessionID.make(input.sessionID),
              messageID: MessageID.make(input.messageID),
              providerID: input.model.providerID,
              modelID: input.model.id,
              runtime: "native",
              anthropic: input.model.api.npm === "@ai-sdk/anthropic",
            })
          : undefined
        const requestEvidence = RequestEvidence.create(
          {
            sessionID: input.sessionID,
            modelKey: `${input.model.providerID}/${input.model.id}`,
            runtime: "native",
            model: input.model,
            lastCompactionAt: input.lastCompactionAt,
          },
          evidenceLimits,
          input.clock.hooks(flight),
        )
        const native = LLMNativeRuntime.stream({
          model: input.model,
          provider: item,
          auth: info,
          llmClient,
          messages,
          tools: prepared.tools,
          toolChoice: input.toolChoice,
          temperature: prepared.params.temperature,
          topP: prepared.params.topP,
          topK: prepared.params.topK,
          maxOutputTokens: prepared.params.maxOutputTokens,
          providerOptions,
          headers: prepared.headers,
          abort: input.abort,
          observeRequest: requestEvidence.capture,
          requestEvidence,
        })
        if (native.type === "supported") {
          yield* Effect.logInfo("llm runtime selected").pipe(
            Effect.annotateLogs({
              "llm.runtime": "native",
              "llm.provider": input.model.providerID,
              "llm.model": input.model.id,
            }),
          )
          return {
            type: "native" as const,
            stream: native.stream.pipe(Stream.tap((event) => Effect.sync(() => requestEvidence.event(event)))),
            evidence: requestEvidence,
            flight,
            toolInputGuard,
          }
        }
        yield* Effect.logInfo("llm runtime selected").pipe(
          Effect.annotateLogs({
            "llm.runtime": "ai-sdk",
            "llm.provider": input.model.providerID,
            "llm.model": input.model.id,
            "llm.native_unsupported_reason": native.reason,
          }),
        )
        l.info("native runtime unavailable; falling back to ai-sdk", { reason: native.reason })
      }

      yield* Effect.logInfo("llm runtime selected").pipe(
        Effect.annotateLogs({
          "llm.runtime": "ai-sdk",
          "llm.provider": input.model.providerID,
          "llm.model": input.model.id,
        }),
      )
      const flight = input.messageID
        ? FlightRecording.create({
            assembly,
            sections,
            sessionRetry: input.sessionRetry,
            sessionID: SessionID.make(input.sessionID),
            messageID: MessageID.make(input.messageID),
            providerID: input.model.providerID,
            modelID: input.model.id,
            runtime: "ai-sdk",
            anthropic: input.model.api.npm === "@ai-sdk/anthropic",
          })
        : undefined
      const requestEvidence = RequestEvidence.create(
        {
          sessionID: input.sessionID,
          modelKey: `${input.model.providerID}/${input.model.id}`,
          runtime: "ai-sdk",
          model: input.model,
          onImageReceipt: imageRoute ? value => input.onImageReceipt?.(value?.route === imageRoute ? value : undefined) : undefined,
          lastCompactionAt: input.lastCompactionAt,
        },
        evidenceLimits,
        input.clock.hooks(flight),
      )
      // Default runtime path: AI SDK owns provider execution and tool dispatch;
      // Read response headers from finish-step so the stream needs no replay buffer.
      // DeepSeek Chat Completions rejects required tools in thinking mode (on by default).
      // Keep StructuredOutput and the missing-result check in prompt.ts, and honor explicit opt-outs.
      // https://api-docs.deepseek.com/api/create-chat-completion/ (tool_choice)
      const toolChoice =
        input.toolChoice === "required" &&
        input.user.format?.type === "json_schema" &&
        input.model.providerID === "deepseek" &&
        input.model.api.npm === "@ai-sdk/openai-compatible" &&
        providerOptions.thinking?.type !== "disabled" &&
        URL.parse(item.options.baseURL || input.model.api.url)?.origin === "https://api.deepseek.com"
          ? "auto"
          : input.toolChoice
      // 260803 Red DeepSeek 截断续写：max_tokens 撞顶（finish_reason=length）时，
      // withContinuation 会把已生成内容作为 assistant 前缀自动发起续写请求。
      const adapter = LLMAISDK.adapterState()
      const streamOnce = (msgs: ModelMessage[], trigger = false) => {
        // Codex assembles a new array even on the initial request. Only a length continuation changes this tag.
        if (!codex && msgs !== messages) flight?.continuation()
        return streamText({
          include: { rawChunks: trigger },
          onToolExecutionStart({ toolCall }) {
            input.abort.throwIfAborted()
            input.onToolExecutionStart?.(toolCall.toolCallId)
            declareTool(prepared.tools[toolCall.toolName]?.execute, toolCall.toolCallId, toolCall.input, input.abort)
          },
          onError(event) {
            // 261025 Red APICallError.requestBodyValues 是完整请求体（system+历史+图片 base64，
            // 实测单条 16-44MB、断流重试反复落盘把单日日志吃到 146MB）。只留错误元数据；
            // message 截断防 provider 把整页错误响应塞进 message。
            const err = event.error
            if (APICallError.isInstance(err)) {
              l.error("stream error", {
                name: err.name,
                message: err.message.slice(0, 500),
                url: err.url,
                statusCode: err.statusCode,
                isRetryable: err.isRetryable,
              })
              return
            }
            l.error("stream error", {
              name: err instanceof Error ? err.name : typeof err,
              message: err instanceof Error ? err.message.slice(0, 500) : String(err).slice(0, 500),
            })
          },
          async repairToolCall(failed) {
            const lower = failed.toolCall.toolName.toLowerCase()
            if (lower !== failed.toolCall.toolName && prepared.tools[lower]) {
              l.info("repairing tool call", {
                tool: failed.toolCall.toolName,
                repaired: lower,
              })
              return {
                ...failed.toolCall,
                toolName: lower,
              }
            }
            // 261020 Red 参数解析失败：登记原因后改投哨兵工具名（不执行），由适配层翻译成
            // 「原工具名 + 参数原因 + 该怎么重发」，见 LLMAISDK.unparsedToolCallMessage。
            LLMAISDK.noteUnparsedToolCall(
              adapter,
              failed.toolCall.toolCallId,
              failed.toolCall.toolName,
              failed.error.message,
              InvalidToolInputError.isInstance(failed.error),
            )
            return {
              ...failed.toolCall,
              input: JSON.stringify({ tool: failed.toolCall.toolName }),
              toolName: LLMAISDK.INVALID_TOOL_CALL,
            }
          },
          temperature: prepared.params.temperature,
          topP: prepared.params.topP,
          topK: prepared.params.topK,
          providerOptions: ProviderTransform.providerOptions(
            input.model,
            {
              ...providerOptions,
              ...(hasAstraAudio(input.model, msgs) ? { passThroughUnsupportedFiles: true } : {}),
              ...(codex ? { store: false, compactionTrigger: trigger } : {}),
            },
          ),
          activeTools: Object.keys(prepared.tools).filter((x) => x !== LLMAISDK.INVALID_TOOL_CALL),
          tools: prepared.tools,
          toolChoice: trigger ? undefined : toolChoice,
          maxOutputTokens: prepared.params.maxOutputTokens,
          abortSignal: input.abort,
          headers: codex ? { ...prepared.headers, "x-redcode-compaction-login": String(login) } : prepared.headers,
          maxRetries: input.retries ?? 0,
          // Keep system messages in place to preserve the request cache prefix.
          allowSystemInMessages: true,
          messages: codex || msgs === messages ? msgs : redact(msgs),
          model: wrapLanguageModel({
            model: language,
            middleware: [
              {
                specificationVersion: "v3" as const,
                async transformParams(args) {
                  if (args.type === "stream") {
                    if (input.summaryImageRoute && input.summaryImageRoute !== SummaryImages.route(input.model))
                      throw new Error("Summary image recipient changed before dispatch.")
                    // @ts-expect-error
                    args.params.prompt = ProviderTransform.message(
                      args.params.prompt,
                      input.model,
                      prepared.messageTransformOptions,
                    )
                  }
                  return args.params
                },
              },
              RequestEvidence.middleware(requestEvidence),
            ],
          }),
          telemetry: {
            isEnabled: cfg.experimental?.openTelemetry,
            functionId: "session.llm",
            ...(prepared.tools.computer_observe ? { recordInputs: false, recordOutputs: false } : {}),
          },
        })
      }
      return {
        type: "ai-sdk" as const,
        adapter,
        result: codex ? CodexCompaction.run({
          build: streamOnce, messages, scope: codex, signal: input.abort,
          trigger: input.codexTrigger, replay,
          fallback: () => {
            input.onPrefixMismatch?.()
            l.warn("Codex compaction rejected, retrying with portable history")
          },
        }) : withContinuation(streamOnce, messages, input.model),
        evidence: requestEvidence,
        flight,
        toolInputGuard,
      }
    })

    // 261126 Red Flight Recorder 只在该流终止时结算一次（成功/失败/取消），不逐 chunk 写库。
    const conclude = <S, E>(stream: Stream.Stream<S, E>, flight: FlightRecording.Recorder | undefined) =>
      flight ? Stream.onExit(stream, (exit) => Effect.sync(() => flight.settle(exit))) : stream

    const stream: Interface["stream"] = (input) =>
      Stream.scoped(
        Stream.unwrap(
          Effect.gen(function* () {
            const ctrl = yield* Effect.acquireRelease(
              Effect.sync(() => new AbortController()),
              (ctrl) => Effect.sync(() => ctrl.abort()),
            )

            const clock = new AttemptClock(input.onRequestPhase)
            const result = yield* run({ ...input, abort: ctrl.signal, clock })

            const guardLimits = { toolInput: result.toolInputGuard, clock, compaction: input.compaction }
            if (result.type === "native")
              return conclude(guardFirstEvent(result.stream, ctrl, undefined, guardLimits), result.flight)

            // Adapter seam: both runtimes expose the same LLMEvent stream. Native
            // already returns one; AI SDK streams are converted here.
            const state = result.adapter
            return conclude(
              guardFirstEvent(
                Stream.fromAsyncIterable(result.result.stream, (e) =>
                  e instanceof Error ? e : new Error(String(e)),
                ).pipe(
                  Stream.mapEffect((event) => LLMAISDK.toLLMEvents(state, event)),
                  // Each SDK chunk already yields an ordered array. Avoid a child stream per token.
                  Stream.filter(Arr.isReadonlyArrayNonEmpty),
                  Stream.flattenArray,
                  // 260803 Red consumption protection: when the stream dies mid-flight the
                  // provider usage chunk never arrives, so the session would bill zero cost
                  // for a large aborted response. Emit an estimated step-finish before the
                  // original failure propagates (processor taps it and books usage, then
                  // halt runs as usual). Interruption passes through untouched so the
                  // processor's onInterrupt -> abort path is preserved.
                  Stream.catchCause((cause) =>
                    Cause.hasInterruptsOnly(cause)
                      ? Stream.failCause(cause)
                      : Stream.fromIterable(estimatedFinishEvents(state)).pipe(Stream.concat(Stream.failCause(cause))),
                  ),
                  Stream.tap((event) => Effect.sync(() => result.evidence.event(event))),
                ),
                ctrl,
                undefined,
                guardLimits,
              ),
              result.flight,
            )
          }),
        ),
      )

    return Service.of({ stream, prefixRoute })
  }),
)

export const layer = live.pipe(Layer.provide(Permission.defaultLayer))

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(Auth.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(
      LLMClient.layer.pipe(Layer.provide(Layer.mergeAll(RequestExecutor.defaultLayer, WebSocketExecutor.layer))),
    ),
    Layer.provide(RuntimeFlags.defaultLayer),
  ),
)

// 260816 Red 首事件超时兜底：LLM 出站请求此前没有任何超时——fetch 挂起就无限
// 等待，网络瞬断时用户只能干等（实测 184 秒无任何输出）。加 75s 首事件看门狗：
// "首事件" = 流开始产生任何 LLM 事件（≈ TTFT），正常响应十几二十秒，完全无感；
// 超时则先 abort 底层请求再报错，让会话层立刻看到结果，而不是无限挂起。
//
// 260903 cc 扩成**空闲看门狗**：原来那版是一次性的，`Stream.tap` 对流里**任何**元素
// 都会兑现 firstEvent，而协议层的第一个事件几乎立刻就到——看门狗一被满足，此后整条流
// 再无任何保护，中途静默就是无限挂起。
//
// 取证（260903，两个不同模型、同一签名）：`opencode-go/hy4-preview` 真题第 2 轮，末条
// assistant 消息**一个分片都没有**、`time.firstChunk` 空，却挂了 575 秒——首事件看门狗
// 本该在 75 秒时开火，说明它早被某个不产生分片的协议事件satisfied 掉了。同一模型第 3 轮
// 与 `muse-spark-1.3` 合成题第 2 轮则是另一种：分片有 step-start/reasoning/text/tool，
// 事件流到一半断掉，此前完全没有防线。两个模型都中 ⇒ 是传输层缺口，不是某家模型的毛病。
//
// 挂起率与任务重量强相关：7 步的任务 8 次挂 1 次，13–24 步的任务 4 次挂 3 次 ——
// 长会话正是日常形态，所以这条值得单独修。
// 261202 Red 75→90：劣质代理下大请求（长上下文带图）首字节常在 75–90 秒之间，
// 原门限把本可以成功的请求判死；90 秒仍远小于 reasoningStall 默认 300 秒。
export const FIRST_EVENT_TIMEOUT_MS = 90_000
export const FIRST_EVENT_TIMEOUT = Duration.millis(FIRST_EVENT_TIMEOUT_MS)
// Codex V2 can withhold all content until the validated checkpoint. Only extend the
// post-header wait for summaries, not uploads or ordinary turns replaying a checkpoint.
export const COMPACTION_RESULT_TIMEOUT_MS = 300_000

// 首事件之后，两个事件之间允许的最大静默。推理模型在思考段可能长时间不吐字，
// 所以给得比首事件更宽；它要挡的是"永远不再来"，不是"来得慢"。
// 261021 Red 纯思考静默（已见 reasoning、尚无 text/tool 产出）不归这一档管——
// 那段静默由 processor 外层的 reasoningStall.idleMs 兜底收尾，见 guardFirstEvent 内注释。
export const IDLE_EVENT_TIMEOUT = Duration.seconds(120)

// 看门狗自己的轮询粒度。5s 足够精确（相对上面两个阈值），且空转成本可忽略。
const WATCHDOG_TICK = Duration.seconds(5)

export class FirstEventTimeoutError extends Error {
  readonly _tag = "FirstEventTimeoutError"
  constructor(readonly phase: "headers" | "first" = "first", readonly ms = FIRST_EVENT_TIMEOUT_MS) {
    super(`LLM 请求 ${ms / 1000} 秒内未收到${phase === "headers" ? "响应头" : "首个有效响应"}，已中断`)
    this.name = "FirstEventTimeoutError"
  }
}

export class StreamIdleTimeoutError extends Error {
  readonly _tag = "StreamIdleTimeoutError"
  constructor(readonly idleMs: number) {
    super(`LLM 流在中途静默 ${Math.round(idleMs / 1000)} 秒无新事件（网关停摆），已中断`)
    this.name = "StreamIdleTimeoutError"
  }
}

export class ToolInputGuardError extends Error {
  readonly _tag = "ToolInputGuardError"
  constructor(
    readonly reason: "idle" | "budget",
    readonly id: string,
    readonly tool: string,
    readonly pendingCalls: number,
    readonly limit: number,
    readonly elapsedMs: number,
  ) {
    super(
      reason === "idle"
        ? `工具 ${tool} (${id}) 参数流 ${Math.round(elapsedMs / 1000)} 秒无进展，已中断`
        : `未完成的工具输入数 ${pendingCalls} 超过上限 ${limit}，已中断`,
    )
    this.name = "ToolInputGuardError"
  }
}

// 260916 Red 导出 + 阈值注入：测试直接跑真实现（毫秒级用例），不再在测试里复刻第二份
// shadow 实现——260916 的并行工具误杀恰恰因为"复刻版没跟上实现"（复刻版从来没有
// local 逻辑）而在测试里隐形。复刻即漂移源，改掉。
// 决策记录：docs/notes/implemented/bug-fix/2026-09-16-watchdog-pending-tools.md
export function guardFirstEvent<S, E>(
  stream: Stream.Stream<S, E>,
  ctrl: AbortController,
  limits: { first: Duration.Duration; idle: Duration.Duration; tick: Duration.Duration } = {
    first: FIRST_EVENT_TIMEOUT,
    idle: IDLE_EVENT_TIMEOUT,
    tick: WATCHDOG_TICK,
  },
  options: { clock?: AttemptClock; compaction?: boolean; toolInput?: { idleMs: number; maxPendingCalls: number } } = {},
): Stream.Stream<S, E | FirstEventTimeoutError | StreamIdleTimeoutError | ToolInputGuardError> {
  return Stream.unwrap(
    Effect.gen(function* () {
      // Use the same clock for progress timestamps and the watchdog's Effect.sleep.
      const clock = yield* Clock.Clock
      const start = clock.currentTimeMillisUnsafe()
      const state = {
        last: start,
        seen: false,
        pending: new Set<string>(),
        start,
        // 261021 Red 与 processor 的 stepProduced 同口径：产出 = 正文或工具。纯思考阶段
        //（reasoningSeen && !produced）的静默由外层 reasoningStall 兜底裁决。
        reasoningSeen: false,
        produced: false,
        inputs: new Map<
          string,
          {
            id: string
            tool: string
            start: number
            lastDelta: number
            lastProgress: number
            lastReport: number
            chars: number
            chunks: number
            ended: boolean
          }
        >(),
      }
      const timeoutSignal = yield* Deferred.make<
        never,
        FirstEventTimeoutError | StreamIdleTimeoutError | ToolInputGuardError
      >()
      // 260924 Red 参数 delta 不落库；只记长度与耗时，断流时留下证据但不泄露工具参数。
      yield* Effect.addFinalizer(() =>
        Effect.forEach(
          state.inputs.values(),
          (input) =>
            Effect.logWarning(
              "llm.tool-input unfinished",
              JSON.stringify({
                id: input.id,
                tool: input.tool,
                chars: input.chars,
                chunks: input.chunks,
                elapsedMs: clock.currentTimeMillisUnsafe() - input.start,
                sinceLastDeltaMs: clock.currentTimeMillisUnsafe() - input.lastDelta,
                inputEnded: input.ended,
              }),
            ),
          { discard: true },
        ),
      )
      // 看门狗 fiber：每 tick 比一次"距上一个事件多久"。超过当前档位的阈值就先 abort
      // 底层请求，再向 timeoutSignal 失败，merge 收到后让整体流失败。
      //
      // 不用 Effect.race 拼失败分支：v4 的 race 失败语义是"两边都失败才失败"，
      // 单边失败会继续等另一边，流就挂住了（260816 实测踩坑，勿改回去）。
      // 也不用 Stream.timeout —— 它掐的是整条流的总时长，长回答会被误杀。
      //
      // forkScoped：流的 scope 关闭时这个 fiber 一并被中断，正常结束不留空转。
      yield* Effect.forkScoped(
        Effect.gen(function* () {
          while (true) {
            yield* Effect.sleep(limits.tick)
            const now = clock.currentTimeMillisUnsafe()
            if (options.toolInput) {
              for (const input of state.inputs.values()) {
                if (now - input.lastProgress < options.toolInput.idleMs) continue
                const error = new ToolInputGuardError(
                  "idle",
                  input.id,
                  input.tool,
                  state.inputs.size,
                  options.toolInput.idleMs,
                  now - input.lastProgress,
                )
                ctrl.abort()
                yield* Effect.logWarning(
                  "llm.tool-input guard fired",
                  JSON.stringify({
                    reason: error.reason,
                    id: error.id,
                    tool: error.tool,
                    pendingCalls: error.pendingCalls,
                    limit: error.limit,
                    elapsedMs: error.elapsedMs,
                  }),
                )
                yield* Deferred.fail(timeoutSignal, error)
                return
              }
            }
            // 260924 Red 流持续吐参数时不会触发 idle 看门狗；按既有 idle 周期留下非正文进度。
            for (const input of state.inputs.values()) {
              if (now - input.lastReport < Duration.toMillis(limits.idle)) continue
              input.lastReport = now
              yield* Effect.logInfo(
                "llm.tool-input progress",
                JSON.stringify({
                  id: input.id,
                  tool: input.tool,
                  chars: input.chars,
                  chunks: input.chunks,
                  elapsedMs: now - input.start,
                  sinceLastDeltaMs: now - input.lastDelta,
                  inputEnded: input.ended,
                }),
              )
            }
            // 260904 cc **本地在干活时不计时。** AI SDK 的工具执行跑在流内部：
            //   `tool-call` 之后到 `tool-result` 之前，流上一个事件都不会来。那段时间
            //   长短完全由本地决定——工具自己可以跑 10 分钟（bash 上限 600s、repo_clone
            //   300s），等用户点权限更没有上限。把它当成「网关停摆」是错的。
            //   实测代价：260904 一次外部目录授权，权限 02:26:20 弹出、用户还没点完，
            //   看门狗 120s 到点把整轮掐了（日志「静默 124 秒」），中断连带触发
            //   permission 的 replied 兜底，表现成「弹窗点了没反应、然后会话停摆」。
            //   看门狗要守的是「网关不再发」，不是「我们自己在忙」。
            // 260916 Red 判据从"单个布尔"改成"在途工具集合"。布尔方案在并行工具下必错：
            //   一个 step 里可以同时发出多个 tool-call，各自的 tool-result 陆续返回——快工具
            //   先生就把本地态清掉，慢工具（或"等用户点权限"）还在跑时看门狗恢复计时，
            //   120 秒后误杀整轮。实测 260915 两次 StreamIdleTimeoutError：同一条消息里
            //   read / 快 bash 已 completed，慢的 `redcode doctor --json`（timeout 180000）
            //   被 abort（state.error="Tool execution aborted"）。只有全部工具都回来了
            //   （集合空）才重新开始计时。
            if (state.pending.size > 0) continue
            // 261021 Red 纯思考静默不在这一层开火。推理模型思考中长时间不吐分片是常态
            // （max 推理档实测静默远超 120s），120s idle 在此先开火会走重试链把整条请求
            // 重发、思考全丢——processor 外层的 reasoningStall.idleMs（timeoutOrElse →
            // promoteReasoning 收尾）永远轮不到，261020 的静默兜底成了死配置。让位后该
            // 场景由外层唯一裁决；本层保留 first 档与非思考 idle 档。
            const wait = options.clock?.waiting()
            const reasoningOnly = !wait && state.reasoningSeen && !state.produced
            if (reasoningOnly && !options.compaction) continue
            const streaming = !wait && state.seen
            const idle = now - (wait?.since ?? state.last)
            const limit = options.compaction && (wait?.phase === "first" || reasoningOnly)
              ? COMPACTION_RESULT_TIMEOUT_MS
              : Duration.toMillis(streaming ? limits.idle : limits.first)
            if (idle < limit) continue
            ctrl.abort()
            // 260916 Red 诊断埋点：把"这个看门狗实例自己活了多久"与"最后事件距今多久"分开记。
            // 真实事故（explore 子代理 ses_ffe5f57481d3cffe，05:36:58 创建）：idle 精确落回该
            // 会话第一条 llm.stream 的启动时刻（125 秒），可那个会话 33 条 message 全程健康、
            // 每条都有 completed——单看 idle 无法区分"看门狗活过了自己的流"和"provider 真的
            // 静默"。streamAgeMs 远大于它守护的那条流的时长时，答案就明确了。
            yield* Effect.logWarning(
              "llm.stream idle watchdog fired",
              JSON.stringify({
                idleMs: idle,
                streamAgeMs: now - state.start,
                seen: state.seen,
                phase: wait?.phase ?? (streaming ? "stream" : "first"),
                pendingTools: state.pending.size,
              }),
            )
            yield* Deferred.fail(
              timeoutSignal,
              streaming ? new StreamIdleTimeoutError(idle) : new FirstEventTimeoutError(wait?.phase === "headers" ? "headers" : "first", limit),
            )
            return
          }
        }),
      )
      return Stream.merge(
        stream.pipe(
          Stream.tap((event) =>
            Effect.gen(function* () {
              const now = clock.currentTimeMillisUnsafe()
              state.last = now
              state.seen = true
              // 260916 Red 在途工具集合：tool-call 进、tool-result/tool-error 出，按 toolCallId
              //   记账（LLMEvent 的 id 即 toolCallId，同一次调用的几条事件共用）。
              //   为什么入口是 tool-call 而不是 tool-input-*：tool-call 才代表"参数齐了、本地
              //   开始干活"；参数流（tool-input-delta）期间流上一直有事件在刷新 last，不需要
              //   豁免。反过来若把参数流也算作在途，参数中途断掉时集合永不清空 = 永久免疫，
              //   那比误杀更糟（看门狗彻底失效）。
              //   为什么删掉原来"text-/reasoning-/step- 顺带清本地态"那条：那些事件只证明网关
              //   在说话，不能证明本地工具已经跑完——并行工具场景下正是它把慢工具的豁免放跑了。
              const e = event as { type?: string; id?: string; name?: string; text?: string }
              const type = e?.type ?? ""
              if (type === "step-reset") {
                state.inputs.clear()
                state.reasoningSeen = false
                state.produced = false
              }
              if (type === "tool-call" || type === "tool-input-start" || type === "tool-input-delta" ||
                  type === "reasoning-start" || type === "reasoning-delta" || type === "text-delta" ||
                  type === "provider-error" || type === "finish") options.clock?.content()
              // 261021 Red 纯思考阶段标记：reasoning 见过、产出（正文/工具）未见过。
              if (type === "reasoning-start" || type === "reasoning-delta" || type === "reasoning-end")
                state.reasoningSeen = true
              if (
                type === "text-delta" ||
                type === "text-end" ||
                type === "tool-input-start" ||
                type === "tool-call" ||
                type === "tool-result" ||
                type === "tool-error"
              )
                state.produced = true
              if (type === "tool-input-start" && e.id) {
                if (!state.inputs.has(e.id)) {
                  state.inputs.set(e.id, {
                    id: e.id,
                    tool: e.name ?? "unknown",
                    start: now,
                    lastDelta: now,
                    lastProgress: now,
                    lastReport: now,
                    chars: 0,
                    chunks: 0,
                    ended: false,
                  })
                  if (options.toolInput && state.inputs.size > options.toolInput.maxPendingCalls) {
                    const error = new ToolInputGuardError(
                      "budget",
                      e.id,
                      e.name ?? "unknown",
                      state.inputs.size,
                      options.toolInput.maxPendingCalls,
                      0,
                    )
                    ctrl.abort()
                    yield* Effect.logWarning(
                      "llm.tool-input guard fired",
                      JSON.stringify({
                        reason: error.reason,
                        id: error.id,
                        tool: error.tool,
                        pendingCalls: error.pendingCalls,
                        limit: error.limit,
                        elapsedMs: error.elapsedMs,
                      }),
                    )
                    return yield* Effect.fail(error)
                  }
                }
              }
              if (type === "tool-input-delta" && e.id) {
                const input = state.inputs.get(e.id)
                if (input) {
                  const deltaLength = e.text?.length ?? 0
                  input.chars += deltaLength
                  input.chunks++
                  if (deltaLength > 0) {
                    input.lastDelta = now
                    input.lastProgress = now
                  }
                }
              }
              if (type === "tool-input-end" && e.id) {
                const input = state.inputs.get(e.id)
                if (input) input.ended = true
              }
              if (type === "tool-call" && e.id) {
                const input = state.inputs.get(e.id)
                if (input) {
                  yield* Effect.logInfo(
                    "llm.tool-input complete",
                    JSON.stringify({
                      id: input.id,
                      tool: input.tool,
                      chars: input.chars,
                      chunks: input.chunks,
                      elapsedMs: now - input.start,
                    }),
                  )
                  state.inputs.delete(e.id)
                }
                state.pending.add(e.id)
              }
              if ((type === "tool-result" || type === "tool-error") && e.id) state.pending.delete(e.id)
            }),
          ),
        ),
        Stream.fromEffect(Deferred.await(timeoutSignal)),
        // either：任一边 halt（完成/失败）即整体终止——主流结束不挂等信号流，
        // 信号流失败立即让整体失败。
        { haltStrategy: "either" },
      )
    }),
  )
}

// 260803 Red consumption protection: estimate usage from streamed bytes when the
// stream fails before the provider usage chunk arrives. Reasonix-style estimate:
// ~4 bytes per token (see packages/llm/src/schema/events.ts visibleOutputTokens).
// Only emitted when output was actually produced — header-time failures estimate 0.
// 261113 Red 估算口径的唯一实现：llm 的流断估算与 processor 的自动中止估算共用这一处，
// 避免两份「4 字节/token」公式漂移。只估 output/reasoning，input 与缓存不猜（没有实报就是没有）。
export const estimatedCompletionUsage = (input: { textBytes: number; reasoningBytes: number }) => {
  const textTokens = Math.ceil(Math.max(0, input.textBytes) / 4)
  const reasoningTokens = Math.ceil(Math.max(0, input.reasoningBytes) / 4)
  const completion = textTokens + reasoningTokens
  if (completion === 0) return undefined
  return {
    outputTokens: completion,
    reasoningTokens: input.reasoningBytes > 0 ? reasoningTokens : undefined,
    totalTokens: completion,
  }
}

export const estimatedFinishEvents = (state: ReturnType<typeof LLMAISDK.adapterState>): ReadonlyArray<LLMEvent> => {
  // 261014 Red 当前 step 已收到实报 step-finish 时，流再断只传播失败、不补估算——
  // 否则真实 usage 之外多记一个幽灵 step 的估算输出（双重记账）。
  // 决策：docs/notes/implemented/bug-fix/2026-10-14-incomplete-response-accounting.md
  if (state.sawStepFinish) return []
  const estimated = estimatedCompletionUsage(state)
  if (!estimated) return []
  return [
    LLMEvent.stepFinish({
      index: state.step,
      reason: "unknown",
      usage: new Usage(estimated),
    }),
  ]
}

// 260803 Red DeepSeek 截断续写。DeepSeek 长思考链 + 长正文容易撞 max_tokens 上限
// （finish_reason=length），输出被硬切。这里把已生成的 text/reasoning 作为 assistant
// 消息回传，自动发起下一轮请求续写，直到完整输出或达到续写次数上限。
// 只对 DeepSeek 家族生效；工具调用轮不续写（截断的工具调用交给 XML 打捞防线）。
const MAX_CONTINUATIONS = 2

export function isDeepSeekModel(model: Provider.Model): boolean {
  const id = model.api?.id?.toLowerCase() ?? model.id?.toLowerCase() ?? ""
  return id.includes("deepseek")
}

export function withContinuation(
  build: (msgs: ModelMessage[]) => LLMAISDK.Result,
  messages: ModelMessage[],
  model: Provider.Model,
): LLMAISDK.Result {
  if (!isDeepSeekModel(model)) return build(messages)

  const first = build(messages)
  const stream = (async function* () {
    let msgs = messages
    for (let round = 0; round <= MAX_CONTINUATIONS; round++) {
      const result = round === 0 ? first : build(msgs)
      const texts: string[] = []
      const reasoning: string[] = []
      let sawToolCall = false
      let finishedWithLength = false
      for await (const event of result.stream) {
        switch (event.type) {
          case "reset-step":
            texts.length = 0
            reasoning.length = 0
            sawToolCall = false
            break
          case "text-delta":
            texts.push(event.text)
            break
          case "reasoning-delta":
            reasoning.push(event.text)
            break
          case "tool-input-start":
          case "tool-call":
            sawToolCall = true
            break
          case "finish":
            finishedWithLength = event.finishReason === "length"
            break
        }
        yield event
      }
      if (!finishedWithLength || sawToolCall || round === MAX_CONTINUATIONS) return
      if (!texts.length && !reasoning.length) return
      const text = texts.join("")
      const thought = reasoning.join("")
      log.info("llm.continuation", {
        model: model.id,
        round: round + 1,
        textLen: text.length,
        reasoningLen: thought.length,
      })
      const content: AssistantContent = []
      if (reasoning.length) content.push({ type: "reasoning", text: thought })
      if (texts.length) content.push({ type: "text", text })
      msgs = [...msgs, { role: "assistant", content }]
    }
  })()
  return { stream }
}

export const hasToolCalls = LLMRequestPrep.hasToolCalls

export * as LLM from "./llm"
