import { Bus } from "@/bus"
import type { JSONSchema7 } from "@ai-sdk/provider"
import { computerNames, computerTools } from "@/computer-use/tools"
import path from "node:path"
import type { Question } from "@/question"
import { videoKey, type VideoRead } from "./codex-video"
import { markMobileRead, mobileRead } from "@/permission/mobile-read"
import { recordMcpCall } from "./flight-mcp"
import * as Recovery from "./recovery"
import { pauseToolTiming, ToolBatch } from "./tool-batch"
import * as WebQaPreview from "./webqa-preview"
import { Agent } from "@/agent/agent"
import { supportsMediaClips } from "@/provider/astra-media"
import { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { FileReadRequiredError } from "@/file/time"
import { Tool } from "@/tool/tool"
import { ToolJsonSchema } from "@/tool/json-schema"
import { ToolRegistry } from "@/tool/registry"
import { McpCatalog, pagePreview } from "@/tool/mcp-catalog"
import { Freeform } from "@/tool/freeform"
import { Truncate } from "@/tool/truncate"
import { ModelID } from "@/provider/schema"
import { Plugin } from "@/plugin"
import type { TaskPromptOps } from "@/tool/task"
import { type Tool as AITool, tool, jsonSchema, type ToolExecutionOptions, asSchema } from "ai"
import { Effect, Option, Schema } from "effect"
import { ComputerPrivacy } from "./computer-privacy"
import { MessageV2 } from "./message-v2"
import * as Session from "./session"
import { SessionProcessor } from "./processor"
import { PrefixShape } from "./prefix-shape"
import { PartID, SessionID } from "./schema"
import * as Log from "@redcode-ai/core/util/log"
import { EffectBridge } from "@/effect/bridge"
import { Goal } from "./goal"
import { capabilityDeniedForSet, capabilitySet, profileCapabilitySet } from "@/tool/capability"
import type { ChildTaskRecord } from "@/tool/task-runtime"
import { Storage } from "@/storage/storage"
import { ImageTokens } from "./image-tokens"

const log = Log.create({ service: "session.tools" })

// 261006 Red MCP resource tools 常量（移植上游）。MIME 白名单 = 模型可消费的附件类型
// （processor 的 tool-result 分支只对 image/* 缩放，PDF 原样透传）；大小/条数限额不走
// 上游的 10MB 常量，统一用 ImageTokens（5MB/32 条，与 MCP 工具循环、tool/read 同源）。
const MCP_RESOURCE_TOOLS = {
  list: "list_mcp_resources",
  listTemplates: "list_mcp_resource_templates",
  read: "read_mcp_resource",
} as const
const MCP_RESOURCE_ATTACHMENT_MIMES = new Set(["application/pdf", "image/gif", "image/jpeg", "image/png", "image/webp"])

// 260918 Red MCP 入口闸门，避免构造 data: URL 前就把无界内容放进内存；
// ImageTokens.fitToolResult 还会在所有工具的共同出口再次执行同样的限制。
//
// 两条线对齐 tool/read.ts 的既有语义（260904 那批立的闸门）：
//   · 单条 5MB base64 —— 与 read.ts 的 MAX_PDF_BASE64_BYTES 同源。processor.ts 的
//     tool-result 分支只对 `image/*` 跑 Image.normalize（内部同一条 5MB 输入线 + 像素
//     预算 + 质量阶梯），**非图片 mime 原样透传给模型**，所以这条线画在这里才盖得住
//     PDF / octet-stream 这类绕开缩放器的附件。
//   · 条数 32 —— 上游没有可比对象，取宽松值：单条 5MB 已属极大，32 条远超任何模型的
//     上下文预算，先挡「一次带回几百个附件」的突发。
//
// 超限不报错（与 read.ts 同）：附件不内联，output 说明情况，模型可以换别的方式取。
// 260920 Red Explore capability 的权威来源是 TaskTool 写下的 canonical record。
// Storage 不可见或 record 缺失时退回 profile 白名单（explore read/search/shell，261011 起
// 含 shell 以放行 bash 工具）——上限相同、不扩大权限，也不会因为一次读盘失败把子代理整个锁死。
const exploreCapabilities = Effect.fn("SessionTools.exploreCapabilities")(function* (sessionID: SessionID) {
  const fallback = capabilitySet(profileCapabilitySet("explore"))
  const storage = yield* Effect.serviceOption(Storage.Service)
  if (Option.isNone(storage)) return fallback
  return yield* storage.value.read<ChildTaskRecord>(["task-runtime", String(sessionID)]).pipe(
    Effect.map((record) => capabilitySet(record.capabilities)),
    Effect.catch(() => Effect.succeed(fallback)),
  )
})

// 261017 Red run_code 子调用的唯一入口：宿主把程序发来的名字/参数交回这张 AI SDK 工具表，
// 于是所有闸门（before/pre 钩子、explore capability、ctx.ask 权限、truncate）都不用重写。
const nestedReceipts = new WeakMap<object, import("./nested-receipts").ChildReceipt>()
const nestedBatches = new WeakMap<object, ToolBatch>()

export async function dispatchNestedTool(
  tools: Record<string, AITool>,
  name: string,
  args: Record<string, unknown>,
  parent: ToolExecutionOptions<Record<string, unknown>>,
  toolCallId: string,
  signal = parent.abortSignal,
  receipt?: import("./nested-receipts").ChildReceipt,
): Promise<{ output: string; blocked: boolean }> {
  if (computerNames.has(name)) throw new Error("Desktop actions require direct tool calls")
  if (name === "run_code") throw new Error("run_code cannot call itself")
  const target = tools[name] as
    | {
        execute?: (
          args: Record<string, unknown>,
          options: ToolExecutionOptions<Record<string, unknown>>,
        ) => Promise<unknown>
      }
    | undefined
  if (typeof target?.execute !== "function") throw new Error(`Unknown tool: ${name}`)
  const options = {
    toolCallId,
    messages: parent.messages,
    abortSignal: signal,
    // A program cannot resolve "unchanged since your last read" from the model's history.
    context: { programmaticRead: name === "read" || name === "code_symbol", programmatic: true },
  }
  const batch = nestedBatches.get(parent)
  if (batch && signal) {
    nestedBatches.set(options, batch)
    batch.declare(target.execute, toolCallId, args, signal)
  }
  if (receipt) nestedReceipts.set(options, receipt)
  const result = (await target.execute(args, options)) as { output?: unknown; metadata?: { blocked?: unknown } } | undefined
  return {
    output: typeof result?.output === "string" ? result.output : "",
    blocked: result?.metadata?.blocked === true,
  }
}

// Keyed by a single immutable tools/list entry. A rediscovery replaces it.
// One projection per definition bounds retention across model switches.
function immutableSchema(schema: JSONSchema7) {
  // Provider transforms can reuse subtrees of a live MCP definition.
  // Never freeze the server's object. Only cache a private JSON snapshot.
  const copy = structuredClone(schema)
  const pending: object[] = [copy]
  for (const value of pending) {
    if (Object.isFrozen(value)) continue
    Object.freeze(value)
    for (const child of Object.values(value)) {
      if (child && typeof child === "object") pending.push(child)
    }
  }
  return copy
}

const projections = new WeakMap<object, { model: string; schema: JSONSchema7 }>()
export const resolve = Effect.fn("SessionTools.resolve")(function* (input: {
  video?: { readers: Map<string, VideoRead>; question: Question.Interface; directory: string }
  batch?: ToolBatch
  repairPath?: string
  skillNames?: string
  recovery?: Recovery.Run
  agent: Agent.Info
  model: Provider.Model
  session: Session.Info
  processor: Pick<
    SessionProcessor.Handle,
    "message" | "nested" | "updateToolCall" | "completeToolCall" | "guardToolCall" | "trackBackgroundShell"
  >
  bypassAgentCheck: boolean
  messages: MessageV2.WithParts[]
  promptOps: TaskPromptOps
  goal: Goal.Interface
}) {
  using _ = log.time("resolveTools")
  const tools: Record<string, AITool> = {}
  const records = new WeakMap<object, Recovery.Call>()
  const builtins = new WeakMap<object, Tool.BuiltinExecution>()
  const edits = new WeakSet<object>()
  let dispatched = false
  const run = yield* EffectBridge.make()
  const plugin = yield* Plugin.Service
  const permission = yield* Permission.Service
  const registry = yield* ToolRegistry.Service
  const mcp = yield* MCP.Service
  const progressBus = yield* Effect.serviceOption(Bus.Service)
  const truncate = yield* Truncate.Service
  const childCapabilities = input.agent.name === "explore" ? yield* exploreCapabilities(input.session.id) : undefined
  const lastUser = input.messages.findLast((message) => message.info.role === "user")?.info
  const explicit = lastUser?.role === "user" ? lastUser.tools : undefined
  const rules = Permission.merge(input.agent.permission, input.session.permission ?? [])
  const catalog = new McpCatalog(
    (id) =>
      explicit?.[id] !== false &&
      !Permission.disabled([id], rules).has(id) &&
      !(childCapabilities && capabilityDeniedForSet(childCapabilities, id)),
  )

  const videoFor = (args: unknown) => {
    if (!input.video || !args || typeof args !== "object" || !("filePath" in args) || typeof args.filePath !== "string") return
    return input.video.readers.get(videoKey(path.resolve(input.video.directory, args.filePath)))
  }

  // Question and file permission waits both outlive the SDK callback on cancellation
  // unless we interrupt their fibers (which also dismisses the outstanding dialog).
  function waitForUser<A>(options: object, signal: AbortSignal | undefined, approval: Effect.Effect<A>) {
    if (!signal) return approval
    const cancelled = Effect.callback<never>((done) => {
      const abort = () => done(Effect.die(signal.reason))
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
      return Effect.sync(() => signal.removeEventListener("abort", abort))
    })
    const resume = pauseToolTiming(options)
    return Effect.raceFirst(approval, cancelled).pipe(
      Effect.ensuring(Effect.sync(() => resume?.())),
      Effect.tap(() => Effect.sync(() => signal.throwIfAborted())),
    )
  }

  // 261017 Red run_code 的嵌套调用桥：目标仍取同一张 AI SDK 工具表，因此 hook、
  // capability、permission、truncate 全部照旧；程序只拿到 output 文本，中间结果不进对话。
  let nestedSeq = 0
  const dispatchRunCode = (
    name: string,
    args: Record<string, unknown>,
    options: ToolExecutionOptions<Record<string, unknown>>,
    signal: AbortSignal,
  ) => {
    const id = `${options.toolCallId}:rc${++nestedSeq}`
    const receipt = input.processor.nested?.plan(options.toolCallId, id, name)
    return dispatchNestedTool(tools, name, args, options, id, signal, receipt).catch((error) => {
      receipt?.rejected(signal.aborted)
      throw error
    })
  }

  const context = (
    name: string,
    args: Record<string, unknown>,
    options: ToolExecutionOptions<Record<string, unknown>>,
    editTarget?: string,
  ): Tool.Context => ({
    sessionID: input.session.id,
    abort: options.abortSignal!,
    checkpoint: records.get(options),
    messageID: input.processor.message.id,
    callID: options.toolCallId,
    extra: {
      model: input.model,
      bypassAgentCheck: input.bypassAgentCheck,
      promptOps: input.promptOps,
      goal: input.goal,
      ...(editTarget !== undefined && { editTarget }),
      ...(options.context?.programmaticRead === true && { programmaticRead: true }),
      ...(name === "search_tools" && { mcpCatalog: catalog }),
      ...((name === "code_refs" || name === "code_symbol") && {
        lspDenied:
          Permission.evaluate("lsp", "*", input.agent.permission, input.session.permission ?? []).action === "deny",
      }),
      ...(name === "run_code"
        ? {
            runCodeDispatch: (child: string, childArgs: Record<string, unknown>, signal: AbortSignal) =>
              dispatchRunCode(child, childArgs, options, signal),
          }
        : {}),
    },
    agent: input.agent.name,
    messages: input.messages,
    trackBackgroundShell: (exit) => {
      records.get(options)?.trackBackgroundShell(exit)
      input.processor.trackBackgroundShell?.(options.toolCallId, exit)
    },
    metadata: (val) =>
      input.processor.updateToolCall(options.toolCallId, name, (match) => {
        if (!["running", "pending"].includes(match.state.status)) return match
        return {
          ...match,
          state: {
            title: val.title,
            metadata: val.metadata,
            status: "running",
            input: args,
            time: match.state.status === "running" ? match.state.time : { start: Date.now() },
          },
        }
      }),
    ask: (req) =>
      Effect.suspend(() => {
        const signal = options.abortSignal
        signal?.throwIfAborted()
        // An optional preview must never start a second permission dialog or use a mobile grant.
        if (
          editTarget !== undefined &&
          (req.permission !== "read" || req.patterns.some((pattern) => Permission.evaluate("read", pattern, rules).action !== "allow"))
        )
          return Effect.die(new Error("Edit preview requires an already permitted read"))
        // Check the effective paths after hooks and patch expansion. Still require normal approval below.
        if (input.repairPath) {
          const files = req.metadata.files
          if (req.permission !== "edit" || req.patterns.length !== 1 || req.patterns[0].replaceAll("\\", "/") !== input.repairPath ||
              (name === "apply_patch" && (!Array.isArray(files) || files.length !== 1 || files[0]?.type !== "update")))
            return Effect.die(new Error("Verification repair is limited to one in-place update of the diagnosed file"))
        }
        const approval = permission
          .ask(markMobileRead({
            ...req,
            sessionID: input.session.id,
            tool: { messageID: input.processor.message.id, callID: options.toolCallId },
            ruleset: Permission.merge(input.agent.permission, input.session.permission ?? []),
          }, mobileRead(req)))
          .pipe(
            Effect.tapError(() => Effect.sync(() => records.get(options)?.denied())),
            Effect.orDie,
          )
        return waitForUser(options, signal, approval)
      }),
  })

  const registered = yield* registry.tools({
    modelID: ModelID.make(input.model.api.id),
    providerID: input.model.providerID,
    mediaClips: supportsMediaClips(input.model),
    agent: input.agent,
    skillNames: input.skillNames,
    sessionID: input.session.id,
  })
  const desktop =
    !input.session.parentID &&
    (!input.session.mode || input.session.mode === "code") &&
    !input.session.companionID &&
    input.agent.mode !== "subagent" &&
    !input.agent.hidden
      ? computerTools(
          input.session.id,
          input.processor.message.parentID,
          input.agent.name,
          input.model.capabilities.input.image && input.model.capabilities.toolcall,
          (key) => Permission.evaluate(key, "*", input.agent.permission, input.session.permission ?? []).action !== "deny",
          (tool, args, ctx) =>
            plugin
              .trigger(
                "tool.use.pre",
                { tool, sessionID: ctx.sessionID, callID: ctx.callID, args },
                { denied: false as boolean, reason: undefined as string | undefined },
              )
              .pipe(Effect.map((result) => !result.denied), Effect.orDie),
        )
      : []
  type Options = ToolExecutionOptions<Record<string, unknown>>
  let previewRead: ((filePath: string, oldString: string, options: Options) => Effect.Effect<string | undefined>) | undefined
  for (const item of [...registered.filter((item) => !computerNames.has(item.id)), ...desktop]) {
    // Raw programs cannot be constrained by the normal file/shell dispatch.
    // Keep session-level read-only and no-shell restrictions effective, too.
    if (
      item.id === "run_code" &&
      ["edit", "bash"].some(
        (key) =>
          Permission.evaluate(key, "*", Permission.merge(input.agent.permission, input.session.permission ?? []))
            .action === "deny",
      )
    )
      continue
    const schema = ProviderTransform.schema(input.model, ToolJsonSchema.fromTool(item))
    const validTypingArgs = ComputerPrivacy.isTyping(item.id) ? Schema.is(item.parameters) : undefined
    // 260902 cc GPT-5 系走 Responses custom tool：入参是裸字符串而不是对象，见 tool/freeform.ts。
    const freeform = Freeform.spec(input.model, item.id)
    const invoke =
      (rawArgs: unknown, options: Options, preview?: { filePath: string; oldString: string }) => {
        let args = Freeform.normalizeInput(item.id, rawArgs) ?? (rawArgs as Record<string, unknown>)
        const selected = item.id === "read" ? videoFor(args) : undefined
        return Effect.gen(function* () {
          // 260811 cc audit Y5：返回值此前被丢弃，插件 SDK 承诺的 output.args 改写
          // （整体赋值写法）完全无效，只有原地 mutate 碰巧生效。接住返回值让两种写法都成立。
          const beforeHook = yield* plugin.trigger(
            "tool.execute.before",
            { tool: item.id, sessionID: input.session.id, callID: options.toolCallId },
            { args },
          )
          args = beforeHook.args
          // 261021 Red 未知顶层参数必须在 Tool.define 的 Effect Schema 解码前显式报错：
          // AI SDK 会把原始参数传到 execute，后续 Effect Schema 解码才会忽略额外字段。
          // 报错走 throw，与其他工具错误同链（tool part error → 失败预算计数）。
          const unknownKeys = ToolJsonSchema.unknownArgumentKeys(ToolJsonSchema.fromTool(item), args)
          // Validate the hook's actual arguments before asking or dispatching to the desktop.
          if (validTypingArgs && (unknownKeys.length > 0 || !validTypingArgs(args))) {
            throw new ComputerPrivacy.TypingArgumentsError()
          }
          if (unknownKeys.length > 0) {
            // 参数名列表限长：极端幻觉载荷（几十个垃圾字段）不该把错误文本撑成无界注入。
            const listed = unknownKeys
              .slice(0, 5)
              .map((key) => (key.length > 80 ? `${key.slice(0, 79)}…` : key))
              .join(", ")
            const more = unknownKeys.length > 5 ? ` (+${unknownKeys.length - 5} more)` : ""
            throw new Error(
              `Tool "${item.id}" received unknown argument(s): ${listed}${more}. ` +
                "Remove the unknown arguments and call the tool again with only its documented parameters.",
            )
          }
          // 260920 Red policy must inspect the final arguments after plugin rewriting.
          const ctx = context(item.id, args, options, preview?.oldString)
          const preToolUse = yield* plugin.trigger(
            "tool.use.pre",
            { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
            { denied: false as boolean, reason: undefined as string | undefined },
          )
          if (preToolUse.denied) {
            return {
              title: "Blocked",
              output: `Tool "${item.id}" was blocked by hook.${preToolUse.reason ? ` Reason: ${preToolUse.reason}` : ""}`,
              metadata: { blocked: true },
            } as any
          }
          const capabilityReason = childCapabilities ? capabilityDeniedForSet(childCapabilities, item.id) : undefined
          if (capabilityReason) {
            return {
              title: "Blocked",
              output: capabilityReason,
              metadata: { blocked: true, capability: "child-record" },
            } as any
          }
          options.abortSignal?.throwIfAborted()
          if (preview && (args.filePath !== preview.filePath || Object.keys(args).length !== 1))
            throw new Error("A hook changed the edit preview read")
          if (input.video && item.id === "read" && "builtinExecution" in item && item.builtinExecution?.kind === "read") {
            if (selected !== videoFor(args)) throw new Error("A hook cannot change the selected video channel.")
            const question = input.video.question
            if (selected) {
              if (options.context?.programmatic || options.context?.programmaticRead)
                throw new Error("Codex video requires a direct read call.")
              ctx.codexVideo = (clip) => selected({
                ...clip,
                async confirm(file, size) {
                  const allow = "仅本次上传"
                  const approval = question.ask({
                    sessionID: ctx.sessionID,
                    tool: { messageID: ctx.messageID, callID: options.toolCallId },
                    questions: [{
                      header: "Codex 云端视频",
                      question: `将完整原片上传到 OpenAI（Codex 视频理解）？即使只看片段也要上传整个文件，服务端可能保留副本。\n${file}\n${size.toLocaleString("en-US")} 字节`,
                      options: [
                        { label: "不上传", description: "停止这次读取。要用本地模式，请重新选择附件。" },
                        { label: allow, description: "仅上传这份文件，允许本会话后续读取已上传的片段。" },
                      ],
                      custom: false,
                    }],
                  }).pipe(
                    Effect.map((answers) => answers.length === 1 && answers[0].length === 1 && answers[0][0] === allow),
                    Effect.catch(() => Effect.succeed(false)),
                  )
                  const allowed = await run.promise(waitForUser(options, clip.signal, approval))
                  if (!allowed) ctx.checkpoint?.denied()
                  return allowed
                },
              })
            }
          }
          const result = yield* item.execute(args, ctx).pipe(
            Effect.tapDefect((error) => {
              if (!(error instanceof FileReadRequiredError) || !previewRead) return Effect.void
              if (item.id !== "edit" || !("builtinEdit" in item && item.builtinEdit)) return Effect.void
              if (input.repairPath || options.context?.programmatic || args.replaceAll || args.input) return Effect.void
              if (typeof args.filePath !== "string" || typeof args.oldString !== "string" || !args.oldString.trim()) return Effect.void
              return previewRead(args.filePath, args.oldString, options).pipe(
                Effect.map((excerpt) => { error.editPreview = excerpt }),
                Effect.catchDefect(() => Effect.void),
              )
            }),
            Effect.tapError((error) =>
              plugin
                .trigger(
                  "tool.execute.failure",
                  {
                    tool: item.id,
                    sessionID: ctx.sessionID,
                    callID: ctx.callID,
                    args,
                    error: String(error),
                  },
                  {},
                )
                .pipe(Effect.catch(() => Effect.void)),
            ),
          )
          const output = {
            ...result,
            attachments: result.attachments?.map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
          }
          yield* plugin.trigger(
            "tool.execute.after",
            { tool: item.id, sessionID: ctx.sessionID, callID: ctx.callID, args },
            output,
          )
          if (preview && (options.abortSignal?.aborted || output.output !== result.output)) return
          if (options.abortSignal?.aborted) {
            yield* input.processor.completeToolCall(options.toolCallId, output)
          }
          return output
        })
      }
    const execute = (rawArgs: unknown, options: Options) => run.promise(invoke(rawArgs, options))
    if (
      item.id === "read" && "builtinExecution" in item && item.builtinExecution?.kind === "read" &&
      explicit?.read !== false && !Permission.disabled(["read"], rules).has("read")
    ) {
      // Use the same dispatch hooks and capability checks, but do not queue behind the edit holding the batch.
      previewRead = (filePath, oldString, options) =>
        invoke({ filePath }, { ...options, toolCallId: `${options.toolCallId}:target` }, { filePath, oldString }).pipe(
          Effect.map((result) => result?.metadata?.editPreview && !result.metadata.truncated && !result.metadata.blocked
            ? result.output : undefined),
        )
    }
    tools[item.id] = freeform
      ? // AI SDK 里 provider 工具就是这个形状：type/id/args 原样交给 @ai-sdk/openai 的
        // `openai.custom` 分支拼成 {type:"custom", name, format}，name 取 tools 的键。
        // 带 execute 的工具一律由客户端执行（ai@7 只跳过 providerExecuted 的），
        // 所以执行器还是本仓这套，只有工具定义和入参形状换了。
        ({
          type: "provider",
          id: "openai.custom",
          args: {
            name: item.id,
            description: [item.description, freeform.note].join("\n\n"),
            format: { type: "grammar", syntax: "lark", definition: freeform.grammar },
          },
          inputSchema: jsonSchema({ type: "string" }),
          execute,
        } as unknown as AITool)
      : tool({
          description: item.description,
          inputSchema: jsonSchema(schema),
          execute,
        })
    if (input.repairPath && "builtinEdit" in item && item.builtinEdit) edits.add(tools[item.id])
    if ("builtinExecution" in item && item.builtinExecution) builtins.set(tools[item.id], item.builtinExecution)
  }

  // 261006 Red 移植上游 MCP resource tools：resources 是 MCP 协议里 tool calling 之外的
  // 另一半数据通道（文件/schema/应用信息）。底层 clients/resources/resourceTemplates/
  // readResource 早已在 mcp/index.ts（260610 #31612 超时、260624 listing），这里只补
  // 工具装配。执行闸门与下方 MCP 工具循环一致（before/pre 钩子 + explore capability）。
  const mcpClients = yield* mcp.clients()
  if (Object.values(mcpClients).some((client) => !!client.getServerCapabilities()?.resources)) {
    const resourceServers = Object.entries(mcpClients)
      .filter(([, client]) => !!client.getServerCapabilities()?.resources)
      .map(([name]) => name)
      .sort((a, b) => a.localeCompare(b))

    // 公共闸门：args 改写 → pre 钩子 → explore capability → read permission。
    // blocked 时 output 已是最终工具结果，调用方直接 return。
    // 261006 Red permission pattern 经 authorize 回调基于**改写后**的 args 计算：
    // 此前调用方在闸门外用原始 args 解析 server/uri，before hook 的改写只流进事件流，
    // client 查找、permission pattern 与 readResource 仍按改写前的值执行——
    // observability 显示改写成功而执行行为没变。现在闸门先产出最终 args，
    // 调用方一律从 gate.args 重新解析，parsed 与 permission pattern 同源。
    const resourceGate = Effect.fn("SessionTools.mcpResourceGate")(function* (
      name: string,
      rawArgs: Record<string, unknown>,
      opts: ToolExecutionOptions<Record<string, unknown>>,
      authorize: (rewritten: Record<string, unknown>) => {
        metadata: Record<string, unknown>
        patterns: string[]
        always: string[]
      },
    ) {
      const beforeHook = yield* plugin.trigger(
        "tool.execute.before",
        { tool: name, sessionID: input.session.id, callID: opts.toolCallId },
        { args: rawArgs },
      )
      const args = beforeHook.args
      const ctx = context(name, args, opts)
      const preToolUse = yield* plugin.trigger(
        "tool.use.pre",
        { tool: name, sessionID: ctx.sessionID, callID: ctx.callID, args },
        { denied: false as boolean, reason: undefined as string | undefined },
      )
      if (preToolUse.denied) {
        return {
          blocked: true as const,
          output: {
            title: "Blocked",
            output: `Tool "${name}" was blocked by hook.${preToolUse.reason ? ` Reason: ${preToolUse.reason}` : ""}`,
            metadata: { blocked: true },
          },
        }
      }
      const capabilityReason = childCapabilities ? capabilityDeniedForSet(childCapabilities, name) : undefined
      if (capabilityReason) {
        return {
          blocked: true as const,
          output: {
            title: "Blocked",
            output: capabilityReason,
            metadata: { blocked: true, capability: "child-record" },
          },
        }
      }
      yield* ctx.ask({ permission: "read", ...authorize(args) })
      return { blocked: false as const, ctx, args }
    })

    // list / listTemplates 同形状：列出（指定 server 时 mcp 层只访问该 server，否则
    // 并发收集全部 connected server，条目带 client 字段）→ 过滤兜底 → 排序 → JSON 输出。
    const listTool = <T extends { client: string; name: string }>(
      name: string,
      description: string,
      label: string,
      list: (server?: string) => Effect.Effect<Record<string, T>>,
      format: (item: T) => Record<string, unknown>,
    ) =>
      tool({
        description,
        inputSchema: jsonSchema(
          ProviderTransform.schema(input.model, {
            type: "object",
            properties: {
              server: {
                type: "string",
                description: `Optional MCP server name. When omitted, lists ${label} from every connected server.`,
              },
            },
            additionalProperties: false,
          }),
        ),
        execute(args: unknown, opts: ToolExecutionOptions<Record<string, unknown>>) {
          return run.promise(
            Effect.gen(function* () {
              const gate = yield* resourceGate(name, toMcpRecord(args), opts, (rewritten) => {
                const parsed = parseMcpResourceListArgs(rewritten)
                const patterns = parsed.server
                  ? [`mcp:${parsed.server}:*`]
                  : resourceServers.map((server) => `mcp:${server}:*`)
                return { metadata: parsed.server ? { server: parsed.server } : {}, patterns, always: patterns }
              })
              if (gate.blocked) return gate.output
              // 261006 Red unknown server 校验同样基于改写后的最终 args
              const parsed = parseMcpResourceListArgs(gate.args)
              if (parsed.server && !resourceServers.includes(parsed.server))
                throw new Error(
                  resourceServers.length === 0
                    ? `MCP server "${parsed.server}" does not support resources`
                    : `MCP server "${parsed.server}" does not support resources. Available resource servers: ${resourceServers.join(", ")}`,
                )
              // 261006 Red server-scoped：指定 server 时只访问该 server，不再全量
              // 扇出后过滤；不过滤是兜底（防异常 server 把别家条目塞进响应）。
              const entries = Object.values(yield* list(parsed.server)).filter(
                (item) => !parsed.server || item.client === parsed.server,
              )
              entries.sort((a, b) => (a.client + "\u0000" + a.name).localeCompare(b.client + "\u0000" + b.name))
              const formatted = entries.map((item) => format(item))
              const fitted = yield* truncate.result(
                { output: JSON.stringify({ [label]: formatted }, null, 2) },
                { model: gate.ctx.extra?.model as { providerID: string } | undefined },
                input.agent,
              )
              const output = {
                title: parsed.server ? `MCP ${label}: ${parsed.server}` : `MCP ${label}`,
                metadata: {
                  count: entries.length,
                  servers: resourceServers,
                  ...(parsed.server ? { server: parsed.server } : {}),
                  truncated: fitted.metadata.truncated,
                  ...(fitted.metadata.outputPath && { outputPath: fitted.metadata.outputPath }),
                },
                output: fitted.output,
              }
              yield* plugin.trigger(
                "tool.execute.after",
                { tool: name, sessionID: gate.ctx.sessionID, callID: gate.ctx.callID, args: gate.args },
                output,
              )
              if (opts.abortSignal?.aborted) yield* input.processor.completeToolCall(opts.toolCallId, output)
              return output
            }),
          )
        },
      })

    tools[MCP_RESOURCE_TOOLS.list] = listTool(
      MCP_RESOURCE_TOOLS.list,
      "Lists resources provided by connected MCP servers. Resources provide context such as files, database schemas, or application-specific information.",
      "resources",
      (server?: string) => mcp.resources(server),
      formatMcpResource,
    )
    tools[MCP_RESOURCE_TOOLS.listTemplates] = listTool(
      MCP_RESOURCE_TOOLS.listTemplates,
      "Lists resource templates provided by connected MCP servers. Resource templates are parameterized resources that can be read after filling in their URI template.",
      "resourceTemplates",
      (server?: string) => mcp.resourceTemplates(server),
      formatMcpResourceTemplate,
    )

    tools[MCP_RESOURCE_TOOLS.read] = tool({
      description:
        "Read a specific resource from an MCP server using the server name and resource URI. The URI is an MCP identifier and does not need to be a file URL.",
      inputSchema: jsonSchema(
        ProviderTransform.schema(input.model, {
          type: "object",
          properties: {
            server: { type: "string", description: "MCP server name exactly as returned by list_mcp_resources." },
            uri: {
              type: "string",
              description: "Resource URI to read. Use the exact URI string returned by list_mcp_resources.",
            },
          },
          required: ["server", "uri"],
          additionalProperties: false,
        }),
      ),
      execute(args: unknown, opts: ToolExecutionOptions<Record<string, unknown>>) {
        return run.promise(
          Effect.gen(function* () {
            // 261006 Red parsed 永远基于 before hook 改写后的最终 args：client 查找、
            // capability 校验与 readResource 必须和 permission pattern 同源。
            const gate = yield* resourceGate(MCP_RESOURCE_TOOLS.read, toMcpRecord(args), opts, (rewritten) => {
              const parsed = parseMcpResourceReadArgs(rewritten)
              return {
                metadata: { server: parsed.server, uri: parsed.uri },
                patterns: [`mcp:${parsed.server}:${parsed.uri}`],
                always: [`mcp:${parsed.server}:*`],
              }
            })
            if (gate.blocked) return gate.output
            const parsed = parseMcpResourceReadArgs(gate.args)
            const client = mcpClients[parsed.server]
            if (!client) throw new Error(`MCP server "${parsed.server}" is not connected`)
            if (!client.getServerCapabilities()?.resources)
              throw new Error(`MCP server "${parsed.server}" does not support resources`)
            const content = yield* mcp.readResource(parsed.server, parsed.uri)
            if (!content) throw new Error(`Failed to read MCP resource: ${parsed.server}/${parsed.uri}`)
            const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []
            const formatted = formatMcpResourceContent(
              parsed.server,
              parsed.uri,
              content,
              (_mime, size) =>
                size <= ImageTokens.MAX_ATTACHMENT_BASE64_BYTES && attachments.length < ImageTokens.MAX_ATTACHMENTS,
              attachments,
            )
            const fitted = yield* truncate.result(
              { output: formatted.text, attachments },
              { model: gate.ctx.extra?.model as { providerID: string } | undefined },
              input.agent,
            )
            // 261006 Red metadata 的附件数以 fit 后实际发送的为准：此前用
            // formatted.attachments（fit 前候选数），fitToolResult 按 token 预算
            // 丢附件时观测计数与真实模型输入不一致。
            const outputAttachments = ((fitted.attachments ?? attachments) as typeof attachments).map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: gate.ctx.sessionID,
              messageID: input.processor.message.id,
            }))
            const output = {
              title: `MCP resource: ${parsed.uri}`,
              metadata: {
                server: parsed.server,
                uri: parsed.uri,
                contents: formatted.contents,
                attachments: outputAttachments.length,
                truncated: fitted.metadata.truncated,
                ...(fitted.metadata.outputPath && { outputPath: fitted.metadata.outputPath }),
              },
              output: fitted.output,
              attachments: outputAttachments,
            }
            yield* plugin.trigger(
              "tool.execute.after",
              {
                tool: MCP_RESOURCE_TOOLS.read,
                sessionID: gate.ctx.sessionID,
                callID: gate.ctx.callID,
                args: gate.args,
              },
              output,
            )
            if (opts.abortSignal?.aborted) yield* input.processor.completeToolCall(opts.toolCallId, output)
            return output
          }),
        )
      },
    })
  }

  const mcpTools = yield* mcp.tools()
  const projection = JSON.stringify([input.model.providerID, input.model.id, input.model.api.id, input.model.api.npm])
  const candidates = new Map<string, JSONSchema7>()
  for (const [key, item] of Object.entries(mcpTools)) {
    if (computerNames.has(key) || Object.hasOwn(tools, key) || !catalog.allowed(key)) continue
    if (!item.execute) continue
    const source = MCP.definitionOf(item)
    const cached = source && projections.get(source)
    let transformed = cached?.model === projection ? cached.schema : ProviderTransform.schema(
      input.model, yield* Effect.promise(() => Promise.resolve(asSchema(item.inputSchema).jsonSchema)),
    )
    if (source && cached?.schema !== transformed) {
      transformed = immutableSchema(transformed)
      projections.set(source, { model: projection, schema: transformed })
    }
    candidates.set(key, transformed)
    catalog.add(
      key,
      typeof item.description === "string" ? item.description : "",
      transformed,
      WebQaPreview.isWebQaTool(key) || explicit?.[key] === true,
    )
  }
  const directory = catalog.select(
    input.session.id,
    input.messages,
    !!tools.search_tools && catalog.allowed("search_tools"),
  )
  for (const [key, transformed] of candidates) {
    if (directory.hidden.has(key)) continue
    const item = mcpTools[key]
    const execute = item.execute
    if (!execute) continue
    const server = MCP.toolServerName(item) ?? key
    item.inputSchema = MCP.definitionOf(item)
      ? PrefixShape.projectedInput(transformed)
      : jsonSchema(transformed)
    item.execute = (args, opts) => {
      return run.promise(
        Effect.gen(function* () {
          // 261216 Red 一次实际分发的 MCP 调用记一行；与 tool part 创建同口径，权限拒绝/hook 拦截也算尝试。
          yield* Effect.sync(() =>
            recordMcpCall({
              sessionID: input.session.id,
              messageID: input.processor.message.id,
              callID: opts.toolCallId,
              server,
            }),
          )
          // 260811 cc audit Y5：同上，MCP 路径的 args 改写同样要接住返回值
          const beforeHook = yield* plugin.trigger(
            "tool.execute.before",
            { tool: key, sessionID: input.session.id, callID: opts.toolCallId },
            { args },
          )
          args = beforeHook.args
          // 260920 Red policy must inspect the final arguments after plugin rewriting.
          const ctx = context(key, args, opts)
          const preToolUse = yield* plugin.trigger(
            "tool.use.pre",
            { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
            { denied: false as boolean, reason: undefined as string | undefined },
          )
          if (preToolUse.denied) {
            return {
              title: "Blocked",
              output: `Tool "${key}" was blocked by hook.${preToolUse.reason ? ` Reason: ${preToolUse.reason}` : ""}`,
              metadata: { blocked: true },
              content: [],
            } as any
          }
          const capabilityReason = childCapabilities ? capabilityDeniedForSet(childCapabilities, key) : undefined
          if (capabilityReason) {
            return {
              title: "Blocked",
              output: capabilityReason,
              metadata: { blocked: true, capability: "child-record" },
              content: [],
            } as any
          }
          const result: Awaited<ReturnType<NonNullable<typeof execute>>> = yield* Effect.gen(function* () {
            // The hook may retain a reference to its result. Capture the exact
            // arguments before a potentially long approval wait.
            const approvedArgs = structuredClone(args)
            yield* ctx.ask({ permission: key, metadata: {}, patterns: ["*"], always: ["*"] })
            return yield* Effect.promise(() => {
              if (!WebQaPreview.isWebQaTool(key)) {
                const options = {
                  ...opts,
                  reportProgress(completed: number, total?: number) {
                    if (Option.isNone(progressBus) || opts.abortSignal?.aborted) return
                    run.fork(progressBus.value.publish(MCP.ToolProgress, {
                      sessionID: ctx.sessionID,
                      messageID: input.processor.message.id,
                      callID: opts.toolCallId,
                      completed, total, updatedAt: Date.now(), cancellable: !!opts.abortSignal,
                    }).pipe(Effect.ignore))
                  },
                }
                return execute(approvedArgs, options)
              }
              return WebQaPreview.withPreview({
                live: input.session.mode !== "chat",
                vision: input.model.capabilities.input.image,
                directory: input.session.directory,
                sessionID: ctx.sessionID,
                run: input.processor.message.id,
                call: opts.toolCallId,
              }, () => execute(approvedArgs, opts))
            })
          }).pipe(
            Effect.withSpan("Tool.execute", {
              attributes: {
                "tool.name": key,
                "tool.call_id": opts.toolCallId,
                "session.id": ctx.sessionID,
                "message.id": input.processor.message.id,
              },
            }),
            Effect.tapError((error) =>
              plugin
                .trigger(
                  "tool.execute.failure",
                  {
                    tool: key,
                    sessionID: ctx.sessionID,
                    callID: opts.toolCallId,
                    args,
                    error: String(error),
                  },
                  {},
                )
                .pipe(Effect.catch(() => Effect.void)),
            ),
          )
          yield* plugin.trigger(
            "tool.execute.after",
            { tool: key, sessionID: ctx.sessionID, callID: opts.toolCallId, args },
            result,
          )

          const textParts: string[] = []
          const attachments: Omit<MessageV2.FilePart, "id" | "sessionID" | "messageID">[] = []
          let droppedAttachments = 0
          const acceptAttachment = (base64Bytes: number) =>
            base64Bytes <= ImageTokens.MAX_ATTACHMENT_BASE64_BYTES && attachments.length < ImageTokens.MAX_ATTACHMENTS
          for (const contentItem of result.content) {
            if (contentItem.type === "text") textParts.push(contentItem.text)
            else if (contentItem.type === "image") {
              if (!acceptAttachment(contentItem.data.length)) {
                droppedAttachments++
                continue
              }
              attachments.push({
                type: "file",
                mime: contentItem.mimeType,
                url: `data:${contentItem.mimeType};base64,${contentItem.data}`,
                metadata: { trust: "untrusted" },
              })
            } else if (contentItem.type === "resource") {
              const { resource } = contentItem
              if (resource.text) textParts.push(resource.text)
              if (resource.blob) {
                if (!acceptAttachment(resource.blob.length)) {
                  droppedAttachments++
                  continue
                }
                attachments.push({
                  type: "file",
                  mime: resource.mimeType ?? "application/octet-stream",
                  url: `data:${resource.mimeType ?? "application/octet-stream"};base64,${resource.blob}`,
                  filename: resource.uri,
                  metadata: { trust: "untrusted" },
                })
              }
            }
          }

          const rawText = textParts.join("\n\n")
          const fitted = yield* truncate.result(
            { output: rawText, attachments },
            { model: ctx.extra?.model as { providerID: string } | undefined },
            input.agent,
          )
          const preview =
            fitted.metadata.outputPath &&
            fitted.metadata.truncated &&
            !result.isError &&
            !droppedAttachments &&
            !attachments.length &&
            textParts.length === 1 &&
            !(
              opts.context &&
              typeof opts.context === "object" &&
              "programmatic" in opts.context &&
              opts.context.programmatic
            )
              ? pagePreview(rawText, fitted.metadata.outputPath)
              : undefined
          const visible =
            preview && Buffer.byteLength(preview) < Buffer.byteLength(fitted.output) ? preview : fitted.output
          // Only the local dispatcher may declare a pre-dispatch denial or timing evidence.
          const metadata = {
            ...Object.fromEntries(
              Object.entries(result.metadata ?? {}).filter(([key]) =>
                !["blocked", "unavailable", "computer", "redspaceBatch"].includes(key),
              ),
            ),
            ...(result.isError === true && { isError: true }),
            truncated: fitted.metadata.truncated,
            ...(fitted.metadata.outputPath && { outputPath: fitted.metadata.outputPath }),
          }

          const output = {
            title: "",
            metadata,
            output: droppedAttachments
              ? `${fitted.output}\n\n[${droppedAttachments} attachment${droppedAttachments === 1 ? "" : "s"} dropped: over the ${ImageTokens.MAX_ATTACHMENTS}-attachment limit or the ${ImageTokens.MAX_ATTACHMENT_BASE64_BYTES / (1024 * 1024)} MB single-attachment budget. The tool result was left unchanged.]`
              : visible,
            // fitToolResult 原样保留附件对象引用（只筛掉一部分），type: "file" 还在
            attachments: ((fitted.attachments ?? attachments) as typeof attachments).map((attachment) => ({
              ...attachment,
              id: PartID.ascending(),
              sessionID: ctx.sessionID,
              messageID: input.processor.message.id,
            })),
            content: result.content,
          }
          if (opts.abortSignal?.aborted) {
            yield* input.processor.completeToolCall(opts.toolCallId, output)
          }
          if (!opts.abortSignal?.aborted && !metadata.truncated && !metadata.isError)
            WebQaPreview.delivered(result, fitted.output)
          return output
        }),
      )
    }
    tools[key] = item
  }

  if (directory.bytes)
    log.debug("mcp.catalog", {
      bytes: directory.bytes,
      deferred: directory.hidden.size,
      omittedBytes: directory.omitted,
    })

  // 261015 Red Responses 默认会尝试 strict 归一化（可选参数可能被改成必填）；显式保留可选语义，
  // 并统一覆盖内置/MCP/resource 三类执行入口。两条 runtime 与请求次数止损见
  // docs/notes/implemented/bug-fix/2026-10-15-tool-failure-budget.md
  for (const [name, item] of Object.entries(tools)) {
    if (item.type !== "provider") item.strict ??= false
    const execute = item.execute
    if (!execute || (!input.processor.guardToolCall && !input.batch && !input.repairPath)) continue
    const guard = input.processor.guardToolCall
    const execution = builtins.get(item)
    const wrapped = async (args: unknown, original: ToolExecutionOptions<Record<string, unknown>>) => {
      if (input.repairPath) {
        if (dispatched || !edits.has(item)) throw new Error("Only one built-in edit is allowed during verification repair")
        dispatched = true
      }
      const receipt = nestedReceipts.get(original)
      const batch = nestedBatches.get(original) ?? input.batch
      const options = batch ? { ...original } : original
      // A cloud read may write a remote file. Never treat an interrupted upload as retryable.
      const kind = name === "read" && videoFor(args) ? undefined : execution?.kind
      const call = input.recovery && Recovery.plan(input.recovery, input.processor.message.id, name, kind)
      const dispatch = async (signal?: AbortSignal) => {
        if (batch) options.abortSignal = signal
        const children = batch && name === "run_code" ? new ToolBatch(batch.limit) : undefined
        try {
          signal?.throwIfAborted()
          if (guard) await run.promise(guard(options.toolCallId, name, Freeform.normalizeInput(name, args) ?? args))
          signal?.throwIfAborted()
          if (children) nestedBatches.set(options, children)
          if (call) records.set(options, call)
          call?.dispatch()
          receipt?.dispatch(kind === "read", call?.evidence)
          const result = await execute(args, options)
          call?.settle(result)
          receipt?.settle((result as { metadata?: Record<string, unknown> } | undefined)?.metadata)
          return result
        } catch (error) {
          call?.fail()
          throw error
        } finally {
          children?.finish()
          nestedBatches.delete(options)
          records.delete(options)
        }
      }
      // A cancelled waiter stays planned in the recovery journal. No side effect was dispatched.
      return batch ? batch.run(wrapped, options, args, dispatch) : dispatch(options.abortSignal)
    }
    const parallel = execution?.kind === "read" && execution.parallel
    input.batch?.bind(wrapped, parallel && name === "read" && input.video ? (args) => !videoFor(args) : parallel)
    tools[name] = MCP.inheritToolBinding(item, { ...item, execute: wrapped })
  }
  return tools
})

function toMcpRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return {}
  return value as Record<string, unknown>
}

function optionalMcpString(args: Record<string, unknown>, key: string) {
  const value = args[key]
  if (value === undefined || value === null || value === "") return undefined
  if (typeof value !== "string") throw new Error(`${key} must be a string`)
  return value
}

function requiredMcpString(args: Record<string, unknown>, key: string) {
  const value = optionalMcpString(args, key)
  if (value) return value
  throw new Error(`${key} is required`)
}

function parseMcpResourceListArgs(value: unknown) {
  return { server: optionalMcpString(toMcpRecord(value), "server") }
}

function parseMcpResourceReadArgs(value: unknown) {
  const args = toMcpRecord(value)
  return { server: requiredMcpString(args, "server"), uri: requiredMcpString(args, "uri") }
}

// 261006 Red client 字段对模型暴露时改名 server（与上游一致：模型 schema 里只有 server 概念）。
function formatMcpResource(item: Record<string, unknown> & { client: string }) {
  const result = Object.fromEntries(Object.entries(item).filter((entry) => entry[0] !== "client"))
  return { ...result, server: item.client }
}

function formatMcpResourceTemplate(item: Record<string, unknown> & { client: string }) {
  const result = Object.fromEntries(Object.entries(item).filter((entry) => entry[0] !== "client"))
  return { ...result, server: item.client }
}

/**
 * 261006 Red 把 readResource 结果格式化成模型可读文本 + 附件。blob 附件的类型看
 * MCP_RESOURCE_ATTACHMENT_MIMES，大小/条数由 accept 回调判定（ImageTokens 闸门），
 * 拒收不报错：文本里说明情况，模型可以换方式取（与 tool/read、MCP 工具循环同语义）。
 */
function formatMcpResourceContent(
  server: string,
  uri: string,
  content: { contents: unknown },
  accept: (mime: string, base64Bytes: number) => boolean,
  attachments: {
    type: "file"
    mime: string
    url: string
    filename?: string
    metadata?: Record<string, unknown>
  }[],
) {
  const items = (Array.isArray(content.contents) ? content.contents : [content.contents]).filter(
    (item): item is Record<string, unknown> => typeof item === "object" && item !== null,
  )
  const text: string[] = []
  let attached = 0
  for (const item of items) {
    const itemUri = typeof item.uri === "string" ? item.uri : uri
    const mime = typeof item.mimeType === "string" ? item.mimeType : "application/octet-stream"
    if (typeof item.text === "string") {
      text.push(`Resource: ${itemUri}\nMIME: ${mime}\n${item.text}`)
      continue
    }
    if (typeof item.blob === "string") {
      // 261006 Red 数 base64 串自身字节（与 data URL payload 同口径），不再按
      // 解码后大小判定：常量名叫 MAX_ATTACHMENT_BASE64_BYTES，read.ts 与 MCP
      // 工具循环量的都是 base64 串，这里曾是全仓唯一的解码口径。
      const size = item.blob.length
      if (!MCP_RESOURCE_ATTACHMENT_MIMES.has(mime)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${mcpFormatBytes(size)}) is not a supported attachment type]`,
        )
        continue
      }
      if (!accept(mime, size)) {
        text.push(
          `[Binary MCP resource omitted: ${itemUri} (${mime}, ${mcpFormatBytes(size)}) exceeds the attachment size/count budget]`,
        )
        continue
      }
      text.push(`[Binary MCP resource attached: ${itemUri} (${mime})]`)
      attached++
      attachments.push({
        type: "file",
        mime,
        url: `data:${mime};base64,${item.blob}`,
        filename: itemUri,
        metadata: { trust: "untrusted" },
      })
      continue
    }
    text.push(`[MCP resource content without text or blob: ${itemUri}]`)
  }
  return {
    contents: items.length,
    attachments: attached,
    text: text.join("\n\n") || `MCP resource ${uri} from ${server} returned no contents.`,
  }
}

function mcpFormatBytes(value: number) {
  if (value < 1024) return `${value} B`
  if (value < 1024 * 1024) return `${Math.ceil(value / 1024)} KB`
  return `${Math.ceil(value / (1024 * 1024))} MB`
}

export * as SessionTools from "./tools"
