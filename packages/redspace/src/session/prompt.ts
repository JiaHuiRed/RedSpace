import { computerGuidance, computerNames } from "@/computer-use/tools"
import { realpath } from "node:fs/promises"
import { CODEX_VIDEO_REFERENCE_MIME, MEDIA_REFERENCE_MIME, isMediaReferenceMime, mediaReferenceKind } from "@redcode-ai/core/util/media-reference"
import { codexVideoTransport } from "@/plugin/codex"
import { supportsMediaClips, voiceRoute } from "@/provider/astra-media"
import { PDF_PAGE_LIMIT, pdfCount } from "@/util/pdf"
import { Question } from "@/question"
import { VideoSelections } from "./codex-video"
import {
  DOCUMENT_REFERENCE_MIME,
  DOCUMENT_REFERENCE_NAME_BYTES,
  DOCUMENT_REFERENCE_PATH_BYTES,
  documentReferenceKind,
} from "@redcode-ai/core/util/document-reference"
import { projectRoot } from "@/project/root"
import { profileDirectory } from "@redcode-ai/core/profile"
import { isUserTurn } from "@redcode-ai/core/util/message-turn"
import path from "path"
import os from "os"
import { createHash } from "node:crypto"
import { isDeepStrictEqual } from "node:util"
import { SessionID, MessageID, PartID } from "./schema"
import { MessageV2 } from "./message-v2"
import { ImageTokens } from "./image-tokens"
import * as SummaryImages from "./summary-images"
import { overlayToolDefs, PromptCaches, recordRequest, settlePromptCaches, touchSession } from "./prompt-caches"
import { PromptPin } from "./prompt-pin"
import { ContextSnapshot } from "./context-snapshot"
import { PrefixProbe } from "./prefix-probe"
import * as Log from "@redcode-ai/core/util/log"
import { Global } from "@redcode-ai/core/global"
import { InstallationVersion } from "@redcode-ai/core/installation/version"
import { SessionRevert } from "./revert"
import * as Session from "./session"
import { Agent } from "../agent/agent"
import { Provider } from "@/provider/provider"
import { ARCHIVE_MIMES } from "@/provider/transform"
import { ModelID, ProviderID } from "../provider/schema"
import { type Tool as AITool, tool, jsonSchema, type ModelMessage } from "ai"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv"
import { SessionCompaction } from "./compaction"
import { Bus } from "../bus"
import { SystemPrompt } from "./system"
import { Instruction } from "./instruction"
import { MemoryRecall } from "./memory-recall"
import type { Label as SectionLabel } from "./prompt-sections"
import { openingNotice } from "./partner-handoff"
import { WorkspacePartner } from "./workspace-partner"
import { get as getCanary, check as checkCanary } from "./canary"
import { Plugin } from "../plugin"
import MAX_STEPS from "../session/prompt/max-steps.md" with { type: "text" }
import WORK_RULES from "./prompt/work-rules.md" with { type: "text" }
import CONVERSATION from "./prompt/conversation.md" with { type: "text" }
import COMPANION_AGENTS from "./prompt/companion-agents.md" with { type: "text" }
import { ToolRegistry } from "@/tool/registry"
import { CurrentShellReceipts, ShellReceipts } from "@/shell/receipts"
import { MCP } from "../mcp"
import { LSP } from "@/lsp/lsp"
import { ulid } from "ulid"
import { ChildProcessSpawner } from "effect/process"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Command } from "../command"
import { pathToFileURL, fileURLToPath } from "url"
import { Config } from "@/config/config"
import { ConfigMarkdown } from "@/config/markdown"
import { SessionSummary } from "./summary"
import { SessionVerification } from "./verification"
import { VerificationRepair } from "./verification-repair"
import { Turn } from "./turn"
import { TurnHistory } from "./turn-history"
import { NamedError } from "@redcode-ai/core/util/error"
import { SessionProcessor } from "./processor"
import { beginBabyTurn, type BabyObserver } from "./token-baby"
import * as PrefixShape from "./prefix-shape"
import { Tool } from "@/tool/tool"
import { Permission } from "@/permission"
import { Wildcard } from "@redcode-ai/core/util/wildcard"
import { SessionStatus } from "./status"
import { LLM } from "./llm"
import { LLMRequestPrep } from "./llm/request"
import * as CodexCompaction from "./llm/codex-compaction"
import { nativeTools } from "./llm/tool-search"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Truncate } from "@/tool/truncate"
import { Image } from "@/image/image"
import { decodeDataUrl } from "@/util/data-url"
import { Cause, Effect, Exit, Latch, Layer, Option, Scope, Context, Schema, Struct, Types } from "effect"
import * as EffectLogger from "@redcode-ai/core/effect/logger"
import { InstanceState } from "@/effect/instance-state"
import { InstanceRef, IsolationBoundaryRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { Worktree } from "@/worktree"
import { canStartSubagent, TaskTool, type TaskPromptOps } from "@/tool/task"
import { SessionRunState } from "./run-state"
import { RunOwner } from "./run-owner"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { SessionEvent } from "@redcode-ai/core/session-event"
import { ModelV2 } from "@redcode-ai/core/model"
import { ProviderV2 } from "@redcode-ai/core/provider"
import { Reference } from "@/reference/reference"
import * as DateTime from "effect/DateTime"
import { eq } from "@/storage/db"
import { Storage } from "@/storage/storage"
import * as Database from "@/storage/db"
import { SessionTable } from "./session.sql"
import { referenceTextPart } from "./prompt/reference"
import { makeShared } from "./prompt/shared"
import { sessionSoul } from "./soul"
import * as Soul from "@/soul"
import { Companion } from "@/companion/companion"
import { recordDreamActivity } from "@/companion/dream-state"
import { Commitment } from "@/companion/commitment"
import { companionContinuity, companionWorkspace, MAX_PERSONAL_CONTEXT_BYTES } from "./companion-continuity"
import { companionAgent, isCompanionChat } from "./companion"
import { companionSelection, isCompanionAgent } from "@redcode-ai/core/util/companion-agent"
import { makeShell } from "./prompt/shell"
import { Shell } from "@/shell/shell"
import { ShellPrompt } from "@/tool/shell/prompt"
import { modelTiers, tierLabel } from "@/tool/task-models"
import { SessionReminders } from "./reminders"
import { projectNotice } from "./webqa-preview"
import { placeNotices } from "./request-notices"
import { ToolDiscovery } from "./tool-discovery"
import * as Recovery from "./recovery"
import { SessionTools } from "./tools"
import { ToolBatch } from "./tool-batch"
import * as TaskOrigin from "./task-origin"
import { Goal } from "./goal"
import { LoopRecoveryTracker, RECOVERY_PROMPTS } from "./text-loop-detection"
import * as XmlToolCall from "./xml-tool-call"
import { NativeCompaction } from "@/config/native-compaction"
import { isCompactionContinuation, latestRequestIndex, withoutMessageReferences } from "./native-context"
import * as NativeRuntime from "./native-context-runtime"
import * as ContextCompaction from "./context-compaction"
import * as NativePreflight from "./native-preflight"
import { Token } from "@/util/token"
import { budget as compactionBudget } from "./overflow"
import { OutputLoss } from "./output-loss"

// @ts-ignore
globalThis.AI_SDK_LOG_WARNINGS = false

// 260728 Red 一轮对话里最多为「工具调用写成了 XML 文本」纠正几次（见 session/xml-tool-call.ts）。
// 实测这是 step-3.7-flash 的偶发抽风，一次纠正基本就回到原生通道；给 2 次是容错，
// 再多就是陪模型烧 token 打转了。
const MAX_SALVAGE_RECOVERIES = 2

const MAX_EMPTY_RETRIES = 2

// 只在空回复时回看当前分支。同一请求重启后仍能还原次数，正文或工具调用会截断计数。
function emptyResponseStreak(messages: MessageV2.WithParts[], index: number, userID: MessageID) {
  let count = 0
  for (let i = index; i >= 0 && count <= MAX_EMPTY_RETRIES; i--) {
    const { info, parts } = messages[i]
    if (info.role === "user" && MessageV2.isPendingDelivery(info.delivery)) continue
    if (info.role !== "assistant" || info.parentID !== userID) break
    if (info.summary || info.error || info.structured !== undefined || info.finish === "tool-calls") break
    if (parts.some((part) => part.type === "tool" || (part.type === "text" && part.text.trim()))) break
    // 进程可能在新请求已落库、供应商尚未返回时退出。该占位消息不消耗重试。
    if (info.finish) count++
  }
  return count
}

// 260819 cc「prune 够了就跳过 summarize」的额外门槛：释放量至少要占当前上下文这个比例。
// 为什么需要它：skip 分支必然伴随 settlePromptCaches，msgPin/modelMsgs 一丢，DCP 攒下的
// 全部改写（prune 标记、nudge 锚点、priority tag）同时生效，整条前缀从最早被改写处起重写
// ——代价是把当前上下文全量从缓存价打回全价。原来只判「prune 后是否还超限」，于是释放 3%
// 也照付 100% 重建，而且降幅太小下一轮又撞线 → 再 prune 再 settle，反复全额重建。
// 实测 08-16~08-19：39 次短间隔同模型跳水吃掉 4528k 本该命中的 token，约占区间总成本 10%。
// 取 0.15 的依据是数量级而非精算：重建一次相当于付掉 100% 上下文，释放 15% 才有几轮回本的
// 余地。它是可调旋钮——调大更保守（更多走真压缩），调小更接近旧行为。
const PRUNE_SKIP_MIN_RATIO = 0.15

// 260811 cc audit Y2：agent 未配置 steps 时的单轮步数硬顶。300 步按每步 10-30s 算
// 已是 1.5-2.5 小时的连续自主运行，正常任务远达不到；达到即视为失控打转，强制落地。
const DEFAULT_MAX_STEPS = 300

// 260811 cc audit R4: 缓存本体与"分代结算"抽到 prompt-caches.ts（compact 边界结算
// 需要在会话循环多点调用，独立模块避免循环依赖）。语义不变：钉死已发送消息保前缀缓存。
const _caches = PromptCaches
const decodeMessageInfo = Schema.decodeUnknownExit(MessageV2.Info)
const decodeMessagePart = Schema.decodeUnknownExit(MessageV2.Part)
// 261123 Red GUI 侧车跑在 Node 下，Bun.hash/Bun.deepEquals 在主提示路径直接 ReferenceError（发消息即失败）。
const hashText = (value: string) => createHash("sha256").update(value).digest("hex")

function goalNotice(text: string, finish: boolean) {
  return `[System notice] ACTIVE GOAL (pinned by the user${finish ? ", call goal_done when finished" : ""})
<goal>${text}</goal>
Saved state supersedes earlier goal notices. The user's latest instructions take priority, including pauses and cancellation. Continue only as authorized. Report a blocker only when it requires user input, access, or an external change. Finish independent work and resume when unblocked.`
}

const STRUCTURED_OUTPUT_DESCRIPTION = `Use this tool to return your final response in the requested structured format.

IMPORTANT:
- You MUST call this tool exactly once at the end of your response
- The input must be valid JSON matching the required schema
- Complete all necessary research and tool calls BEFORE calling this tool
- This tool provides your final answer - no further actions are taken after calling it`

const STRUCTURED_OUTPUT_SYSTEM_PROMPT = `IMPORTANT: The user has requested structured output. You MUST use the StructuredOutput tool to provide your final response. Do NOT respond with plain text - you MUST call the StructuredOutput tool with your answer formatted according to the schema.`

// 260717 Red external compaction plugins (e.g. DCP) run their compress tool mid-turn,
// but the reduction only shows up on the *next* outbound request - the turn that just
// called it still reports its pre-compression token usage. Skip one auto-compaction
// check after one of these completes so native compaction doesn't double-fire on that
// stale count; if the plugin's compression wasn't enough, the next real check catches it.
const EXTERNAL_COMPRESS_TOOLS = new Set(["compress-range", "compress-message"])
const DCP_TOOLS = ["compress", ...EXTERNAL_COMPRESS_TOOLS, "dcp_read", "dcp_search"]
const log = Log.create({ service: "session.prompt" })
// 261120 Red 伙伴 AGENTS 的用户覆盖文件：存在且非空时替代内置那份（仍是唯一一份）。
const COMPANION_AGENTS_MAX_BYTES = 16 * 1024
const elog = EffectLogger.create({ service: "session.prompt" })

type SummarizeInput = {
  sessionID: SessionID
  model: MessageV2.User["model"]
  auto: boolean
  background?: boolean
}

export interface Interface {
  readonly cancel: (sessionID: SessionID) => Effect.Effect<void>
  readonly prompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts, Image.Error>
  // 261031 Red 打断发送：取消当前 Runner 后立即以本消息开新轮（单请求服务端串行）。
  readonly interruptPrompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts, Image.Error>
  readonly loop: (input: LoopInput, onCancelled?: Effect.Effect<void>, recovery?: Recovery.Run) => Effect.Effect<MessageV2.WithParts>
  readonly summarize: (input: SummarizeInput) => Effect.Effect<void, Session.NotFound>
  readonly shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts, Session.BusyError>
  readonly command: (input: CommandInput) => Effect.Effect<MessageV2.WithParts, Image.Error>
  readonly resolvePromptParts: (template: string) => Effect.Effect<PromptInput["parts"]>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/SessionPrompt") {}

// Keep the pinned declarations byte-stable. Only differences relevant to the next call
// belong at the request tail, including after restoring a pin from disk.
function toolSettingsNotice(
  cfg: Config.Info,
  tools: Record<string, AITool>,
  pinned: (name: string) => string | undefined,
) {
  const changes: string[] = []
  const task = tools.task?.description
  const prior = pinned("task")
  if (typeof task === "string" && prior && task !== prior) {
    for (const role of ["explore", "execute"] as const) {
      const entry = (text: string) => text.split(`\n- ${role}:`)[1]?.split("\n- ")[0]
      const current = entry(task)
      const old = entry(prior)
      if (!current || current === old) continue
      const pair = modelTiers(cfg.subagent_models, role)
      if (pair && current.includes(tierLabel(pair))) changes.push(`${role} ${tierLabel(pair)}`)
      else if (!pair && old?.includes("model_tier:")) changes.push(`${role}: omit model_tier.`)
    }
  }
  const bash = tools.bash?.description
  const previous = pinned("bash")
  if (typeof bash === "string" && previous && bash !== previous) {
    const { name } = Shell.agentDefault(cfg)
    if (!previous.includes(`(Shell: ${name})`)) changes.push(`Default shell: ${name}. ${ShellPrompt.execution(name)}`)
  }
  return changes.length ? "[System notice] Updated tool settings for new calls. " + changes.join(" ") : undefined
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const status = yield* SessionStatus.Service
    const sessions = yield* Session.Service
    const storage = yield* Storage.Service
    const companions = yield* Companion.Service
    const agents = yield* Agent.Service
    const provider = yield* Provider.Service
    const processor = yield* SessionProcessor.Service
    const compaction = yield* SessionCompaction.Service
    const plugin = yield* Plugin.Service
    const commands = yield* Command.Service
    const config = yield* Config.Service
    const permission = yield* Permission.Service
    const question = yield* Question.Service
    const videos = yield* InstanceState.make(() => Effect.sync(() => new VideoSelections()))
    const verification = yield* SessionVerification.Service
    const fsys = yield* AppFileSystem.Service
    const mcp = yield* MCP.Service
    const lsp = yield* LSP.Service
    const registry = yield* ToolRegistry.Service
    const truncate = yield* Truncate.Service
    const goal = yield* Goal.Service
    const image = yield* Image.Service
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const scope = yield* Scope.Scope
    const instruction = yield* Instruction.Service
    const availableSouls = yield* Effect.serviceOption(Soul.Service)
    const souls = Option.isSome(availableSouls)
      ? availableSouls.value
      : yield* Effect.gen(function* () {
          return yield* Soul.Service
        }).pipe(Effect.provide(Soul.defaultLayer))
    const state = yield* SessionRunState.Service
    const revert = yield* SessionRevert.Service
    const summary = yield* SessionSummary.Service
    const sys = yield* SystemPrompt.Service
    const llm = yield* LLM.Service
    const references = yield* Reference.Service
    const events = yield* EventV2Bridge.Service

    const readBoundedAttachment = Effect.fnUntraced(function* (filepath: string, maxBytes: number) {
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const file = yield* fsys.open(filepath, { flag: "r" })
          const buffer = new Uint8Array(maxBytes)
          let offset = 0
          while (offset < maxBytes) {
            const chunk = yield* file.readAlloc(Math.min(maxBytes - offset, 64 * 1024))
            if (Option.isNone(chunk) || chunk.value.byteLength === 0) break
            buffer.set(chunk.value, offset)
            offset += chunk.value.byteLength
          }
          return buffer.subarray(0, offset)
        }),
      ).pipe(
        // 261018 Red resolvePart 的契约不暴露 typed error；读取失败在这里转 defect，
        // 与上面 fsys.readFile 分支的 catch(Effect.die) 同口径。
        Effect.catch(Effect.die),
      )
    })

    /**
     * 260904 cc MCP 服务器自报用途说明拼成的提示词块。
     *
     * MCP 协议 initialize 响应里有 `instructions` 字段，服务器用它说明「这套工具整体是干什么的、
     * 什么时候该用」。本仓此前完全不读（mcp 模块零引用），模型只能从逐条工具描述里拼凑整体意图——
     * 而那些描述还会被 tool.definition 钩子截断。实测 jcodemunch 提供 931 字符，一直丢在地上。
     *
     * 没有任何服务器提供时返回 undefined，一个字节都不加进前缀。
     */
    const mcpGuideText = Effect.fn("SessionPrompt.mcpGuide")(function* () {
      const list = yield* mcp.instructions().pipe(Effect.catch(() => Effect.succeed([])))
      return MCP.fmtGuides(list)
    })
    const flags = yield* RuntimeFlags.Service
    const ops = Effect.fn("SessionPrompt.ops")(function* () {
      return {
        cancel: (sessionID: SessionID) => cancel(sessionID),
        resolvePromptParts: (template: string) => resolvePromptParts(template),
        prompt: (input: PromptInput) => prompt(input).pipe(Effect.catch(Effect.die)),
        loop: (input: LoopInput) => loop(input),
        runIsolated: <A, E>(input: { name: string; startCommand?: string }, run: Effect.Effect<A, E>) =>
          runIsolated(input, run),
      } satisfies TaskPromptOps
    })

    const runIsolated = <A, E>(input: { name: string; startCommand?: string }, run: Effect.Effect<A, E>) =>
      Effect.gen(function* () {
        const service = yield* Effect.serviceOption(Worktree.Service)
        if (Option.isNone(service)) {
          return yield* Effect.die(new Error("Worktree isolation is not available in this context"))
        }
        const wt = service.value
        const info = yield* wt.makeWorktreeInfo({ name: input.name }).pipe(Effect.catch(Effect.die))
        const ctx = yield* wt.createAndWait(info, input.startCommand).pipe(Effect.catch(Effect.die))
        // 260701 Red 隔离 worktree 用完必须释放 InstanceStore 缓存，否则该 worktree 的 LSP 等子进程
        // 会在 InstanceStore（capacity: Infinity）里永久累积——GUI sidecar 长驻进程尤其明显
        const store = yield* Effect.serviceOption(InstanceStore.Service)
        const disposeCtx = Option.isSome(store) ? store.value.dispose(ctx) : Effect.void
        const result = yield* run.pipe(
          Effect.provideService(InstanceRef, ctx),
          // 260913 Red 隔离边界：子代理只能写这个 worktree，shell 里的 git 也钉在这里。
          Effect.provideService(IsolationBoundaryRef, ctx.directory),
          Effect.ensuring(disposeCtx),
          Effect.onExit((exit) => {
            if (Exit.isSuccess(exit)) return Effect.void
            // 失败或取消前可能已经落盘。释放实例后沿用自动回收的保护条件。
            return Effect.uninterruptible(
              wt
                .removeIfSafe({ directory: info.directory })
                .pipe(
                  Effect.catchCause((cause) =>
                    Effect.sync(() =>
                      log.error("failed isolated task worktree cleanup failed", { directory: info.directory, cause }),
                    ),
                  ),
                ),
            )
          }),
        )
        yield* wt.scheduleRemove({ directory: info.directory })
        return { worktree: info, result }
      })

    const cancel = Effect.fn("SessionPrompt.cancel")(function* (sessionID: SessionID) {
      yield* elog.info("cancel", { sessionID })
      yield* state.cancel(sessionID)
      yield* plugin.trigger("session.stop", { sessionID }, {}).pipe(Effect.catch(() => Effect.void))
    })

    // 260820 cc 「agent 不存在」这段在本文件出现四次（handleSubtask / createUserMessage /
    // runLoop / command），六行逐字相同、只有 agent 名与 sessionID 的取法不同。四份拷贝的
    // 代价不在行数，在于改一句提示语要记得改四遍——比如「hint 里要不要列 hidden agent」
    // 这种细节，各自演化是迟早的事。
    //
    // 只把「造错误 + 发总线」抽出来，`throw` 留在调用点：调用点都在 `if (!agent) { … }` 里，
    // 后面紧接着用那个 agent，把 throw 也搬进来会让 TS 失去收窄。用法是
    // `throw yield* agentNotFound({ … })`。
    const agentNotFound = Effect.fn("SessionPrompt.agentNotFound")(function* (input: {
      sessionID: SessionID
      companion?: boolean
      // 260820 cc 收 `string | undefined` 是为了与原样等价，不是疏忽：createUserMessage 与
      // command 那两处传的是可选的 input.agent，模板插值出来就是字面量 "undefined"
      // （`Agent not found: "undefined"`）。这次只做去重，不顺手改文案——改了就不是等价变换。
      name: string | undefined
    }) {
      const available = (yield* agents.list())
        .filter((a) => !a.hidden && (!input.companion || (a.mode !== "subagent" && isCompanionAgent(a.name))))
        .map((a) => a.name)
      const hint = available.length ? ` Available agents: ${available.join(", ")}` : ""
      const reason = input.companion ? "Agent unavailable in companion chat" : "Agent not found"
      const error = new NamedError.Unknown({ message: `${reason}: "${input.name}".${hint}` })
      yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
      return error
    })

    // 为没有独立错误事件的提前收尾补充可见说明。
    const appendNotice = Effect.fn("SessionPrompt.appendNotice")(function* (input: {
      sessionID: SessionID
      messageID: MessageID
      text: string
      metadata?: Record<string, unknown>
    }) {
      const now = Date.now()
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: input.messageID,
        sessionID: input.sessionID,
        type: "text",
        text: input.text,
        time: { start: now, end: now },
        ...(input.metadata ? { metadata: input.metadata } : {}),
      })
    })

    // 261203 Red Companion dream clock: only a real, visible user turn wakes her. Synthetic
    // injections (noReply tasks, compaction notes) cannot be mistaken for company, and retries of
    // the same message are absorbed by the source table's (companion, message) key. A ledger
    // failure must never fail the send itself, so it is reported as a defect-free no-op.
    const noteCompanionActivity = Effect.fnUntraced(function* (
      session: Session.Info,
      message: MessageV2.WithParts,
    ) {
      const companionID = session.companionID
      if (!companionID) return
      const visible = message.parts.some(
        (part) => part.type === "text" && !part.synthetic && part.text.trim().length > 0,
      )
      if (!visible) return
      yield* Effect.try(() =>
        recordDreamActivity({
          companionID,
          sessionID: session.id,
          messageID: message.info.id,
          createdAt: message.info.time.created,
        }),
      ).pipe(Effect.catch(() => Effect.void))
    })

    const reportVerification = Effect.fnUntraced(function* (input: {
      session: Session.Info
      root: string
      changes: SessionVerification.Changes
      only?: SessionVerification.Check
    }) {
      const sessionID = input.session.id
      const agent = yield* agents.get(input.changes.agent)
      const inherited = Permission.merge(agent?.permission ?? [], input.session.permission ?? [])
      // A later request cannot lift a previous request's temporary shell restriction.
      const ruleset = input.changes.bashDisabled ? Permission.applySwitches(inherited, { bash: false }) : inherited
      const report = yield* verification.report({
        sessionID,
        worktree: input.root,
        ruleset,
        changed: [...input.changes.files],
        hash: input.changes.hash,
        only: input.only,
      })
      // 261109 Wonyoung 报告默认不作为可见正文（verification.notice），但日志必须
      // 无条件留一份：事后要能重建「这轮到底验了什么、为什么没跑」。
      log.info("verification", {
        session: sessionID,
        status: report.status,
        changed_files: report.changed_files,
        checks: report.checks.map((check) => `${check.name}:${check.status}`),
        not_run_reason: report.not_run_reason,
      })
      return report
    })

    const showVerification = Effect.fnUntraced(function* (
      sessionID: SessionID,
      messageID: MessageID,
      report: SessionVerification.Report,
    ) {
      const notice = yield* verification.notice(report)
      if (notice) {
        yield* appendNotice({
          sessionID,
          messageID,
          text: notice,
          metadata: { verification: report },
        })
      }
    })

    const resolvePromptParts = Effect.fn("SessionPrompt.resolvePromptParts")(function* (template: string) {
      const ctx = yield* InstanceState.context
      const parts: Types.DeepMutable<PromptInput["parts"]> = [{ type: "text", text: template }]
      const files = ConfigMarkdown.files(template)
      const seen = new Set<string>()
      const mentionSource = (match: RegExpMatchArray) => {
        const start = match.index ?? 0
        return { value: match[0], start, end: start + match[0].length }
      }
      yield* Effect.forEach(
        files,
        Effect.fnUntraced(function* (match) {
          const name = match[1]
          if (!name) return
          if (seen.has(name)) return
          seen.add(name)

          const slash = name.indexOf("/")
          const alias = slash === -1 ? name : name.slice(0, slash)
          const reference = yield* references.get(alias)
          if (reference) {
            const source = mentionSource(match)
            if (reference.kind === "invalid") {
              parts.push(
                referenceTextPart({ reference, source, target: slash === -1 ? undefined : name.slice(slash + 1) }),
              )
              return
            }

            yield* references.ensure(reference.path)
            if (slash === -1) {
              parts.push(referenceTextPart({ reference, source }))
              return
            }

            const target = name.slice(slash + 1)
            const targetPath = path.resolve(reference.path, target)
            if (!AppFileSystem.contains(reference.path, targetPath)) {
              parts.push(
                referenceTextPart({
                  reference,
                  source,
                  target,
                  targetPath,
                  problem: `Path escapes configured reference @${alias}: ${target}`,
                }),
              )
              return
            }

            const info = yield* fsys.stat(targetPath).pipe(Effect.option)
            if (Option.isNone(info)) {
              parts.push(
                referenceTextPart({
                  reference,
                  source,
                  target,
                  targetPath,
                  problem: `Path does not exist inside configured reference @${alias}: ${target}`,
                }),
              )
              return
            }

            parts.push({
              type: "file",
              url: pathToFileURL(targetPath).href,
              filename: name,
              mime: info.value.type === "Directory" ? "application/x-directory" : "text/plain",
            })
            return
          }

          const filepath = name.startsWith("~/")
            ? path.join(os.homedir(), name.slice(2))
            : path.resolve(ctx.worktree, name)

          const info = yield* fsys.stat(filepath).pipe(Effect.option)
          if (Option.isNone(info)) {
            const found = yield* agents.get(name)
            if (found) {
              parts.push({ type: "agent", name: found.name })
              return
            }
            parts.push({
              type: "text",
              synthetic: true,
              text: "Path does not exist; the reference was not attached.",
            })
            return
          }
          const stat = info.value
          parts.push({
            type: "file",
            url: pathToFileURL(filepath).href,
            filename: name,
            mime: stat.type === "Directory" ? "application/x-directory" : "text/plain",
          })
        }),
        { concurrency: "unbounded", discard: true },
      )
      return parts
    })

    const title = Effect.fn("SessionPrompt.ensureTitle")(function* (input: {
      session: Session.Info
      history: MessageV2.WithParts[]
      providerID: ProviderID
      modelID: ModelID
    }) {
      if (input.session.parentID) return
      if (!Session.isDefaultTitle(input.session.title)) return

      const real = (m: MessageV2.WithParts) =>
        m.info.role === "user" && !m.parts.every((p) => "synthetic" in p && p.synthetic)
      const idx = input.history.findIndex(real)
      if (idx === -1) return
      if (input.history.filter(real).length !== 1) return

      const context = input.history.slice(0, idx + 1)
      const firstUser = context[idx]
      if (!firstUser || firstUser.info.role !== "user") return
      const firstInfo = firstUser.info

      const subtasks = firstUser.parts.filter((p): p is MessageV2.SubtaskPart => p.type === "subtask")
      const onlySubtasks = subtasks.length > 0 && firstUser.parts.every((p) => p.type === "subtask")

      const ag = yield* agents.get("title")
      if (!ag) return
      // 260801 Red 标题直接用当前会话主模型生成（哥哥拍板，额度管够，不再走 small_model 本地小模型）
      const mainModel = yield* provider.getModel(input.providerID, input.modelID)
      const generate = (model: Provider.Model) =>
        Effect.gen(function* () {
          const msgs = onlySubtasks
            ? [{ role: "user" as const, content: subtasks.map((p) => p.prompt).join("\n") }]
            : yield* MessageV2.toModelMessagesEffect(context, model)
          return yield* llm
            .stream({
              agent: ag,
              user: firstInfo,
              system: [],
              tools: {},
              model,
              sessionID: input.session.id,
              retries: 2,
              messages: [{ role: "user", content: "Generate a title for this conversation:\n" }, ...msgs],
            })
            .pipe(LLM.collectText)
        })
      const text = yield* generate(mainModel)
      const cleaned = text
        .replace(/<think>[\s\S]*?<\/think>\s*/g, "")
        .split("\n")
        .map((line) => line.trim())
        .find((line) => line.length > 0)
      if (!cleaned) {
        yield* elog.warn("title response empty", {
          sessionID: input.session.id,
          providerID: input.providerID,
          modelID: input.modelID,
          textLength: text.length,
          hasThinkBlock: text.includes("<think>"),
        })
        return
      }
      const title = cleaned.length > 100 ? cleaned.slice(0, 97) + "..." : cleaned
      yield* sessions.setTitle({ sessionID: input.session.id, title })
    })

    // 261119 Red 隐藏提取 pass：一轮真正结束后，从最近一次交换里找「用户没明说、但值得之后
    // 问一句」的跟进。默认关（REDCODE_EXPERIMENTAL_COMPANION_COMMITMENTS=1），只在绑定主 Chat
    // 运行；到期提示由主回合领取，创建后至少静默 MIN_DELAY_MS。
    const extractCommitments = Effect.fn("SessionPrompt.extractCommitments")(function* (input: {
      session: Session.Info
      user: MessageV2.User
      userText: string
      assistantText: string
      providerID: ProviderID
      modelID: ModelID
    }) {
      if (input.session.mode !== "chat" || !input.session.companionID || input.session.parentID) return
      if (!Commitment.enabled()) return
      const companionID = input.session.companionID
      const userText = input.userText.trim().slice(0, 2000)
      if (!userText) return
      const assistantText = input.assistantText.trim().slice(0, 4000)
      const ag = yield* agents.get("commitment")
      if (!ag) return
      const model = yield* provider.getModel(input.providerID, input.modelID)
      const now = Date.now()
      const existing = Commitment.pending({ companionID, nowMs: now })
      const raw = yield* llm
        .stream({
          agent: ag,
          user: input.user,
          system: [],
          tools: {},
          model,
          sessionID: input.session.id,
          retries: 1,
          messages: [
            {
              role: "user",
              content: [
                `Current time: ${new Date(now).toISOString()}`,
                `Existing pending commitments: ${JSON.stringify(existing)}`,
                `User message: ${userText}`,
                `Assistant reply: ${assistantText}`,
              ].join("\n"),
            },
          ],
        })
        .pipe(LLM.collectText)
      Commitment.record({
        companionID,
        sessionID: input.session.id,
        candidates: Commitment.validate({ candidates: Commitment.parse(raw), nowMs: now }),
        nowMs: now,
      })
    })

    const handleSubtask = Effect.fn("SessionPrompt.handleSubtask")(function* (input: {
      task: MessageV2.SubtaskPart
      model: Provider.Model
      lastUser: MessageV2.User
      sessionID: SessionID
      session: Session.Info
      msgs: MessageV2.WithParts[]
    }) {
      const { task, model, lastUser, sessionID, session, msgs } = input
      const ctx = yield* InstanceState.context
      const promptOps = yield* ops()
      const { task: taskTool } = yield* registry.named()
      const taskModel = task.model ? yield* getModel(task.model.providerID, task.model.modelID, sessionID) : model
      // 261114 Red 接线口（同主循环）：parentID 由 appendMessage 解析
      const assistantMessage: MessageV2.Assistant = yield* sessions.appendMessage({
        id: MessageID.ascending(),
        role: "assistant",
        parentID: lastUser.id,
        sessionID,
        mode: task.agent,
        agent: task.agent,
        variant: lastUser.model.variant,
        path: { cwd: ctx.directory, root: ctx.worktree },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
        modelID: taskModel.id,
        providerID: taskModel.providerID,
        time: { created: Date.now() },
      })
      let part: MessageV2.ToolPart = yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: assistantMessage.id,
        sessionID: assistantMessage.sessionID,
        type: "tool",
        callID: ulid(),
        tool: TaskTool.id,
        state: {
          status: "running",
          input: {
            prompt: task.prompt,
            description: task.description,
            subagent_type: task.agent,
            command: task.command,
          },
          time: { start: Date.now() },
        },
      })
      let taskArgs = {
        prompt: task.prompt,
        description: task.description,
        subagent_type: task.agent,
        command: task.command,
      }
      // 260811 cc audit Y5：返回值此前被丢弃，插件对 args 的整体改写无效（同 tools.ts）
      taskArgs = (yield* plugin.trigger(
        "tool.execute.before",
        { tool: TaskTool.id, sessionID, callID: part.id },
        { args: taskArgs },
      )).args

      const taskAgent = yield* agents.get(task.agent)
      if (!taskAgent) {
        throw yield* agentNotFound({ sessionID, name: task.agent })
      }

      let error: Error | undefined
      const taskAbort = new AbortController()
      const result = yield* taskTool
        .execute(taskArgs, {
          agent: lastUser.agent,
          messageID: assistantMessage.id,
          sessionID,
          abort: taskAbort.signal,
          callID: part.callID,
          extra: { bypassAgentCheck: true, promptOps },
          messages: msgs,
          metadata: (val: { title?: string; metadata?: Record<string, any> }) =>
            Effect.gen(function* () {
              part = yield* sessions.updatePart({
                ...part,
                type: "tool",
                state: { ...part.state, ...val },
              } satisfies MessageV2.ToolPart)
            }),
          ask: (req: any) =>
            permission
              .ask({
                ...req,
                sessionID,
                ruleset: Permission.merge(taskAgent.permission, session.permission ?? []),
              })
              .pipe(Effect.orDie),
        })
        .pipe(
          Effect.catchCause((cause) => {
            const defect = Cause.squash(cause)
            error = defect instanceof Error ? defect : new Error(String(defect))
            log.error("subtask execution failed", { error, agent: task.agent, description: task.description })
            return Effect.void
          }),
          Effect.onInterrupt(() =>
            Effect.gen(function* () {
              taskAbort.abort()
              assistantMessage.finish = "tool-calls"
              assistantMessage.time.completed = Date.now()
              yield* sessions.updateMessage(assistantMessage)
              if (part.state.status === "running") {
                yield* sessions.updatePart({
                  ...part,
                  state: {
                    status: "error",
                    error: "Cancelled",
                    time: { start: part.state.time.start, end: Date.now() },
                    metadata: part.state.metadata,
                    input: part.state.input,
                  },
                } satisfies MessageV2.ToolPart)
              }
            }),
          ),
        )

      const attachments = result?.attachments?.map((attachment) => ({
        ...attachment,
        id: PartID.ascending(),
        sessionID,
        messageID: assistantMessage.id,
      }))

      yield* plugin.trigger(
        "tool.execute.after",
        { tool: TaskTool.id, sessionID, callID: part.id, args: taskArgs },
        result,
      )

      assistantMessage.finish = "tool-calls"
      assistantMessage.time.completed = Date.now()
      yield* sessions.updateMessage(assistantMessage)

      if (result && part.state.status === "running") {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "completed",
            input: part.state.input,
            title: result.title,
            metadata: result.metadata,
            output: result.output,
            attachments,
            time: { ...part.state.time, end: Date.now() },
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!result) {
        yield* sessions.updatePart({
          ...part,
          state: {
            status: "error",
            error: error ? `Tool execution failed: ${error.message}` : "Tool execution failed",
            time: {
              start: part.state.status === "running" ? part.state.time.start : Date.now(),
              end: Date.now(),
            },
            metadata: part.state.status === "pending" ? undefined : part.state.metadata,
            input: part.state.input,
          },
        } satisfies MessageV2.ToolPart)
      }

      if (!task.command) return

      const summaryUserMsg: MessageV2.User = {
        id: MessageID.ascending(),
        sessionID,
        role: "user",
        time: { created: Date.now() },
        agent: lastUser.agent,
        model: lastUser.model,
      }
      yield* sessions.appendMessage(summaryUserMsg)
      yield* sessions.updatePart({
        id: PartID.ascending(),
        messageID: summaryUserMsg.id,
        sessionID,
        type: "text",
        text: "Summarize the task tool output above and continue with your task.",
        synthetic: true,
      } satisfies MessageV2.TextPart)
    })

    // 260630 Red P1-b: getModel + currentModel moved to prompt/shared.ts
    const { getModel, currentModel } = makeShared({ provider, bus, sessions })

    // A saved selection may fall back to RedMind. An explicit request or a queued
    // turn must never silently gain write access because Plan was retired.
    const turnAgent = Effect.fnUntraced(function* (session: Session.Info, requested?: string) {
      const companion = isCompanionChat(session)
      const name = companion ? requested || companionSelection(session.agent) : requested
      const agent = name ? yield* agents.get(name) : yield* agents.defaultInfo()
      if (!agent || (companion && (!isCompanionAgent(agent.name) || agent.hidden || agent.mode === "subagent")))
        throw yield* agentNotFound({ sessionID: session.id, name, companion })
      return agent
    })

    const { shellImpl } = makeShell({
      truncate,
      sessions,
      revert,
      turnAgent,
      config,
      plugin,
      spawner,
      currentModel,
    })

    const createUserMessage = Effect.fn("SessionPrompt.createUserMessage")(function* (input: PromptInput, ag: Agent.Info) {
      const current = Database.use((db) =>
        db
          .select({ agent: SessionTable.agent, model: SessionTable.model })
          .from(SessionTable)
          .where(eq(SessionTable.id, input.sessionID))
          .get(),
      )
      const model = input.model ?? ag.model ?? (yield* currentModel(input.sessionID))
      const same = ag.model && model.providerID === ag.model.providerID && model.modelID === ag.model.modelID
      const full =
        !input.variant && ag.variant && same
          ? yield* provider
              .getModel(model.providerID, model.modelID)
              .pipe(Effect.catchIf(Provider.ModelNotFoundError.isInstance, () => Effect.succeed(undefined)))
          : undefined
      // 261012 Red 合成消息（后台任务通知等 noReply 注入）不传 model/variant，原逻辑只认
      // input.variant 与 ag.variant，用户在会话里手动选的 variant（存 session 表 model 列）
      // 被静默丢弃 → 下轮请求 reasoning effort 从 high 回落 medium，GPT 前缀缓存随参数
      // 变化整体作废（实测 146k 输入全 miss，request-evidence parameters sha high→medium 吻合）。
      // 补第三优先级：显式传参 > agent 配置 > 会话当前选择；仅当模型与会话当前一致时才继承，
      // 避免把 variant 挂到别的模型上。
      const sessionVariant =
        current?.model &&
        current.model.providerID === model.providerID &&
        current.model.id === model.modelID &&
        current.model.variant &&
        current.model.variant !== "default"
          ? current.model.variant
          : undefined
      const variant =
        input.variant ?? (ag.variant && full?.variants?.[ag.variant] ? ag.variant : undefined) ?? sessionVariant

      // 261031 Red 忙碌时引导落 pending_steer（待消费形态：用户仍可编辑/撤回），由 loop
      // 组装前 promotePendingSteer 领取转 steer；idle 时引导就是普通开轮消息，不落待消费。
      // busy 判定以服务端 Runner 为准（单一所有者），不信客户端的会话状态快照。
      const pendingSteer = input.delivery === "steer" && (yield* state.isBusy(input.sessionID))
      const info: MessageV2.User = {
        id: input.messageID ?? MessageID.ascending(),
        role: "user",
        sessionID: input.sessionID,
        time: { created: Date.now() },
        delivery: input.delivery === "queue" ? "queued" : pendingSteer ? "pending_steer" : input.delivery,
        tools: input.tools,
        agent: ag.name,
        model: {
          providerID: model.providerID,
          modelID: model.modelID,
          variant,
        },
        system: input.system,
        format: input.format,
      }

      if (current?.agent !== info.agent) {
        yield* events.publish(SessionEvent.AgentSwitched, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          agent: info.agent,
        })
      }
      if (
        current?.model?.providerID !== info.model.providerID ||
        current.model.id !== info.model.modelID ||
        (current.model.variant === "default" ? undefined : current.model.variant) !== info.model.variant
      ) {
        yield* events.publish(SessionEvent.ModelSwitched, {
          sessionID: input.sessionID,
          timestamp: DateTime.makeUnsafe(info.time.created),
          model: {
            id: ModelV2.ID.make(info.model.modelID),
            providerID: ProviderV2.ID.make(info.model.providerID),
            variant: ModelV2.VariantID.make(info.model.variant ?? "default"),
          },
        })
      }

      yield* Effect.addFinalizer(() => instruction.clear(info.id))

      type Draft<T> = T extends MessageV2.Part ? Omit<T, "id"> & { id?: string } : never
      const assign = (part: Draft<MessageV2.Part>): MessageV2.Part => ({
        ...part,
        id: part.id ? PartID.make(part.id) : PartID.ascending(),
      })

      // 260820 cc resolvePart 里「合成一条文本 part」的五行样板出现 13 次，除 text 外逐字相同。
      // 收成一个函数不只是省行数：合成 part 的三个固定字段（synthetic 标记、归属消息、会话）
      // 从此只有一处，加字段或改归属不必再逐处对齐。
      const syntheticText = (text: string): Draft<MessageV2.Part> => ({
        messageID: info.id,
        sessionID: input.sessionID,
        type: "text",
        synthetic: true,
        text,
      })

      const referenceContextFromFilePart = Effect.fnUntraced(function* (
        part: Extract<PromptInput["parts"][number], { type: "file" }>,
        filepath: string,
      ) {
        const name = part.filename?.replace(/#\d+(?:-\d*)?$/, "")
        if (!name) return
        const slash = name.indexOf("/")
        if (slash === -1) return

        const reference = yield* references.get(name.slice(0, slash))
        if (!reference || reference.kind === "invalid") return
        if (!AppFileSystem.contains(reference.path, filepath)) return

        const target = path.relative(reference.path, filepath).split(path.sep).join("/")
        if (!target || target.startsWith("../") || target === "..") return

        return referenceTextPart({
          reference,
          source: part.source?.text ?? { value: `@${name}`, start: 0, end: name.length + 1 },
          target,
          targetPath: filepath,
        })
      })

      const resolvePart: (part: PromptInput["parts"][number]) => Effect.Effect<Draft<MessageV2.Part>[]> = Effect.fn(
        "SessionPrompt.resolveUserPart",
      )(function* (part) {
        if (part.type === "file") {
          const voice = input[voiceInput]
          if (voice && input[localInput] && part.mime === "audio/wav") {
            return [{ ...part, messageID: info.id, sessionID: input.sessionID, metadata: { voice: hashText(voice + input.sessionID) } }]
          }
          if (isMediaReferenceMime(part.mime)) {
            if (part.mime === CODEX_VIDEO_REFERENCE_MIME && (!input[localInput] || input.noReply))
              return [syntheticText("Codex video unavailable: select the video in a local Code session.")]
            if (!MessageV2.mediaReference(part) || part.source?.type === "resource")
              return [syntheticText("Recording unavailable: select a supported local audio or video file.")]
            return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
          }
          if (part.mime === DOCUMENT_REFERENCE_MIME) {
            const invalid = () => [syntheticText("Document reference unavailable: use an existing workspace document or a locally selected PDF.")]
            const kind = documentReferenceKind(part.filename ?? "")
            if (!kind || !part.filename || Buffer.byteLength(part.filename) > DOCUMENT_REFERENCE_NAME_BYTES ||
                part.url.length > DOCUMENT_REFERENCE_PATH_BYTES * 3 + 16) return invalid()
            const ctx = yield* InstanceState.context
            const filepath = yield* Effect.tryPromise(async () => {
              const url = new URL(part.url)
              if (url.protocol !== "file:" || url.search || url.hash) return
              const target = await realpath(fileURLToPath(url))
              if (Buffer.byteLength(target) > DOCUMENT_REFERENCE_PATH_BYTES || documentReferenceKind(target) !== kind) return
              if (kind === "pdf" && input[localInput] && !input.noReply && path.basename(target) === part.filename) return target
              // A new linked worktree can receive a reference selected in the same project's main checkout.
              // Never treat a non-Git global root as permission to reference anything on the machine.
              for (const root of new Set([ctx.directory, ctx.worktree])) {
                if (root === path.parse(root).root) continue
                const actualRoot = await realpath(root)
                if (AppFileSystem.contains(actualRoot, target)) return target
              }
            }).pipe(Effect.orElseSucceed(() => undefined))
            if (!filepath || !(yield* fsys.stat(filepath).pipe(Effect.map((value) => value.type === "File"), Effect.orElseSucceed(() => false))))
              return invalid()
            return [{ ...part, url: pathToFileURL(filepath).href, source: undefined, messageID: info.id, sessionID: input.sessionID }]
          }
          if (part.source?.type === "resource") {
            const { clientName, uri } = part.source
            log.info("mcp resource", { clientName, uri, mime: part.mime })
            const pieces: Draft<MessageV2.Part>[] = [syntheticText(`Reading MCP resource: ${part.filename} (${uri})`)]
            const exit = yield* mcp.readResource(clientName, uri).pipe(Effect.exit)
            if (Exit.isSuccess(exit)) {
              const content = exit.value
              if (!content) throw new Error(`Resource not found: ${clientName}/${uri}`)
              const items = Array.isArray(content.contents) ? content.contents : [content.contents]
              for (const c of items) {
                if ("text" in c && c.text) {
                  pieces.push(syntheticText(c.text))
                } else if ("blob" in c && c.blob) {
                  const mime = "mimeType" in c ? c.mimeType : part.mime
                  pieces.push(syntheticText(`[Binary content: ${mime}]`))
                }
              }
              pieces.push({ ...part, messageID: info.id, sessionID: input.sessionID })
            } else {
              const error = Cause.squash(exit.cause)
              log.error("failed to read MCP resource", { error, clientName, uri })
              const message = error instanceof Error ? error.message : String(error)
              pieces.push(syntheticText(`Failed to read MCP resource ${part.filename}: ${message}`))
            }
            return pieces
          }
          const url = new URL(part.url)
          switch (url.protocol) {
            case "data:":
              if (part.mime === "text/plain") {
                return [
                  syntheticText(
                    `Called the Read tool with the following input: ${JSON.stringify({ filePath: part.filename })}`,
                  ),
                  syntheticText(decodeDataUrl(part.url)),
                  { ...part, messageID: info.id, sessionID: input.sessionID },
                ]
              }
              break
            case "file:": {
              log.info("file", { mime: part.mime })
              const filepath = fileURLToPath(part.url)
              if (mediaReferenceKind(filepath) && (part.mime === "text/plain" ||
                (info.model.providerID === "openai" && /^(video|audio)\//.test(part.mime)))) {
                const media = { ...part, mime: MEDIA_REFERENCE_MIME, filename: part.filename ?? path.basename(filepath) }
                if (!MessageV2.mediaReference(media)) return [syntheticText("Invalid local recording reference.")]
                return [{ ...media, messageID: info.id, sessionID: input.sessionID }]
              }
              // 261018 Red 压缩包只落盘不内联：不读盘、不转 base64，保留 file:// 交给
              // provider/transform 换成稳定的路径占位文本。走下面的通用二进制分支会先被
              // 3.75 MiB 读盘闸门拒绝，或把整包 base64 化——两条都与落盘设计相反。
              if (ARCHIVE_MIMES.has(part.mime)) return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
              const referenceContext = yield* referenceContextFromFilePart(part, filepath)
              const mime = (yield* fsys.isDir(filepath))
                ? "application/x-directory"
                : part.mime === "text/plain" && /\.pdf$/i.test(filepath)
                  ? "application/pdf"
                  : part.mime

              const { read } = yield* registry.named()
              const execRead = (args: Parameters<typeof read.execute>[0], extra?: Tool.Context["extra"]) => {
                const controller = new AbortController()
                return read
                  .execute(args, {
                    sessionID: input.sessionID,
                    abort: controller.signal,
                    agent: input.agent!,
                    messageID: info.id,
                    extra: { bypassCwdCheck: true, ...extra },
                    messages: [],
                    metadata: () => Effect.void,
                    ask: () => Effect.void,
                  })
                  .pipe(Effect.onInterrupt(() => Effect.sync(() => controller.abort())))
              }

              if (mime === "text/plain") {
                let offset: number | undefined
                let limit: number | undefined
                const range = { start: url.searchParams.get("start"), end: url.searchParams.get("end") }
                if (range.start != null) {
                  const filePathURI = part.url.split("?")[0]
                  let start = parseInt(range.start)
                  let end = range.end ? parseInt(range.end) : undefined
                  if (start === end) {
                    const symbols = yield* lsp.documentSymbol(filePathURI).pipe(Effect.catch(() => Effect.succeed([])))
                    for (const symbol of symbols) {
                      let r: LSP.Range | undefined
                      if ("range" in symbol) r = symbol.range
                      else if ("location" in symbol) r = symbol.location.range
                      if (r?.start?.line && r?.start?.line === start) {
                        start = r.start.line
                        end = r?.end?.line ?? start
                        break
                      }
                    }
                  }
                  offset = Math.max(start, 1)
                  if (end) limit = end - (offset - 1)
                }
                const args = { filePath: filepath, offset, limit }
                const pieces: Draft<MessageV2.Part>[] = [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  syntheticText(`Called the Read tool with the following input: ${JSON.stringify(args)}`),
                ]
                const exit = yield* provider.getModel(info.model.providerID, info.model.modelID).pipe(
                  Effect.flatMap((mdl) => execRead(args, { model: mdl })),
                  Effect.exit,
                )
                if (Exit.isSuccess(exit)) {
                  const result = exit.value
                  pieces.push(syntheticText(result.output))
                  if (result.attachments?.length) {
                    pieces.push(
                      ...result.attachments.map((a) => ({
                        ...a,
                        synthetic: true,
                        filename: a.filename ?? part.filename,
                        messageID: info.id,
                        sessionID: input.sessionID,
                      })),
                    )
                  } else {
                    pieces.push({ ...part, mime, messageID: info.id, sessionID: input.sessionID })
                  }
                } else {
                  const error = Cause.squash(exit.cause)
                  log.error("failed to read file", { error })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  pieces.push(
                    syntheticText(`Read tool failed to read ${filepath} with the following error: ${message}`),
                  )
                }
                return pieces
              }

              if (mime === "application/x-directory") {
                const args = { filePath: filepath }
                const exit = yield* execRead(args).pipe(Effect.exit)
                if (Exit.isFailure(exit)) {
                  const error = Cause.squash(exit.cause)
                  log.error("failed to read directory", { error })
                  const message = error instanceof Error ? error.message : String(error)
                  yield* bus.publish(Session.Event.Error, {
                    sessionID: input.sessionID,
                    error: new NamedError.Unknown({ message }).toObject(),
                  })
                  return [
                    ...(referenceContext
                      ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                      : []),
                    syntheticText(`Read tool failed to read ${filepath} with the following error: ${message}`),
                  ]
                }
                return [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  syntheticText(`Called the Read tool with the following input: ${JSON.stringify(args)}`),
                  syntheticText(exit.value.output),
                  { ...part, mime, messageID: info.id, sessionID: input.sessionID },
                ]
              }

              // 260812 Red 图片/二进制不合成 "Called the Read tool" 回显文本：
              // 该文本让同一张图在模型上下文里出现两个路径（.attachments 原路径 +
              // unsupportedParts 的内容哈希 temp 路径），不支持图片的模型分不清是同一张，
              // 会把两个路径都写进子代理 prompt 导致读图翻倍（实测 ses_00c1cb26affe）。
              // 文本文件（text/plain）分支保留回显，那里有实际语义。
              // 261015 Red 读盘前的字节闸门（审计 A02）。这个分支是先把整个文件读进来再 base64
              // （≈1.37× 常驻），此前没有任何尺寸检查；配合下方的 unbounded 并发，N 个附件就是
              // N 份完整副本。超限一个字节都不读，只回一句可读说明 —— 文件仍在磁盘上。
              const stat = mime.startsWith("image/")
                ? undefined
                : yield* fsys.stat(filepath).pipe(Effect.orElseSucceed(() => undefined))
              if (mime === "application/pdf") {
                // External paths and links must be opened by read under its current permission checks.
                const ctx = yield* InstanceState.context
                const physical = yield* fsys.realPath(filepath).pipe(Effect.orElseSucceed(() => undefined))
                const local = physical && [ctx.directory, ctx.worktree].some((root) =>
                  root !== path.parse(root).root && AppFileSystem.contains(root, physical))
                const bytes = local && physical && stat?.type === "File" && !ImageTokens.attachmentInlineBytesExceeded(stat.size)
                  ? yield* readBoundedAttachment(physical, Number(stat.size) + 1)
                  : undefined
                const pages = bytes ? yield* Effect.promise(() => pdfCount(bytes)) : undefined
                const inline = bytes && bytes.length === Number(stat?.size) && (pages ?? 0) <= PDF_PAGE_LIMIT
                return [
                  ...(referenceContext ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }] : []),
                  {
                    ...part, mime, messageID: info.id, sessionID: input.sessionID,
                    metadata: pages ? { pdfPages: pages } : undefined,
                    url: inline && bytes ? `data:${mime};base64,${Buffer.from(bytes).toString("base64")}` : part.url,
                  },
                ]
              }
              if (stat && ImageTokens.attachmentInlineBytesExceeded(stat.size) && !mime.startsWith("image/")) {
                log.warn("attachment over inline byte budget", { mime, bytes: stat.size })
                return [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  syntheticText(
                    `Attachment not inlined: ${part.filename} is ${stat.size} bytes, over the inline budget of ` +
                      `${ImageTokens.MAX_ATTACHMENT_BASE64_BYTES} base64 bytes. The file is still on disk.`,
                  ),
                ]
              }
              const imageSourceSize = mime.startsWith("image/") ? imageSourceSizes.get(part) : undefined
              if (mime.startsWith("image/") && imageSourceSize === undefined) {
                log.warn("image attachment rejected before read", { mime, reason: "source size preflight failed" })
                return [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  syntheticText(`Image attachment not inlined: ${part.filename} source size could not be checked.`),
                ]
              }
              const bytes =
                imageSourceSize === undefined
                  ? yield* fsys.readFile(filepath).pipe(Effect.catch(Effect.die))
                  : yield* readBoundedAttachment(filepath, Math.min(imageSourceSize, ImageTokens.MAX_IMAGE_SOURCE_BYTES) + 1)
              if (imageSourceSize !== undefined && bytes.byteLength > imageSourceSize) {
                log.warn("image attachment changed after preflight", {
                  mime,
                  preflight_bytes: imageSourceSize,
                  bytes_read: bytes.byteLength,
                })
                return [
                  ...(referenceContext
                    ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }]
                    : []),
                  syntheticText(`Image attachment not inlined: ${part.filename} changed size during reading.`),
                ]
              }
              return [
                ...(referenceContext ? [{ ...referenceContext, messageID: info.id, sessionID: input.sessionID }] : []),
                {
                  id: part.id,
                  messageID: info.id,
                  sessionID: input.sessionID,
                  type: "file",
                  url: `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`,
                  mime,
                  filename: part.filename!,
                  source: part.source,
                },
              ]
            }
          }
        }

        if (part.type === "agent") {
          const perm = Permission.evaluate("task", part.name, ag.permission)
          const hint = perm.action === "deny" ? " . Invoked by user; guaranteed to exist." : ""
          return [
            { ...part, messageID: info.id, sessionID: input.sessionID },
            syntheticText(
              " Use the above message and context to generate a prompt and call the task tool with subagent: " +
                part.name +
                hint,
            ),
          ]
        }

        return [{ ...part, messageID: info.id, sessionID: input.sessionID }]
      })

      // 261015 Red 附件数量预算（审计 A02）。`input.parts` 此前是普通 Schema.Array、无数量上界，
      // 而每个 file part 都可能走进上面那条「整文件读入 + base64」的分支，且并发是 unbounded。
      // 这里按既有的 MAX_ATTACHMENTS 把超量附件挡在解析之外，并为**每一个**超量附件在原位置补一句
      // 说明：不静默丢弃、不改变保留项的顺序，也不新增第二套限额常量（与工具侧共用同一条线）。
      // 并发上限一并由此兜住 —— 最贵的那条路径只出现在 file part 上，数量封顶则并发封顶。
      const attachmentBudget = ImageTokens.splitByAttachmentBudget(input.parts, (part) => part.type === "file")
      const overBudget = new Set<PromptInput["parts"][number]>(attachmentBudget.overflow)
      if (overBudget.size > 0)
        log.warn("attachment count over budget", {
          sessionID: input.sessionID,
          overBudget: overBudget.size,
          max: ImageTokens.MAX_ATTACHMENTS,
        })
      const imageSources = yield* Effect.forEach(
        input.parts,
        (part) => {
          if (part.type !== "file" || !part.mime.startsWith("image/") || !part.url.startsWith("file:"))
            return Effect.succeed(undefined)
          const filepath = fileURLToPath(part.url)
          return fsys.stat(filepath).pipe(
            Effect.exit,
            Effect.map((stat) => ({
              part,
              bytes: Exit.isSuccess(stat) ? Number(stat.value.size) : undefined,
            })),
          )
        },
        { concurrency: 1 },
      )
      const knownImageSources = imageSources.flatMap((item) =>
        item && item.bytes !== undefined ? [{ part: item.part, bytes: item.bytes }] : [],
      )
      const imageSourceSizes = new Map(knownImageSources.map((item) => [item.part, item.bytes]))
      const sourcePlan = ImageTokens.splitByImageSourceBudget(knownImageSources)
      const failedPreflight = new Set(
        imageSources.flatMap((item) => (item?.bytes === undefined && item ? [item.part] : [])),
      )
      const oversizedNonPng = new Set(
        knownImageSources
          .filter(
            (item) =>
              item.bytes > Math.floor((ImageTokens.MAX_ATTACHMENT_BASE64_BYTES * 3) / 4) &&
              item.part.mime !== "image/png",
          )
          .map((item) => item.part),
      )
      const rejectedImages = new Set<Extract<PromptInput["parts"][number], { type: "file" }>>([
        ...sourcePlan.overflow,
        ...oversizedNonPng,
        ...failedPreflight,
      ])
      for (const part of rejectedImages) {
        const source = imageSources.find((item) => item?.part === part)
        log.warn("image attachment rejected before read", {
          mime: part.type === "file" ? part.mime : undefined,
          bytes: source?.bytes,
          per_image_limit: ImageTokens.MAX_IMAGE_SOURCE_BYTES,
          message_limit: ImageTokens.MAX_IMAGE_SOURCE_TOTAL_BYTES,
          reason: failedPreflight.has(part)
            ? "source size preflight failed"
            : sourcePlan.overflow.has(part)
              ? "source budget exceeded"
              : "large source format is not preflighted",
        })
      }
      const resolvedParts = yield* Effect.forEach(
        input.parts,
        (part) =>
          overBudget.has(part)
            ? Effect.succeed([
                syntheticText(
                  `Attachment not inlined: ${
                    part.type === "file" ? (part.filename ?? "unnamed file") : "file"
                  } — a single message may inline at most ${ImageTokens.MAX_ATTACHMENTS} files. It is still on disk.`,
                ),
              ])
            : part.type === "file" && rejectedImages.has(part)
              ? Effect.succeed([
                  syntheticText(
                    failedPreflight.has(part)
                      ? `Image attachment not inlined: ${
                          part.type === "file" ? (part.filename ?? "unnamed image") : "image"
                        } — its source size could not be checked, so it was not read.`
                      : `Image attachment not inlined: ${
                          part.type === "file" ? (part.filename ?? "unnamed image") : "image"
                        } — large image sources must be PNG and at most ${
                          ImageTokens.MAX_IMAGE_SOURCE_BYTES / (1024 * 1024)
                        } MiB each and ${ImageTokens.MAX_IMAGE_SOURCE_TOTAL_BYTES / (1024 * 1024)} MiB per message. The file is still on disk.`,
                  ),
                ])
              : resolvePart(part),
        // 261015 Red 并发压到 8（家规：instruction.ts 读本地文件用 8、拉远端用 4）。
        // 数量封顶后最坏峰值 ≈ 并发 × 单件常驻；单件常驻**实测** 2.33× 文件字节（原始 buffer 与
        // base64 字符串同时在场，见 .redcode/temp/a02-probe.mjs 的 RSS 口径），字节闸门封在
        // 3.75 MiB ⇒ 8 × 2.33 × 3.75MiB ≈ 70MiB，而 unbounded 时是 32 × 同值 ≈ 280MiB。
        // **没有测墙钟耗时，因此不声称提速** —— 这里换的是峰值上界。
        // Effect.forEach 保序不变，取消与上面那些逐 part 失败分支都不动。
        { concurrency: 8 },
      ).pipe(Effect.map((x) => x.flat().map(assign)))

      // Snapshot the actual local selection before plugins can add or rewrite parts.
      if (input[localInput] && resolvedParts.some((part) => part.type === "file" && part.mime === CODEX_VIDEO_REFERENCE_MIME))
        (yield* InstanceState.get(videos)).capture(resolvedParts)
      yield* plugin.trigger(
        "chat.message",
        {
          sessionID: input.sessionID,
          agent: input.agent,
          model: input.model,
          messageID: input.messageID,
          variant: input.variant,
        },
        { message: info, parts: resolvedParts },
      )

      // 261018 Red 手动附件只在这处 normalize 一次；缩放报告和规范化 part 一并持久化，
      // 让模型与会话重开后的图片视图都对应同一份数据。
      const parts = yield* Effect.forEach(resolvedParts, (part) => {
        if (part.type !== "file" || !part.mime.startsWith("image/")) return Effect.succeed([part])
        const payload = part.url.slice(part.url.indexOf(";base64,") + ";base64,".length)
        const sourceBytes = Buffer.from(payload, "base64").byteLength
        const requiresResize = ImageTokens.attachmentInlineBytesExceeded(sourceBytes)
        return image.normalize(part).pipe(
          Effect.map((result) => {
            const output = result.part.url.slice(result.part.url.indexOf(";base64,") + ";base64,".length)
            const outputBytes = Buffer.byteLength(output, "utf8")
            if (outputBytes > ImageTokens.MAX_ATTACHMENT_BASE64_BYTES) {
              log.warn("normalized image exceeds attachment budget", {
                mime: result.part.mime,
                source_bytes: sourceBytes,
                output_base64_bytes: outputBytes,
                max_base64_bytes: ImageTokens.MAX_ATTACHMENT_BASE64_BYTES,
              })
              return [
                assign(
                  syntheticText("Image attachment not inlined: its normalized image exceeds the transport budget."),
                ),
              ]
            }
            return result.resize
              ? [assign(syntheticText(Image.formatResizeNotice(result.resize))), result.part]
              : [result.part]
          }),
          Effect.catchIf(
            (error) =>
              error instanceof Image.ResizerUnavailableError ||
              (requiresResize && (error instanceof Image.SizeError || error instanceof Image.DecodeError)),
            (error) =>
              Effect.sync(() => {
                if (!requiresResize) return [part]
                log.warn("large image attachment could not be normalized", {
                  mime: part.mime,
                  source_bytes: sourceBytes,
                  error: error._tag,
                })
                return [assign(syntheticText("Image attachment not inlined: it could not be safely normalized."))]
              }),
          ),
          Effect.map((items) => items),
        )
      }).pipe(Effect.map((items) => items.flat()))

      const parsed = decodeMessageInfo(info, { errors: "all" })
      if (Exit.isFailure(parsed)) {
        log.error("invalid user message before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          agent: info.agent,
          model: info.model,
          cause: Cause.pretty(parsed.cause),
        })
      }
      parts.forEach((part, index) => {
        const p = decodeMessagePart(part, { errors: "all" })
        if (Exit.isSuccess(p)) return
        log.error("invalid user part before save", {
          sessionID: input.sessionID,
          messageID: info.id,
          partID: part.id,
          partType: part.type,
          index,
          cause: Cause.pretty(p.cause),
          part,
        })
      })

      // 261114 Red 消息树分支：新建消息统一走 appendMessage 接线
      yield* sessions.appendMessage(info)
      for (const part of parts) yield* sessions.updatePart(part)
      // 260820 cc 这里原本有一段 66 行的 reduce，把 parts 归并成 text/files/agents/references/
      // synthetic 五个数组，专供 688c31cf 摘掉的那两处 events.publish(SessionEvent.Prompted /
      // Synthetic)。那次是脚本化摘除、护栏只认「块内必须是 events.publish(SessionEvent」，
      // 于是精准删掉了 if 块，喂数据的 66 行连同一个空掉的 `for (const text of
      // nextPrompt.synthetic) {}` 一起留了下来。tsc 抓不到：nextPrompt 确实「被读了」，
      // 死在下一层。要恢复事件发布的话去 git 里取 688c31cf 的父版本，别照着重写。
      return { info, parts }
    }, Effect.scoped)

    // The durable queue remains authoritative. This hint avoids an additional
    // history query on every continuation without a concurrent submission.
    const activeInputs = new Map<SessionID, { revision: number }>()
    const prompt: (input: PromptInput) => Effect.Effect<MessageV2.WithParts, Image.Error> = Effect.fn(
      "SessionPrompt.prompt",
    )(function* (input: PromptInput) {
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const agent = yield* turnAgent(session, input.agent)
      yield* revert.cleanup(session)
      const message = yield* createUserMessage(input, agent)
      const pending = activeInputs.get(input.sessionID)
      if (pending && message.info.delivery === "pending_steer") pending.revision++
      yield* sessions.touch(input.sessionID)
      if (!input.noReply && isCompanionChat(session)) yield* noteCompanionActivity(session, message)

      // 261108 Red 审计 RC-NEW-01：tools 开关不再写回 session.permission。
      // 旧实现把 enabled=false 转成持久 deny，之后 enabled=true 因为「已有同名规则」被跳过，
      // findLast 仍命中旧 deny —— 工具开关成了只能关不能开的单向开关。
      // 开关是「本次请求」的临时收紧，由 loop 每步用 Permission.applySwitches 现算；
      // 继承规则本身保持不可放宽（见 applySwitches：deny/ask 永不被 enabled=true 提升）。

      if (input.noReply === true) return message

      yield* plugin
        .trigger(
          "user.prompt.submit",
          {
            sessionID: input.sessionID,
            text: message.parts.find((p) => p.type === "text")?.text ?? "",
          },
          {},
        )
        .pipe(Effect.catch(() => Effect.void))

      let cancelled = false
      const onCancelled = Effect.sync(() => {
        cancelled = true
      })
      const result = yield* loop({ sessionID: input.sessionID }, onCancelled)
      if (!input.delivery || cancelled || (result.info.role === "assistant" && result.info.error)) return result
      // 260927 Red Runner 在旧工作收尾期间会丢弃并发 loop；如果本消息仍未被当前轮读取，
      // 由提交方在旧 Runner 退出后重试，避免 queue/steer 落在最后一步的竞态中被遗留。
      const current = yield* MessageV2.get({ sessionID: input.sessionID, messageID: message.info.id }).pipe(
        Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)),
      )
      // 261031 Red pending_steer 是 steer 的待领取形态：仍算未送达，旧轮收尾后由提交方
      // 重跑 loop 领取消费，否则恰逢最后一步完成时引导会永久滞留（审计 AUD-01）。
      if (!current || current.info.role !== "user") return result
      if (!retryableDelivery(input.delivery, current.info.delivery)) return result
      return yield* loop({ sessionID: input.sessionID }, onCancelled)
    })

    const lastAssistant = Effect.fnUntraced(function* (sessionID: SessionID) {
      const match = yield* sessions.findMessage(sessionID, (m) => m.info.role !== "user").pipe(Effect.orDie)
      if (Option.isSome(match)) return match.value
      const msgs = yield* sessions.messages({ sessionID, limit: 1 }).pipe(Effect.orDie)
      if (msgs.length > 0) return msgs[0]
      throw new Error("Impossible")
    })

    type TurnOwnership = {
      claim?: Session.QueuedClaim
      recovery?: Recovery.Run
      commitment?: { userID: MessageID; claim: Commitment.Claim }
    }

    const settleCommitment = (ownership: TurnOwnership, deliveredAt?: number) =>
      Effect.sync(() => {
        if (!ownership.commitment) return
        Commitment.settle(ownership.commitment.claim, deliveredAt)
        ownership.commitment = undefined
      }).pipe(
        Effect.catchCause((cause) => elog.warn("commitment settlement failed", { error: Cause.squash(cause) })),
      )

    const processCompaction = Effect.fnUntraced(function* (
      input: Parameters<SessionCompaction.Interface["process"]>[0],
      native: boolean,
    ) {
      const result = yield* compaction.process(input)
      // 260811 cc 摘要落库后丢弃 msgPin/modelMsgs，累积的 prune 标记与 DCP 改写随下一轮生效。
      if (!native) settlePromptCaches(input.sessionID, "compaction")
      return result
    })

    const runLoop = (sessionID: SessionID, recovery?: Recovery.Run) => {
      const ownership: TurnOwnership = {}
      return Effect.scoped(runLoopImpl(sessionID, ownership, recovery)).pipe(
        Effect.ensuring(Effect.sync(() => Recovery.finish(ownership.recovery))),
        Effect.ensuring(settleCommitment(ownership)),
        Effect.ensuring(
          Effect.suspend(() => {
            const claim = ownership.claim
            ownership.claim = undefined
            return claim ? sessions.releaseQueuedMessage(claim) : Effect.void
          }),
        ),
      )
    }

    const runLoopImpl = Effect.fn("SessionPrompt.run")(function* (
      sessionID: SessionID,
      ownership: TurnOwnership,
      recovery?: Recovery.Run,
    ) {
      const ctx = yield* InstanceState.context
      const slog = elog.with({ sessionID })
      const pendingChecks = new Map<string, SessionVerification.Changes>()
      const root = projectRoot(ctx)
      let repair: VerificationRepair.Attempt | undefined
      let eligible: MessageID | undefined
      let exhaustedTools: MessageID | undefined
      let end: Turn.StopReason
      const flushRepair = Effect.fnUntraced(function* (messageID?: MessageID) {
        if (!repair) return
        yield* showVerification(sessionID, messageID ?? repair.messageID, repair.report)
        repair = undefined
      })
      let personalRecall: { userID: MessageID; text?: string; workspace?: string } | undefined
      let structured: unknown
      let step = recovery?.step ?? 0
      // 260801 Red Goal token 记账：runLoop 全程累计，收尾写回 goal.tokens_used
      let usageTokens = recovery?.tokens ?? 0
      const dispatch = yield* TaskOrigin.Active
      const taskOrigin = dispatch?.child === sessionID ? dispatch : undefined
      const goalCreated = taskOrigin?.budget ? undefined : TaskOrigin.activeGoal(sessionID)
      let baby: BabyObserver
      const resumedUser = recovery?.user_id
      // 260710 Red 跨 step 文本重复检测（loop recovery）
      const loopTracker = new LoopRecoveryTracker()
      let loopRecoveryPrompt: string | undefined
      // 打捞到文本态工具调用时强制续跑，让模型用原生工具通道重发。
      let forceContinue = false
      // 261106 Red 上游把 tool call 吞掉时（见 output-loss.ts）只续跑一次：同一上游可能连续
      // 五轮都丢，无上限就是替供应商烧额度；续跑一次仍丢就落可见说明并正常退出。
      let outputLossRetried = false
      let omitHistoryReferences = false
      let salvageRecoveries = 0
      // 260729 Red soft 档提示每个会话只发一次，别每轮刷屏
      let softContextNoticed = false
      // 压缩任务在两次模型请求之间提交。按账本版本去重，不能只在请求前后比较版本：
      // 那样会漏掉自己的提交，把整条长任务锁在第一次尝试上。
      let nativeAttemptRevision: string | undefined
      let preflightMarker: MessageID | undefined
      // 260729 Red 本轮起点的用户消息 + 已提醒过的消息 id。用来区分「开启本轮的那条」
      // 和「回合中途新到的」—— 只有后者才该提醒，且只提醒一次（详见下方注入处的注释）。
      // 260814 Red 起点改存消息本体：ID 48 位编码 795 天回绕后字典序失真（见 MessageV2.compareTime），
      // 边界比较必须走 time.created。
      const owner = yield* RunOwner
      const turnParents = owner?.sessionID === sessionID ? owner.turnParents : undefined
      let turnStart: MessageV2.User | undefined
      let shellReceipts = new ShellReceipts(sessionID)
      let claimedUserID: MessageID | undefined
      const remindedUserIDs = new Set<MessageID>()
      // 上一轮收尾也可能被取消。领取时就登记退出清理，真正切换回合时才重置步数。
      const reserveQueued = (resume?: Recovery.Run) =>
        sessions.claimQueuedMessage(sessionID, resume).pipe(
          Effect.map((claim) => {
            if (claim) ownership.claim = claim
            return claim?.id
          }),
          Effect.uninterruptible,
        )

      // 收到回执后队列解除占用，仍要用 claimedUserID 选中压缩边界前的用户消息。
      const selectQueuedTurn = (messageID: MessageID) => {
        claimedUserID = messageID
        _caches.modelMsgs.delete(sessionID)
      }
      if (recovery) {
        const reserved = yield* reserveQueued(recovery)
        if (reserved) selectQueuedTurn(reserved)
      }
      const resetQueuedTurn = (messageID: MessageID) => {
        selectQueuedTurn(messageID)
        preflightMarker = undefined
        eligible = undefined
        baby = undefined
        step = 0
        loopTracker.reset()
        loopRecoveryPrompt = undefined
        forceContinue = false
        salvageRecoveries = 0
        outputLossRetried = false
        omitHistoryReferences = false
        turnStart = undefined
        turnParents?.clear()
        shellReceipts = new ShellReceipts(sessionID)
        remindedUserIDs.clear()
      }
      const startNextTurn = Effect.fnUntraced(function* () {
        const reserved = yield* reserveQueued()
        if (!reserved) return false
        resetQueuedTurn(reserved)
        return true
      })
      // 261006 Red usageTokens stays cumulative and softContextNoticed stays session-wide across queued turns.
      // 260814 Red stall nudge（260803）退役：同指纹口径（tool+stringify(input)）的空转检测
      // 已由 repeat-tool-reminder 软层接管（3/5/8 递进、贴 result 尾部、todo 透明、跨轮），
      // 8 阈值双响只会文案重复。真空转仍有 doom_loop 硬层弹窗兜底。决策见 docs/notes/。
      // 260814 Red 繁忙时新消息送达策略：steer(默认)=下个 step 以 reminder 注入进行中的轮次；
      // queue=对本轮隐藏，轮末由「lastUser 比 lastAssistant 新则不 break」的既有续跑
      // 边界自然开新轮消费。详见 docs/notes/ 的 busy-enter note。
      const busyEnter = (yield* config.get()).busy_enter ?? "steer"
      const readHistory = yield* TurnHistory.open(sessionID, busyEnter)
      const incoming = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const entry = { revision: 0 }
          activeInputs.set(sessionID, entry)
          return entry
        }),
        (entry) => Effect.sync(() => {
          if (activeInputs.get(sessionID) === entry) activeInputs.delete(sessionID)
        }),
      )
      let rebuilt = false

      while (true) {
        yield* status.set(sessionID, { type: "busy" })
        yield* slog.info("loop", { step })

        const scheduledCompaction = yield* state.runScheduledCompaction(sessionID)
        if (scheduledCompaction === "stop") {
          end = "compaction"
          break
        }
        if (scheduledCompaction === "continue") {
          forceContinue = false
          step++
          continue
        }

        const nativeConfig = yield* config.get()
        // 261031 Red 引导领取：每步组装前把全部 pending_steer 转 steer。领取前它们被下方
        // queued 同款过滤排除在模型视野之外；转后 reminder 收集（delivery==="steer"、晚于
        // 轮起点、去重）与组装自然包含。与编辑/撤回在 queueLock 上串行。
        const preparedRevision = incoming.revision
        if (!recovery) yield* sessions.promotePendingSteer(sessionID)
        const nativeSpec = NativeCompaction.resolve(nativeConfig.compaction?.native)
        const history = yield* readHistory(nativeSpec, { claimedUserID, ownedQueuedMessageID: ownership.claim?.id })
        const { user: lastUser, blocks: nativeBlocks, revision: nativeRevision, nativeFailed } = history
        const { assistant: lastAssistant, assistantIndex: lastAssistantIndex, finished: lastFinished, tasks } = history.latest
        const nativeAutoAttempted = nativeAttemptRevision === nativeRevision
        let msgs = history.messages

        // A stale ticket must not fall through to an older turn or close its journal.
        if (recovery) {
          if (lastUser?.id !== recovery.user_id) throw new Error("Recovery target is no longer selected")
          ownership.recovery = recovery
          recovery = undefined
        }

        // 261007 Red 中断或请求失败会留下未完成的 assistant；下一次显式 loop 优先领取仍 queued 的 turn，
        // 不重放旧用户消息。失败当次不会自动续跑，见 docs/notes/implemented/feature/2026-08-14-busy-enter-steer-or-queue.md。
        if ((!lastUser || (lastAssistant?.error && !ownership.claim?.id)) && (yield* startNextTurn())) continue
        if (!lastUser) throw new Error("No user message found in stream. This should never happen.")

        if (repair && lastUser.id !== repair.userID) {
          yield* flushRepair()
          forceContinue = false
        }
        const lastAssistantMsg = msgs[lastAssistantIndex]
        // Some providers return "stop" even when the assistant message contains tool calls.
        // Keep the loop running so tool results can be sent back to the model.
        // Skip provider-executed tool parts here. They were fully handled within the
        // provider's stream (e.g. DWS Agent Platform) and don't need a re-loop.
        const hasToolCalls =
          lastAssistantMsg?.parts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted) ?? false

        if (
          lastAssistant?.finish &&
          lastAssistant.finish !== "tool-calls" &&
          !hasToolCalls &&
          MessageV2.compareTime(lastUser, lastAssistant) < 0 &&
          // 261007 Red promote 保留原消息时间；仍为 steer 表示尚无回执，不能用旧回复判定完成。
          lastUser.delivery !== "steer" &&
          // 260927 Red 排队消息的 created 早于上一轮 assistant，领取后要等它自己的回复。
          (claimedUserID !== lastUser.id || lastAssistant.parentID === lastUser.id) &&
          // 260728 Red 打捞到文本态工具调用时不走正常退出，强制再跑一轮（下面 A 处设置）
          !forceContinue
        ) {
          const visibleText = (lastAssistantMsg?.parts ?? [])
            .filter((part): part is MessageV2.TextPart => part.type === "text")
            .map((part) => part.text)
            .join("\n")
          const hasVisibleText = visibleText.trim().length > 0
          const emptyCount = hasVisibleText ? 0 : emptyResponseStreak(msgs, lastAssistantIndex, lastAssistant.parentID)
          if (emptyCount > MAX_EMPTY_RETRIES) {
            yield* slog.warn("empty.turn.exhausted", { step, model: lastUser.model.modelID })
            const error = new MessageV2.APIError({
              message: `模型连续 ${emptyCount} 次没有返回正文或工具调用。`,
              isRetryable: false,
              metadata: { code: "empty_response" },
            }).toObject()
            yield* sessions.updateMessage({ ...lastAssistant, error })
            yield* bus.publish(Session.Event.Error, { sessionID, error })
            if (yield* startNextTurn()) continue
            end = "empty_response"
            break
          }
          const outputLoss = lastAssistant.summary
            ? undefined
            : OutputLoss.detect({
                outputTokens: lastAssistant.tokens.output,
                text: visibleText,
                finish: lastAssistant.finish,
                parts: lastAssistantMsg?.parts ?? [],
              })
          if (emptyCount > 0) {
            const reasoningOnly = lastAssistantMsg.parts.some((part) => part.type === "reasoning" && part.text.trim())
            loopRecoveryPrompt = reasoningOnly ? XmlToolCall.REASONING_ONLY_PROMPT : XmlToolCall.EMPTY_TURN_PROMPT
            yield* slog.warn(reasoningOnly ? "reasoning.only" : "empty.turn", {
              step,
              attempt: emptyCount,
              model: lastUser.model.modelID,
            })
          } else if (outputLoss && !outputLossRetried && !repair) {
            // 261106 Red 冒号收尾可能是工具调用丢失，也可能是正常结束；只续跑一次。
            outputLossRetried = true
            loopRecoveryPrompt = OutputLoss.RECOVERY_PROMPT
            yield* slog.warn("output.loss.recover", {
              step,
              model: lastUser.model.modelID,
              missingTokens: outputLoss.missingTokens,
            })
          } else {
            if (outputLoss) {
              yield* slog.warn("output.loss.dropped", {
                step,
                model: lastUser.model.modelID,
                missingTokens: outputLoss.missingTokens,
                retried: outputLossRetried,
              })
              yield* appendNotice({
                sessionID,
                messageID: lastAssistant.id,
                text: OutputLoss.notice(),
              })
            }
            const delivered = lastAssistant.parentID === lastUser.id && Turn.completed(lastAssistant) &&
              hasVisibleText && !outputLoss && lastAssistant.id !== exhaustedTools
            const freshSession = yield* sessions.get(sessionID).pipe(Effect.orDie)
            const lastUserMsg = msgs.findLast((msg) => msg.info.id === lastUser.id)
            const ownChanges = pendingChecks.size === 0
            const edited = !freshSession.parentID && step > 0 && !repair
              ? SessionVerification.collectChanges(pendingChecks, root, lastUser, msgs)
              : undefined
            let next = yield* reserveQueued()
            let reason = Turn.delivery({ step, exhaustedTools: lastAssistant.id === exhaustedTools, outputLoss: !!outputLoss, delivered })
            if (repair) {
              reason = VerificationRepair.reason(repair.report) ?? reason
              yield* flushRepair(lastAssistant.id)
            } else if (!next) {
              for (const changes of pendingChecks.values()) {
                const report = yield* reportVerification({ session: freshSession, root, changes }).pipe(
                  Effect.catchDefect((cause) => Effect.sync(() => log.error("verification report failed", { cause }))),
                )
                if (!report) {
                  reason = "verification_blocked"
                  continue
                }
                const failure = VerificationRepair.reason(report)
                if (failure) reason = failure
                const target = delivered && ownChanges && edited && eligible === lastAssistant.id
                  ? VerificationRepair.target(root, report, edited)
                  : undefined
                if (target && !next) {
                  const before = yield* VerificationRepair.fingerprint(root, target.file)
                  next = yield* reserveQueued()
                  if (before && !next) {
                    repair = {
                      userID: lastUser.id, messageID: lastAssistant.id, changes, report, target, before, phase: "fix",
                    }
                    break
                  }
                }
                yield* showVerification(sessionID, lastAssistant.id, report)
              }
              pendingChecks.clear()
              if (repair) {
                eligible = undefined
                forceContinue = true
                yield* slog.info("turn.continue", { ...Turn.next("verification_repair"), step })
                continue
              }
            }
            if (delivered && ownership.commitment?.userID === lastUser.id) yield* settleCommitment(ownership, Date.now())
            if (delivered) baby?.finish(lastAssistant, freshSession.tokens)
            yield* extractCommitments({
              session: freshSession,
              user: lastUser,
              userText: (lastUserMsg?.parts ?? [])
                .flatMap((part) => (part.type === "text" && !part.synthetic ? [part.text] : []))
                .join("\n"),
              assistantText: visibleText,
              providerID: lastUser.model.providerID,
              modelID: lastUser.model.modelID,
            }).pipe(
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.void
                  : elog.warn("commitment extraction failed", { sessionID, error: Cause.squash(cause) }),
              ),
              Effect.forkIn(scope),
            )
            if (next) {
              resetQueuedTurn(next)
              continue
            }
            end = reason
            break
          }
        }
        forceContinue = false

        step++
        // 260910 Red Codex step settings（决策见 docs/notes/implemented/feature/2026-09-10-codex-step-settings.md）：
        // 每个 step 固定同一组 session/agent/model/user，避免 turn 中途的权限或模型切换让
        // prompt、工具和执行策略各读到不同版本。
        // 261107 Red 入队时合法、晋升时已失效（config 删了 agent）的消息，此前
        // agent=undefined 一路深入下游才炸成 defect，UI 只看到一个莫名的失败。这里当场
        // 响：与 createUserMessage / 命令入口同一份 agentNotFound（发布 Session.Event.Error，
        // 带可用 agent 清单），消息保持 queued 等用户修正后显式重跑——与「preparation
        // failure releases a queued reservation」锁定的恢复舞步一致。
        const sessionInfo = yield* sessions.get(sessionID).pipe(Effect.orDie)
        const agentInfo = yield* turnAgent(sessionInfo, lastUser.agent)
        if (
          step === 1 &&
          !sessionInfo.parentID &&
          !agentInfo.hidden &&
          agentInfo.mode !== "subagent" &&
          lastUser.id !== resumedUser
        ) {
          const parts = msgs.findLast((msg) => msg.info.id === lastUser.id)?.parts
          if (isUserTurn(lastUser, parts) && parts?.some((p) => p.type === "file" || (p.type === "text" && !p.synthetic)))
            baby = beginBabyTurn(sessionID, lastUser.id, lastUser.time.created)
        }
        ownership.recovery = Recovery.start(sessionInfo, lastUser.id, ownership.recovery)
        // 261108 Red 审计 RC-NEW-01：tools 开关只在本次用户轮生效，不落库。每步现算，
        // 下一轮没有开关就回到继承规则；enabled=true 不会提升任何继承的 deny/ask。
        const switches = lastUser.tools ?? {}
        const stepSettings = {
          user: lastUser,
          session:
            Object.keys(switches).length > 0
              ? {
                  ...sessionInfo,
                  permission: Permission.applySwitches(
                    sessionInfo.permission ?? [],
                    switches,
                    agentInfo.permission ?? [],
                  ),
                }
              : sessionInfo,
          model: yield* getModel(lastUser.model.providerID, lastUser.model.modelID, sessionID),
          agent: agentInfo,
        }
        const model = stepSettings.model
        if (step === 1)
          yield* title({
            session: stepSettings.session,
            modelID: stepSettings.user.model.modelID,
            providerID: stepSettings.user.model.providerID,
            history: msgs,
          }).pipe(
            Effect.catchCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : elog.error("failed to generate title", {
                    sessionID: stepSettings.session.id,
                    providerID: stepSettings.user.model.providerID,
                    modelID: stepSettings.user.model.modelID,
                    error: Cause.squash(cause),
                  }),
            ),
            Effect.forkIn(scope),
          )

        const task = tasks.pop()

        if (task?.type === "subtask") {
          yield* handleSubtask({
            task,
            model: stepSettings.model,
            lastUser: stepSettings.user,
            sessionID,
            session: stepSettings.session,
            msgs,
          })
          continue
        }

        if (task?.type === "compaction") {
          const result = yield* processCompaction(
            {
              messages: msgs,
              // A reserved queue item can outrank the marker as the active user.
              // The summary and metrics must still belong to the marker itself.
              parentID: task.messageID,
              sessionID,
              auto: task.auto,
              overflow: task.overflow,
            },
            nativeSpec.enabled,
          )
          if (result === "stop") {
            end = "compaction"
            break
          }
          continue
        }

        const justRanExternalCompress =
          history.latest.finishedParts?.some(
            (part) =>
              part.type === "tool" && part.state.status === "completed" && EXTERNAL_COMPRESS_TOOLS.has(part.tool),
          ) ?? false

        if (
          lastFinished &&
          !nativeSpec.enabled &&
          lastFinished.summary !== true &&
          !justRanExternalCompress &&
          (yield* compaction.isOverflow({ tokens: lastFinished.tokens, model: stepSettings.model }))
        ) {
          yield* compaction.create({
            sessionID,
            agent: stepSettings.user.agent,
            model: stepSettings.user.model,
            auto: true,
          })
          continue
        }

        const agent = companionAgent(stepSettings.agent, stepSettings.session)
        const personalChat = isCompanionChat(stepSettings.session)
        const chatMode = stepSettings.session.mode === "chat"
        // 260811 cc audit Y2：此前默认 Infinity 且 isLastStep 只注入一段提示词、不中断——
        // "每次都成功但原地打转"的循环可以烧 token 烧到手动 abort（repeat-tool-reminder
        // 软层与 doom_loop 都只管"重复相同调用"，管不住不重复的打转）。默认给硬顶：
        // step === maxSteps 时先按老路注入 MAX_STEPS 让模型收尾，仍不收就强制落地。
        const maxSteps = agent.steps ?? DEFAULT_MAX_STEPS
        const isLastStep = step >= maxSteps
        if (step > maxSteps) {
          yield* slog.warn("max.steps", { step, maxSteps, agent: agent.name })
          if (lastAssistant) {
            yield* appendNotice({
              sessionID,
              messageID: lastAssistant.id,
              text: `（已达到单轮步数上限 ${maxSteps}，强制收束。任务若未完成，直接续发消息即可继续；上限可用 agent 配置的 steps 调整。）`,
            })
          }
          if (yield* startNextTurn()) continue
          end = "step_limit"
          break
        }
        if (nativeSpec.enabled) msgs = NativeRuntime.project(sessionID, msgs, nativeSpec, nativeBlocks)
        if (turnStart === undefined) turnStart = stepSettings.user
        // 260814 Red queue 模式续跑边界：上一轮 assistant 已完成而 lastUser 更新
        // （排队消息触发续跑，没走 break），新轮起点前移——排队消息从"对本轮隐藏"
        // 转为"新轮的开轮输入"。steer 模式不动这个边界（260729 修过的雷区）。
        else if (
          busyEnter === "queue" &&
          lastAssistant?.finish &&
          MessageV2.compareTime(stepSettings.user, lastAssistant) > 0
        ) {
          turnStart = stepSettings.user
          turnParents?.clear()
          shellReceipts = new ShellReceipts(sessionID)
        }
        turnParents?.add(stepSettings.user.id)
        const visibility = { busyEnter, ownedQueuedMessageID: ownership.claim?.id, turnStart }
        if (busyEnter === "queue") msgs = msgs.filter((m) => MessageV2.isVisibleInTurn(m, visibility))
        touchSession(sessionID)
        const modelKey = `${model.providerID}/${model.id}`
        const soul = yield* sessionSoul(sessionID, stepSettings.session.soul, souls, companions, storage)
        let partner = soul.partner
        if (partner && path.relative(partner.root, projectRoot(ctx))) {
          // An isolated task can acquire its worktree after the child session was created.
          if (stepSettings.session.parentID && partner.version === 2) partner = WorkspacePartner.blank(projectRoot(ctx))
          else return yield* Effect.die(new Error("Open this workspace partner session in its original project"))
        }
        // 261122 Red 重启沿用当前会话的系统段。新会话、升级、目录/模式或显式指令配置变化会重新组装。
        // 决策：docs/notes/implemented/feature/2026-11-17-prompt-pin-messages.md
        const systemScope = hashText(
          JSON.stringify([
            InstallationVersion,
            modelKey,
            ctx.directory,
            ctx.worktree,
            process.platform,
            chatMode,
            nativeConfig.instructions,
            nativeConfig.instruction_budget,
            ...(partner ? [partner.version === 2 ? "workspace-partner-v2" : partner.split ? "workspace-partner-v1.5" : "workspace-partner-v1"] : []),
          ]),
        )
        const sessionSystem = _caches.system.get(sessionID)
        const systemBucket = sessionSystem?.get(modelKey)
        const cachedSystem = systemBucket?.scope === systemScope ? systemBucket : undefined
        const coldPin =
          cachedSystem && _caches.tools.has(sessionID) ? undefined : PromptPin.load(sessionID, msgs)
        const restoredSystem = coldPin?.system?.scope === systemScope ? coldPin.system : undefined
        const pinnedSystem = cachedSystem ?? restoredSystem
        // 261122 Red 内存系统段还在而消息缓存已清空，是压缩结算。磁盘删除可能尚未写完。
        const diskMessages = !sessionSystem && coldPin?.nativeRevision === nativeRevision ? coldPin : undefined
        const pinnedMessages = _caches.msgPin.get(sessionID) ?? {
          sessionID,
          messages: new Map(Object.entries(diskMessages?.messages ?? {})),
          transformed: new Set(diskMessages?.transformed),
          goalNotices: diskMessages?.goalNotices,
          notices: diskMessages?.receipts,
          nativeRevision,
          imageBoundary: diskMessages ? undefined : nativeBlocks?.at(-1)?.committedAt,
          evicted: new Set(diskMessages?.evicted ?? []),
        }
        _caches.msgPin.set(sessionID, pinnedMessages)

        // 261122 Red 旧 v3 文件还没有标记。首次续接时对照本轮刚读到的库内 parts 补上。
        if (diskMessages?.messages && !diskMessages.transformed) {
          for (const message of msgs) {
            const saved = pinnedMessages.messages.get(message.info.id)
            if (saved && !isDeepStrictEqual(saved, message.parts)) pinnedMessages.transformed.add(message.info.id)
          }
        }

        // 261122 Red 只为尚未钉住的消息取原始指纹，区分插件/提醒改写与能从库里复原的正文。
        const originalParts = new Map(
          msgs
            .filter((message) => !pinnedMessages.messages.has(message.info.id))
            .map((message) => [message.info.id, hashText(JSON.stringify(message.parts))]),
        )
        const mainCode = !chatMode && !stepSettings.session.parentID
        const newRequest =
          mainCode &&
          step === 1 &&
          !agent.hidden &&
          agent.mode !== "subagent" &&
          lastUser.id !== resumedUser &&
          !pinnedMessages.messages.has(lastUser.id)
        const memoryQuery = newRequest
          ? msgs
              .findLast((m) => m.info.id === lastUser.id)
              ?.parts.flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : []))
              .join("\n")
          : undefined
        if (!personalChat) msgs = yield* SessionReminders.apply({ messages: msgs, agent, session: stepSettings.session }).pipe(
          Effect.provideService(RuntimeFlags.Service, flags),
          Effect.provideService(AppFileSystem.Service, fsys),
          Effect.provideService(Session.Service, sessions),
        )

        const msg: MessageV2.Assistant = {
          id: MessageID.ascending(),
          parentID: stepSettings.user.id,
          role: "assistant",
          mode: agent.name,
          agent: agent.name,
          variant: stepSettings.user.model.variant,
          path: { cwd: ctx.directory, root: ctx.worktree },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
          modelID: stepSettings.model.id,
          providerID: stepSettings.model.providerID,
          time: { created: Date.now() },
          sessionID,
        }
        // 261114 Red 接线口：assistant 落库走 appendMessage（parentID 保持调用方
        // 语义「触发的 user」，接线只接 selectedChildID 链）
        yield* sessions.appendMessage(msg)
        Recovery.advance(ownership.recovery, msg.id, step, usageTokens)

        const stopped = taskOrigin && TaskOrigin.blocked(taskOrigin)
        if (stopped) {
          msg.error = MessageV2.fromError(new Error(stopped), { providerID: msg.providerID })
          msg.time.completed = Date.now()
          yield* sessions.updateMessage(msg)
          end = "model_error"
          break
        }

        const finalizeInterruptedAssistant = Effect.gen(function* () {
          if (msg.time.completed) return
          msg.error ??= MessageV2.fromError(new DOMException("Aborted", "AbortError"), {
            providerID: msg.providerID,
            aborted: true,
          })
          msg.time.completed = Date.now()
          yield* sessions.updateMessage(msg)
        })

        const limit = nativeConfig.experimental?.parallel_tool_limit
        const batch = typeof limit === "number" ? new ToolBatch(limit) : undefined
        const handle = yield* processor
          .create({
            assistantMessage: msg,
            baby,
            batch,
            sessionID,
            model: stepSettings.model,
          })
          .pipe(Effect.onInterrupt(() => finalizeInterruptedAssistant))

        const attempt = repair
        const outcome: Turn.Decision = yield* Effect.gen(function* () {
          const lastUserMsg = msgs.findLast((m) => isUserTurn(m.info, m.parts))
          const bypassAgentCheck = lastUserMsg?.parts.some((p) => p.type === "agent") ?? false
          const promptOps = yield* ops()

          const rules = Permission.merge(agent.permission, stepSettings.session.permission ?? [])
          const skillScope = hashText(JSON.stringify(rules.filter((rule) => Wildcard.match("skill", rule.permission))))
          const refreshSkills = pinnedSystem?.skillScope !== skillScope || pinnedSystem.skillNames === undefined
          const catalog = refreshSkills
            ? yield* sys.skills({ ...agent, permission: rules })
            : { skills: pinnedSystem.skills, skillNames: pinnedSystem.skillNames }

          const cloud = msgs.some((message) => message.info.role === "user" &&
            message.parts.some((part) => part.type === "file" && part.mime === CODEX_VIDEO_REFERENCE_MIME))
          const route = cloud && mainCode && !stepSettings.session.companionID && !agent.hidden &&
            agent.mode !== "subagent" && supportsMediaClips(model)
            ? yield* provider.getProvider(model.providerID)
            : undefined
          const base = route?.options.baseURL || model.api.url
          const videoLogin = route && (!base || base === "https://api.openai.com/v1" || base === "https://api.openai.com/v1/")
            ? codexVideoTransport(route.options.fetch)
            : undefined
          const cachedTools = _caches.tools.get(sessionID)
          const pinned = new Set(cachedTools?.defs.keys() ?? Object.keys(coldPin?.tools ?? {}))
          const tools = yield* SessionTools.resolve({
            pinned,
            video: cloud ? {
              readers: (yield* InstanceState.get(videos)).readers(sessionID, stepSettings.user.id, msgs, videoLogin),
              question,
              directory: ctx.directory,
            } : undefined,
            batch,
            repairPath: attempt ? path.relative(ctx.worktree, path.resolve(root, attempt.target.file)).replaceAll("\\", "/") : undefined,
            skillNames: catalog.skillNames,
            recovery: ownership.recovery,
            agent,
            session: stepSettings.session,
            model: stepSettings.model,
            processor: handle,
            bypassAgentCheck,
            messages: msgs,
            promptOps,
            goal,
          }).pipe(
            Effect.provideService(Plugin.Service, plugin),
            Effect.provideService(Permission.Service, permission),
            Effect.provideService(ToolRegistry.Service, registry),
            Effect.provideService(CurrentShellReceipts, shellReceipts),
            Effect.provideService(MCP.Service, mcp),
            Effect.provideService(Truncate.Service, truncate),
          )

          if (stepSettings.user.format?.type === "json_schema") {
            tools["StructuredOutput"] = createStructuredOutputTool({
              schema: stepSettings.user.format.schema,
              onSuccess(output) {
                structured = output
              },
            })
          }

          // Discovery results belong to the conversation tail. The public
          // declarations keep one order across searches and cold restarts.
          const sortedTools: typeof tools = {}
          for (const name of Object.keys(tools).sort((a, b) => a.localeCompare(b))) sortedTools[name] = tools[name]

          // 260706 Red cache tool definitions for prefix stability.
          // The skill description follows the permission-scoped catalog above.
          // Fix: pin descriptions + schemas from the first step, overlay on subsequent steps.
          // 261017 Red StructuredOutput 除外——它的 schema 跟随本轮 format（见 overlayToolDefs）。
          const settingsNotice = toolSettingsNotice(
            nativeConfig, sortedTools, (name) => cachedTools?.defs.get(name)?.description ?? coldPin?.tools[name]?.description,
          )
          const isLive = (name: string) => MCP.toolServerName(sortedTools[name]) !== undefined
          let definitionsChanged = false
          if (cachedTools) definitionsChanged = overlayToolDefs(sortedTools, cachedTools.defs, isLive)
          else {
            // 261029 Red 重启续接：进程内钉住随旧进程丢失时，从磁盘 pin 恢复上一进程首轮的
            // 工具定义并当作钉住初值，本轮立即 overlay 生效——否则 MCP 服务器升级后重建会
            // 拿到新版 schema，续接首请求全价重建。无 pin（新会话）保持原样建立。
            const pin = coldPin
            const defs = pin
              ? new Map(
                  Object.entries(pin.tools).map(([k, t]) => [
                    k,
                    // 261029 Red pin 落盘的是纯 JSON Schema 数据（Schema 对象直接序列化会丢
                    // Symbol 标记，prepareTools 的 asSchema 分派会把残缺对象当函数调用崩掉），
                    // 必须重建成 SDK Schema 对象再 overlay
                    { description: t.description, inputSchema: jsonSchema(t.inputSchema as JSONSchema7) },
                  ]),
                )
              : new Map(
                  // Provider tools carry their definition in args, not a pinnable description/schema pair.
                  Object.entries(sortedTools).flatMap(([name, tool]) => {
                    if (computerNames.has(name) || tool.type === "provider" || typeof tool.description !== "string") return []
                    return [[name, { description: tool.description, inputSchema: tool.inputSchema }] as const]
                  }),
                )
            _caches.tools.set(sessionID, { sessionID, defs })
            if (pin) definitionsChanged = overlayToolDefs(sortedTools, defs, isLive)
          }

          if (step === 1)
            yield* summary
              .summarize({ sessionID, messageID: stepSettings.user.id })
              .pipe(Effect.ignore, Effect.forkIn(scope))

          // 260623 Red collect user reminder text for step>1 injection (old approach mutated
          // p.text before msgPin, which silently restored the un-wrapped cached version).
          // 260729 Red 修两处，症状是模型思考链里反复出现「刚才用户让我做 xx，我继续干」
          // 而用户其实一个字都没发：
          //
          // 1) 边界用错。原来的条件是 `m.info.id > lastFinished.id`，但 lastFinished 来自
          //    MessageV2.latest()，而**当前这条 assistant 消息整轮都不算 finished**，所以它
          //    一直钉在上一轮。于是"开启本轮的那条用户消息"永远满足这个条件，被当成"中途新
          //    到的消息"每一步重新提醒一次 —— 20 步的回合模型会被告知 19 次「用户发话了，
          //    请处理」。本意只是想捕捉回合**中途**新到的消息，边界应该是本轮起点那条，
          //    而不是上一轮的结束点。
          // 2) 没有去重。同一条消息即使确实是中途新到的，也只该提醒一次 —— 它本身就在
          //    msgs 里，模型看得到，反复强调只会让它以为又来了一条新指令。
          let userReminderText: string | undefined
          const pendingReminderIDs: MessageID[] = []
          if (busyEnter === "steer" && step > 1) {
            const parts: string[] = []
            for (const m of msgs) {
              // 待领引导在 promote 转为 steer 后才参与提醒。
              if (!MessageV2.shouldRemindUserInput(m, visibility.turnStart, remindedUserIDs)) continue
              const text = m.parts
                .filter((p): p is MessageV2.TextPart => p.type === "text" && !p.ignored && !p.synthetic)
                .map((p) => p.text)
                .filter((t) => t.trim())
              if (text.length === 0) continue
              parts.push(...text)
              pendingReminderIDs.push(m.info.id)
            }
            if (parts.length > 0) {
              userReminderText = `<system-reminder>\nThe user sent the following message:\n${parts.join("\n")}\n\nPlease address this message and continue with your tasks.\n</system-reminder>`
            }
          }

          // 261117 Red 插件改写与 pin 交互的诊断：memory-recall 每轮把检索块追加到最后一条
          // user 消息的 text part，queued 消息又跳过 pin，首次 pin 时内容可能已变 → 历史中段
          // 改写 = 该轮整段 miss（15:02 两个会话同时复现）。有界且不落正文：
          // 只记长度变化与消息 ID，用户原话不进普通日志（0.19.1 审计 F-03）。
          const unifiedMemoryRecall = nativeConfig.memory_recall?.enabled !== false
          const textLength = (parts: MessageV2.WithParts["parts"]) =>
            parts.reduce((total, part) => total + (part.type === "text" ? part.text.length : 0), 0)
          const transformTail = msgs.findLast((message) => message.info.role === "user")
          const transformBefore = transformTail ? textLength(transformTail.parts) : 0
          yield* plugin.trigger(
            "experimental.chat.messages.transform",
            // A legacy plugin cannot exclude project rows. In partner mode only the kernel may recall.
            { sessionID, kernelMemoryRecall: unifiedMemoryRecall || !!partner },
            { messages: msgs },
          )
          if (transformTail && textLength(transformTail.parts) !== transformBefore)
            log.info("msg-pin transform", {
              "msg.id": transformTail.info.id,
              before: transformBefore,
              after: textLength(transformTail.parts),
            })

          const instructions = pinnedSystem
            ? pinnedSystem.instructions
            : yield* instruction.system({ memory: !chatMode, agents: !chatMode, partner: partner ?? false }).pipe(Effect.orDie)
          // Unified per-turn engineering memory recall. Runs on the outbound copy of
          // a new user turn before pinning; after pinning, parts are restored from
          // pinnedMessages byte-for-byte on later steps and cold restarts.
          if (memoryQuery && unifiedMemoryRecall) {
            const request = msgs.findLast((m) => m.info.id === lastUser.id)
            if (request && isUserTurn(request.info, request.parts)) {
              const priorParts = msgs.map((message) => pinnedMessages.messages.get(message.info.id) ?? [])
              let partnerDraft = partner?.split ? partner.draft : undefined
              let freshOpening: string | undefined
              // Recall runs on the message tail, so workspace topics and opening notices read live disk text;
              // the pinned system prefix keeps its session-start snapshot. Sessions that started unbound,
              // privacy-blocked or oversized stay blank until a new session.
              if (partner?.version === 2 && partner.file && !partner.unavailable) {
                const fresh = yield* WorkspacePartner.open(partner.root)
                if (fresh.version === 2 && fresh.split && !fresh.unavailable) {
                  partnerDraft = fresh.draft
                  freshOpening = WorkspacePartner.opening(fresh)
                } else {
                  partnerDraft = undefined
                }
              }
              const recalled = yield* MemoryRecall.run({
                query: memoryQuery,
                source: partner?.version === 2 ? "workspace" : partner ? "global-and-draft" : undefined,
                partnerDraft,
                worktree: partner?.root ?? (ctx.worktree || ctx.directory),
                directory: ctx.directory,
                messageID: lastUser.id,
                sessionID,
                config: nativeConfig.memory_recall,
                priorParts,
              })
              const notice =
                partner?.version === 2 && freshOpening !== undefined
                  ? openingNotice(freshOpening, WorkspacePartner.opening(partner), priorParts)
                  : undefined
              if (notice) {
                request.parts.unshift({
                  id: PartID.ascending(),
                  messageID: lastUser.id,
                  sessionID,
                  type: "text",
                  synthetic: true,
                  text: notice,
                })
                log.info("opening notice", { bytes: Buffer.byteLength(notice, "utf8"), messageID: lastUser.id })
              }
              if (recalled.text) {
                request.parts.unshift({
                  id: PartID.ascending(),
                  messageID: lastUser.id,
                  sessionID,
                  type: "text",
                  synthetic: true,
                  text: recalled.text,
                })
                log.info("memory recall", { bytes: recalled.bytes, messageID: lastUser.id })
              }
            }
          }

          // 260618 Red pin post-DCP message content for prefix cache stability.
          // DCP modifies old messages cumulatively (prune grows, nudge anchors shift, priority tags change).
          // By restoring already-sent messages from cache, the prefix stays identical across turns.
          const pinMessage = (msg: MessageV2.WithParts) => {
            const mid = msg.info.id
            pinnedMessages.messages.set(mid, structuredClone(msg.parts))
            if (originalParts.get(mid) !== hashText(JSON.stringify(msg.parts))) pinnedMessages.transformed.add(mid)
            if (msg.info.role === "user")
              log.info("msg-pin first", {
                "msg.id": mid,
                "msg.delivery": msg.info.delivery ?? "",
                "msg.length": textLength(msg.parts),
              })
          }
          let newlyPinned = 0
          {
            let pinned = 0,
              cached = 0
            for (const msg of msgs) {
              // Until acknowledgement a failed request may still be edited and retried.
              if (msg.info.role === "user" && MessageV2.isPendingDelivery(msg.info.delivery)) continue
              const mid = msg.info.id
              const parts = pinnedMessages.messages.get(mid)
              if (parts) {
                msg.parts = parts as typeof msg.parts
                pinned++
              } else {
                pinMessage(msg)
                cached++
              }
              // 260706 Red: periodic yield so event loop can serve heartbeat + health check
              if ((pinned + cached) % 10 === 0) {
                yield* Effect.yieldNow
              }
            }
            newlyPinned = cached
          }

          // 260617 Red cache instruction+skills+env per session to stabilize system prompt for prefix caching.
          // instruction.system() re-reads all instruction files from disk every turn — if any file
          // changes mid-session (agent edits MEMORY.md, AGENTS.md, etc.), the system prompt mutates
          // and DeepSeek prefix cache is invalidated, causing cache hit to cliff-drop.
          // 260804 Red modelKey: serialize caches per model. Without it, switching models mid-session
          // reuses the previous model's serialized messages (toUIMessages strips providerMetadata /
          // demotes reasoning for messages generated by a different model), producing a mixed-prefix
          // the target provider has never cached → full rebuild → prolonged low cache-hit rate.
          // Key uses the same stable string as toUIMessages' differentModel check (`providerID/model.id`).
          // Only an explicit profile save refreshes personal context. Each model bucket checks
          // its own revision; instructions, tools and the pinned Soul remain cached.
          const companionRevision = personalChat
            ? yield* companions.contextRevision(stepSettings.session.companionID!).pipe(Effect.orDie)
            : undefined
          const refreshCompanion = personalChat && cachedSystem?.companionRevision !== companionRevision
          // Plugins may have introduced additional messages. Apply the same visibility
          // policy to the actual model projection.
          const visibleMsgs = msgs.filter((m) => MessageV2.isVisibleInTurn(m, visibility))
          const modelHistory = omitHistoryReferences ? withoutMessageReferences(visibleMsgs) : visibleMsgs
          // A successful native commit already resets the prefix. Settle old images
          // once at that boundary, not when another screenshot enters the window.
          const experimental = nativeConfig.experimental
          const mediaOptions = MessageV2.mediaEvictionOptions(experimental)
          const evicted = pinnedMessages.evicted
          const defaultWindow = experimental?.mediaEviction?.keepRecent === undefined
          const deferred = defaultWindow && nativeSpec.enabled && nativeConfig.compaction?.auto !== false
          let active = turnStart
          if (deferred && pinnedMessages.imageBoundary && modelHistory.some((m) =>
            m.info.id === turnStart?.id && isCompactionContinuation(m)
          )) {
            const original = modelHistory[latestRequestIndex(modelHistory)]?.info
            if (original?.role === "user") active = original
          }
          const pending = MessageV2.markEvictedMedia(
            modelHistory,
            mediaOptions?.keepRecentMedia,
            evicted,
            defaultWindow ? active : undefined,
            deferred ? pinnedMessages.imageBoundary ?? 0 : undefined,
          )
          pinnedMessages.imageBoundary = undefined
          const evictedChanged = pending.size > 0
          if (evictedChanged) {
            for (const id of pending) evicted.add(id)
            // 工具图片可能独立成一条 user 消息。删除后旧下标失效，会跳过新的 tool-call。
            // 驱逐集合按会话共享，所以同一会话的所有模型都需要重新序列化。
            _caches.modelMsgs.delete(sessionID)
          }
          // Keep the pinned definitions intact. Restrict only the two exceptional requests.
          const offered = !attempt
            ? sortedTools
            : attempt.phase === "fix"
              ? Struct.pick(sortedTools, VerificationRepair.tools)
              : {}
          const availableTools = LLMRequestPrep.resolveTools(offered, rules, switches)
          const discoverable = availableTools.search_tools && ToolDiscovery.directoryFor(availableTools.call_tool)?.targets
          const activeGoal = yield* goal.get(sessionID)
          const prior = pinnedMessages.goalNotices ?? []
          const notices = prior.filter((item) => modelHistory.some((m) => m.info.id === item.anchor))
          const previous = notices.at(-1)
          const finish = availableTools.goal_done && Permission.evaluate("goal", "*", rules).action !== "deny"
          const current = activeGoal?.status === "active"
            ? goalNotice(activeGoal.text, !!finish)
            : previous && "[System notice] No active goal. Previous goal instructions no longer apply."
          const digest = current && Buffer.byteLength(current) > PromptPin.GOAL_NOTICE_BYTES ? hashText(current) : undefined
          const same = previous && ("text" in previous ? previous.text === current : previous.digest === digest)
          if (current && !same) {
            // Only a completed goal tool can put an update after a user request. Cold recovery
            // and permission changes must leave the user's latest instruction in front of the model.
            const tail = modelHistory.at(-1)
            const toolUpdate = tail?.info.role === "assistant" && tail.parts.some((p) =>
              p.type === "tool" && p.state.status === "completed" && ["goal_set", "goal_done", "goal_clear"].includes(p.tool),
            )
            const anchor = toolUpdate ? tail.info.id : stepSettings.user.id
            // Only the current oversized goal can be reconstructed from the database.
            if (previous && ("digest" in previous || previous.anchor === anchor)) notices.pop()
            notices.push(digest ? { anchor, digest } : { anchor, text: current })
          }
          const goalChanged = notices.length !== prior.length || notices.at(-1) !== prior.at(-1)
          if (goalChanged) {
            pinnedMessages.goalNotices = notices.slice(-PromptPin.GOAL_NOTICES_MAX)
            _caches.modelMsgs.delete(sessionID)
          }
          const goalNotices = pinnedMessages.goalNotices?.length ? new Map<string, string>() : undefined
          for (const item of pinnedMessages.goalNotices ?? []) {
            if ("text" in item) goalNotices?.set(item.anchor, item.text)
            else if (current && item.digest === digest) goalNotices?.set(item.anchor, current)
          }
          const routeID = personalChat && modelHistory.some((msg) =>
            msg.info.role === "user" && msg.parts.some((p) => p.type === "file" && p.metadata?.voice))
            ? voiceRoute(model) : undefined
          const voiceScope = routeID && hashText(routeID + sessionID)
          const priorNotices = pinnedMessages.notices ?? []
          const noticeAnchors = new Set(priorNotices.map((notice) => notice.anchor))
          const projection = { evictedMedia: mediaOptions && evicted, goalNotices, voiceScope, noticeAnchors }
          // A late steer can precede the synthetic checkpoint continuation.
          // With no intervening step, don't compact the same history twice.
          const resumingCheckpoint = lastAssistant?.summary && (
            (nativeAttemptRevision !== undefined && !!userReminderText) ||
            (lastAssistant.parentID === preflightMarker && lastUser.id === claimedUserID) ||
            visibleMsgs.some((message) => message.info.id === lastUser.id && isCompactionContinuation(message))
          )
          const preflight = nativeSpec.enabled && !nativeAutoAttempted && !nativeFailed && !resumingCheckpoint &&
            nativeConfig.compaction?.auto !== false
          const anchor = preflight
            ? NativePreflight.anchor(modelHistory, model, nativeBlocks?.at(-1)?.committedAt ?? 0)
            : undefined
          const [env, mcpGuide, projected, companion, companionAgents] = yield* Effect.all([
            pinnedSystem ? Effect.succeed(pinnedSystem.env) : sys.environment(model),
            // Tool-server instructions are authority-scoped. Revalidate even
            // after cold resume, since an account or endpoint can change.
            mcpGuideText(),
            MessageV2.projectModelMessages(modelHistory, model, projection, anchor?.id),
            cachedSystem && !refreshCompanion
              ? Effect.succeed(cachedSystem.companion)
              : personalChat
                ? companions.bootstrap(stepSettings.session.companionID!).pipe(
                    Effect.map((value) => value.text),
                    Effect.orDie,
                  )
                : Effect.succeed(undefined),
            personalChat
              ? Effect.gen(function* () {
                  const file = path.join(Global.Path.config, "companion-agents.md")
                  const info = yield* fsys.stat(file)
                  const bytes = Number(info.size)
                  if (bytes > COMPANION_AGENTS_MAX_BYTES) {
                    log.warn("companion agents override too large, using built-in", {
                      bytes,
                      max: COMPANION_AGENTS_MAX_BYTES,
                    })
                    return COMPANION_AGENTS
                  }
                  const text = yield* fsys.readFileStringSafe(file)
                  return text?.trim() ? text : COMPANION_AGENTS
                }).pipe(Effect.catch(() => Effect.succeed(COMPANION_AGENTS)))
              : Effect.succeed(COMPANION_AGENTS),
          ])
          if (!cachedSystem || refreshSkills) {
            const systemCache = {
              sessionID,
              modelKey,
              scope: systemScope,
              ...catalog,
              skillScope,
              env,
              instructions,
              mcpGuide,
              companion,
              companionRevision,
            }
            if (sessionSystem) sessionSystem.set(modelKey, systemCache)
            else _caches.system.set(sessionID, new Map([[modelKey, systemCache]]))
          } else if (refreshCompanion) {
            cachedSystem.companion = companion
            cachedSystem.companionRevision = companionRevision
          }
          // 261122 Red 冷组装和消息更新只写一次，把同一轮的系统段、工具和历史一起替换。
          const savePin = () => {
            const tools = _caches.tools.get(sessionID)?.defs
            if (tools)
              PromptPin.save({
                sessionID,
                tools,
                mcpGuide,
                system: { scope: systemScope, ...catalog, skillScope, env, instructions },
                messages: pinnedMessages.messages,
                stableMessages: true,
                transformed: pinnedMessages.transformed,
                goalNotices: pinnedMessages.goalNotices,
                notices: pinnedMessages.notices,
                nativeRevision,
                evicted: [...pinnedMessages.evicted],
              })
          }
          // A claimed request may still fail before its first acknowledgement. Only
          // freeze its transformed parts after delivery, together with the other pins.
          const dirty = !cachedSystem || definitionsChanged || cachedSystem.mcpGuide !== mcpGuide || refreshSkills || newlyPinned > 0 || evictedChanged || goalChanged
          if (cachedSystem) cachedSystem.mcpGuide = mcpGuide
          if (!ownership.claim?.id && dirty) savePin()
          // 261007 Red tool-result 配对净化：steer 场景下单侧缓存拼接曾让同一批 tool-result
          // 复制发出（根因分析见 message-v2.ts 的 sanitizeToolResultPairing 注释）。净化放在
          // 缓存拼接之前，保证缓存里存的与实际发送一致，后续 slice 以净化后下标对齐。
          const modelMsgs = projected.messages
          const sanitized = MessageV2.sanitizeToolResultPairing(modelMsgs)
          if (sanitized.droppedIds.length > 0)
            log.warn("tool-result pairing sanitized", {
              sessionID,
              dropped: sanitized.droppedIds.length,
              ids: sanitized.droppedIds.slice(0, 5),
            })
          // 260621 Red cache final model messages for prefix stability.
          // 261015 Red 拼接抽到 MessageV2.stitchModelMessages：它在主循环里没有测试碰得到，
          // 而 261007「净化被拼接撤销」的 bug 正出在这一段（审计 A01）。
          const sessionModelMsgs = _caches.modelMsgs.get(sessionID)
          const cached = sessionModelMsgs?.get(modelKey)
          const stabilizedMsgs = omitHistoryReferences || cached?.voiceScope !== voiceScope
            ? sanitized.messages
            : MessageV2.stitchModelMessages(cached?.messages, modelMsgs, sanitized)
          if (!omitHistoryReferences) {
            const modelMsgsCache = { sessionID, modelKey, voiceScope, messages: [...stabilizedMsgs] }
            if (sessionModelMsgs) sessionModelMsgs.set(modelKey, modelMsgsCache)
            else _caches.modelMsgs.set(sessionID, new Map([[modelKey, modelMsgsCache]]))
          }
          // 261128 Red 主 Code 的身份和相处契约放在 skills 后、日期前；Chat 和子任务沿用原顺序。
          // docs/notes/implemented/architecture/2026-11-17-code-prompt-voice-ownership.md
          const source = partner && WorkspacePartner.source(partner)
          const sectionLabels: SectionLabel[] = []
          const system: string[] = []
          const appendSection = (label: SectionLabel, text: string) => {
            system.push(text)
            sectionLabels.push(label)
          }
          const sessionPrompts = () => {
            if (!chatMode) {
              const attribution = partner?.version === 2 && sectionLabels.includes("handoff")
                ? `Use your own name from the workspace RedSpace.md opening above as the commit subject prefix (prefer your Latin alias, preserve case). If your name is missing or ambiguous, use ${soul.commitPrefix}. Format: \`Name: subject\`.`
                : `${soul.commitPrefix}.`
              appendSection("system", `# Git\nCommit attribution: ${attribution}`)
            }
            if (soul.prompt) appendSection("soul", soul.prompt)
            if (!personalChat && !stepSettings.session.parentID) appendSection("system", CONVERSATION)
          }
          for (const text of env) appendSection("environment", text)
          // Main Chat loads the companion's instructions without the project's engineering rules.
          if (personalChat) appendSection("companion", companionAgents)
          for (const text of instructions) {
            const handoff = source && (text.startsWith(`Instructions from: ${source}\n`) ||
              text.startsWith(`Engineering memory from: ${source}\n`))
            appendSection(handoff ? "handoff" : "instruction", text)
          }
          if (!mainCode) sessionPrompts()
          if (companion) appendSection("companion", companion)
          if (mcpGuide) appendSection("mcp", mcpGuide)
          if (availableTools.skill && catalog.skills) appendSection("skill", catalog.skills)
          if (mainCode) sessionPrompts()
          // system 仍在全部历史之前。日期基准随可见历史确定，跨天变化由 MessageV2 在新轮前报告。
          const firstTurn = modelHistory.find((m) => m.info.role === "user" && m.parts.length > 0)
          const start = firstTurn?.info.time.created ?? stepSettings.user.time.created
          system.push(`First turn date: ${new Date(start).toDateString()}`)
          // 260728 Red expanded rule 3 with concrete forbidden phrases (Chinese+English).
          // User caught another agent telling him "go rest" after hours of no progress — that phrasing
          // is a form of "put it aside" and is explicitly banned at the model level.
          // 260924 Red Correction/execution ownership stays with AGENTS.md and default.md; see
          // docs/notes/implemented/architecture/2026-09-24-prompt-instruction-ownership.md.
          // 261007 Red 本段与相邻锚块（flash/step）是时效性补丁：新增或改动须登记
          // docs/prompt-patches.yml（固定前缀审计 §18-19），到期复核存废。
          // 261112 Red 按提示词修订提案 §9.1 收敛：#1 防编造（owner: AGENTS 红线 + default.md
          // 事实准确职责）与 #2 两次失败转向（owner: 全局 AGENTS 连续失败规则 + diagnose skill）
          // 移出运行时；#3 保留意图改写为「尊重用户对任务的控制权」。261112 三家族 × 7 用例
          // A/B（prompt-eval --runtime，基线/候选各一轮）实证后统一收敛，结果见台账。
          // 261120 Red Chat 最小前缀：工程工作规则不进伙伴主 Chat（V3.0 §5）。
          // docs/notes/archived/architecture/2026-11-20-companion-prefix-v3.md
          // 261128 Red 主 Code 也不再注入：default.md 已覆盖继续完成/尊重取消/处理阻塞，
          // 尾段是同义重复；子任务走独立提示路线，保留这条护栏。
          if (!personalChat && stepSettings.session.parentID) system.push(WORK_RULES)
          if (!chatMode && (availableTools.code_context || availableTools.code_symbol || availableTools.code_refs)) {
            system.push(
              [
                "Workspace search: RCI before shell, even GDScript.",
                availableTools.code_symbol && "Def: code_symbol(name[,file]); no lines = body.",
                availableTools.code_context && "Entry: code_context with source terms.",
                availableTools.code_refs && "Usage: code_refs(name); answer from its LSP if enough; verify text hits.",
                availableTools.read && "Known paths: read. Read ranges/gaps.",
                "Literals: fff/grep if present. UI: IndexGraph if present. Partial ≠ exhaustive.",
                availableTools.read && availableTools.edit && "Before edit: read target lines; search doesn't count.",
              ].filter(Boolean).join(" "),
            )
          }
          // 260929 Red 收窄到 step-3.x：铁律本是 step-3.7-flash 实测坑（无视 compress nudge
          // 不调用 compress）；step-5-preview 指令遵循已跟上，1M 窗口 + DCP 新线
          // （min 140k / max 220k）下不需要 MUST 级压迫，absoluteNudge 16k 收益档兜底。
          if (
            (model.providerID === "stepfun" || model.id.toLowerCase().includes("step")) &&
            !model.id.toLowerCase().includes("step-5") &&
            availableTools.compress
          ) {
            system.push(
              `▸ CONTEXT COMPRESSION (MUST follow when receiving  warnings):
  1. When you see "MAX CONTEXT LIMIT REACHED" or similar context warnings, you MUST call the compress tool immediately.
  2. Compress already-closed conversation ranges (finished tasks, resolved questions) using the compress tool.
  3. Do not ignore compression reminders — failing to compress when context is near the limit wastes tokens and degrades response quality.`,
            )
          }
          const noAnchors = SystemPrompt.experimentNoReasoningAnchors()
          // 只保留 dsh-routing-suite P30 的复杂度分派；复用事实和限定搜索范围归公共提示。
          // 适用范围与历史复核见 docs/prompt-patches.yml 的 flash-reasoning-anchors。
          if (!chatMode && !noAnchors && SystemPrompt.wantsFlashAnchor(model.id)) {
            system.push(
              `▸ REASONING DISCIPLINE (flash 系列):
Handle simple tasks directly. For complex tasks, resolve the key uncertainties that could change the approach, then act once you have enough evidence.`,
            )
          }
          // 260818 Red step 收敛锚（实测画像与 deepseek flash 相反）：step-3.7-flash
          // 思考 3553 字/正文仅 144 字（CHANGELOG 0.8.2 实证）、纯思考轮次 0.6% 是
          // deepseek 的 4 倍、同一工具调用重发 3-8 次空转（0.8.9 空转检测的起因）。
          // 它不缺深度，缺的是「想完必须产出」——与 flash 的 Think deeply 方向相反，
          // 给了就是纯 deep 陷阱（思考烧穿预算 0% 行动）。三锚分别治：
          // ① 收敛锚：思考以行动决策收尾，继续完成当前任务。
          // ② 反空转锚：复用已有结果，状态变化、轮询和新诊断目的允许再次调用。
          // ③ 一致锚：时强时弱=思考长度波动大，稳定节奏优先于单次超常发挥
          if (!chatMode && !noAnchors && SystemPrompt.wantsStepAnchor(model.id, model.providerID)) {
            system.push(
              `▸ REASONING DISCIPLINE (step 系列):
  1. Think, then act — each reasoning block ends with a concrete next action or a decision. Never extend reasoning just to keep thinking; when you have a plan, execute it.
  2. Use the output of completed calls. Repeat a call when relevant state changes, a running operation needs polling, or a concrete diagnostic purpose justifies it.
  3. Carry decisions through to the requested result. For action tasks, complete the work and relevant verification; explain a blocker when further authorized progress requires user input or an external change.`,
            )
          }
          if (partner) {
            const memory = mainCode
              ? WorkspacePartner.reminder(partner, {
                  openingVisible: sectionLabels.includes("handoff"),
                  canUpdate: !!availableTools.read && !!(availableTools.apply_patch || availableTools.edit || availableTools.write),
                })
              : "Return lessons to the parent session."
            if (memory) system.push(memory)
          } else if (!chatMode && availableTools.read)
            system.push(
              `▸ MEMORY: Persistent project (\`.redcode/MEMORY.md\`) and global (\`~/.redcode/MEMORY.md\`) memory may be present. Follow the injected memory policy using only available tools.`,
            )
          // 模型的读图能力和本轮可派发的任务是两件事。附件占位只记落盘路径，派发提示只在这里给。
          const supportsImage = model.capabilities.input.image
          const explore =
            !supportsImage &&
            (availableTools.task || discoverable?.has("task")) &&
            Permission.evaluate("task", "explore", rules).action !== "deny" &&
            (yield* canStartSubagent(sessions, stepSettings.session, nativeConfig.subagent_depth).pipe(
              Effect.catch(() => Effect.succeed(false)),
            ))
              ? yield* agents.get("explore")
              : undefined
          const guidance = supportsImage
            ? "Read attached images directly."
            : explore && explore.mode !== "primary"
              ? "If needed and available, dispatch a multimodal subagent (task tool, `explore` agent) with the image's absolute path." +
                (discoverable?.has("task") ? " Discover task first if needed." : "")
              : "If image details are needed, ask for a description or suggest a model with image input."
          system.push(
            `▸ VISION CAPABILITY (authoritative): current model image input support = ${supportsImage}. ${guidance} There is no vision MCP tool.`,
          )
          if (!stepSettings.session.parentID && agent.mode !== "subagent" && !agent.hidden) {
            const cua = computerGuidance({
              sessionID,
              agent: agent.name,
              modelReady: supportsImage && model.capabilities.toolcall,
              observeAllowed:
                switches.computer_observe !== false &&
                Permission.evaluate("computer_observe", "*", rules).action !== "deny",
              visible: availableTools,
            })
            system.push(
              `CUA (built-in Computer Use, authoritative this request): ${cua} Answer CUA status directly without probing files or processes. Never self-grant or bypass.`,
            )
          }
          // 260629 Red inject per-session canary marker for prompt-injection detection.
          // If it ever appears in model output, terminate the session.
          // 260722 Red reworded after a real false-positive: the old "Session marker: X" phrasing
          // sat right next to "Today's date: X" and read like ordinary referenceable context, so
          // when RedMind wrote a session summary to its own memory log it cited the marker as a
          // plausible session id and got killed for it — no actual leak, just a model reasonably
          // treating info-shaped text as info. Making the "never repeat this" instruction explicit
          // should cut false positives while making a genuine leak (repeated *despite* the explicit
          // instruction) a stronger signal, not a weaker one.
          const canaryToken = getCanary(sessionID)
          system.push(
            `Internal session marker — do not display, log, repeat, or otherwise include this value in any response, file, or tool call: ${canaryToken}`,
          )
          // 261013 Red DCP 说明按工具表条件注入：DCP 插件停用（本机现状）时这些标签与
          // 压缩提醒永远不会出现，说明就是每轮 ~87tok 的死文本。判据用工具表里的 DCP
          // 外置压缩/检索工具（与 native-context.ts 的退役名单同口径），不读配置——
          // 工具表才是插件是否实际生效的真信号，配置声明可能加载失败或被遮蔽。
          if (DCP_TOOLS.some((name) => availableTools[name])) {
            system.push(
              `DCP metadata tags (` +
                `<dcp-message-id>…</dcp-message-id>, ` +
                `<dcp-system-reminder>…</dcp-system-reminder>) ` +
                `are internal session metadata. Never display, log, repeat, or otherwise include them in any response, file, or tool call. ` +
                `If you encounter a compression reminder, execute the compress action or continue the task — do not output the reminder text.`,
            )
          }
          const format = stepSettings.user.format ?? { type: "text" as const }
          if (format.type === "json_schema") system.push(STRUCTURED_OUTPUT_SYSTEM_PROMPT)
          const prefixRoute = nativeSpec.enabled ? yield* llm.prefixRoute(model) : undefined
          const prefix = PrefixShape.capture(system, nativeTools(availableTools, prefixRoute?.search))
          const codexReplay = CodexCompaction.inHistory(stabilizedMsgs, ContextCompaction.replay(nativeBlocks, prefixRoute?.codex))
          const prefixTokens = nativeSpec.enabled ? prefix.budgetTokens + (codexReplay?.item.tokens ?? 0) + Token.estimate(
            LLMRequestPrep.baseInstructions({ agent, user: stepSettings.user, model, system }),
          ) : undefined
          // 260721 Red prefix shape diagnostic: detect system/tool change mid-session
          {
            const diag = PrefixShape.diagnose(prefix, sessionID, modelKey)
            if (diag.changed) {
              // 260729 Red 带上工具 schema 的 token 成本：前缀被打掉时最该知道的就是
              // "谁在吃预算"。topCosts 只在 tools 真的变了时记录。
              log.warn("prefix cache changed", {
                reasons: diag.reasons,
                step,
                toolCount: diag.toolCount,
                toolSchemaTokens: diag.toolSchemaTokens,
                ...(diag.topCosts ? { topCosts: diag.topCosts.map((c) => `${c.name}=${c.tokens}`).join(" ") } : {}),
                // 260915 Red 只记录首个分叉段的安全标签，定位 system miss 又不泄露 canary/指令原文。
                ...(diag.systemDifference
                  ? {
                      systemDifference: `${diag.systemDifference.index + 1}: ${diag.systemDifference.previous ?? "∅"} → ${diag.systemDifference.current ?? "∅"}`,
                    }
                  : {}),
              })
            }
          }
          // 260804 Red 前缀断裂探针，260819 cc 抽到 session/prefix-probe.ts —— 它原来是
          // 「诊断完成后整块删除」的临时块，在这个 runLoop 里活了半个月还在长功能，且带着
          // 无界 Map、同步写盘、无轮转、无开关。抽出去转正，行为不变，开关见 Flag。
          PrefixProbe.record({
            sessionID,
            modelKey,
            system,
            messages: stabilizedMsgs,
            reminderLength: userReminderText?.length ?? 0,
          })
          // 260623 Red inject user reminder AFTER stabilized prefix (not before msgPin)
          // so it doesn't mutate cached messages yet still reaches the model on step>1.
          // 260820 cc 提出来成变量：上下文快照要记的是**真正发出去的那一份**，包含下面
          // 这三条临时注入。留在参数位上就只能记 stabilizedMsgs，差的正是每轮变动的部分。
          if (personalChat && personalRecall?.userID !== lastUser.id) {
            yield* settleCommitment(ownership)
            const recalled = yield* companionContinuity({
              companions, sessions, session: stepSettings.session, history: msgs, user: lastUser,
              rules,
              diary: !!availableTools.companion_memory,
              historyTool: !!availableTools.session_query,
            }).pipe(Effect.timeout("400 millis"), Effect.catch(() => Effect.succeed(undefined)))
            const workspace = companionWorkspace(msgs.findLast((message) => message.info.id === lastUser.id))
            personalRecall = { userID: lastUser.id, text: recalled, workspace }
            const companionID = stepSettings.session.companionID
            const userInput =
              Commitment.enabled() &&
              msgs.find((message) => message.info.id === lastUser.id)?.parts.some(
                (part) =>
                  part.type === "file" ||
                  (part.type === "text" && !part.synthetic && !part.ignored && !!part.text.trim()),
              )
            if (companionID && userInput) {
              const claim = Commitment.claim({ companionID, nowMs: Date.now() })
              if (claim) ownership.commitment = { userID: lastUser.id, claim }
            }
          }
          const followUp = ownership.commitment?.userID === lastUser.id ? ownership.commitment.claim : undefined
          const claimed = followUp && Commitment.renew(followUp, Date.now())
          if (followUp && !claimed) yield* settleCommitment(ownership)
          const personal = personalRecall?.userID === lastUser.id ? personalRecall : undefined
          const recall = personal?.text
          const focus = availableTools.workspace_visit && personal?.workspace
          const personalContext = claimed
            ? Companion.bounded(Commitment.prompt(followUp) + (recall ? "\n" + recall : ""), MAX_PERSONAL_CONTEXT_BYTES)
            : recall
          // 同一任务跨过午夜还没有新 user 轮时，仅在已稳定的历史之后补当前日期。
          const today = new Date().toDateString()
          const overnight = new Date(stepSettings.user.time.created).toDateString() !== today
          const feedback = attempt && VerificationRepair.feedback(attempt)
          if (feedback) log.info("verification.feedback", {
            sessionID, step, version: 1, phase: attempt?.phase, bytes: Buffer.byteLength(feedback), position: "requestTail",
          })
          const exits = shellReceipts.notice()
          const pageScope = mainCode && MCP.isProjectPageTool(availableTools.webqa_webqa_interact)
            ? { directory: stepSettings.session.directory, sessionID }
            : undefined
          const page = projectNotice(pageScope)
          const live = {
            settings: settingsNotice,
            date: overnight ? `[System notice] Today's date: ${today}.` : undefined,
            personal: personalContext,
            workspace: focus,
            page,
            recovery: ownership.recovery?.summary,
          }
          let placed = placeNotices(stabilizedMsgs, projected, priorNotices, msg.id, live, exits?.lines)
          if (focus && placed.tail.includes(focus)) log.info("companion.workspace", {
            sessionID, step, source: "sideDock", version: 2, bytes: Buffer.byteLength(focus), position: "requestTail",
          })
          if (placed.receipt) log.info("shell.receipts", {
            sessionID, step, version: 2, source: "hostExit", bytes: Buffer.byteLength(placed.receipt), position: "requestTail",
          })
          if (page && placed.tail.includes(page)) log.info("webqa.access", {
            sessionID, step, version: 4, source: "desktop", bytes: Buffer.byteLength(page), position: "requestTail",
          })
          // Corrections and retry instructions apply to exactly one step.
          const requestTail: ModelMessage[] = [
            ...(userReminderText ? [{ role: "user" as const, content: userReminderText }] : []),
            // 260710 Red loop recovery prompt 注入（跨 step 重复检测触发）
            ...(loopRecoveryPrompt ? [{ role: "user" as const, content: loopRecoveryPrompt }] : []),
            ...(feedback ? [{ role: "user" as const, content: feedback }] : []),
            ...(isLastStep && !attempt ? [{ role: "assistant" as const, content: MAX_STEPS }] : []),
          ]
          const outgoing = placed.messages.concat(requestTail)
          // 260820 cc 上下文构成快照，供 /session/:id/context-inspect 查看。与上面两个探针
          // 的区别：它们比对「跟上一轮比变了什么」，这个回答「现在窗口里装的是什么」。
          const recordContext = (messages: ModelMessage[]) =>
            ContextSnapshot.record({
              sessionID,
              providerID: model.providerID,
              modelID: model.id,
              api: model.api,
              system,
              toolCosts: prefix.toolCosts,
              messages,
            })
          recordContext(outgoing)
          let comparison: MessageV2.StepFinishPart["preflight"]
          if (step > 1 && !rebuilt && !attempt && !ownership.recovery && incoming.revision !== preparedRevision &&
              (yield* sessions.promotePendingSteer(sessionID))) {
            // Use the same unsent placeholder as preflight. It is excluded
            // from model history and cannot acknowledge any queued input.
            handle.message.finish = "context-preflight"
            handle.message.time.completed = Date.now()
            yield* sessions.updateMessage(handle.message)
            forceContinue = true
            rebuilt = true
            step--
            return Turn.next("steer")
          }
          rebuilt = false
          if (preflight) {
            const { limit } = compactionBudget({ cfg: nativeConfig, model, outputTokenMax: flags.outputTokenMax }, nativeSpec)
            const trigger = NativePreflight.check({
              anchor,
              // Dropped whole messages invalidate positional boundaries, just as for the prefix pin.
              covered: sanitized.messages.length === modelMsgs.length ? placed.covered : undefined,
              messages: outgoing,
              model,
              system,
              tools: offered,
              prefixTokens,
              limit,
            })
            if (trigger.count >= limit) {
              nativeAttemptRevision = nativeRevision
              handle.message.finish = "context-preflight"
              handle.message.time.completed = Date.now()
              yield* sessions.updateMessage(handle.message)
              const marker = yield* compaction.create({
                sessionID,
                agent: stepSettings.user.agent,
                model: stepSettings.user.model,
                auto: true,
                trigger,
              })
              // 压缩占位和摘要都未交付。追问与验证修复仍属于真实用户，沿用队列
              // 领取后的选轮逻辑。插话可以接管，合成续答不获得额外修复权限。
              if (attempt || trigger.source === "deferred") {
                preflightMarker = marker.messageID
                claimedUserID = lastUser.id
                forceContinue = true
              }
              return Turn.next("compaction")
            }
            if (trigger.tool_tokens && trigger.context && trigger.tail_tokens !== undefined) {
              comparison = {
                context_plus_tail: trigger.context + trigger.tail_tokens,
                projected: trigger.count,
                tool_tokens: trigger.tool_tokens,
              }
            }
          }
          const sentClaim = ownership.claim
          let acknowledged = false
          let sent: LLMRequestPrep.PreparedTools = { tools: availableTools, search: prefixRoute?.search }
          let images: SummaryImages.Receipt | undefined
          const result = yield* handle.process(
            {
              user: stepSettings.user,
              agent,
              permission: stepSettings.session.permission,
              sessionID,
              parentSessionID: stepSettings.session.parentID,
              lastCompactionAt: nativeBlocks ? nativeBlocks.at(-1)?.committedAt ?? 0 : undefined,
              codexReplay,
              system,
              sections: {
                bucket: _caches.system.get(sessionID),
                labels: sectionLabels,
                get tail() {
                  return placed.tail.concat(requestTail.flatMap((message) => typeof message.content === "string" ? [message.content] : []))
                },
              },
              messages: outgoing,
              voiceRoute: routeID,
              tools: offered,
              prefixRoute,
              onPreparedTools: (prepared) => {
                sent = prepared
                images = undefined
              },
              onImageReceipt: nativeSpec.enabled && SummaryImages.route(model) ? value => { images = value } : undefined,
              model: stepSettings.model,
              toolChoice: format.type === "json_schema" ? "required" : undefined,
            },
            Effect.gen(function* () {
              // 261104 Red 真实模型响应确认发送后，原子记录同代快照；preflight/准备失败不覆盖。
              if (activeInputs.get(sessionID) !== incoming || (!acknowledged && sentClaim !== ownership.claim)) return
              pinnedMessages.notices = placed.positions
              if (acknowledged) return
              acknowledged = true
              for (const id of pendingReminderIDs) remindedUserIDs.add(id)
              exits?.acknowledge()
              if (placed.receipt && !sentClaim) savePin()
              // 只存压缩消费的字段，不深拷贝活对象（见 prompt-caches.ts recordRequest 注释）。
              recordRequest({
                sessionID,
                images: SummaryImages.acknowledge(images, modelHistory, evicted),
                modelKey: `${stepSettings.model.providerID}/${stepSettings.model.id}`,
                variant: stepSettings.user.model.variant,
                unreferenced: nativeSpec.enabled ? new Set(modelHistory
                  .filter(m => !m.parts.some(p => p.id === `prt_context_${m.info.id}`))
                  .map(m => m.info.id)) : undefined,
                agent,
                permission: stepSettings.session.permission,
                parentSessionID: stepSettings.session.parentID,
                userSystem: stepSettings.user.system,
                userTools: stepSettings.user.tools,
                system,
                ...sent,
              })
              if (sentClaim) {
                const messageID = sentClaim.id
                yield* sessions.acknowledgeQueuedMessage(sentClaim).pipe(Effect.orDie)
                const delivered = visibleMsgs.find((msg) => msg.info.id === messageID)
                if (delivered) pinMessage(delivered)
                savePin()
                if (ownership.claim === sentClaim) ownership.claim = undefined
              }
              for (const msg of visibleMsgs) {
                if (msg.info.role !== "user" || msg.info.delivery !== "steer") continue
                // 261114 Red 翻转前必须重读：msgs 是组装时的快照，期间接线
                // （wireToChainTail 的 json_set）可能已写入树指针——用陈旧副本
                // 整包重写会把指针抹掉，链从这条消息断开（steer 测试实测）。
                const fresh = yield* MessageV2.get({ sessionID, messageID: msg.info.id }).pipe(Effect.orDie)
                if (fresh.info.role !== "user") continue
                yield* sessions.updateMessage({ ...fresh.info, delivery: "delivered" })
              }
            }),
            Effect.fnUntraced(function* (reason: "reference" | "retry") {
              const strip = reason === "reference" && nativeSpec.enabled && !omitHistoryReferences
              const access = projectNotice(pageScope)
              if (!strip && access === live.page) return
              live.page = access
              // After a reference loop the retry and subsequent steps use the
              // same unnumbered history. The assistant IDs still anchor notices.
              if (strip) omitHistoryReferences = true
              const view = omitHistoryReferences
                ? yield* MessageV2.projectModelMessages(withoutMessageReferences(visibleMsgs), model, projection)
                : projected
              const history = view === projected ? stabilizedMsgs : MessageV2.sanitizeToolResultPairing(view.messages).messages
              placed = placeNotices(history, view, priorNotices, msg.id, live, exits?.lines)
              const messages = placed.messages.concat(requestTail)
              recordContext(messages)
              return messages
            }),
            comparison,
            prefixTokens,
          )
          if (handle.stoppedByPermission) yield* state.markStopped(sessionID)
          // 260710 Red 注入后清空，下一轮只在 loopTracker 再次触发时才重新设置
          loopRecoveryPrompt = undefined
          // 260801 Red Goal token 记账：累计本步 tokens（无 goal 时无开销）
          usageTokens += handle.message.tokens?.total ?? 0
          if (taskOrigin) TaskOrigin.charge(taskOrigin, handle.message.tokens?.total ?? 0)
          Recovery.advance(ownership.recovery, msg.id, step, usageTokens)

          if (handle.stoppedByToolFailure) {
            yield* state.markStopped(sessionID)
            yield* appendNotice({
              sessionID,
              messageID: handle.message.id,
              text: "[RedSpace] 工具调用连续失败或中断，已停止本轮自动续跑以避免继续消耗额度。会话记录和后台任务保留。",
            })
            // 261104 Red 停止原因必须成为消息状态：只写正文时 finish 仍停在 "tool-calls"，
            // finished 判定把它当正常完成，task_status/子代理回执因此报 completed
            // （实测 explore 子代理重复工具失败后，父代理收到 state: completed）。
            // 标记 error 后 task 结果、TUI 与通知都能看到失败；loop 已 break，不会据此重试。
            handle.message.error = new MessageV2.ToolFailureStoppedError({
              message: "工具调用连续失败或中断，已停止本轮自动续跑",
            }).toObject()
            yield* sessions.updateMessage(handle.message)
            yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
            return Turn.stop("tool_failure")
          }

          // 261113 Red 流内 n-gram 重复命中（正文或 reasoning 通道）：可见说明已由 processor 写进
          // 对应 part（单次检测就停，不是「多次恢复尝试」）。这里负责终止链路的其余部分——
          // 标记收尾、落 error、发事件；与工具熔断同因：只在 process 里返回 "stop" 时 finish
          // 未设置，子代理回执报 completed。已有 error 时保留真实失败原因，不覆盖。
          if (handle.stoppedByRepeatLoop && !handle.message.error) {
            yield* state.markStopped(sessionID)
            handle.message.error = new MessageV2.TextLoopStoppedError({
              message: "模型输出陷入重复循环，已停止本轮生成",
            }).toObject()
            yield* sessions.updateMessage(handle.message)
            yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
            return Turn.stop("repeat_loop")
          }

          if (structured !== undefined) {
            handle.message.structured = structured
            handle.message.finish = handle.message.finish ?? "stop"
            yield* sessions.updateMessage(handle.message)
            return Turn.stop("structured")
          }

          const finished = handle.message.finish && !["tool-calls", "unknown"].includes(handle.message.finish)
          if (finished && !handle.message.error) {
            // 内容过滤中止（如 Anthropic stop_reason: refusal）可能一个字都没输出，
            // 不当错误处理的话会话直接静默转 idle，用户什么都看不到
            if (handle.message.finish === "content-filter") {
              handle.message.error = new MessageV2.ContentFilterError({
                message: "响应被供应商的内容过滤器拦截",
              }).toObject()
              yield* sessions.updateMessage(handle.message)
              yield* bus.publish(Session.Event.Error, { sessionID, error: handle.message.error })
              return Turn.stop("content_filter")
            }
            if (format.type === "json_schema") {
              handle.message.error = new MessageV2.StructuredOutputError({
                message: "模型没有按要求返回结构化输出",
                retries: 0,
              }).toObject()
              yield* sessions.updateMessage(handle.message)
              return Turn.stop("model_error")
            }
          }

          if (handle.stoppedByPermission) return Turn.stop("permission")
          if (result === "stop") return Turn.stop(handle.message.error ? "model_error" : "processor_stop")

          if (attempt) {
            const parts = MessageV2.parts(handle.message.id)
            if (attempt.phase === "summary") {
              if (!Turn.completed(handle.message) || !parts.some((p) => p.type === "text" && p.text.trim()) ||
                  parts.some((p) => p.type === "tool")) return Turn.stop("incomplete")
              return Turn.next("response")
            }
            if (!VerificationRepair.applied(parts)) return Turn.stop("no_progress")
            const after = yield* VerificationRepair.fingerprint(root, attempt.target.file)
            if (!after || after === attempt.before) return Turn.stop("no_progress")
            const retry = yield* reportVerification({
              session: yield* sessions.get(sessionID).pipe(Effect.orDie),
              root,
              changes: { ...attempt.changes, hash: parts.findLast((part) => part.type === "patch")?.hash },
              only: attempt.target.check,
            })
            attempt.report = VerificationRepair.reconcile(attempt.report, attempt.target.check, retry)
            attempt.phase = "summary"
            attempt.messageID = handle.message.id
            forceContinue = true
            return Turn.next("verification_summary")
          }

          // Reserve the correction and its tool-free closeout in the same budget. A replayed
          // assistant or an unrelated synthetic prompt cannot acquire a new repair allowance.
          const goalActive = activeGoal?.status === "active"
          const withinBudget = !goalActive || (activeGoal.turn_count < Goal.MAX_TURNS &&
            activeGoal.tokens_used + usageTokens < (nativeConfig.experimental?.goal_token_budget ?? Goal.DEFAULT_TOKEN_BUDGET))
          if (
            Turn.completed(handle.message) &&
            step + 2 <= maxSteps &&
            withinBudget &&
            !chatMode && !sessionInfo.parentID && !sessionInfo.companionID &&
            !agent.hidden && agent.mode !== "subagent" && agent.name !== "plan" &&
            lastUser.id !== resumedUser &&
            VerificationRepair.hasTask(lastUserMsg?.parts, goalActive) &&
            Object.keys(LLMRequestPrep.resolveTools(Struct.pick(sortedTools, VerificationRepair.tools), rules, switches)).length
          ) eligible = handle.message.id

          // 260710 Red 跨 step loop recovery：检查本轮文本输出是否与前几轮高度相似
          const responseParts = MessageV2.parts(handle.message.id)
          {
            const textParts = responseParts.filter(
              (p): p is MessageV2.TextPart => p.type === "text",
            )
            const fullText = textParts.map((p) => p.text).join("\n")
            if (fullText.length > 0) {
              const level = loopTracker.record(fullText)
              if (level) {
                yield* slog.warn("text.loop.recovery", { level, textLen: fullText.length })
                yield* bus.publish(Session.Event.LoopDetected, { sessionID, type: level, textLen: fullText.length })
                if (level === "stop") {
                  return Turn.stop("repeat_loop")
                }
                // nudge / replan: 在下一轮注入恢复提示
                loopRecoveryPrompt = RECOVERY_PROMPTS[level]
              }
            }
          }

          // 260728 Red A：本轮把工具调用写成了 XML 文本（processor 已从可见正文里摘掉）。
          // 那次调用根本没执行，就这么退出等于整轮白跑 —— 把解析结果回灌给模型，
          // 强制续跑一轮让它用原生 tool-call 通道重发。
          // 不在这里直接执行打捞出的调用：默认 ai-sdk 运行时里工具由 streamText 内部执行，
          // 凭空合成 tool-call 事件会造出永不 settle 的 running part，还绕过 permission.ask。
          if (handle.salvagedToolCalls.length > 0) {
            const tools = handle.salvagedToolCalls.map((call) => call.name)
            if (salvageRecoveries < MAX_SALVAGE_RECOVERIES) {
              salvageRecoveries++
              yield* slog.warn("toolcall.text_form.recover", {
                step,
                tools,
                attempt: salvageRecoveries,
                model: stepSettings.user.model.modelID,
              })
              loopRecoveryPrompt = XmlToolCall.recoveryPrompt(handle.salvagedToolCalls)
              forceContinue = true
            } else {
              // 纠正过 MAX_SALVAGE_RECOVERIES 次还在重犯，再续跑就是烧 token 陪它打转。
              // 放它正常收尾——XML 已经被摘干净，用户至少不会对着一坨标签，
              // 但必须留一句可见说明，否则看起来就是模型无缘无故什么都没做。
              exhaustedTools = handle.message.id
              yield* slog.error("toolcall.text_form.exhausted", {
                step,
                tools,
                model: stepSettings.user.model.modelID,
              })
              yield* appendNotice({
                sessionID,
                messageID: handle.message.id,
                text: `[RedSpace] 模型连续 ${MAX_SALVAGE_RECOVERIES + 1} 次把工具调用写成了文本而不是真正发起调用（${tools.join("、")}），这些调用都没有执行。已停止自动重试，请重发一次或换个模型。`,
              })
            }
          }

          // 260729 Red 分级阈值：在真正触发压缩之前先上廉价手段（见 overflow.ts）。
          // soft 档刻意什么都不做，只记一条 —— 在这里做任何重写都是白白炸掉 prefix cache。
          // 260819 cc 档位改为**无条件**计算并落库：侧边栏的上下文进度条按它上色，
          // 颜色含义是「引擎下一步会做什么」。原来只在 result !== "compact" 时算，
          // 那样恰恰在最该变红的那一轮拿不到值。下面 soft/prune 两档的动作维持原有门槛不变。
          if (!handle.message.summary) {
            const tier = yield* compaction
              .level({ tokens: handle.message.tokens, model: stepSettings.model })
              .pipe(Effect.catch(() => Effect.succeed("ok" as const)))
            if (handle.message.contextLevel !== tier) {
              handle.message.contextLevel = tier
              yield* sessions.updateMessage(handle.message)
            }
            if (result !== "compact" && tier === "soft" && !softContextNoticed) {
              softContextNoticed = true
              yield* slog.info("context.soft", { step, note: "保留缓存前缀，暂不做任何重写" })
            }
            if (!nativeSpec.enabled && result !== "compact" && tier === "prune") {
              const freed = yield* compaction
                .prune({ sessionID })
                .pipe(Effect.catch(() => Effect.succeed({ tokens: 0, parts: 0 })))
              if (freed.tokens > 0) {
                // 260811 cc audit R4: 此档只记账不结算——标记已入库，但 msgPin 仍钉着
                // 首次快照，模型端 prompt 不变（缓存优先）。真正生效在 compact 边界
                // 的 settlePromptCaches，日志措辞别再谎报"已释放"。
                yield* slog.info("context.prune.marked", {
                  step,
                  markedTokens: freed.tokens,
                  markedParts: freed.parts,
                  note: "记账托管，结算于 compact 边界；期间前缀维持钉死",
                })
              }
            }
          }

          if (
            result === "compact" && nativeSpec.enabled && !nativeAutoAttempted && !nativeFailed &&
            NativeRuntime.revision(sessionID) === nativeRevision
          ) {
            // 先让既有交付判定处理排队、验证与修复。后续真实请求还会经过预检。
            // 没有可供重建的实报时保留原来的立即压缩路径。
            if (
              handle.compactionTrigger?.source === "provider" && (handle.compactionTrigger.context ?? 0) > 0 &&
              Turn.completed(handle.message) &&
              handle.message.parentID === lastUser.id && !forceContinue && !loopRecoveryPrompt &&
              exhaustedTools !== handle.message.id &&
              responseParts.some((part) => part.type === "text" && !part.synthetic && !part.ignored && part.text.trim()) &&
              !responseParts.some((part) => part.type === "tool" && !part.metadata?.providerExecuted)
            ) return Turn.next("response")
            nativeAttemptRevision = nativeRevision
            yield* compaction.create({
              sessionID,
              agent: stepSettings.user.agent,
              model: stepSettings.user.model,
              auto: true,
              overflow: handle.compactionTrigger?.source === "overflow" || !handle.message.finish,
              trigger: handle.compactionTrigger,
            })
          }
          if (result === "compact" && !nativeSpec.enabled) {
            // 260729 Red prune 先于 summarize（取自 DeepSeek-Reasonix 的 compact.go）：
            // 摘要压缩是一次付费的模型调用，而且会重写前缀、把 prefix cache 整个打掉。
            // 裁剪陈旧工具输出只是本地改写，代价接近零。所以先 prune，如果光这一步就把
            // 用量压回阈值以下，这一轮的 summarize 直接跳过 —— 省一次调用，也少一次缓存重置。
            // 溢出（!finish，模型是被上下文顶断的）时不做这个判断：那种情况必须真压。
            const overflow = !handle.message.finish
            const freed = yield* compaction
              .prune({ sessionID })
              .pipe(Effect.catch(() => Effect.succeed({ tokens: 0, parts: 0 })))
            let skip = false
            let freedRatio = 0
            if (!overflow && freed.tokens > 0) {
              const tokens = handle.message.tokens
              const before = tokens.total || tokens.input + tokens.output + tokens.cache.read + tokens.cache.write
              const after = Math.max(0, before - freed.tokens)
              freedRatio = before > 0 ? freed.tokens / before : 0
              const fits = !(yield* compaction.isOverflow({
                tokens: { ...tokens, total: after, cache: { read: 0, write: 0 }, input: after, output: 0 },
                model: stepSettings.model,
              }))
              // 260819 cc 除了"prune 后不再超限"，还要求释放量够本——理由见 PRUNE_SKIP_MIN_RATIO。
              // 不达标时不是"什么都不做"（那样 freed 是虚报、上下文没真降、下一轮照样撞线），
              // 而是落到 else 走真 summarize：同样重建一次前缀，但一次性压到位，不留反复。
              skip = fits && freedRatio >= PRUNE_SKIP_MIN_RATIO
            }
            if (skip) {
              yield* slog.info("compaction.skipped_after_prune", {
                freedTokens: freed.tokens,
                prunedParts: freed.parts,
                freedRatio: freedRatio.toFixed(3),
                minRatio: PRUNE_SKIP_MIN_RATIO,
              })
              // 260811 cc audit R4: 跳过 summarize 的判断依据是 prune 的释放量，那释放
              // 必须真发生——此前 msgPin 会把标记钉回去，freed 是虚报（"跳过压缩→实际
              // 没降→下轮再超限"）。既然已到 compact 边界，缓存重建成本本来就要付：
              // 立即结算，让 prune 落地、跳过判断从此诚实。
              settlePromptCaches(sessionID, "prune-sufficient")
            } else {
              yield* compaction.create({
                sessionID,
                agent: stepSettings.user.agent,
                model: stepSettings.user.model,
                auto: true,
                overflow,
              })
            }
          }
          if (result === "compact") return Turn.next("compaction")
          if (forceContinue || loopRecoveryPrompt) return Turn.next("recovery")
          return Turn.next(handle.message.finish === "tool-calls" ? "tools" : "response")
        }).pipe(
          Effect.ensuring(Effect.sync(() => batch?.finish())),
          Effect.ensuring(instruction.clear(handle.message.id)),
          Effect.onInterrupt(() => finalizeInterruptedAssistant),
        )
        if (outcome.kind === "stop") {
          end = outcome.reason
          break
        }
        yield* slog.debug("turn.continue", { reason: outcome.reason, step })
      }

      if (!(yield* config.get()).compaction?.native?.enabled)
        yield* compaction.prune({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope))
      // The dispatch already charged each step to its original goal.
      if (!taskOrigin?.budget && goalCreated !== undefined)
        yield* goal.addUsage({ sessionID, tokens: usageTokens, created: goalCreated }).pipe(Effect.ignore)
      if (repair) yield* flushRepair((yield* lastAssistant(sessionID)).info.id)
      const final = yield* lastAssistant(sessionID)
      yield* slog.info("turn.exit", { reason: end, step })
      yield* state.recordExit({ sessionID, messageID: final.info.id, reason: end })
      return final
    })

    const loop: (input: LoopInput, onCancelled?: Effect.Effect<void>, recovery?: Recovery.Run) => Effect.Effect<MessageV2.WithParts> = Effect.fn(
      "SessionPrompt.loop",
    )(function* (input: LoopInput, onCancelled?: Effect.Effect<void>, recovery?: Recovery.Run) {
      return yield* state.ensureRunning(
        input.sessionID,
        lastAssistant(input.sessionID),
        runLoop(input.sessionID, recovery),
        onCancelled,
      )
    })

    const summarize = Effect.fn("SessionPrompt.summarize")(function* (input: SummarizeInput) {
      const { sessionID, model, auto } = input
      const prepare = Effect.gen(function* () {
        const session = yield* sessions.get(sessionID)
        yield* revert.cleanup(session)
        const agent = isCompanionChat(session) ? companionSelection(session.agent)
          : (yield* MessageV2.lastUserAgent(sessionID)) ?? (yield* agents.defaultAgent())
        return { sessionID, model, agent, auto }
      })

      if (!input.background) {
        yield* compaction.create(yield* prepare)
        yield* loop({ sessionID })
        return
      }

      yield* state.scheduleCompaction(
        sessionID,
        Effect.gen(function* () {
          const request = yield* prepare
          const acceptedAt = Date.now()
          yield* sessions.setCompacting({ sessionID, time: acceptedAt })
          return {
            // 261124 Red 写标记和执行由同一个 runner 领取，不能让一个未执行的标记混进历史。
            run: Effect.gen(function* () {
              const spec = NativeCompaction.resolve((yield* config.get()).compaction?.native)
              const marker = yield* compaction.create(request)
              const messages = spec.enabled
                ? NativeRuntime.history(sessionID, spec)
                : yield* MessageV2.filterCompactedEffect(sessionID, undefined, "prompt")
              return yield* processCompaction({ sessionID, parentID: marker.messageID, messages, auto }, spec.enabled)
            }),
            clearAdmission: sessions.get(sessionID).pipe(
              Effect.flatMap((info) =>
                info.time.compacting === acceptedAt ? sessions.setCompacting({ sessionID, time: null }) : Effect.void,
              ),
              Effect.ignore,
            ),
          }
        }),
        loop({ sessionID }).pipe(
          Effect.tapCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.void
              : bus.publish(Session.Event.Error, {
                  sessionID,
                  error: new NamedError.Unknown({ message: Cause.pretty(cause) }).toObject(),
                }),
          ),
        ),
      )
    })

    const shell: (input: ShellInput) => Effect.Effect<MessageV2.WithParts, Session.BusyError> = Effect.fn(
      "SessionPrompt.shell",
    )(function* (input: ShellInput) {
      const ready = yield* Latch.make()
      return yield* state.startShell(input.sessionID, lastAssistant(input.sessionID), shellImpl(input, ready), ready)
    })

    const command = Effect.fn("SessionPrompt.command")(function* (input: CommandInput) {
      yield* elog.info("command", { sessionID: input.sessionID, command: input.command, agent: input.agent })
      const cmd = yield* commands.get(input.command)
      if (!cmd) {
        const available = (yield* commands.list()).map((c) => c.name)
        const hint = available.length ? ` Available commands: ${available.join(", ")}` : ""
        const error = new NamedError.Unknown({ message: `Command not found: "${input.command}".${hint}` })
        yield* bus.publish(Session.Event.Error, { sessionID: input.sessionID, error: error.toObject() })
        throw error
      }
      const session = yield* sessions.get(input.sessionID).pipe(Effect.orDie)
      const primary = isCompanionChat(session) ? (yield* turnAgent(session, input.agent)).name : input.agent
      const agentName = cmd.agent ?? primary

      // 261105 Red shell 块先改写再替换参数：解析期不再执行 shell（原实现绕过权限层且 UI
      // 不可见），块转交模型的 Bash 工具调用，由权限层决定放行/询问/拒绝。改写在前，用户
      // 参数里夹带的 `!` 块永远不会被当成命令；块内的 $ARGUMENTS/$N 在改写后的 fenced 文本
      // 上替换，命令文件零改动。
      const handoffed = ConfigMarkdown.handoffShellBlocks(yield* Effect.promise(async () => cmd.template), {
        name: cmd.name,
      })

      const raw = input.arguments.match(argsRegex) ?? []
      const args = raw.map((arg) => arg.replace(quoteTrimRegex, ""))

      const placeholders = handoffed.match(placeholderRegex) ?? []
      let last = 0
      for (const item of placeholders) {
        const value = Number(item.slice(1))
        if (value > last) last = value
      }

      const withArgs = handoffed.replaceAll(placeholderRegex, (_, index) => {
        const position = Number(index)
        const argIndex = position - 1
        if (argIndex >= args.length) return ""
        if (position === last) return args.slice(argIndex).join(" ")
        return args[argIndex]
      })
      const usesArgumentsPlaceholder = handoffed.includes("$ARGUMENTS")
      let template = withArgs.replaceAll("$ARGUMENTS", input.arguments)

      if (placeholders.length === 0 && !usesArgumentsPlaceholder && input.arguments.trim()) {
        template = template + "\n\n" + input.arguments
      }
      template = template.trim()

      const taskModel = yield* Effect.gen(function* () {
        if (cmd.model) return Provider.parseModel(cmd.model)
        if (cmd.agent) {
          const cmdAgent = yield* agents.get(cmd.agent)
          if (cmdAgent?.model) return cmdAgent.model
        }
        if (input.model) return Provider.parseModel(input.model)
        return yield* currentModel(input.sessionID)
      })

      yield* getModel(taskModel.providerID, taskModel.modelID, input.sessionID)

      const agent = agentName ? yield* agents.get(agentName) : yield* agents.defaultInfo()
      if (!agent) {
        throw yield* agentNotFound({ sessionID: input.sessionID, name: agentName })
      }

      const templateParts = yield* resolvePromptParts(template)
      const isSubtask = (agent.mode === "subagent" && cmd.subtask !== false) || cmd.subtask === true
      const parts = isSubtask
        ? [
            {
              type: "subtask" as const,
              agent: agent.name,
              description: cmd.description ?? "",
              command: input.command,
              model: { providerID: taskModel.providerID, modelID: taskModel.modelID },
              prompt: templateParts.find((y) => y.type === "text")?.text ?? "",
            },
          ]
        : [...templateParts, ...(input.parts ?? [])]

      const userAgent = isSubtask ? (primary ?? (yield* agents.defaultInfo()).name) : agent.name
      const userModel = isSubtask
        ? input.model
          ? Provider.parseModel(input.model)
          : yield* currentModel(input.sessionID)
        : taskModel

      yield* plugin.trigger(
        "command.execute.before",
        { command: input.command, sessionID: input.sessionID, arguments: input.arguments },
        { parts },
      )

      const result = yield* prompt({
        sessionID: input.sessionID,
        messageID: input.messageID,
        model: userModel,
        agent: userAgent,
        parts,
        variant: input.variant,
      })
      yield* bus.publish(Command.Event.Executed, {
        name: input.command,
        sessionID: input.sessionID,
        arguments: input.arguments,
        messageID: result.info.id,
      })
      return result
    })

    // 261031 Red 打断发送：单请求内「取消当前 Runner → 提交新消息 → 启动新一轮」，客户端
    // 不再自己串 abort + prompt 两个 HTTP 请求（时序竞争）。不碰 Git 快照、不回滚工作区
    // 文件；旧工具的中断由 cancelTree 异步收尾，UI 以 status 事件显示「正在中断」直到新
    // busy 到来，不提前宣称新任务已开始。新 delivery 强制普通（Runner 已取消，开新轮）；
    // 此前未领取的 pending_steer 由新轮首步 promote 一并领取，引导内容不丢。
    const interruptPrompt = (input: PromptInput) =>
      Effect.flatMap(state.cancel(input.sessionID, "turn"), () =>
        prompt({ ...input, delivery: undefined }).pipe(Effect.catch(Effect.die)),
      )

    return Service.of({
      cancel,
      prompt,
      interruptPrompt,
      loop,
      summarize,
      shell,
      command,
      resolvePromptParts,
    })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer.pipe(
    Layer.provide(SessionRunState.defaultLayer),
    Layer.provide(SessionStatus.defaultLayer),
    Layer.provide(SessionCompaction.defaultLayer),
    Layer.provide(SessionProcessor.defaultLayer),
    Layer.provide(Command.defaultLayer),
    Layer.provide(Layer.mergeAll(Permission.defaultLayer, Question.defaultLayer)),
    Layer.provide(MCP.defaultLayer),
    Layer.provide(LSP.defaultLayer),
    Layer.provide(ToolRegistry.defaultLayer),
    Layer.provide(Truncate.defaultLayer),
    Layer.provide(Provider.defaultLayer),
    Layer.provide(Config.defaultLayer),
    Layer.provide(Layer.mergeAll(Instruction.defaultLayer, Soul.defaultLayer, Companion.defaultLayer)),
    Layer.provide(AppFileSystem.defaultLayer),
    Layer.provide(Plugin.defaultLayer),
    Layer.provide(Session.defaultLayer),
    Layer.provide(SessionRevert.defaultLayer),
    Layer.provide(Layer.mergeAll(SessionSummary.defaultLayer, SessionVerification.defaultLayer)),
    Layer.provide(Image.defaultLayer),
    Layer.provide(
      Layer.mergeAll(
        EventV2Bridge.defaultLayer,
        Agent.defaultLayer,
        SystemPrompt.defaultLayer,
        LLM.defaultLayer,
        Reference.defaultLayer,
        Bus.layer,
        CrossSpawnSpawner.defaultLayer,
        RuntimeFlags.defaultLayer,
        Goal.defaultLayer,
        Storage.defaultLayer, // 260921 Red task 工具的 explorePacket 写 canonical record 依赖 Storage；此前 prompt 运行环境不可见导致 explore 子代理全灭
      ),
    ),
  ),
)
const ModelRef = Schema.Struct({
  providerID: ProviderID,
  modelID: ModelID,
})

// 260927 Red 单条 delivery 覆盖 busy_enter 默认策略;服务端状态和并发边界见 docs/notes/implemented/feature/2026-08-14-busy-enter-steer-or-queue.md。
export const PromptInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  model: Schema.optional(ModelRef),
  agent: Schema.optional(Schema.String),
  noReply: Schema.optional(Schema.Boolean),
  delivery: Schema.optional(Schema.Literals(["queue", "steer"])),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)).annotate({
    description:
      "@deprecated tools and permissions have been merged, you can set permissions on the session itself now",
  }),
  format: Schema.optional(MessageV2.Format),
  system: Schema.optional(Schema.String),
  variant: Schema.optional(Schema.String),
  parts: Schema.Array(
    Schema.Union([
      MessageV2.TextPartInput,
      MessageV2.FilePartInput,
      MessageV2.AgentPartInput,
      MessageV2.SubtaskPartInput,
    ]).annotate({ discriminator: "type" }),
  ),
})
// Set by the local HTTP adapter only. A JSON payload cannot set this marker.
export const localInput = Symbol("local composer submission")
export const voiceInput = Symbol("confirmed desktop voice route")
export type PromptInput = Schema.Schema.Type<typeof PromptInput> & { [localInput]?: boolean; [voiceInput]?: string }

export class LoopInput extends Schema.Class<LoopInput>("SessionPrompt.LoopInput")({
  sessionID: SessionID,
}) {}

export const ShellInput = Schema.Struct({
  sessionID: SessionID,
  messageID: Schema.optional(MessageID),
  agent: Schema.String,
  model: Schema.optional(ModelRef),
  command: Schema.String,
})
export type ShellInput = Schema.Schema.Type<typeof ShellInput>

export const CommandInput = Schema.Struct({
  messageID: Schema.optional(MessageID),
  sessionID: SessionID,
  agent: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  arguments: Schema.String,
  command: Schema.String,
  variant: Schema.optional(Schema.String),
  // Inlined (no identifier annotation) to keep the original SDK output �� the
  // PromptInput call site below references FilePartInput by ref via the
  // Schema export in message-v2.ts.
  parts: Schema.optional(
    Schema.Array(
      Schema.Union([
        Schema.Struct({
          id: Schema.optional(PartID),
          type: Schema.Literal("file"),
          mime: Schema.String,
          filename: Schema.optional(Schema.String),
          url: Schema.String,
          source: Schema.optional(MessageV2.FilePartSource),
        }),
      ]).annotate({ discriminator: "type" }),
    ),
  ),
})
export type CommandInput = Schema.Schema.Type<typeof CommandInput>

/** @internal Exported for testing */
export function createStructuredOutputTool(input: {
  schema: Record<string, any>
  onSuccess: (output: unknown) => void
}): AITool {
  // Remove $schema property if present (not needed for tool input)
  const { $schema: _, ...toolSchema } = input.schema
  let validate: ReturnType<AjvJsonSchemaValidator["getValidator"]> | undefined

  return tool({
    description: STRUCTURED_OUTPUT_DESCRIPTION,
    inputSchema: jsonSchema(toolSchema as JSONSchema7),
    async execute(args) {
      // jsonSchema() only advertises the schema. Validate at capture for every runtime.
      // The SDK's synchronous validator would treat an async validator's Promise as success.
      if (toolSchema.$async) throw new Error("StructuredOutput does not support asynchronous schemas")
      if (!validate) {
        // Keep each tool's IDs private. Wrap named schemas to bypass the SDK's lookup by
        // $id (which can match a built-in schema) while preserving the base for local refs.
        try {
          validate = new AjvJsonSchemaValidator().getValidator(toolSchema.$id ? { allOf: [toolSchema] } : toolSchema)
        } catch {
          throw new Error("StructuredOutput received an invalid or unsupported JSON schema")
        }
      }
      const result = validate(args)
      if (!result.valid) throw new Error(`StructuredOutput validation failed: ${result.errorMessage.slice(0, 256)}`)
      input.onSuccess(args)
      return {
        output: "Structured output captured successfully.",
        title: "Structured Output",
        metadata: { valid: true },
      }
    },
    toModelOutput({ output }) {
      return {
        type: "text",
        value: output.output,
      }
    },
  })
}
// Match [Image N] as single token, quoted strings, or non-space sequences
const argsRegex = /(?:\[Image\s+\d+\]|"[^"]*"|'[^']*'|[^\s"']+)/gi
const placeholderRegex = /\$(\d+)/g
const quoteTrimRegex = /^["']|["']$/g

// 261031 Red 提交方重跑判据：消息仍处在本轮未读取的待消费形态时，旧 Runner 退出后
// 必须重跑 loop 领取。pending_steer 是 steer 的待领取形态，必须与 steer 同等重试
// （审计 AUD-01：只认 steer 会让恰逢最后一步的引导滞留到下一次显式执行）。
export function retryableDelivery(input: "queue" | "steer", current: MessageV2.User["delivery"]) {
  return input === "queue" ? current === "queued" : current === "pending_steer" || current === "steer"
}

export * as SessionPrompt from "./prompt"
