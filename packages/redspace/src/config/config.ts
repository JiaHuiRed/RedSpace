import { projectRoot } from "@/project/root"
import { bundledResources, profileDirectory, profileName } from "@redcode-ai/core/profile"
import * as Log from "@redcode-ai/core/util/log"
import { serviceUse } from "@/effect/service-use"
import { attach } from "@/effect/run-service"
import path from "path"
import { pathToFileURL } from "url"
import os from "os"
import { mergeDeep } from "remeda"
import { Global } from "@redcode-ai/core/global"
import fsNode from "fs/promises"
import { NamedError } from "@redcode-ai/core/util/error"
import { Flag } from "@redcode-ai/core/flag/flag"
import { Auth } from "../auth"
import { Env } from "../env"
import { applyEdits, modify } from "jsonc-parser"
import { InstallationLocal, InstallationVersion } from "@redcode-ai/core/installation/version"
import { existsSync } from "fs"
import { Account } from "@/account/account"
import { isRecord } from "@/util/record"
import type { ConsoleState } from "./console-state"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { InstanceState } from "@/effect/instance-state"
import { Cause, Context, Duration, Effect, Exit, Fiber, Layer, Option, Result, Schema, ScopedCache, Scope, Semaphore } from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http"
import { EffectFlock } from "@redcode-ai/core/util/effect-flock"
import { containsPath, type InstanceContext } from "../project/instance-context"
import { NonNegativeInt, PositiveInt, type DeepMutable } from "@redcode-ai/core/schema"
import { ConfigAgent } from "./agent"
import { ConfigAttachment } from "./attachment"
import { ConfigCommand } from "./command"
import { ConfigFlightRecorder } from "./flight-recorder"
import { ConfigFormatter } from "./formatter"
import { ConfigLayout } from "./layout"
import { ConfigLSP } from "./lsp"
import { ConfigManaged } from "./managed"
import { ConfigMCP } from "./mcp"
import { ConfigModelID } from "./model-id"
import { TaskModelConfig } from "../tool/task-model-config"
import * as NativeCompaction from "./native-compaction"
import { ConfigParse } from "./parse"
import { ConfigPaths } from "./paths"
import { ConfigPermission } from "./permission"
import { invalidateMobileApprovalPolicy } from "@/permission/mobile-read"
import { ConfigPlugin } from "./plugin"
import { ConfigProvider } from "./provider"
import { ConfigReference } from "./reference"
import { ConfigRequestEvidence } from "./request-evidence"
import { ConfigReasoningStall } from "./reasoning-stall"
import { ConfigToolInputGuard } from "./tool-input-guard"
import { ConfigChildStall } from "./child-stall"
import { ConfigRetire } from "./retire"
import * as ConfigToolFailure from "./tool-failure"
import { ConfigServer } from "./server"
import { ConfigSkills } from "./skills"
import { ConfigVariable } from "./variable"
import { Npm } from "@redcode-ai/core/npm"
import { withTransientReadRetry } from "@/util/effect-http-client"

const log = Log.create({ service: "config" })

// 260716 Red @opencode-ai/plugin 装不上时（网络/registry 问题）每次 Config.load
// 都会重新触发一次同样必然失败的安装并打 warn，长会话里反复刷屏。按目录记住上次
// 失败时间，冷却期内跳过重试和日志，冷却期外照常重试——网络恢复后仍能自愈。
const depInstallFailureAt = new Map<string, number>()
const DEP_INSTALL_RETRY_COOLDOWN_MS = 10 * 60 * 1000

// Custom merge function that concatenates array fields instead of replacing them
// Keep remeda's deep conditional merge type out of hot config-loading paths; TS profiling showed it dominates here.
function mergeConfig(target: Info, source: Info): Info {
  const merged = mergeDeep(target, source) as Info
  // Each role supplies a complete pair. Inherit other roles, not variants attached to an older pair.
  if (source.subagent_models) merged.subagent_models = { ...target.subagent_models, ...source.subagent_models }
  return merged
}

function mergeConfigConcatArrays(target: Info, source: Info): Info {
  const merged = mergeConfig(target, source)
  if (target.instructions && source.instructions) {
    merged.instructions = Array.from(new Set([...target.instructions, ...source.instructions]))
  }
  return merged
}

function normalizeLoadedConfig(data: unknown, source: string) {
  if (!isRecord(data)) return data
  const copy = { ...data }
  const hadLegacy = "theme" in copy || "keybinds" in copy || "tui" in copy
  if (!hadLegacy) return copy
  delete copy.theme
  delete copy.keybinds
  delete copy.tui
  log.warn("tui keys in redcode config are deprecated; move them to tui.json", { path: source })
  return copy
}

async function substituteWellKnownRemoteConfig(input: {
  value: unknown
  dir: string
  source: string
  env: Record<string, string>
}) {
  if (!isRecord(input.value) || typeof input.value.url !== "string") return undefined

  const url = await ConfigVariable.substitute({
    text: input.value.url,
    type: "virtual",
    dir: input.dir,
    source: input.source,
    env: input.env,
  })
  const headers = isRecord(input.value.headers)
    ? Object.fromEntries(
        await Promise.all(
          Object.entries(input.value.headers)
            .filter((entry): entry is [string, string] => typeof entry[1] === "string")
            .map(async ([key, value]) => [
              key,
              await ConfigVariable.substitute({
                text: value,
                type: "virtual",
                dir: input.dir,
                source: input.source,
                env: input.env,
              }),
            ]),
        ),
      )
    : undefined

  return { url, headers }
}

const WellKnownConfig = Schema.Struct({
  config: Schema.optional(Schema.Json),
  remote_config: Schema.optional(Schema.Json),
})

async function resolveLoadedPlugins<T extends { plugin?: ConfigPlugin.Spec[] }>(config: T, filepath: string) {
  if (!config.plugin) return config
  for (let i = 0; i < config.plugin.length; i++) {
    // Normalize path-like plugin specs while we still know which config file declared them.
    // This prevents `./plugin.ts` from being reinterpreted relative to some later merge location.
    config.plugin[i] = await ConfigPlugin.resolvePluginSpec(config.plugin[i], filepath)
  }
  return config
}

export type Layout = ConfigLayout.Layout

const LogLevelRef = Schema.Literals(["DEBUG", "INFO", "WARN", "ERROR"]).annotate({
  identifier: "LogLevel",
  description: "Log level",
})

export const Info = Schema.Struct({
  $schema: Schema.optional(Schema.String).annotate({
    description: "JSON schema reference for configuration validation",
  }),
  shell: Schema.optional(Schema.String).annotate({
    description: "Default shell to use for terminal and bash tool",
  }),
  shellRouting: Schema.optional(
    Schema.Struct({
      agentDefault: Schema.optional(
        Schema.Literals(["git-bash", "powershell", "legacy"]).annotate({
          description:
            "Default shell for the agent bash tool on Windows: git-bash, powershell, or legacy (config.shell). Absent = legacy behavior",
        }),
      ),
    }),
  ).annotate({
    description:
      "Optional Windows dual-shell routing for the agent bash tool. Absent = use config.shell as before; user commands and PTY terminals are not affected",
  }),
  logLevel: Schema.optional(LogLevelRef).annotate({ description: "Log level" }),
  server: Schema.optional(ConfigServer.Server).annotate({
    description: "Server configuration for redcode serve and web commands",
  }),
  command: Schema.optional(Schema.Record(Schema.String, ConfigCommand.Info)).annotate({
    description: "Command configuration, see https://redcode.dev/docs/commands",
  }),
  skills: Schema.optional(ConfigSkills.Info).annotate({ description: "Additional skill folder paths" }),
  reference: Schema.optional(ConfigReference.Info).annotate({
    description: "Named git or local directory references that can be mentioned as @alias or @alias/path",
  }),
  watcher: Schema.optional(
    Schema.Struct({
      ignore: Schema.optional(Schema.mutable(Schema.Array(Schema.String))),
    }),
  ),
  snapshot: Schema.optional(Schema.Boolean).annotate({
    description:
      "Enable or disable snapshot tracking. When false, filesystem snapshots are not recorded and undoing or reverting will not undo/redo file changes. Defaults to true.",
  }),
  // User-facing plugin config is stored as Specs; provenance gets attached later while configs are merged.
  plugin: Schema.optional(Schema.mutable(Schema.Array(ConfigPlugin.Spec))),
  // 260627 Red plugin-specific config passthrough（DCP 等插件自行消费，schema 不校验内部结构）
  dcp: Schema.optional(Schema.Unknown),
  share: Schema.optional(Schema.Literals(["manual", "auto", "disabled"])).annotate({
    description:
      "Control sharing behavior:'manual' allows manual sharing via commands, 'auto' enables automatic sharing, 'disabled' disables all sharing",
  }),
  autoshare: Schema.optional(Schema.Boolean).annotate({
    description: "@deprecated Use 'share' field instead. Share newly created sessions automatically",
  }),
  autoupdate: Schema.optional(Schema.Union([Schema.Boolean, Schema.Literal("notify")])).annotate({
    description:
      "Automatically update to the latest version. Set to true to auto-update, false to disable, or 'notify' to show update notifications",
  }),
  disabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Disable providers that are loaded automatically",
  }),
  enabled_providers: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "When set, ONLY these providers will be enabled. All other providers will be ignored",
  }),
  model: Schema.optional(ConfigModelID).annotate({
    description: "Model to use in the format of provider/model, eg anthropic/claude-2",
  }),
  small_model: Schema.optional(ConfigModelID).annotate({
    description: "Small model to use for tasks like title generation in the format of provider/model",
  }),
  composer_suggestions: Schema.optional(Schema.Struct({
    mode: Schema.Literals(["off", "rules", "model"]),
    model: Schema.optional(ConfigModelID),
    variant: Schema.optional(Schema.String),
  })).annotate({ description: "Code composer next-step suggestions. Defaults to rules; model mode requires an explicit provider/model and never falls back." }),
  default_agent: Schema.optional(Schema.String).annotate({
    description:
      "Default agent to use when none is specified. Must be a primary agent. Falls back to 'redmind' if not set or if the specified agent is invalid.",
  }),
  subagent_models: Schema.optional(TaskModelConfig).annotate({
    description: "Optional light and strong provider/model choices for explore and execute. Light is the default for fresh tasks.",
  }),
  subagent_depth: Schema.optional(NonNegativeInt).annotate({
    description: "Maximum subagent nesting depth. Defaults to 1, which prevents subagents from launching subagents.",
  }),
  username: Schema.optional(Schema.String).annotate({
    description: "Custom username to display in conversations instead of the machine hostname",
  }),
  // 260814 Red 繁忙时新消息的送达策略(参考 DSH ui-input-trigger 的排队/插话双模)
  busy_enter: Schema.optional(Schema.Literals(["steer", "queue"])).annotate({
    description:
      "How a message sent while the agent is busy reaches the model. 'steer' (default): injected into the running turn at the next step, so you can redirect work in flight. 'queue': hidden from the running turn and processed as the input of a fresh turn after the current one finishes.",
  }),
  mode: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        build: Schema.optional(ConfigAgent.Info),
        plan: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "@deprecated Use `agent` field instead." }),
  agent: Schema.optional(
    Schema.StructWithRest(
      Schema.Struct({
        // 260828 cc 具名 key 纯粹是给 JSON schema / SDK 类型补全用的（rest 是 Record<string, Info>，
        // 校验与运行时都不看这张表）。老名字 build / general / scout 已合并，写在这里只会教人配错；
        // 老配置照样能过，因为配置循环会把它们规范化到目标上（agent/agent.ts 的 ALIAS）。
        // 会话姿态
        redmind: Schema.optional(ConfigAgent.Info),
        plan: Schema.optional(ConfigAgent.Info),
        // 子代理工种
        explore: Schema.optional(ConfigAgent.Info),
        execute: Schema.optional(ConfigAgent.Info),
        // 内部机件
        title: Schema.optional(ConfigAgent.Info),
        summary: Schema.optional(ConfigAgent.Info),
        compaction: Schema.optional(ConfigAgent.Info),
      }),
      [Schema.Record(Schema.String, ConfigAgent.Info)],
    ),
  ).annotate({ description: "Agent configuration, see https://redcode.dev/docs/agents" }),
  provider: Schema.optional(Schema.Record(Schema.String, ConfigProvider.Info)).annotate({
    description: "Custom provider configurations and model overrides",
  }),
  // 261127 Red 生图后端的显式选择。省略时只允许自动选中「唯一一个已登录、未禁用、
  // 声明了 image 能力的 OAuth 插件」，绝不自动落到付费 API。
  image_generation: Schema.optional(
    Schema.Struct({
      provider: Schema.NonEmptyString.check(Schema.isMaxLength(256)).annotate({ description: "Provider ID to use for image generation" }),
      model: Schema.NonEmptyString.check(Schema.isMaxLength(256)).annotate({ description: "Image model to request from that provider" }),
      auth: Schema.Literals(["oauth", "api"]).annotate({
        description:
          "Credential path: 'oauth' requires an installed plugin that declares image support; 'api' uses provider.<id>.options.baseURL or provider.<id>.api with an API key",
      }),
    }),
  ).annotate({
    description:
      "Explicit image generation backend. When omitted, RedCode auto-selects only if exactly one logged-in OAuth provider declares image support.",
  }),
  mcp: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Union([
        ConfigMCP.Info,
        // Matches the legacy `{ enabled: false }` form used to disable a server.
        Schema.Struct({ enabled: Schema.Boolean }),
      ]),
    ),
  ).annotate({ description: "MCP (Model Context Protocol) server configurations" }),
  formatter: Schema.optional(ConfigFormatter.Info).annotate({
    description:
      "Enable or configure formatters. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  lsp: Schema.optional(ConfigLSP.Info).annotate({
    description:
      "Enable or configure LSP servers. Omit or set to false to disable, true to enable built-ins, or an object to enable built-ins with overrides.",
  }),
  instructions: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
    description: "Additional instruction files or patterns to include",
  }),
  // 260913 Red 指令前缀预算做成配置字段：注入面是固定前缀，阈值必须能从配置改，
  // 不能靠代码里的常量（见 AGENTS.md「不许有硬编码可调项」）。
  instruction_budget: Schema.optional(
    Schema.Struct({
      max_source_bytes: Schema.optional(PositiveInt).annotate({
        description:
          "Maximum size of one instruction source. Sources larger than this are skipped instead of injected in full (default: 1048576)",
      }),
      max_total_bytes: Schema.optional(PositiveInt).annotate({
        description:
          "Hard cap on the total instruction prefix. When exceeded, whole sources are dropped lowest-retention-first (soul, then config instructions, then MEMORY.md, then AGENTS.md) until the total fits - never a partial file. Dropped sources are named in a model-visible notice; a lone remaining source that still exceeds is truncated with a marker (default: 65536)",
      }),
      max_resolved_bytes: Schema.optional(PositiveInt).annotate({
        description:
          "Maximum total UTF-8 bytes of nearby instructions attached by one read tool result. Sources that do not fit are skipped in full (default: 32768)",
      }),
      fetch_timeout_ms: Schema.optional(PositiveInt).annotate({
        description:
          "Timeout for fetching a remote instruction URL, covering the response body as well as the request (default: 5000)",
      }),
    }),
  ).annotate({
    description: "Instruction prefix budget and remote fetch timeout",
  }),
  memory_recall: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean).annotate({
        description:
          "Run unified per-turn engineering memory recall for main Code sessions. When enabled, a legacy memory-recall plugin observing config can stand down (default: true)",
      }),
      db_path: Schema.optional(Schema.String).annotate({
        description:
          "Path to supermemory.db, opened read-only. Defaults to supermemory.db in the global config directory (~/.redcode/supermemory.db)",
      }),
      max_hits: Schema.optional(PositiveInt).annotate({
        description: "Maximum memory entries injected per user turn (default: 3)",
      }),
      max_query_terms: Schema.optional(PositiveInt).annotate({
        description:
          "Maximum retrieval terms per user message, interleaved across clauses so the first clause cannot exhaust the budget (default: 20)",
      }),
      turn_budget_bytes: Schema.optional(PositiveInt).annotate({
        description:
          "Hard UTF-8 byte cap of one injected memory block, including wrapper text. Entries are packed whole or excerpted with a marker, never silently cut in half (default: 3072)",
      }),
      session_budget_bytes: Schema.optional(PositiveInt).annotate({
        description:
          "Maximum total UTF-8 bytes of memory recall blocks still present in pinned session history (default: 24576)",
      }),
      max_entry_bytes: Schema.optional(PositiveInt).annotate({
        description:
          "Maximum UTF-8 bytes of one entry's body before excerpting at a line boundary with an explicit truncation marker and DB row id (default: 1536)",
      }),
    }),
  ).annotate({
    description: "Unified per-turn engineering memory recall for Code sessions",
  }),
  // 261109 Karina RC-05 回合收尾的定向验证。默认开启，但只在回合真有文件改动、
  // 且受影响包存在 typecheck 脚本时才执行；没有匹配检查时报告 not_run 并写原因。
  verification: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean).annotate({
        description: "Run a delivery verification report at the end of a turn that changed files (default: true)",
      }),
      notice: Schema.optional(Schema.Literals(["failure", "always", "off"])).annotate({
        description:
          'When to show the report as a visible message: "failure" only when a check fails or a protected path changed (default), "always" every changed turn, "off" never (checks still run)',
      }),
      timeout_ms: Schema.optional(PositiveInt).annotate({
        description: "Timeout for one verification command (default: 120000)",
      }),
      max_checks: Schema.optional(PositiveInt).annotate({
        description: "Maximum number of checks run per turn (default: 3)",
      }),
      disabled_scripts: Schema.optional(Schema.Array(Schema.String)).annotate({
        description: 'Package script names never auto-selected (e.g. ["typecheck"])',
      }),
      commands: Schema.optional(
        Schema.Array(
          Schema.Struct({
            name: Schema.String,
            command: Schema.String,
            cwd: Schema.optional(Schema.String),
          }),
        ),
      ).annotate({
        description:
          "Extra verification commands. command is split on whitespace and executed without a shell; cwd is relative to the project root",
      }),
      protected_paths: Schema.optional(Schema.Array(Schema.String)).annotate({
        description:
          "Path prefixes that should not change during a turn; matches are reported in unrelated_change_warning",
      }),
    }),
  ).annotate({ description: "Task-end verification report" }),
  layout: Schema.optional(ConfigLayout.Layout).annotate({ description: "@deprecated Always uses stretch layout." }),
  permission: Schema.optional(ConfigPermission.Info),
  tools: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  attachment: Schema.optional(ConfigAttachment.Info).annotate({
    description: "Attachment processing configuration, including image size limits and resizing behavior",
  }),
  enterprise: Schema.optional(
    Schema.Struct({
      url: Schema.optional(Schema.String).annotate({ description: "Enterprise URL" }),
    }),
  ),
  webfetch: Schema.optional(
    Schema.Struct({
      allow_private_hosts: Schema.optional(Schema.Boolean).annotate({
        description:
          "Allow the webfetch tool to reach loopback, private, link-local and other non-public addresses (default: false). Leaving this off keeps a model-supplied URL from reaching your LAN or a cloud metadata endpoint; use a shell command when you genuinely need a local address.",
      }),
    }),
  ).annotate({
    description: "webfetch tool configuration",
  }),
  tool_output: Schema.optional(
    Schema.Struct({
      max_lines: Schema.optional(PositiveInt).annotate({
        description: "Maximum lines of tool output before it is truncated and saved to disk (default: 2000)",
      }),
      max_bytes: Schema.optional(PositiveInt).annotate({
        description: "Maximum bytes of tool output before it is truncated and saved to disk (default: 51200)",
      }),
    }),
  ).annotate({
    description:
      "Thresholds for truncating tool output. When output exceeds either limit, the full text is written to the truncation directory and a preview is returned.",
  }),
  compaction: Schema.optional(
    Schema.Struct({
      auto: Schema.optional(Schema.Boolean).annotate({
        description: "Enable automatic compaction when context is full (default: true)",
      }),
      prune: Schema.optional(Schema.Boolean).annotate({
        description: "Enable pruning of old tool outputs (default: false)",
      }),
      tail_turns: Schema.optional(NonNegativeInt).annotate({
        description:
          "Number of recent user turns, including their following assistant/tool responses, to keep verbatim during compaction (default: 2)",
      }),
      preserve_recent_tokens: Schema.optional(NonNegativeInt).annotate({
        description: "Maximum number of tokens from recent turns to preserve verbatim after compaction",
      }),
      reserved: Schema.optional(NonNegativeInt).annotate({
        description: "Token buffer for compaction. Leaves enough window to avoid overflow during compaction.",
      }),
      // 260612 Red hard ceiling — trigger compaction when total tokens exceed this, regardless of model declared limit
      threshold: Schema.optional(NonNegativeInt).annotate({
        description:
          "Hard token ceiling for compaction. When total tokens exceed this value, compaction triggers regardless of the model's declared context limit. Replaces DCP's auto-compress role. (default: none — uses model limit)",
      }),
      model_thresholds: Schema.optional(
        Schema.Record(Schema.String, Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: NativeCompaction.MAX_TOKENS }))),
      ).annotate({
        description: "Automatic compaction trigger tokens by provider/model ID. Zero inherits the normal trigger. Manual compaction and the model's window are unchanged.",
      }),
      // 261010 Red native compaction 预算。缺省整块不存在 = 不打开，legacy threshold /
      // 模型窗口路径逐字节不变；打开后 overflow 的触发点才改看 native trigger。
      native: Schema.optional(NativeCompaction.Info).annotate({
        description:
          "Native compaction budget (trigger/target/reminder tokens, summary and retained-range caps, scan limits). Disabled by default; while off, the legacy threshold and model-window behavior is unchanged.",
      }),
    }),
  ),
  session_changes: Schema.optional(
    Schema.Struct({
      enabled: Schema.optional(Schema.Boolean),
      max_events_per_session: Schema.optional(PositiveInt),
      max_total_events: Schema.optional(PositiveInt),
      retention_ms: Schema.optional(PositiveInt),
      page_size: Schema.optional(PositiveInt.check(Schema.isLessThanOrEqualTo(256))),
    }),
  ).annotate({
    description: "Bounds and retention for lightweight session change markers",
  }),
  // 261126 Red FR-05 执行历史的容量策略。默认每会话 128 条、全局最多 100,000 条；
  // 超出全局上限只永久淘汰最早的 flight_request 行，账单步骤与消息不受影响。
  // 保留期限默认不启用，只有显式配置才按时间删除旧记录。
  flight_recorder: Schema.optional(ConfigFlightRecorder.Info).annotate({
    description:
      "Capacity limits for the flight-recorder request history. Per-session retention defaults to 128 rows and the global cap defaults to 100000; beyond the cap the oldest requests are removed in batches. Steps, messages and sessions are never deleted. Age retention is disabled unless configured.",
  }),
  experimental: Schema.optional(
    Schema.Struct({
      disable_paste_summary: Schema.optional(Schema.Boolean),
      batch_tool: Schema.optional(Schema.Boolean).annotate({ description: "Enable the batch tool" }),
      openTelemetry: Schema.optional(Schema.Boolean).annotate({
        description: "Enable telemetry for AI SDK calls with registered OpenTelemetry integrations",
      }),
      primary_tools: Schema.optional(Schema.mutable(Schema.Array(Schema.String))).annotate({
        description: "Tools that should only be available to primary agents.",
      }),
      continue_loop_on_deny: Schema.optional(Schema.Boolean).annotate({
        description: "Continue the agent loop when a tool call is denied",
      }),
      parallel_tool_limit: Schema.optional(
        Schema.Union([Schema.Literal("auto"), Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 }))]),
      ).annotate({
        description:
          "Limit simultaneous built-in read, grep and glob calls per step. Other tools run exclusively. 1 serializes tools. Omit or use auto for runtime defaults.",
      }),
      repeated_tool_failure_limit: Schema.optional(ConfigToolFailure.Limit),
      repeated_tool_interrupt_limit: Schema.optional(ConfigToolFailure.InterruptLimit),
      requestEvidence: Schema.optional(ConfigRequestEvidence.Info).annotate({
        description: "Bounded, hash-only provider request diagnostics. Does not modify model requests or cache keys.",
      }),
      reasoningStall: Schema.optional(ConfigReasoningStall.Info).annotate({
        description:
          "When a reasoning-only step is treated as stalled: silence before cutoff, plus a character backstop for providers that stream forever.",
      }),
      toolInputGuard: Schema.optional(ConfigToolInputGuard.Info),
      mediaEviction: Schema.optional(
        Schema.Struct({
          enabled: Schema.optional(Schema.Boolean),
          keepRecent: Schema.optional(Schema.Number),
        }),
      ).annotate({
        description:
          "Replace older user and tool images with placeholders. By default, keep the latest five and the current turn at native auto-compaction boundaries, or batch at nine images without auto-compaction. Explicit keepRecent applies immediately; negative disables count-based eviction. Request size limits still apply.",
      }),
      childStall: Schema.optional(ConfigChildStall.Info).annotate({
        description:
          "Warn when a background child task sits in one busy/retry segment past this duration; never aborts on its own.",
      }),
      mcp_timeout: Schema.optional(PositiveInt).annotate({
        description: "Timeout in milliseconds for model context protocol (MCP) requests",
      }),
      goal_auto_continue: Schema.optional(Schema.Boolean).annotate({
        description: "Automatically continue the agent loop while a goal is active (default off)",
      }),
      goal_token_budget: Schema.optional(PositiveInt).annotate({
        description: "Token budget for a goal before it is marked budget_limited",
      }),
    }),
  ),
}).annotate({ identifier: "Config" })

// Uses the shared `DeepMutable` from `@redcode-ai/core/schema`. See the definition
// there for why the local variant is needed over `Types.DeepMutable` from
// effect-smol (the upstream version collapses `unknown` to `{}`).
export type Info = DeepMutable<Schema.Schema.Type<typeof Info>> & {
  // plugin_origins is derived state, not a persisted config field. It keeps each winning plugin spec together
  // with the file and scope it came from so later runtime code can make location-sensitive decisions.
  plugin_origins?: ConfigPlugin.Origin[]
  // 260828 cc 同样是派生状态：哪些 agent 条目是从 `agent/*.md` 文件来的。md 与 jsonc 的 `agent.<name>`
  // 落进同一个 `agent` 记录，光看值分不出来源，而这两者的**权力不一样**：md 文件可以定义一个新角色，
  // jsonc 只能覆写/禁用已存在的（见 docs/plans/agent-roles-plan.md 第 6 步）。Agent 服务靠这张名单区分。
  agent_origins?: string[]
}

type State = {
  config: Info
  directories: string[]
  deps: Fiber.Fiber<void>[]
  consoleState: ConsoleState
}

type Setting = keyof Info | "compaction.native.enabled"
type Directories = ReadonlySet<string> | undefined
type Refresh = { keys: readonly Setting[]; run: (directories: Directories) => Effect.Effect<void> }
type Configure = (config: Info) => Effect.Effect<void>

export interface Interface {
  readonly onChange: (keys: readonly Setting[], run: Refresh["run"]) => Effect.Effect<void, never, Scope.Scope>
  readonly onLoad: (configure: Configure) => Effect.Effect<void, never, Scope.Scope>
  readonly get: () => Effect.Effect<Info>
  readonly getGlobal: () => Effect.Effect<Info>
  // 261106 Red 自审计：全局配置加载失败时 getGlobal 仍降级返回 {}（保启动），
  // 但失败必须可被 API 出口观测——Some(错误消息)，成功为 None。
  readonly getGlobalError: () => Effect.Effect<Option.Option<string>>
  readonly getConsoleState: () => Effect.Effect<ConsoleState>
  readonly update: (config: Info) => Effect.Effect<void>
  readonly updateGlobal: (config: Info) => Effect.Effect<{ info: Info; changed: boolean }>
  readonly removeGlobalMCP: (name: string) => Effect.Effect<{ files: string[] }>
  // 261208 A07：UI 恢复权限继承要真正删掉覆盖键；REST 传不了 undefined，逐文件处理。
  readonly removeGlobalPermission: (key: string) => Effect.Effect<{ files: string[] }>
  readonly invalidate: () => Effect.Effect<void>
  readonly directories: () => Effect.Effect<string[]>
  readonly waitForDependencies: () => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/Config") {}

export const use = serviceUse(Service)

// Cache owners opt in. Never dispose an instance (and its runners, approvals or jobs) for a settings write.
export function refreshOn<A, E, R>(config: Interface, keys: readonly Setting[], state: InstanceState.InstanceState<A, E, R>) {
  return config.onChange(keys, (directories) => invalidateEntries(state, directories))
}

function invalidateEntries<A, E, R>(state: InstanceState.InstanceState<A, E, R>, directories: Directories) {
  if (!directories) return ScopedCache.invalidateAll(state.cache)
  return Effect.forEach(directories, (dir) => ScopedCache.invalidate(state.cache, dir), { discard: true })
}

export function onDirectoryChange(config: Interface, keys: readonly Setting[], run: Effect.Effect<void>) {
  return Effect.gen(function* () {
    const directory = yield* InstanceState.directory
    const bound = attach(run)
    yield* config.onChange(keys, (dirs) => !dirs || dirs.has(directory) ? bound : Effect.void)
  })
}

// Bootstrap-only services need a replacement in the same directory, even without a subsequent request.
// Register from inside the entry scope, so eviction also removes the subscription.
export function restartOn<A>(config: Interface, key: Setting, current: () => InstanceState.InstanceState<A>) {
  return onDirectoryChange(config, [key], Effect.gen(function* () {
    const state = current()
    yield* InstanceState.invalidate(state)
    yield* InstanceState.get(state)
  }))
}

function globalConfigFile() {
  const candidates = [`${profileName()}.jsonc`, `${profileName()}.json`, "config.json"].map((file) => path.join(Global.Path.config, file))
  for (const file of candidates) {
    if (existsSync(file)) return file
  }
  return candidates[0]
}

function patchJsonc(input: string, patch: unknown, path: string[] = [], replace = false): string {
  // MCP 表单中的字典是完整值：{} 清空，移除一行不能被深合并恢复。
  const mcpDictionary = path.length === 3 && path[0] === "mcp" && ["environment", "headers"].includes(path[2])
  const subagentPair = path.length === 2 && path[0] === "subagent_models"
  if (!isRecord(patch) || mcpDictionary || subagentPair || replace) {
    const edits = modify(input, path, patch, {
      formattingOptions: {
        insertSpaces: true,
        tabSize: 2,
      },
    })
    return applyEdits(input, edits)
  }

  return Object.entries(patch).reduce((result, [key, value]) => patchJsonc(result, value, [...path, key]), input)
}

function writable(info: Info) {
  const { plugin_origins: _plugin_origins, agent_origins: _agent_origins, ...next } = info
  return next
}

function writableGlobal(info: Info) {
  const next = writable(info)
  // 261031 Red 不再用 early return：以前改了 shell 就整段返回，同一个 patch 里的
  // agent / permission 删除标记会被跳过。
  const patched: Info = { ...next }
  // When a user changes config from a value back to default in the Desktop app, we don't want to leave a blank `"shell": "",` key
  if ("shell" in patched && patched.shell === "") patched.shell = undefined
  if ("model" in patched && patched.model === "") patched.model = undefined
  if (patched.agent) {
    const agent: Record<string, ConfigAgent.Info | undefined> = {}
    for (const [name, value] of Object.entries(patched.agent)) agent[name] = writableAgent(value)
    // agent 段的 index signature 值类型不含 undefined，但 patchJsonc 正是靠 undefined 删键；
    // REST 请求体传不了 undefined，这是落盘前唯一的删法，所以这里断言。
    patched.agent = agent as Info["agent"]
  }
  if (patched.permission) patched.permission = writablePermission(patched.permission)
  // A blank template resets just that global command, without serializing the merged command table.
  if (patched.command) {
    patched.command = Object.fromEntries(
      Object.entries(patched.command).map(([name, value]) => [name, value.template === "" ? undefined : value]),
    ) as Info["command"]
  }
  if (patched.mcp) {
    patched.mcp = Object.fromEntries(
      Object.entries(patched.mcp).map(([name, value]) => {
        if (!("type" in value)) return [name, value]
        const entry: Record<string, unknown> = { ...value }
        // 完整定义与仅 enabled 覆盖分开：表单省略以下字段表示恢复默认。
        for (const key of ["tools", "cwd", "timeout"]) if (!(key in entry)) entry[key] = undefined
        const incompatible =
          value.type === "local"
            ? ["url", "headers", "oauth"]
            : ["command", "cwd", "environment", "startup", "disabledTools"]
        for (const key of incompatible) entry[key] = undefined
        return [name, entry]
      }),
    ) as Info["mcp"]
  }
  return patched
}

// 261031 Red 权限面板用空对象表达「回到继承」：Rule 允许空对象（语义等同没有规则），
// 而 REST 请求体传不了 undefined，patchJsonc 又正是靠 undefined 删键。这里把空对象翻成
// undefined，与 writableAgent 的空壳判据同构。字符串简写（permission: "ask"）原样透传。
function writablePermission(value: Info["permission"]) {
  if (!isRecord(value)) return value
  const patched: Record<string, unknown> = {}
  let blank = false
  for (const [tool, rule] of Object.entries(value)) {
    if (isRecord(rule) && Object.keys(rule).length === 0) {
      patched[tool] = undefined
      blank = true
      continue
    }
    patched[tool] = rule
  }
  // 整表被删空时连 permission 键一起去掉，避免留下 `"permission": {}` 空壳
  if (blank && Object.values(patched).every((rule) => rule === undefined)) return undefined
  return blank ? (patched as Info["permission"]) : value
}

// 260829 Red GUI「智能体」面板用空串 / "default" 表达「回到默认」——HTTP 请求体会把 undefined
// 丢掉，删键只能由服务端在落盘前翻译。model 的空串与「未配置」同义，prompt.ts 丢弃不在模型
// variants 里的档位（"default" 必然不在）。
function writableAgent(value: ConfigAgent.Info): ConfigAgent.Info | undefined {
  const next = { ...value }
  if (next.model === "") next.model = undefined
  if (next.variant === "default") next.variant = undefined
  // 两项全改回默认后别留一个空壳 `"redmind": {},`。normalize() 总会往配置里塞 options / permission，
  // 所以它俩是空对象时也要算“空”，否则每个 agent 都显得还有东西、删不掉整个键。
  const blank = (x: unknown) => x === undefined || (isRecord(x) && Object.keys(x).length === 0)
  return Object.values(next).some((x) => !blank(x)) ? next : undefined
}

export const ConfigDirectoryTypoError = NamedError.create("ConfigDirectoryTypoError", {
  path: Schema.String,
  dir: Schema.String,
  suggestion: Schema.String,
})

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const authSvc = yield* Auth.Service
    const accountSvc = yield* Account.Service
    const env = yield* Env.Service
    const npmSvc = yield* Npm.Service
    const http = yield* HttpClient.HttpClient

    const readConfigFile = (filepath: string) => fs.readFileStringSafe(filepath).pipe(Effect.orDie)

    const fetchRemoteJson = Effect.fnUntraced(function* <S extends Schema.Top>(
      url: string,
      headers: Record<string, string> | undefined,
      schema: S,
    ) {
      const response = yield* HttpClient.filterStatusOk(withTransientReadRetry(http))
        .execute(
          HttpClientRequest.get(url).pipe(HttpClientRequest.acceptJson, HttpClientRequest.setHeaders(headers ?? {})),
        )
        .pipe(
          Effect.catch((error) => Effect.die(new Error(`failed to fetch remote config from ${url}: ${String(error)}`))),
        )
      return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
        Effect.catch((error) => Effect.die(new Error(`failed to decode remote config from ${url}: ${String(error)}`))),
      )
    })

    const loadConfig = Effect.fnUntraced(function* (
      text: string,
      options: { path: string } | { dir: string; source: string },
      env?: Record<string, string>,
    ) {
      const source = "path" in options ? options.path : options.source
      const expanded = yield* Effect.promise(() =>
        ConfigVariable.substitute(
          "path" in options
            ? { text, type: "path", path: options.path, env }
            : { text, type: "virtual", ...options, env },
        ),
      )
      const parsed = ConfigParse.jsonc(expanded, source)
      // 261021 Red 审计 RC21-01：退役键在 schema 校验之前从内存里拿掉。远程配置与
      //   REDCODE_CONFIG_CONTENT 没有文件可改，只能走这条；落盘迁移见 migrateRetired。
      const retired = ConfigRetire.strip(normalizeLoadedConfig(parsed, source))
      if (retired.removed.length) log.warn("config.retired", { source, keys: ConfigRetire.describe(retired.removed) })
      const data = ConfigParse.schema(Info, retired.data, source)
      if (!("path" in options)) return data

      yield* Effect.promise(() => resolveLoadedPlugins(data, options.path))
      if (!data.$schema) {
        data.$schema = "https://redcode.dev/config.json"
        const updated = text.replace(/^\s*\{/, '{\n  "$schema": "https://redcode.dev/config.json",')
        // 260901 cc 原子写：这一步发生在**加载**配置的过程里，直写被打断就是把用户的
        //   配置文件截成半截 JSON，下一次启动直接读不出来。
        yield* fs.writeFileStringAtomic(options.path, updated).pipe(Effect.catch(() => Effect.void))
      }
      return data
    })

    /**
     * 261021 Red 审计 RC21-01：把登记过的退役键从配置文件里拿掉。
     * - 备份只留最早一份（`<file>.bak-retired`）：来回改配置时别让好备份被后来那份盖掉；
     * - 语法坏掉的文本不动，交给 ConfigParse.jsonc 给定位；
     * - 写盘失败不阻塞启动 —— 返回迁移后的文本，内存剥离已经生效，下次启动再试。
     */
    const migrateRetired = Effect.fnUntraced(function* (filepath: string, text: string) {
      const migration = ConfigRetire.migrateText(text)
      if (!migration.removed.length) return text
      const backup = `${filepath}.bak-retired`
      if (!(yield* fs.existsSafe(backup))) {
        yield* fs
          .writeFileString(backup, text)
          .pipe(
            Effect.catch((error) =>
              Effect.sync(() => log.warn("config.retired.backupFailed", { path: filepath, error: String(error) })),
            ),
          )
      }
      yield* fs
        .writeFileStringAtomic(filepath, migration.text)
        .pipe(
          Effect.catch((error) =>
            Effect.sync(() => log.warn("config.retired.writeFailed", { path: filepath, error: String(error) })),
          ),
        )
      log.warn("config.retired.migrated", { path: filepath, keys: ConfigRetire.describe(migration.removed) })
      return migration.text
    })

    const loadFile = Effect.fnUntraced(function* (filepath: string, env?: Record<string, string>) {
      log.info("loading", { path: filepath })
      const text = yield* readConfigFile(filepath)
      if (!text) return {} as Info
      return yield* loadConfig(yield* migrateRetired(filepath, text), { path: filepath }, env)
    })

    const loadGlobal = Effect.fnUntraced(function* (env?: Record<string, string>) {
      let result: Info = {}
      // Seed the default global config with the schema for editor completion, but avoid writing when the user
      // explicitly routes config through env-provided paths or content.
      if (!Flag.REDCODE_CONFIG && !Flag.REDCODE_CONFIG_DIR && !Flag.REDCODE_CONFIG_CONTENT) {
        const file = globalConfigFile()
        if (!existsSync(file)) {
          yield* fs
            .writeWithDirs(file, JSON.stringify({ $schema: "https://redcode.dev/config.json" }, null, 2))
            .pipe(Effect.catch(() => Effect.void))
        }
      }
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, "config.json"), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, `${profileName()}.json`), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, `${profileName()}.jsonc`), env))
      // 260805 Red 机器本地覆盖层。~/.redcode 整体在多台机器间同步（私有仓），但绝对路径、
      // 按显存挑的模型档位这类值天生因机而异，写进同步文件就会两边来回改：这台机改完推上去，
      // 另一台拉下来即报错，改回去又轮到这台报错。本层最后加载 → 优先级最高，且**不**进
      // globalConfigFile() 的候选列表，所以引擎写配置仍落在同步的主文件上，这里只由人手写、
      // 由私仓 gitignore 掉，永不上传。
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, `${profileName()}.local.json`), env))
      result = mergeConfig(result, yield* loadFile(path.join(Global.Path.config, `${profileName()}.local.jsonc`), env))

      const legacy = path.join(Global.Path.config, "config")
      if (existsSync(legacy)) {
        yield* Effect.promise(() =>
          import(pathToFileURL(legacy).href, { with: { type: "toml" } })
            .then(async (mod) => {
              const { provider, model, ...rest } = mod.default
              if (provider && model) result.model = `${provider}/${model}`
              result["$schema"] = "https://redcode.dev/config.json"
              result = mergeConfig(result, rest)
              await AppFileSystem.writeFileAtomic(
                path.join(Global.Path.config, "config.json"),
                JSON.stringify(result, null, 2),
              )
              await fsNode.unlink(legacy)
            })
            .catch(() => {}),
        )
      }

      return result
    })

    const [cachedGlobal, invalidateGlobal] = yield* Effect.cachedInvalidateWithTTL(
      loadGlobal().pipe(
        // 261106 Red 配置解析是同步 throw（JsonError/InvalidError），在 Effect.gen 里记为
        // defect——Effect.result / tapError 都捕获不到，先在这里归一成 typed error。
        Effect.catchDefect((defect) => {
          const error = defect instanceof Error ? defect : new Error(String(defect))
          log.error("failed to load global config, using defaults", { error: error.message })
          return Effect.fail(error)
        }),
        // 261106 Red 自审计：降级启动保留，但失败不能只留在日志里——缓存 Result，
        // getGlobal 维持 {} 回退（服务端内部消费不受损），getGlobalError 把解析错误
        // 暴露给 configGet 出口，客户端 bootstrap 能 toast 出真实原因。
        Effect.result,
      ),
      Duration.infinity,
    )

    const getGlobal = Effect.fn("Config.getGlobal")(function* () {
      const result = yield* cachedGlobal
      // 261106 Red Effect v4：Result.getSuccess 返回 Option<A> 而非 A，用 getOrElse 保留降级语义。
      return Result.getOrElse(result, () => ({}) as Info)
    })

    const getGlobalError = Effect.fn("Config.getGlobalError")(function* () {
      const result = yield* cachedGlobal
      if (Result.isSuccess(result)) return Option.none<string>()
      // 261106 Red 同上：getFailure 返回 Option<E>，直接读收窄后的 failure 才是原始错误。
      return Option.some(result.failure.message)
    })

    const ensureGitignore = Effect.fn("Config.ensureGitignore")(function* (dir: string) {
      const gitignore = path.join(dir, ".gitignore")
      const hasIgnore = yield* fs.existsSafe(gitignore)
      if (!hasIgnore) {
        yield* fs
          .writeFileString(
            gitignore,
            ["node_modules", "package.json", "package-lock.json", "bun.lock", ".gitignore"].join("\n"),
          )
          .pipe(
            Effect.catchIf(
              (e) => e.reason._tag === "PermissionDenied",
              () => Effect.void,
            ),
          )
      }
    })

    // Re-reading preferences must not launch another dependency install in every open project.
    const worktrees = new Map<string, string>()
    const installations = yield* InstanceState.make((ctx) => Effect.gen(function* () {
      worktrees.set(ctx.directory, ctx.worktree)
      yield* Effect.addFinalizer(() => Effect.sync(() => worktrees.delete(ctx.directory)))
      return new Map<string, Fiber.Fiber<void>>()
    }))
    const loadInstanceState = Effect.fn("Config.loadInstanceState")(
      function* (ctx: InstanceContext) {
        const auth = yield* authSvc.all().pipe(Effect.orDie)

        let result: Info = {}
        const authEnv: Record<string, string> = {}
        const consoleManagedProviders = new Set<string>()
        let activeOrgName: string | undefined

        const pluginScopeForSource = Effect.fnUntraced(function* (source: string) {
          if (source.startsWith("http://") || source.startsWith("https://")) return "global"
          if (source === "REDCODE_CONFIG_CONTENT") return "local"
          if (containsPath(source, ctx)) return "local"
          return "global"
        })

        const mergePluginOrigins = Effect.fnUntraced(function* (
          source: string,
          // mergePluginOrigins receives raw Specs from one config source, before provenance for this merge step
          // is attached.
          list: ConfigPlugin.Spec[] | undefined,
          // Scope can be inferred from the source path, but some callers already know whether the config should
          // behave as global or local and can pass that explicitly.
          kind?: ConfigPlugin.Scope,
        ) {
          if (!list?.length) return
          const hit = kind ?? (yield* pluginScopeForSource(source))
          // Merge newly seen plugin origins with previously collected ones, then dedupe by plugin identity while
          // keeping the winning source/scope metadata for downstream installs, writes, and diagnostics.
          const plugins = ConfigPlugin.deduplicatePluginOrigins([
            ...(result.plugin_origins ?? []),
            ...list.map((spec) => ({ spec, source, scope: hit })),
          ])
          result.plugin = plugins.map((item) => item.spec)
          result.plugin_origins = plugins
        })

        const merge = (source: string, next: Info, kind?: ConfigPlugin.Scope) => {
          result = mergeConfigConcatArrays(result, next)
          return mergePluginOrigins(source, next.plugin, kind)
        }

        for (const [key, value] of Object.entries(auth)) {
          if (value.type === "wellknown") {
            const url = key.replace(/\/+$/, "")
            authEnv[value.key] = value.token
            const wellknownURL = `${url}/.well-known/redcode`
            log.debug("fetching remote config", { url: wellknownURL })
            const wellknown = yield* fetchRemoteJson(wellknownURL, undefined, WellKnownConfig)
            const remote = yield* Effect.promise(() =>
              substituteWellKnownRemoteConfig({
                value: wellknown.remote_config,
                dir: url,
                source: wellknownURL,
                env: authEnv,
              }),
            )
            const fetchedConfig = remote
              ? yield* Effect.gen(function* () {
                  log.debug("fetching remote config", { url: remote.url })
                  const data = yield* fetchRemoteJson(remote.url, remote.headers, Schema.Json)
                  if (isRecord(data) && isRecord(data.config)) return data.config
                  if (isRecord(data)) return data
                  return yield* Effect.die(
                    new Error(`failed to decode remote config from ${remote.url}: expected object`),
                  )
                })
              : {}
            const remoteConfig = mergeConfig(isRecord(wellknown.config) ? wellknown.config : {}, fetchedConfig)
            if (!remoteConfig.$schema) remoteConfig.$schema = "https://redcode.dev/config.json"
            const source = wellknownURL
            const next = yield* loadConfig(
              JSON.stringify(remoteConfig),
              {
                dir: path.dirname(source),
                source,
              },
              authEnv,
            )
            yield* merge(source, next, "global")
            log.debug("loaded remote config from well-known", { url })
          }
        }

        const global = Object.keys(authEnv).length ? yield* loadGlobal(authEnv) : yield* getGlobal()
        yield* merge(Global.Path.config, global, "global")

        if (Flag.REDCODE_CONFIG) {
          yield* merge(Flag.REDCODE_CONFIG, yield* loadFile(Flag.REDCODE_CONFIG, authEnv))
          log.debug("loaded custom config", { path: Flag.REDCODE_CONFIG })
        }

        if (!Flag.REDCODE_DISABLE_PROJECT_CONFIG) {
          for (const file of yield* ConfigPaths.files(profileName(), ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
            yield* merge(file, yield* loadFile(file, authEnv), "local")
          }
          // Also load from opencode.jsonc / opencode.json for MCP config compatibility
          if (!bundledResources()) {
            for (const file of yield* ConfigPaths.files("opencode", ctx.directory, ctx.worktree).pipe(Effect.orDie)) {
              yield* merge(file, yield* loadFile(file, authEnv), "local")
            }
          }
        }

        result.agent = result.agent || {}
        result.mode = result.mode || {}
        result.plugin = result.plugin || []

        const directories = yield* ConfigPaths.directories(ctx.directory, ctx.worktree)

        if (Flag.REDCODE_CONFIG_DIR) {
          log.debug("loading config from REDCODE_CONFIG_DIR", { path: Flag.REDCODE_CONFIG_DIR })
        }

        const deps: Fiber.Fiber<void>[] = []
        const installed = yield* InstanceState.get(installations)

        for (const dir of directories) {
          // loadGlobal already merged the home files (including .local) before the project.
          // Keep the directory for commands, roles, plugins and dependencies, but don't apply it twice.
          if (dir !== Global.Path.config && (path.basename(dir) === profileDirectory() || dir === Flag.REDCODE_CONFIG_DIR)) {
            for (const file of [`${profileName()}.json`, `${profileName()}.jsonc`, `${profileName()}.local.json`, `${profileName()}.local.jsonc`]) {
              const source = path.join(dir, file)
              log.debug(`loading config from ${source}`)
              yield* merge(source, yield* loadFile(source, authEnv))
              result.agent ??= {}
              result.mode ??= {}
              result.plugin ??= []
            }
          }

          yield* ensureGitignore(dir).pipe(Effect.orDie)

          const existing = installed.get(dir)
          const lastFailure = depInstallFailureAt.get(dir)
          if (Flag.REDCODE_DISABLE_PLUGIN_DEP_INSTALL) {
            log.debug("skipping background dependency install, disabled by flag", { dir })
          } else if (existing && lastFailure === undefined) {
            deps.push(existing)
          } else if (lastFailure !== undefined && Date.now() - lastFailure < DEP_INSTALL_RETRY_COOLDOWN_MS) {
            log.debug("skipping background dependency install, still in cooldown after last failure", { dir })
          } else {
            const dep = yield* npmSvc
              .install(dir, {
                add: [
                  {
                    name: "@opencode-ai/plugin",
                    version: InstallationLocal ? undefined : InstallationVersion,
                  },
                ],
              })
              .pipe(
                Effect.exit,
                Effect.tap((exit) =>
                  Exit.isFailure(exit)
                    ? Effect.sync(() => {
                        depInstallFailureAt.set(dir, Date.now())
                        // 260922 Red cause 不能 String()：InstallFailedError 走 Exit.cause 打印时只剩
                        // 一行 `Fail(NpmInstallFailedError (...))`，原始 Error 的堆栈被吃掉，
                        // 导致 npm 安装失败只能看到症状、看不到是哪一帧抛的。
                        log.warn("background dependency install failed", { dir, error: Cause.pretty(exit.cause) })
                      })
                    : Effect.sync(() => {
                        depInstallFailureAt.delete(dir)
                      }),
                ),
                Effect.asVoid,
                Effect.forkDetach,
              )
            installed.set(dir, dep)
            deps.push(dep)
          }

          result.command = mergeDeep(result.command ?? {}, yield* Effect.promise(() => ConfigCommand.load(dir)))
          const agentMd = yield* Effect.promise(() => ConfigAgent.load(dir))
          result.agent = mergeDeep(result.agent ?? {}, agentMd)
          // 260828 cc 记下「这个名字是 md 文件定义的」。只增不删：多个扫描目录各自贡献一份，
          // 而 mergeDeep 的结果里分不出来源。消费点是 agent/agent.ts 的配置循环。
          const seenAgentMd = new Set(result.agent_origins ?? [])
          for (const name of Object.keys(agentMd)) seenAgentMd.add(name)
          result.agent_origins = [...seenAgentMd]
          // Auto-discovered plugins under `.opencode/plugin(s)` are already local files, so ConfigPlugin.load
          // returns normalized Specs and we only need to attach origin metadata here.
          const list = yield* Effect.promise(() => ConfigPlugin.load(dir))
          yield* mergePluginOrigins(dir, list)
        }

        if (process.env.REDCODE_CONFIG_CONTENT) {
          const source = "REDCODE_CONFIG_CONTENT"
          const next = yield* loadConfig(process.env.REDCODE_CONFIG_CONTENT, {
            dir: ctx.directory,
            source,
          })
          yield* merge(source, next, "local")
          log.debug("loaded custom config from REDCODE_CONFIG_CONTENT")
        }

        const activeAccount = Option.getOrUndefined(
          yield* accountSvc.active().pipe(Effect.catch(() => Effect.succeed(Option.none()))),
        )
        if (activeAccount?.active_org_id) {
          const accountID = activeAccount.id
          const orgID = activeAccount.active_org_id
          const url = activeAccount.url
          yield* Effect.gen(function* () {
            const [configOpt, tokenOpt] = yield* Effect.all(
              [accountSvc.config(accountID, orgID), accountSvc.token(accountID)],
              { concurrency: 2 },
            )
            if (Option.isSome(tokenOpt)) {
              process.env["REDCODE_CONSOLE_TOKEN"] = tokenOpt.value
              yield* env.set("REDCODE_CONSOLE_TOKEN", tokenOpt.value)
            }

            if (Option.isSome(configOpt)) {
              const source = `${url}/api/config`
              const next = yield* loadConfig(JSON.stringify(configOpt.value), {
                dir: path.dirname(source),
                source,
              })
              for (const providerID of Object.keys(next.provider ?? {})) {
                consoleManagedProviders.add(providerID)
              }
              yield* merge(source, next, "global")
            }
          }).pipe(
            Effect.withSpan("Config.loadActiveOrgConfig"),
            Effect.catch((err) => {
              log.debug("failed to fetch remote account config", {
                error: err instanceof Error ? err.message : String(err),
              })
              return Effect.void
            }),
          )
        }

        const managedDir = ConfigManaged.managedConfigDir()
        if (existsSync(managedDir)) {
          for (const file of [`${profileName()}.json`, `${profileName()}.jsonc`]) {
            const source = path.join(managedDir, file)
            yield* merge(source, yield* loadFile(source), "global")
          }
        }

        // macOS managed preferences (.mobileconfig deployed via MDM) override everything
        const managed = yield* Effect.promise(() => ConfigManaged.readManagedPreferences())
        if (managed) {
          result = mergeConfigConcatArrays(
            result,
            yield* loadConfig(managed.text, {
              dir: path.dirname(managed.source),
              source: managed.source,
            }),
          )
        }

        for (const [name, mode] of Object.entries(result.mode ?? {})) {
          result.agent = mergeDeep(result.agent ?? {}, {
            [name]: {
              ...mode,
              mode: "primary" as const,
            },
          })
        }

        if (Flag.REDCODE_PERMISSION) {
          try {
            result.permission = mergeDeep(result.permission ?? {}, JSON.parse(Flag.REDCODE_PERMISSION))
          } catch (err) {
            log.warn("REDCODE_PERMISSION contains invalid JSON, skipping", { err })
          }
        }

        if (result.tools) {
          const perms: Record<string, ConfigPermission.Action> = {}
          for (const [tool, enabled] of Object.entries(result.tools)) {
            const action: ConfigPermission.Action = enabled ? "allow" : "deny"
            if (tool === "write" || tool === "edit" || tool === "patch") {
              perms.edit = action
              continue
            }
            perms[tool] = action
          }
          result.permission = mergeDeep(perms, result.permission ?? {})
        }

        if (!result.username) result.username = os.hostname() // 260803 Red 兜底用电脑名而非系统用户名（administrator 太丑）

        if (result.autoshare === true && !result.share) {
          result.share = "auto"
        }

        if (Flag.REDCODE_DISABLE_AUTOCOMPACT) {
          result.compaction = { ...result.compaction, auto: false }
        }
        if (Flag.REDCODE_DISABLE_PRUNE) {
          result.compaction = { ...result.compaction, prune: false }
        }

        return {
          config: result,
          directories,
          deps,
          consoleState: {
            consoleManagedProviders: Array.from(consoleManagedProviders),
            activeOrgName,
            switchableOrgCount: 0,
          },
        }
      },
      Effect.provideService(AppFileSystem.Service, fs),
    )

    const listeners = new Set<Refresh>()
    const onChange: Interface["onChange"] = (keys, run) =>
      Effect.gen(function* () {
        const listener = { keys, run }
        listeners.add(listener)
        yield* Effect.addFinalizer(() => Effect.sync(() => listeners.delete(listener)))
      })

    // Plugins may extend the merged config. Keep their hooks bound to the plugin's own directory and lifetime.
    const hooks = new Map<string, Configure>()
    const onLoad: Interface["onLoad"] = (configure) =>
      Effect.gen(function* () {
        const directory = yield* InstanceState.directory
        hooks.set(directory, configure)
        yield* Effect.addFinalizer(() => Effect.sync(() => {
          if (hooks.get(directory) === configure) hooks.delete(directory)
        }))
      })

    const state = yield* InstanceState.make<State>(
      Effect.fn("Config.state")(function* (ctx) {
        const next = yield* loadInstanceState(ctx).pipe(Effect.orDie)
        const configure = hooks.get(ctx.directory)
        if (configure) yield* configure(next.config)
        return next
      }),
    )

    const get = Effect.fn("Config.get")(function* () {
      return yield* InstanceState.use(state, (s) => s.config)
    })

    const directories = Effect.fn("Config.directories")(function* () {
      return yield* InstanceState.use(state, (s) => s.directories)
    })

    const getConsoleState = Effect.fn("Config.getConsoleState")(function* () {
      return yield* InstanceState.use(state, (s) => s.consoleState)
    })

    const waitForDependencies = Effect.fn("Config.waitForDependencies")(function* () {
      yield* InstanceState.useEffect(state, (s) =>
        Effect.forEach(s.deps, Fiber.join, { concurrency: "unbounded" }).pipe(Effect.asVoid),
      )
    })

    const invalidate = Effect.fn("Config.invalidate")(function* () {
      invalidateMobileApprovalPolicy()
      yield* invalidateGlobal
    })

    // Compare persisted values, including deletions. Permission rule order is significant.
    function changedKeys(raw: unknown, patch: Info, next: Info) {
      const previous = isRecord(raw) ? raw : {}
      const keys = new Set<Setting>()
      for (const key of Object.keys(patch) as (keyof Info)[]) {
        if (JSON.stringify(previous[key]) !== JSON.stringify(next[key])) keys.add(key)
      }
      const native = isRecord(previous.compaction) ? previous.compaction.native : undefined
      const wasNative = isRecord(native) && native.enabled === true
      if (keys.has("compaction") && wasNative !== (next.compaction?.native?.enabled === true)) {
        keys.add("compaction.native.enabled")
      }
      return keys
    }

    const policy: Setting[] = ["permission", "agent", "mode", "default_agent", "tools", "plugin", "skills"]
    const refresh = Effect.fn("Config.refresh")(function* (changed: Set<Setting>, directories?: ReadonlySet<string>) {
      if (!changed.size) return
      if (policy.some((key) => changed.has(key))) invalidateMobileApprovalPolicy(directories)
      if (!directories) yield* invalidateGlobal
      if (changed.has("plugin")) {
        if (directories) {
          for (const dir of directories) hooks.delete(dir)
        } else hooks.clear()
        yield* invalidateEntries(installations, directories)
      }
      yield* invalidateEntries(state, directories)
      // A running listener may replace itself when its scope closes.
      for (const listener of [...listeners]) {
        if (!listeners.has(listener) || !listener.keys.some((key) => changed.has(key))) continue
        // A broken workspace must not prevent other workspaces from refreshing their policy.
        yield* listener.run(directories).pipe(Effect.catchCause((cause) => Effect.sync(() => {
          log.error("config refresh failed", { keys: listener.keys, error: Cause.pretty(cause) })
        })))
      }
    })

    // Patches and deletions share a read-modify-write lock, including publication of the change.
    const writes = yield* Semaphore.make(1)
    const update = Effect.fn("Config.update")(function* (config: Info) {
      const ctx = yield* InstanceState.context
      const bundled = bundledResources()
      const root = bundled ? projectRoot(ctx) : ctx.directory
      const base = path.join(root, bundled ? profileDirectory() : "", profileName())
      // Edit the project file the loader actually reads. A generic config.json may belong to the user's app.
      const file = existsSync(base + ".jsonc") ? base + ".jsonc" : base + ".json"
      const before = (yield* readConfigFile(file)) ?? JSON.stringify({ $schema: "https://redcode.dev/config.json" })
      const raw = ConfigParse.jsonc(before, file)
      const patch = writable(config)
      const normalized = isRecord(raw) && typeof raw.permission === "string" && patch.permission !== undefined
        ? patchJsonc(before, { "*": raw.permission }, ["permission"], true)
        : before
      const updated = patchJsonc(normalized, patch)
      const next = yield* loadConfig(updated, { dir: path.dirname(file), source: file })
      const keys = changedKeys(raw, patch, next)
      if (!keys.size) return
      yield* fs.writeFileStringAtomic(file, updated).pipe(Effect.orDie)
      if (Flag.REDCODE_DISABLE_PROJECT_CONFIG) return
      // Child directories inherit this file up to their own worktree boundary.
      const dirs = new Set([ctx.directory])
      for (const [dir, tree] of worktrees) {
        if (AppFileSystem.contains(root, dir) && AppFileSystem.contains(tree, root)) dirs.add(dir)
      }
      yield* refresh(keys, dirs)
    }, writes.withPermits(1))

    const updateGlobal = Effect.fn("Config.updateGlobal")(function* (config: Info) {
      const file = globalConfigFile()
      const before = (yield* readConfigFile(file)) ?? "{}"
      const patch = writableGlobal(config)
      const raw = ConfigParse.jsonc(before, file)

      let next: Info
      let changed: boolean
      if (!file.endsWith(".jsonc")) {
        const existing = ConfigParse.schema(Info, raw, file)
        const merged = mergeConfig(writable(existing), patch)
        // JSON 与 JSONC 使用相同的字典替换语义，其余未编辑高级字段仍保留。
        for (const [name, value] of Object.entries(patch.mcp ?? {})) {
          const entry = merged.mcp?.[name]
          if (!isRecord(entry)) continue
          const dictionary: Record<string, unknown> = entry
          for (const key of ["environment", "headers"])
            if (key in value) dictionary[key] = (value as Record<string, unknown>)[key]
        }
        const serialized = JSON.stringify(merged, null, 2)
        changed = serialized !== before
        if (changed) yield* fs.writeFileStringAtomic(file, serialized).pipe(Effect.orDie)
        next = merged
      } else {
        const permission = patch.permission !== undefined && isRecord(raw) ? raw.permission : undefined
        const normalized =
          typeof permission === "string" ? patchJsonc(before, { "*": permission }, ["permission"], true) : before
        const updated = patchJsonc(normalized, patch)
        next = ConfigParse.schema(Info, ConfigParse.jsonc(updated, file), file)
        changed = updated !== before
        if (changed) yield* fs.writeFileStringAtomic(file, updated).pipe(Effect.orDie)
      }

      if (changed) yield* refresh(changedKeys(raw, patch, next))
      return { info: next, changed }
    }, writes.withPermits(1))

    // REST can't send undefined. Delete the exact key wherever a global or machine-local
    // file defines it. A scalar permission is a wildcard and has no individual override.
    const removeOverride = Effect.fn("Config.removeOverride")(function* (section: "permission" | "mcp", key: string) {
      const files: string[] = []
      const candidates = [
        `${profileName()}.jsonc`,
        `${profileName()}.json`,
        "config.json",
        `${profileName()}.local.jsonc`,
        `${profileName()}.local.json`,
      ]
      yield* Effect.forEach(candidates, (name) => Effect.gen(function* () {
        const file = path.join(Global.Path.config, name)
        const before = yield* readConfigFile(file)
        if (!before) return
        const parsed = ConfigParse.jsonc(before, file)
        const group = isRecord(parsed) ? parsed[section] : undefined
        if (!isRecord(group) || !Object.hasOwn(group, key)) return
        const updated = patchJsonc(before, { [section]: { [key]: undefined } })
        if (updated === before) return
        yield* fs.writeFileStringAtomic(file, updated).pipe(Effect.orDie)
        files.push(file)
      }), { discard: true }).pipe(
        // If a later file is malformed, already committed removals must still take effect.
        Effect.ensuring(Effect.suspend(() => files.length ? refresh(new Set([section])) : Effect.void)),
      )
      return { files }
    }, writes.withPermits(1))

    return Service.of({
      onChange,
      onLoad,
      get,
      getGlobal,
      getGlobalError,
      getConsoleState,
      update,
      updateGlobal,
      removeGlobalMCP: (name) => removeOverride("mcp", name),
      removeGlobalPermission: (key) => removeOverride("permission", key),
      invalidate,
      directories,
      waitForDependencies,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(EffectFlock.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Env.defaultLayer),
  Layer.provide(Auth.defaultLayer),
  Layer.provide(Account.defaultLayer),
  Layer.provide(Npm.defaultLayer),
  Layer.provide(FetchHttpClient.layer),
)

export * as Config from "./config"
