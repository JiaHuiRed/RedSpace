import type { Auth } from "@/auth"
import type { RuntimeFlags } from "@/effect/runtime-flags"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "@/permission"
import type { Agent } from "@/agent/agent"
import type { MessageV2 } from "../message-v2"
import type { Provider } from "@/provider/provider"
import { nativeTools, providerFor, type SearchProvider } from "./tool-search"
import { gptAtLeast } from "@/provider/gpt-version"
import { ProviderTransform } from "@/provider/transform"
import { SystemPrompt } from "../system"
import { InstallationVersion } from "@redcode-ai/core/installation/version"
import { Effect, Record } from "effect"
import { jsonSchema, tool as aiTool, type ModelMessage, type Tool } from "ai"
import type { Plugin } from "@/plugin"
import { mergeDeep } from "remeda"
import { createHash } from "node:crypto"

const USER_AGENT = `opencode/${InstallationVersion}`

// 260712 Red subagent role declaration — prepended to system prompt when agent.mode === "subagent"
const SUBAGENT_ROLE =
  "You are a subagent on a delegated task. Complete the assigned work and report your results. Do not ask the user questions — the parent agent has provided all context."

export type PreparedTools = { tools: Record<string, Tool>; search: SearchProvider }
export type PrefixRoute = { codex?: string; search?: SearchProvider }

type PrepareInput = {
  readonly user: MessageV2.User
  readonly sessionID: string
  readonly parentSessionID?: string
  readonly model: Provider.Model
  readonly agent: Agent.Info
  readonly permission?: Permission.Ruleset
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly small?: boolean
  readonly tools: Record<string, Tool>
  readonly prefixRoute?: PrefixRoute
  readonly toolChoice?: "auto" | "required" | "none"
  readonly onPrefixMismatch?: () => void
  readonly onPreparedTools?: (prepared: PreparedTools) => void
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly plugin: Plugin.Interface
  readonly flags: RuntimeFlags.Info
  readonly isWorkflow: boolean
}

export type Prepared = {
  readonly baseline: string
  readonly beforePluginBytes: number
  readonly system: string[]
  readonly messages: ModelMessage[]
  readonly tools: Record<string, Tool>
  readonly params: {
    readonly temperature?: number
    readonly topP?: number
    readonly topK?: number
    readonly maxOutputTokens?: number
    readonly options: Record<string, any>
  }
  readonly messageTransformOptions: Record<string, any>
  readonly headers: Record<string, string>
}

const mergeOptions = (target: Record<string, any>, source: Record<string, any> | undefined): Record<string, any> =>
  mergeDeep(target, source ?? {}) as Record<string, any>

// GPT-6.2 起将固定指令放进可缓存的 input 前缀；6.1 及以前保留顶层 instructions。
// docs/notes/implemented/feature/2026-11-19-instructions-developer-prefix.md
export function usesDeveloperInstructions(input: {
  readonly model: Provider.Model
  readonly provider: Provider.Info
  readonly auth: Auth.Info | undefined
  readonly flags: RuntimeFlags.Info
}): boolean {
  return (
    input.provider.id === "openai" &&
    input.auth?.type === "oauth" &&
    input.flags.experimentalInstructionsDeveloper &&
    gptAtLeast(input.model.api.id, 6, 2)
  )
}

function baselineFor(input: Pick<PrepareInput, "agent" | "model">) {
  const agentPrompt = input.agent.prompt ?? SystemPrompt.provider(input.model).join("\n\n")
  const agentPrefix = input.agent.mode === "subagent" ? SUBAGENT_ROLE + "\n\n" : ""
  return agentPrefix + agentPrompt
}

export function baseInstructions(input: Pick<PrepareInput, "agent" | "model" | "system" | "user">, baseline = baselineFor(input)) {
  return [baseline, ...input.system, ...(input.user.system ? [input.user.system] : [])]
    .filter(Boolean)
    .join("\n")
}

export const prepare = Effect.fn("LLMRequestPrep.prepare")(function* (input: PrepareInput) {
  const isOpenaiOauth = input.provider.id === "openai" && input.auth?.type === "oauth"
  const developerInstructions = usesDeveloperInstructions(input)
  const baseline = baselineFor(input)
  const system = [baseInstructions(input, baseline)]

  const header = system[0]
  yield* input.plugin.trigger(
    "experimental.chat.system.transform",
    { sessionID: input.sessionID, model: input.model },
    { system },
  )
  if (system.length > 2 && system[0] === header) {
    const rest = system.slice(1)
    system.length = 0
    system.push(header, rest.join("\n"))
  }

  const variant =
    !input.small && input.model.variants && input.user.model.variant
      ? input.model.variants[input.user.model.variant]
      : {}
  const base = input.small
    ? ProviderTransform.smallOptions(input.model)
    : ProviderTransform.options({
        model: input.model,
        sessionID: input.sessionID,
        parentSessionID: input.parentSessionID,
        providerOptions: input.provider.options,
      })
  const options = mergeOptions(mergeOptions(mergeOptions(base, input.model.options), input.agent.options), variant)
  if (developerInstructions) {
    // Like the legacy assignment, replace inherited model/agent/variant options before chat.params.
    delete options.instructions
    options.systemMessageMode = "developer"
  } else if (isOpenaiOauth) options.instructions = system.join("\n")

  // 260726 Red prefill REMOVED — inserting assistant prefill before user messages broke prefix cache
  // (turn 1 had system+assist+user, turn 2 had system+user+assist → no shared prefix = cache miss on turn 2).
  // Iron rules in prompt.ts system prompt already cover behaviour enforcement without structural damage.
  // 261119 Red developer 模式只发一条 system 消息，正文与旧 instructions 逐字一致（同一 join）。
  const messages =
    input.isWorkflow || (isOpenaiOauth && !developerInstructions)
      ? input.messages
      : [
          ...(developerInstructions
            ? [{ role: "system" as const, content: system.join("\n") }]
            : system.map((x): ModelMessage => ({ role: "system", content: x }))),
          ...input.messages,
        ]

  const params = yield* input.plugin.trigger(
    "chat.params",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      temperature: input.model.capabilities.temperature
        ? (input.agent.temperature ?? ProviderTransform.temperature(input.model))
        : undefined,
      topP: input.agent.topP ?? ProviderTransform.topP(input.model),
      topK: ProviderTransform.topK(input.model),
      maxOutputTokens: ProviderTransform.maxOutputTokens(input.model, input.flags.outputTokenMax),
      options,
    },
  )

  const { headers } = yield* input.plugin.trigger(
    "chat.headers",
    {
      sessionID: input.sessionID,
      agent: input.agent.name,
      model: input.model,
      provider: input.provider,
      message: input.user,
    },
    {
      headers: {},
    },
  )

  const tools = resolveTools(input.tools, Permission.merge(input.agent.permission, input.permission ?? []), input.user.tools)
  if (
    input.model.providerID.includes("github-copilot") &&
    Object.keys(tools).length === 0 &&
    hasToolCalls(input.messages)
  ) {
    // Copilot needs a tools field when replaying prior tool calls, even if no tools are currently enabled.
    tools["_noop"] = aiTool({
      description: "Do not call this tool. It exists only for API compatibility and must never be invoked.",
      inputSchema: jsonSchema({
        type: "object",
        properties: {
          reason: { type: "string", description: "Unused" },
        },
      }),
      execute: async () => ({ output: "", title: "", metadata: {} }),
    })
  }

  const redcodeProjectID = input.model.providerID.startsWith("redcode")
    ? (yield* InstanceState.context).project.id
    : undefined

  // 260907 Red opencode.ai zen 网关（Console Go 等）按 x-opencode-session 路由，缺头一律 400
  // MissingSessionID（opencode-go 全模型必现；它不认 x-session-affinity）。只给 baseURL 落在
  // opencode.ai 域内的供应商加，别的网关不认识这个头。决策见：
  // docs/notes/implemented/bug-fix/2026-09-07-opencode-zen-session-header.md
  const viaOpencodeZen = [input.provider.options?.baseURL, input.model.api?.url].some(
    (url) => typeof url === "string" && url.startsWith("https://opencode.ai/"),
  )

  const search = providerFor(input.model, input.auth, input.provider.options.baseURL)
  // A login or endpoint change after snapshot selection must not send a
  // provider's search declarations to a different transport.
  const changed = input.prefixRoute && input.prefixRoute.search !== search
  if (changed) input.onPrefixMismatch?.()
  const declarations = changed && input.toolChoice === "none" ? {} : nativeTools(tools, search)
  input.onPreparedTools?.({ tools: declarations, search })
  return {
    baseline,
    beforePluginBytes: Buffer.byteLength(header),
    system,
    messages,
    tools: declarations,
    params,
    messageTransformOptions: options,
    headers: {
      ...(input.model.providerID.startsWith("redcode")
        ? {
            ...(redcodeProjectID ? { "x-redcode-project": redcodeProjectID } : {}),
            "x-redcode-session": input.sessionID,
            "x-redcode-request": input.user.id,
            "x-redcode-client": input.flags.client,
            "User-Agent": USER_AGENT,
          }
        : {
            "x-session-affinity": input.sessionID,
            ...(input.parentSessionID ? { "x-parent-session-id": input.parentSessionID } : {}),
            ...(viaOpencodeZen ? { "x-opencode-session": input.sessionID } : {}),
            // 261012 Red 对齐 Codex 官方 harness（E:/AI/codex codex-rs/core/src/client.rs:655）：
            // ChatGPT codex 后端从标准 session-id 头派生缓存亲和，与请求体 prompt_cache_key
            // 同源（子代理用父会话 = 缓存键同域）；thread-id 标识具体线程。仅 oauth 路径发，
            // 别的网关不认识不必带。x-redcode-turn 是 turn-state 回传的载体键（见 plugin/codex.ts），
            // 261013 Red 同一 user 的标题/摘要是独立请求链；键按线程、turn、agent、wire model 隔离。
            ...(isOpenaiOauth
              ? {
                  "session-id": input.parentSessionID ?? input.sessionID,
                  "thread-id": input.sessionID,
                  "x-redcode-turn": codexTurnKey({
                    sessionID: input.sessionID,
                    userID: input.user.id,
                    agent: input.agent.name,
                    modelID: input.model.api.id,
                  }),
                }
              : {}),
            "User-Agent": USER_AGENT,
          }),
      ...input.model.headers,
      ...headers,
    },
  }
})

export function codexTurnKey(input: {
  readonly sessionID: string
  readonly userID: string
  readonly agent: string
  readonly modelID: string
}): string {
  // 261013 Red 固定长度 ASCII 键，不将 agent 名称或模型名明文加进传输头。
  // 决策：docs/notes/implemented/bug-fix/2026-10-13-codex-routing-affinity.md
  return createHash("sha256")
    .update(JSON.stringify([input.sessionID, input.userID, input.agent, input.modelID]))
    .digest("hex")
}

// 提示与最终出站共用本轮开关和权限过滤。这里不授予权限，具体操作仍由工具执行时核实。
export function resolveTools(tools: Prepared["tools"], rules: Permission.Ruleset, switches: MessageV2.User["tools"]) {
  const disabled = Permission.disabled(Object.keys(tools), rules)
  return Record.filter(tools, (_, name) => switches?.[name] !== false && !disabled.has(name))
}

export function hasToolCalls(messages: ModelMessage[]): boolean {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) continue
    for (const part of msg.content) {
      if (part.type === "tool-call" || part.type === "tool-result") return true
    }
  }
  return false
}

export * as LLMRequestPrep from "./request"
