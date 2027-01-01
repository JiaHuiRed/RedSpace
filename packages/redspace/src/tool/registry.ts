import { modelTiers, tierLabel } from "./task-models"
import { OfficeTool } from "./office"
import { ReminderTool } from "./reminder"
import { McpCatalog, taskMatch } from "./mcp-catalog"
import { PlanExitTool } from "./plan"
import { Session } from "@/session/session"
import { PromptCaches } from "@/session/prompt-caches"
import { history } from "@/session/partner-guard"
import type { SessionID } from "@/session/schema"
import { PartTable, SessionTable } from "@/session/session.sql"
import * as Database from "@/storage/db"
import { QuestionTool } from "./question"
import { ShellTool } from "./shell"
import { EditTool } from "./edit"
import { GlobTool } from "./glob"
import { GrepTool } from "./grep"
import { MediaReadJsonSchema, ReadTool } from "./read"
import { ASTRA_MEDIA_MODEL } from "@/provider/astra-media"
import { ImageTool } from "./image"
import { Auth } from "@/auth"
import { TaskTool } from "./task"
import { TaskStatusTool } from "./task_status"
import { TodoWriteTool, TodoReadTool } from "./todo"
import { GoalSetTool, GoalDoneTool, GoalClearTool } from "./goal"
import { WebFetchTool } from "./webfetch"
import { WriteTool } from "./write"
import { InvalidTool } from "./invalid"
import { SkillTool } from "./skill"
import * as Tool from "./tool"
import { Config } from "@/config/config"
import { type ToolContext as PluginToolContext, type ToolDefinition } from "@redcode-ai/plugin"
import type { JSONSchema7, JSONSchema7Definition } from "@ai-sdk/provider"
import { Schema } from "effect"
import z from "zod"
import { Plugin } from "../plugin"
import { installSdkModule } from "../plugin/sdk-shim"
import { errorFormat } from "@/util/error"
import { Provider } from "@/provider/provider"
import { ProviderID, type ModelID } from "../provider/schema"
import { WebSearchTool } from "./websearch"
import { RepoCloneTool } from "./repo_clone"
import { RepoOverviewTool } from "./repo_overview"
import { AstGrepTool } from "./ast_grep"
import { CodeContextTool, CodeSymbolTool } from "./rci"
import { CodeRefsTool } from "./rci-refs"
import { GitTool } from "./git"
import { GitHubTool } from "./github"
import { EnvTool } from "./env"
import { RepositoryCache } from "@/reference/repository-cache"
import * as Log from "@redcode-ai/core/util/log"
import { LspTool } from "./lsp"
import * as Truncate from "./truncate"
import { ApplyPatchTool } from "./apply_patch"
import { Glob } from "@redcode-ai/core/util/glob"
import path from "path"
import { pathToFileURL } from "url"
import { Effect, Layer, Context } from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Ripgrep } from "../file/ripgrep"
import { Format } from "../format"
import { InstanceState } from "@/effect/instance-state"
import { EffectBridge } from "@/effect/bridge"
import { Question } from "../question"
import { Todo } from "../session/todo"
import { LSP } from "@/lsp/lsp"
import { Instruction } from "../session/instruction"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Bus } from "../bus"
import { Agent } from "../agent/agent"
import { Git } from "@/git"
import { Skill } from "../skill"
import { Permission } from "@/permission"
import { Reference } from "@/reference/reference"
import { BackgroundCancel } from "../background/cancel"
import { BackgroundJob } from "../background/job"
import { SessionStatus } from "@/session/status"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ContextReadTool, ContextSearchTool, ContextRestoreTool } from "./context"
import { assertExclusive } from "@/session/native-context"
import { SnippetTool } from "./snippet"
import { Snippet } from "@/session/snippet"
import { RunCodeTool } from "./run-code"
import { RunCodeSdk } from "./run-code-sdk"
import { ToolJsonSchema } from "./json-schema"
import { SessionQueryTool } from "./session-query"
import { WorkspaceVisitTool } from "./workspace-visit"
import { CompanionMemoryTool } from "./companion-memory"
import { CompanionProfileTool } from "./companion-profile"
import { Companion } from "@/companion/companion"
import { and, eq, sql } from "drizzle-orm"

const log = Log.create({ service: "tool.registry" })

const SearchToolsParameters = Schema.Struct({
  query: Schema.optional(Schema.String.annotate({ description: "Name, purpose or parameter. Omit to list on-demand tools." })),
  enable: Schema.optional(Schema.String.annotate({ description: "Exact ID. Returns parameters for call_tool." })),
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({ description: "Resume a long definition." }),
})
const SearchToolsWithSignature = Schema.Struct({
  ...SearchToolsParameters.fields,
  signature: Schema.optional(
    Schema.Boolean.annotate({ description: "Return the parameter schema for an exact visible run_code binding" }),
  ),
})

// 260826 Red 内建低频工具按需注册：这些工具全量历史近乎零调用（repo_clone/lsp/repo_overview/
// external-directory 0 次、ast_grep 4 次），默认从模型工具表剔除——省固定前缀 schema token，
// 也避免低频工具诱导模型走弯路（如让 lsp 干 typegraph 的活）。需要时显式开：
// provider.<id>.models.<id>.tools.<id> = true（与 tools() 的 explicit 分支兼容）。
// 261026 Red 补模型侧出口（借鉴 dsh-ops 的 discovery）：search_tools 搜到 gated 工具时可
// {"enable":"<id>"} 激活，下一请求进工具表；配置 explicit 布尔仍最优先，激活集合只在
// 配置缺省时兜底，权限 deny 过滤先于本集合，激活不越权。
// 261026 Red 激活按 sessionID 隔离，并从 search_tools 成功 part 懒恢复；决策见 docs/notes/implemented/feature/2026-10-26-search-tools-gated-activation.md。
const GATED_TOOLS = new Set(["repo_clone", "lsp", "repo_overview", "ast_grep", "external-directory"])
// Tools used together arrive in one request. Role, permission and model
// checks apply to each member independently.
const HOME_GROUPS = [
  ["reminder"],
  ["office"],
  ["task", "task_status"],
  ["code_context", "code_symbol", "code_refs"],
  ["todoread", "todowrite"],
  ["git"],
]
const CODE_GROUPS = [["env"], ["session_query"], ["partner_history"]]
const COMPANION_TOOLS = new Set<string>([OfficeTool.id, ReminderTool.id, CompanionMemoryTool.id, CompanionProfileTool.id, WorkspaceVisitTool.id])

// 261026 Red 插件声明式 view 的序列化上限（字节）。超过就整块丢弃，客户端退回 output 文本。
const PluginViewLimit = 8 * 1024

const PartnerHistoryTool = Tool.build({
  id: "partner_history",
  description: "Search earlier versions of this workspace’s RedSpace.md by text or local date YYYY-MM-DD.",
  parameters: Schema.Struct({
    query: Schema.optional(Schema.String.check(Schema.isMaxLength(256))),
    date: Schema.optional(Schema.String),
  }),
  execute: (params, ctx) => history(ctx, params).pipe(
    Effect.map((output) => ({ title: "Partner history", metadata: {}, output })),
    Effect.orDie,
  ),
})

function memoryTools(sessionID: SessionID | undefined) {
  if (!sessionID) return (id: string) => id !== "partner_history" && !COMPANION_TOOLS.has(id)
  const session = Database.use((db) =>
    db
      .select({ mode: SessionTable.mode, companionID: SessionTable.companion_id, parentID: SessionTable.parent_id })
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get(),
  )
  const chat = session?.mode === "chat" && !!session.companionID && !session.parentID
  const partner = session?.mode === "code" && !session.parentID && !!PromptCaches.souls.get(sessionID)?.partner?.file
  return (id: string) => {
    if (id === "partner_history") return partner
    if (id === PlanExitTool.id) return !chat
    return !COMPANION_TOOLS.has(id) || chat
  }
}

function boundedPluginMetadata(metadata: Record<string, unknown>, id: string) {
  const view = metadata.view
  if (view === undefined) return metadata
  const serialized = JSON.stringify(view)
  const bytes = serialized === undefined ? 0 : Buffer.byteLength(serialized)
  if (bytes <= PluginViewLimit) return metadata
  log.warn("dropping oversized plugin tool view", { tool: id, bytes })
  const { view: _view, ...rest } = metadata
  return rest
}

export function webSearchEnabled(providerID: ProviderID, flags = { exa: false, parallel: false }) {
  return providerID === ProviderID.redcode || flags.exa || flags.parallel
}

type TaskDef = Tool.InferDef<typeof TaskTool>
type ReadDef = Tool.InferDef<typeof ReadTool>

type State = {
  execution: WeakMap<object, Tool.BuiltinExecution>
  custom: Tool.Def[]
  builtin: Tool.Def[]
  task: TaskDef
  read: ReadDef
  // 261026 Red 每个 session 的激活缓存；loaded 区分空缓存与尚未从 part 表恢复。
  activated: Map<SessionID, { loaded: boolean; tools: Set<string> }>
}

export interface Interface {
  readonly ids: () => Effect.Effect<string[]>
  readonly all: () => Effect.Effect<Tool.Def[]>
  readonly named: () => Effect.Effect<{ task: TaskDef; read: ReadDef }>
  readonly tools: (model: {
    providerID: ProviderID
    modelID: ModelID
    mediaClips?: boolean
    agent: Agent.Info
    skillNames?: string
    catalog?: McpCatalog
    sessionID?: SessionID
  }) => Effect.Effect<Tool.Def[]>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/ToolRegistry") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const config = yield* Config.Service
    const plugin = yield* Plugin.Service
    const agents = yield* Agent.Service
    const skill = yield* Skill.Service
    const truncate = yield* Truncate.Service
    const flags = yield* RuntimeFlags.Service

    const invalid = yield* InvalidTool
    const task = yield* TaskTool
    const taskStatus = yield* TaskStatusTool
    const read = yield* ReadTool
    const image = yield* ImageTool.pipe(Effect.provide(Auth.defaultLayer))
    const question = yield* QuestionTool
    const todo = yield* TodoWriteTool
    const todoread = yield* TodoReadTool
    const goalSet = yield* GoalSetTool
    const goalDone = yield* GoalDoneTool
    const goalClear = yield* GoalClearTool
    const lsptool = yield* LspTool
    const plan = yield* PlanExitTool
    const webfetch = yield* WebFetchTool
    const websearch = yield* WebSearchTool
    const repoClone = yield* RepoCloneTool
    const repoOverview = yield* RepoOverviewTool
    const shell = yield* ShellTool
    const globtool = yield* GlobTool
    const writetool = yield* WriteTool
    const edit = yield* EditTool
    const greptool = yield* GrepTool
    const astGreptool = yield* AstGrepTool
    const codeContext = yield* CodeContextTool
    const codeSymbol = yield* CodeSymbolTool
    const codeRefs = yield* CodeRefsTool
    const gittool = yield* GitTool
    const githubtool = yield* GitHubTool
    const envtool = yield* EnvTool
    const patchtool = yield* ApplyPatchTool
    const skilltool = yield* SkillTool
    const snippet = yield* SnippetTool
    const runCode = yield* RunCodeTool
    const contextRead = yield* ContextReadTool
    const contextSearch = yield* ContextSearchTool
    const contextRestore = yield* ContextRestoreTool
    const sessionQuery = yield* SessionQueryTool
    const partnerHistory = yield* PartnerHistoryTool
    const office = yield* OfficeTool
    const reminder = yield* ReminderTool
    const workspaceVisit = yield* WorkspaceVisitTool
    const companionMemory = yield* CompanionMemoryTool
    const companionProfile = yield* CompanionProfileTool
    const agent = yield* Agent.Service

    const state = yield* InstanceState.make<State>(
      Effect.fn("ToolRegistry.state")(function* (ctx) {
        const custom: Tool.Def[] = []

        function fromPlugin(id: string, def: ToolDefinition): Tool.Def {
          // Plugin tools still expose Zod args publicly; keep that compatibility
          // boxed at the registry boundary and give the LLM the original JSON Schema.
          // Normalize missing args to `{}` once — pre-1.14.49 the code was
          // `z.object(def.args)` and Zod silently tolerated undefined (#27451, #27630).
          const args = def.args ?? {}
          const entries = Object.entries(args)
          const allZod = entries.every((entry) => isZodType(entry[1]))
          const zodParams = allZod ? z.object(args) : undefined
          const jsonSchema = zodParams ? zodJsonSchema(zodParams) : legacyJsonSchema(entries)
          const parameters = zodParams
            ? Schema.declare<unknown>((u): u is unknown => zodParams.safeParse(u).success)
            : Schema.Unknown
          return {
            id,
            parameters,
            jsonSchema,
            description: def.description,
            execute: (args, toolCtx) =>
              Effect.gen(function* () {
                // Bridge the host's Effect-based `ask` into a Promise-returning
                // function for the plugin to make sure context persists
                const bridge = yield* EffectBridge.make()
                // 261004 Red 插件的 void metadata 回调不能直接返回未执行的 Effect。
                // 收集同步回执，结束前提交，并与结果合并；见 docs/notes/implemented/feature/2026-10-04-compression-request-evidence.md。
                const update: Parameters<PluginToolContext["metadata"]>[0] = {}
                const pluginCtx: PluginToolContext = {
                  ...toolCtx,
                  ask: (req) => bridge.promise(toolCtx.ask(req)),
                  metadata: (value) => {
                    if (value.title !== undefined) update.title = value.title
                    if (value.metadata) update.metadata = { ...update.metadata, ...value.metadata }
                  },
                  directory: ctx.directory,
                  worktree: ctx.worktree,
                }
                const result = yield* Effect.promise(() => def.execute(args as any, pluginCtx))
                if (update.metadata) update.metadata = boundedPluginMetadata(update.metadata, id)
                if (update.title !== undefined || update.metadata) yield* toolCtx.metadata(update)
                const output = typeof result === "string" ? result : result.output
                // 261026 Red 插件声明式 view 走 metadata，不新增 schema。它是模型可见面前的自定义
                // JSON，必须有硬上限：超限整块丢弃并记日志，避免任意插件把大对象写进 part 表。
                const view = typeof result === "string" ? undefined : result.view
                const metadata = boundedPluginMetadata(
                  {
                    ...update.metadata,
                    ...(typeof result === "string" ? {} : result.metadata),
                    ...(view !== undefined ? { view } : {}),
                  },
                  id,
                )
                // 261112 Red 插件图片与 MCP 同属外部来源：标记 untrusted，processor
                // 跳过 image.normalize 的 CPU 解码。决策：
                // docs/notes/implemented/feature/2026-11-12-mcp-image-trust-tiering.md
                const attachments =
                  typeof result === "string"
                    ? undefined
                    : result.attachments?.map((attachment) => ({
                        ...attachment,
                        metadata: { trust: "untrusted" },
                      }))
                const info = yield* agent.get(toolCtx.agent)
                const out = yield* truncate.result(
                  { output, attachments },
                  { model: toolCtx.extra?.model as { providerID: string } | undefined },
                  info,
                )
                return {
                  title: (typeof result === "string" ? undefined : result.title) ?? update.title ?? "",
                  output: out.output,
                  attachments: out.attachments as typeof attachments,
                  metadata: {
                    ...metadata,
                    truncated: out.metadata.truncated,
                    ...(out.metadata.outputPath && { outputPath: out.metadata.outputPath }),
                  },
                }
              }).pipe(
                Effect.withSpan("Tool.execute", {
                  attributes: {
                    "tool.name": id,
                    "session.id": toolCtx.sessionID,
                    "message.id": toolCtx.messageID,
                    ...(toolCtx.callID ? { "tool.call_id": toolCtx.callID } : {}),
                  },
                }),
              ),
          }
        }

        const dirs = yield* config.directories()
        const matches = dirs.flatMap((dir) =>
          Glob.scanSync("{tool,tools}/*.{js,ts}", { cwd: dir, absolute: true, dot: true, symlink: true }),
        )
        if (matches.length) yield* config.waitForDependencies()
        // 260915 Red 用户文件 import "@redcode-ai/plugin" 在 home 解析不到（该包只在 repo
        // workspace、未发 npm），由进程内虚拟模块兜底，seed 工具不再依赖 npm 安装。
        installSdkModule()
        for (const match of matches) {
          const namespace = path.basename(match, path.extname(match))
          // `match` is an absolute filesystem path from `Glob.scanSync(..., { absolute: true })`.
          // Import it as `file://` so Node on Windows accepts the dynamic import.
          // 260915 Red 单文件失败只弃该文件：原为 Effect.promise，rejection 变 defect 直接
          // 打断整张工具表的构建 → prompt 一起死，UI 永远停在"等待模型响应"且 token 全 0
          // （实测 260914 ses_fr8o…，sqlite.ts 的 ResolveMessage 连累全部内建工具）。
          const mod = yield* Effect.tryPromise({
            try: () => import(pathToFileURL(match).href),
            // 261106 Red 默认 catcher 会把真实错误包成 UnknownError("An error occurred in
            // Effect.tryPromise")，日志只剩这句废话。identity 透传，日志记完整栈。
            catch: (error) => error,
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                log.error("custom tool file failed to load, skipping", { file: match, error: errorFormat(error) })
                return null
              }),
            ),
          )
          if (!mod) continue
          for (const [id, def] of Object.entries(mod)) {
            if (!isPluginTool(def)) continue
            custom.push(fromPlugin(id === "default" ? namespace : `${namespace}_${id}`, def))
          }
        }

        const plugins = yield* plugin.list()
        for (const p of plugins) {
          for (const [id, def] of Object.entries(p.tool ?? {})) {
            custom.push(fromPlugin(id, def))
          }
        }

        const nativeEnabled = (yield* config.get()).compaction?.native?.enabled === true
        if (nativeEnabled) assertExclusive(custom.map((tool) => tool.id))
        const questionEnabled = ["app", "cli", "desktop"].includes(flags.client) || flags.enableQuestionTool

        const tool = yield* Effect.all({
          invalid: Tool.init(invalid),
          shell: Tool.init(shell),
          read: Tool.init(read),
          image: Tool.init(image),
          glob: Tool.init(globtool),
          grep: Tool.init(greptool),
          ast_grep: Tool.init(astGreptool),
          code_context: Tool.init(codeContext),
          code_symbol: Tool.init(codeSymbol),
          code_refs: Tool.init(codeRefs),
          git: Tool.init(gittool),
          github: Tool.init(githubtool),
          env: Tool.init(envtool),
          edit: Tool.init(edit),
          write: Tool.init(writetool),
          snippet: Tool.init(snippet),
          task: Tool.init(task),
          task_status: Tool.init(taskStatus),
          fetch: Tool.init(webfetch),
          todo: Tool.init(todo),
          todoread: Tool.init(todoread),
          goal_set: Tool.init(goalSet),
          goal_done: Tool.init(goalDone),
          goal_clear: Tool.init(goalClear),
          search: Tool.init(websearch),
          repo_clone: Tool.init(repoClone),
          repo_overview: Tool.init(repoOverview),
          skill: Tool.init(skilltool),
          patch: Tool.init(patchtool),
          question: Tool.init(question),
          lsp: Tool.init(lsptool),
          plan: Tool.init(plan),
          run_code: Tool.init(runCode),
          context_read: Tool.init(contextRead),
          context_search: Tool.init(contextSearch),
          context_restore: Tool.init(contextRestore),
          session_query: Tool.init(sessionQuery),
          partner_history: Tool.init(partnerHistory),
          office: Tool.init(office),
          reminder: Tool.init(reminder),
          workspace_visit: Tool.init(workspaceVisit),
          companion_memory: Tool.init(companionMemory),
          companion_profile: Tool.init(companionProfile),
        })

        // 260606 Red define search_tools inline instead of separate file to avoid
        // circular import: search_tools needs to query all tools but registry.ts
        // is the layer that provides ToolRegistry.Service. InstanceState.get(state)
        // breaks the cycle by reading the state directly at call time.
        const searchToolsDef: Tool.Def = {
          id: "search_tools",
          description:
            'Find tools by query, or pass {"enable":"id"} for the exact schema. Use call_tool for loaded tools.',
          parameters: SearchToolsParameters,
          execute: (params: typeof SearchToolsParameters.Type, ctx) =>
            Effect.gen(function* () {
              const s = yield* InstanceState.get(state)
              const catalog = ctx.extra?.mcpCatalog instanceof McpCatalog ? ctx.extra.mcpCatalog : undefined
              const eligible = catalog?.builtins
              const allowed = eligible ? (id: string) => eligible.has(id) : memoryTools(ctx.sessionID)
              const all = [...s.builtin, ...s.custom].filter((tool) => allowed(tool.id) && (!catalog || catalog.allowed(tool.id)))
              const activation = s.activated.get(ctx.sessionID) ?? { loaded: false, tools: new Set<string>() }
              const remember = (id: string) => {
                activation.tools.add(id)
                s.activated.set(ctx.sessionID, activation)
              }
              const deferred = catalog?.builtins ? catalog.deferred : GATED_TOOLS
              const gated = (id: string) => deferred.has(id) && (!!catalog || !activation.tools.has(id))
              if (params.enable !== undefined) {
                const activationResult = catalog?.activation(params.enable, params.offset)
                if (activationResult) {
                  if (activationResult.metadata.activated) remember(params.enable)
                  return activationResult
                }
                const target = all.find((tool) => tool.id === params.enable)
                if (!target) {
                  return {
                    title: "Unknown tool",
                    metadata: { enable: params.enable, activated: false },
                    output: `No tool named "${params.enable}" is available. Use query to find its exact ID.`,
                  }
                }
                if (!gated(target.id)) {
                  return {
                    title: "Not a gated tool",
                    metadata: { enable: params.enable, activated: false },
                    output: `${target.id} is already available (not gated).`,
                  }
                }
                remember(target.id)
                return {
                  title: `Activated ${target.id}`,
                  metadata: { enable: target.id, activated: true },
                  output: `Tool "${target.id}" activated for this session.`,
                }
              }
              const query = params.query?.trim() ?? ""
              const external = catalog?.search(query) ?? []
              const words = query.toLowerCase().split(/\s+/).slice(0, 8)
              const matches = all.filter((t) => {
                if (!query) return gated(t.id)
                const text = (t.id + " " + t.description).toLowerCase()
                if (words.every((w) => text.includes(w)) || taskMatch(query, t.id)) return true
                const fields = Object.keys(ToolJsonSchema.fromTool(t).properties ?? {}).join(" ").toLowerCase()
                return words.every((w) => text.includes(w) || fields.includes(w))
              })
              if (query) matches.sort((a, b) => Number(b.id === query) - Number(a.id === query))
              const lines = matches.slice(0, 16).map((t) => {
                const summary = t.description.replace(/\s+/g, " ").slice(0, 120)
                return `${t.id}${gated(t.id) ? " [gated — enable by exact id]" : ""}: ${summary}`
              })
              return {
                title: query ? `Tools matching "${query}"` : "On-demand tools",
                metadata: {
                  count: matches.length + external.length,
                  total: all.length + (catalog?.size ?? 0),
                  ...(external.length && { mcpMatches: external.length }),
                },
                output:
                  lines.length + external.length > 0
                    ? [
                        query ? `Found ${matches.length + external.length} tool(s) matching "${query}":` : "On-demand tools:",
                        "",
                        ...external,
                        ...lines,
                      ].join("\n")
                    : query ? `No tools found matching "${query}".` : "All available tools are loaded.",
              }
            }).pipe(Effect.orDie),
        }

        return {
          custom,
          execution: new WeakMap<object, Tool.BuiltinExecution>([
            [tool.read, { kind: "read", parallel: true }],
            [tool.grep, { kind: "read", parallel: true }],
            [tool.glob, { kind: "read", parallel: true }],
            [tool.code_context, { kind: "read", parallel: false }],
            [tool.code_symbol, { kind: "read", parallel: false }],
            [tool.code_refs, { kind: "read", parallel: false }],
            [tool.write, { kind: "write" }],
            [tool.edit, { kind: "write" }],
          ]),
          builtin: [
            tool.invalid,
            ...(questionEnabled ? [tool.question] : []),
            tool.shell,
            tool.read,
            tool.snippet,
            tool.glob,
            tool.grep,
            tool.ast_grep,
            tool.code_context,
            tool.code_symbol,
            tool.code_refs,
            tool.git,
            tool.env,
            tool.edit,
            tool.write,
            tool.task,
            ...(flags.experimentalBackgroundSubagents ? [tool.task_status] : []),
            tool.fetch,
            tool.todo,
            tool.todoread,
            ...(flags.enableGoalTools ? [tool.goal_set, tool.goal_done, tool.goal_clear] : []),
            tool.search,
            ...(flags.experimentalReference ? [tool.repo_clone, tool.repo_overview] : []),
            tool.skill,
            tool.patch,
            ...(flags.experimentalLspTool ? [tool.lsp] : []),
            ...(flags.experimentalPlanMode && flags.client === "cli" ? [tool.plan] : []),
            searchToolsDef,
            ...(flags.experimentalRunCode ? [tool.run_code] : []),
            ...(nativeEnabled ? [tool.context_read, tool.context_search, tool.context_restore] : []),
            tool.session_query,
            tool.partner_history,
            tool.office,
            tool.reminder,
            tool.workspace_visit,
            tool.companion_memory,
            tool.companion_profile,
            tool.image,
          ],
          task: tool.task,
          read: tool.read,
          activated: new Map<SessionID, { loaded: boolean; tools: Set<string> }>(),
        }
      }),
    )

    yield* Config.refreshOn(config, ["shell", "shellRouting", "tool_output", "compaction.native.enabled", "plugin"], state)

    const all: Interface["all"] = Effect.fn("ToolRegistry.all")(function* () {
      const s = yield* InstanceState.get(state)
      return [...s.builtin, ...s.custom] as Tool.Def[]
    })

    const ids: Interface["ids"] = Effect.fn("ToolRegistry.ids")(function* () {
      return (yield* all()).map((tool) => tool.id)
    })

    const describeSkill = Effect.fn("ToolRegistry.describeSkill")(function* (agent: Agent.Info, skillNames?: string) {
      const ctx = yield* InstanceState.context
      const names = skillNames ?? Skill.fmt(yield* skill.available(agent, ctx.directory), {
        verbose: false,
        namesOnly: true,
        projectRoot: ctx.project.vcs === "git" ? ctx.worktree : ctx.directory,
      })
      if (!names || names === "No skills are currently available.") return names
      // 261128 Red 去掉与 skill.md 重复的分段介绍：完整描述已在 <available_skills>，这里只留
      // 名字来源与有界的名字表。
      return ["Valid skill names (see <available_skills> for descriptions)", names].join("\n")
    })

    const describeTask = Effect.fn("ToolRegistry.describeTask")(function* (agent: Agent.Info) {
      const items = (yield* agents.list()).filter((item) => item.mode !== "primary")
      const filtered = items.filter(
        (item) => Permission.evaluate("task", item.name, agent.permission).action !== "deny",
      )
      const list = filtered.toSorted((a, b) => a.name.localeCompare(b.name))
      const cfg = yield* config.get()
      const description = list.map((item) => {
        const role = `- ${item.name}: ${item.description ?? "This subagent should only be called manually by the user."}`
        const pair = modelTiers(cfg.subagent_models, item.name)
        if (!pair) return role
        const guidance = item.name === "explore"
          ? "Light for lookups and tracing. Strong for architecture analysis, diagnosis and review."
          : "Prefer light for clear changes, even across modules. Consider strong for a hard problem like a race or design trade-off."
        return `${role} ${tierLabel(pair)}\n  ${guidance}`
      }).join("\n")
      return ["Available roles:", description].join("\n")
    })

    const tools: Interface["tools"] = Effect.fn("ToolRegistry.tools")(function* (input) {
      const ctx = yield* InstanceState.context
      const s = yield* InstanceState.get(state)
      const activation =
        input.sessionID === undefined
          ? undefined
          : {
              sessionID: input.sessionID,
              state: s.activated.get(input.sessionID) ?? { loaded: false, tools: new Set<string>() },
            }
      if (activation) {
        s.activated.set(activation.sessionID, activation.state)
        if (!activation.state.loaded) {
          const rows = Database.use((db) =>
            db
              .select({
                toolID: sql<string | null>`json_extract(${PartTable.data}, '$.state.metadata.enable')`,
              })
              .from(PartTable)
              .where(
                and(
                  eq(PartTable.session_id, activation.sessionID),
                  sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
                  sql`json_extract(${PartTable.data}, '$.tool') = 'search_tools'`,
                  sql`json_extract(${PartTable.data}, '$.state.status') = 'completed'`,
                  sql`json_extract(${PartTable.data}, '$.state.metadata.activated') = 1`,
                ),
              )
              .all(),
          )
          for (const row of rows) {
            if (row.toolID) activation.state.tools.add(row.toolID)
          }
          activation.state.loaded = true
        }
      }

      // 260810 cc audit R3: tools() 此前拿 agent 只用于生成 task/skill 描述，不按权限过滤——
      // permission.env="deny"（含 tools:{x:false} 的转译）对不调 ctx.ask 的工具完全失效，
      // 且被禁工具照样进模型工具表，白白占 token 并诱导模型走死路（如 plan agent 的
      // edit/write）。agent.permission 在 Agent 构造时已是 Ruleset，用 core 现成的
      // Permission.disabled（生效规则=findLast 末条优先，仅 pattern:"*" 的 deny 下架；
      // write/edit/apply_patch 合并走 "edit" 键）剔除；带 pattern 例外的
      // （如 bash 全禁但放行 "git *"）保留给执行期 ctx.ask 逐次把关。
      const allowed = memoryTools(input.sessionID)
      const candidates = (yield* all()).filter((tool) => allowed(tool.id))
      const deniedTools = Permission.disabled(
        candidates.map((tool) => tool.id),
        input.agent.permission ?? [],
      )

      // 260811 cc audit Y4：apply_patch vs edit/write 此前只靠 modelID.includes("gpt-")
      // 字符串猜测——自定义网关/别名模型名带 "gpt-" 就整个失去 edit/write，真 GPT 被
      // 别名则拿不到 apply_patch，且无任何提示。给显式出口：provider.<id>.models.<id>.tools
      // 的布尔表按 tool.id 直接定夺（agent 级 deny 仍然最高优先），猜测降级为无配置时的兜底。
      const modelTools = (yield* config.get()).provider?.[input.providerID]?.models?.[input.modelID]?.tools

      const catalog = input.catalog
      const eligible = candidates.filter((tool) => {
        // Apply session switches before generating program bindings as well as the discovery list.
        if (deniedTools.has(tool.id) || (catalog && !catalog.allowed(tool.id))) return false
        if (tool.id === ImageTool.id && deniedTools.has(EditTool.id)) return false

        // 261018 Red run_code 与 edit 的权限不等价：程序里能直接调 Bun.write / fs 落盘，
        // 不经过 edit 的授权链，而「edit 全 deny」正是只读姿态（plan 与只读自定义角色）
        // 表达「不改文件」的唯一方式。与 shell 的差别也在这条：shell 的破坏性命令还有
        // destructive 检查兜着，程序内的写盘连一个信号都没有。
        // 注意这不是沙箱——它只保证受限角色看不到这个工具，程序本身仍以同等 OS 权限运行。
        if (
          tool.id === RunCodeTool.id &&
          ["edit", ShellTool.id].some(
            (permission) => Permission.evaluate(permission, "*", input.agent.permission).action === "deny",
          )
        )
          return false

        const explicit = modelTools?.[tool.id]
        if (explicit !== undefined) return explicit

        if (tool.id === WebSearchTool.id) {
          return webSearchEnabled(input.providerID, { exa: flags.enableExa, parallel: flags.enableParallel })
        }

        const usePatch =
          input.modelID.includes("gpt-") && !input.modelID.includes("oss") && !input.modelID.includes("gpt-4")
        if (tool.id === ApplyPatchTool.id) return usePatch
        if (tool.id === EditTool.id || tool.id === WriteTool.id) return !usePatch

        return true
      })

      const enabled = activation?.state.tools
      if (catalog) {
        catalog.modelTools = modelTools
        const ids = new Set(eligible.map((t) => t.id))
        catalog.builtins = ids
        for (const id of enabled ?? []) catalog.activated.add(id)
        if (ids.has("search_tools") && catalog.allowed("call_tool") && modelTools?.call_tool !== false && !ids.has("call_tool")) {
          for (const group of [...(catalog.home ? HOME_GROUPS : CODE_GROUPS), ["snippet"]])
            catalog.defer(group.filter((id) => ids.has(id)))
          for (const id of GATED_TOOLS) if (ids.has(id)) catalog.defer([id])
        }
      }
      const filtered = eligible.filter(({ id }) => {
        if (catalog?.deferred.has(id)) return true
        return !GATED_TOOLS.has(id) || modelTools?.[id] || enabled?.has(id)
      })

      // 261017 Red PTC：SDK 声明只包含本次请求真正可见的工具（已过权限与模型过滤），
      // 模型因此不会看到调用不了的绑定。生成器按 id 排序，同一集合逐字节同前缀。
      const runCodeSdk = filtered.some((entry) => entry.id === RunCodeTool.id)
        ? RunCodeSdk.declaration(
            // Like the executable table, the last binding wins if a custom tool shadows a built-in.
            [...new Map(filtered.map((entry) => [entry.id, entry])).values()]
              .filter((entry) => entry.id !== RunCodeTool.id && !catalog?.deferred.has(entry.id))
              .map((entry) => ({
                id: entry.id,
                description: entry.description,
                schema: ToolJsonSchema.fromTool(entry),
                programResult: entry.programResult,
              })),
            filtered.some((entry) => entry.id === "search_tools"),
          )
        : undefined

      const result = yield* Effect.forEach(
        filtered,
        Effect.fnUntraced(function* (tool: Tool.Def) {
          using _ = log.time(tool.id)
          const parameters = runCodeSdk?.compact && tool.id === "search_tools" ? SearchToolsWithSignature : tool.parameters
          // The static tool catalog only knows IDs. Live sessions also check the resolved adapter and modalities.
          const mediaRead = tool === s.read && input.mediaClips !== false &&
            input.providerID === "openai" && input.modelID === ASTRA_MEDIA_MODEL
          const schema = mediaRead ? MediaReadJsonSchema : tool.jsonSchema
          const output = {
            description: mediaRead
              ? `${tool.description}\n- Read local video/audio directly. Use media for a specific interval or a closer look. Frames are sampled; audio is sent to the model, not transcribed.`
              : tool.description,
            parameters,
            jsonSchema: schema,
          }
          yield* plugin.trigger("tool.definition", { toolID: tool.id }, output)
          const jsonSchema = output.parameters === parameters || output.jsonSchema !== schema ? output.jsonSchema : undefined
          return {
            id: tool.id,
            builtinExecution: s.execution.get(tool),
            ...(runCodeSdk && tool.programResult && { programResult: tool.programResult }),
            builtinEdit: (tool.id === "write" || tool.id === "edit" || tool.id === "apply_patch") && s.builtin.includes(tool),
            description: [
              output.description,
              tool.id === RunCodeTool.id ? runCodeSdk?.text : undefined,
              tool.id === TaskTool.id ? yield* describeTask(input.agent) : undefined,
              tool.id === SkillTool.id ? yield* describeSkill(input.agent, input.skillNames) : undefined,
            ]
              .filter(Boolean)
              .join("\n"),
            parameters: output.parameters,
            jsonSchema,
            execute: tool.execute,
            formatValidationError: tool.formatValidationError,
          }
        }),
        { concurrency: "unbounded" },
      )

      if (!runCodeSdk?.compact) return result
      // Look up the filtered request's definitions, not the global catalog. No activation
      // or call is made, and program execution continues through the usual dispatch gates.
      return result.map((entry): Tool.Def => {
        if (entry.id !== "search_tools") return entry
        return {
          ...entry,
          execute: (input: unknown, ctx: Tool.Context) =>
            Effect.suspend(() => {
              const args = Schema.decodeUnknownSync(SearchToolsWithSignature)(input)
              if (!args.signature) return entry.execute(args, ctx)
              const target =
                args.enable === undefined
                  ? result.findLast((tool) => tool.id === args.query && tool.id !== RunCodeTool.id && !catalog?.deferred.has(tool.id))
                  : undefined
              return Effect.succeed({
                title: "Program tool signature",
                metadata: { found: target !== undefined },
                output: target
                  ? RunCodeSdk.exactSchema({ ...target, schema: ToolJsonSchema.fromTool(target) })
                  : "Use one exact visible binding name without enable.",
              })
            }),
        }
      })
    })

    const named: Interface["named"] = Effect.fn("ToolRegistry.named")(function* () {
      const s = yield* InstanceState.get(state)
      return { task: s.task, read: s.read }
    })

    return Service.of({ ids, all, named, tools })
  }),
)

export const defaultLayer = Layer.suspend(() =>
  layer
    .pipe(
      Layer.provide(Config.defaultLayer),
      Layer.provide(Plugin.defaultLayer),
      Layer.provide(Question.defaultLayer),
      Layer.provide(Todo.defaultLayer),
      Layer.provide(Skill.defaultLayer),
      Layer.provide(Agent.defaultLayer),
      Layer.provide(Session.defaultLayer),
      Layer.provide(
        Layer.mergeAll(SessionStatus.defaultLayer, BackgroundJob.defaultLayer, BackgroundCancel.defaultLayer),
      ),
      Layer.provide(Provider.defaultLayer),
      Layer.provide(Layer.mergeAll(Git.defaultLayer, RepositoryCache.defaultLayer)),
      Layer.provide(Reference.defaultLayer),
      Layer.provide(LSP.defaultLayer),
      Layer.provide(Instruction.defaultLayer),
      Layer.provide(AppFileSystem.defaultLayer),
      Layer.provide(Bus.layer),
      Layer.provide(FetchHttpClient.layer),
      Layer.provide(Format.defaultLayer),
      Layer.provide(CrossSpawnSpawner.defaultLayer),
      // 260708 Red wire Snippet.Service required by SnippetTool (merged to stay under pipe's 20-arg overload limit)
      Layer.provide(Layer.mergeAll(Ripgrep.defaultLayer, Truncate.defaultLayer, Snippet.defaultLayer)),
    )
    .pipe(Layer.provide(Layer.mergeAll(RuntimeFlags.defaultLayer, Companion.defaultLayer))),
)

function isZodType(value: unknown): value is z.ZodType {
  return typeof value === "object" && value !== null && "_zod" in value
}

function isPluginTool(value: unknown): value is ToolDefinition {
  return typeof value === "object" && value !== null && "args" in value && "description" in value && "execute" in value
}

function isJsonSchemaDefinition(value: unknown): value is JSONSchema7Definition {
  return typeof value === "boolean" || (typeof value === "object" && value !== null && !Array.isArray(value))
}

function legacyJsonSchema(entries: [string, unknown][]): JSONSchema7 {
  const properties = Object.fromEntries(
    entries.filter((entry): entry is [string, JSONSchema7Definition] => isJsonSchemaDefinition(entry[1])),
  )
  return {
    type: "object",
    properties,
    required: Object.keys(properties),
  }
}

function zodJsonSchema(schema: z.ZodType): JSONSchema7 {
  const result = normalizeZodJsonSchema(z.toJSONSchema(schema, { io: "input", metadata: zodMetadataRegistry(schema) }))
  if (!isJsonSchemaObject(result)) throw new Error("plugin tool Zod schema produced a non-object JSON Schema")
  const { $defs, ...rest } = result
  return (
    $defs && isJsonSchemaObject($defs) ? { ...rest, definitions: $defs as JSONSchema7["definitions"] } : rest
  ) as JSONSchema7
}

function zodMetadataRegistry(schema: z.ZodType) {
  const registry = z.registry<Record<string, unknown>>()
  const seen = new WeakSet<object>()
  const collect = (value: unknown) => {
    if (typeof value !== "object" || value === null) return
    if (seen.has(value)) return
    seen.add(value)

    if (isZodType(value)) {
      const metadata = typeof value.meta === "function" ? value.meta() : undefined
      const description = typeof value.description === "string" ? value.description : undefined
      const merged = {
        ...(metadata && typeof metadata === "object" ? metadata : {}),
        ...(description ? { description } : {}),
      }
      if (Object.keys(merged).length) registry.add(value, merged)
      collect(value._zod.def)
      return
    }

    for (const item of Object.values(value)) collect(item)
  }
  collect(schema)
  return registry
}

function normalizeZodJsonSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeZodJsonSchema(item))
  if (typeof value !== "object" || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter((entry) =>
        (entry[0] === "exclusiveMaximum" || entry[0] === "exclusiveMinimum") && typeof entry[1] === "boolean"
          ? false
          : true,
      )
      .map(([key, item]) => [key, normalizeZodJsonSchema(item)]),
  )
}

function isJsonSchemaObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export * as ToolRegistry from "./registry"
