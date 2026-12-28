import { Context, Effect, Layer } from "effect"

import { InstanceState } from "@/effect/instance-state"

import PROMPT_DEFAULT from "./prompt/default.md" with { type: "text" }
import PROMPT_DEEPSEEK from "./prompt/deepseek.md" with { type: "text" }
import PROMPT_GEMINI from "./prompt/gemini.md" with { type: "text" }
import PROMPT_GPT from "./prompt/gpt.md" with { type: "text" }
import PROMPT_KIMI from "./prompt/kimi.md" with { type: "text" }
import PROMPT_MIMO from "./prompt/mimo.md" with { type: "text" }
import PROMPT_MINIMAX from "./prompt/minimax.md" with { type: "text" }
import PROMPT_TRINITY from "./prompt/trinity.md" with { type: "text" }
import PROMPT_GLM from "./prompt/glm.md" with { type: "text" }
import PROMPT_HY from "./prompt/hy.md" with { type: "text" }
import PROMPT_GROK from "./prompt/grok.md" with { type: "text" }
import PROMPT_STEP from "./prompt/step.md" with { type: "text" }
import PROMPT_QWEN from "./prompt/qwen.md" with { type: "text" }
import PROMPT_SENSENOVA from "./prompt/sensenova.md" with { type: "text" }
import PROMPT_WORKING_STYLE from "./prompt/working-style.md" with { type: "text" }
import type { Provider } from "@/provider/provider"
import type { Agent } from "@/agent/agent"
import { Permission } from "@/permission"
import { Skill } from "@/skill"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Config } from "@/config/config"
import os from "node:os"

// 260821 cc 提示词分层 A/B 实验开关（默认关=现行行为）。P21 实测：在相关任务链里
// guidance 相对裸跑转负（baseline 63% > deep 46%），而 RedCode 把模型提示词与推理锚
// 叠着每轮注入，正好是那个场景。要证伪/证实必须能干净地摘掉单层，故留两个开关。
//   REDCODE_EXPERIMENT_NO_MODEL_PROMPT=1  → 不注入 prompt/<model>.md
//   REDCODE_EXPERIMENT_NO_REASONING_ANCHORS=1 → 不注入 flash/step 推理锚（见 prompt.ts）
export const experimentNoModelPrompt = () => process.env["REDCODE_EXPERIMENT_NO_MODEL_PROMPT"] === "1"
export const experimentNoReasoningAnchors = () => process.env["REDCODE_EXPERIMENT_NO_REASONING_ANCHORS"] === "1"

// Only DeepSeek Flash was tuned with this anchor. Several other families use "flash" in the model ID.
export const wantsFlashAnchor = (modelID: string) => {
  const id = modelID.toLowerCase()
  return id.includes("deepseek") && id.includes("flash")
}

export const wantsStepAnchor = (modelID: string, providerID: string) =>
  providerID.toLowerCase().includes("stepfun") || modelID.toLowerCase().includes("step")

// The order matters for provider-qualified model IDs. See 2026-09-24-prompt-instruction-ownership.md.
export function provider(model: Provider.Model) {
  if (experimentNoModelPrompt()) return [PROMPT_DEFAULT]
  const raw = model.api.id
  if (raw.includes("gpt")) return [PROMPT_DEFAULT, PROMPT_GPT, PROMPT_WORKING_STYLE]
  if (raw.includes("gemini-")) return [PROMPT_GEMINI]

  const id = raw.toLowerCase()
  if (id.includes("trinity")) return [PROMPT_TRINITY]
  if (id.includes("kimi")) return [PROMPT_KIMI]
  if (id.includes("deepseek")) return [PROMPT_DEFAULT, PROMPT_DEEPSEEK]
  if (id.includes("mimo")) return [PROMPT_DEFAULT, PROMPT_MIMO]
  if (id.includes("minimax")) return [PROMPT_DEFAULT, PROMPT_MINIMAX]
  if (id.includes("qwen") && model.providerID.toLowerCase().includes("ollama")) return [PROMPT_QWEN]
  if (id.includes("glm") || id.includes("qwen")) return [PROMPT_DEFAULT, PROMPT_GLM]
  if (/(?:^|[/_-])hy[0-9]/.test(id)) return [PROMPT_DEFAULT, PROMPT_HY]
  if (id.includes("grok")) return [PROMPT_GROK]
  if (id.includes("step")) return [PROMPT_DEFAULT, PROMPT_STEP, PROMPT_WORKING_STYLE]
  if (model.providerID.toLowerCase().includes("sensenova")) return [PROMPT_SENSENOVA]
  return [PROMPT_DEFAULT]
}

// Config supplies the hostname when username is unset. Only pass an explicit preference to the Soul.
export function addressFrom(username?: string, systemUser = () => os.userInfo().username) {
  const name = username?.trim()
  if (!name || name === os.hostname()) return
  try {
    if (name === systemUser()) return
  } catch {
    // os.userInfo can fail for accounts without a decodable username.
  }
  return Array.from(name).slice(0, 128).join("")
}

export interface Interface {
  readonly environment: (model: Provider.Model) => Effect.Effect<string[]>
  readonly skills: (agent: Agent.Info) => Effect.Effect<{ skills?: string; skillNames: string }>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/SystemPrompt") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    // 260625 Red 取 client 标识注入 env：基础提示词写死 "code agent"，没有客户端事实模型会把 GUI 误判成 TUI。
    const flags = yield* RuntimeFlags.Service
    const config = yield* Config.Service

    return Service.of({
      environment: Effect.fn("SystemPrompt.environment")(function* (model: Provider.Model) {
        const ctx = yield* InstanceState.context
        const address = addressFrom((yield* config.get()).username)
        return [
          [
            `You are powered by the model named ${model.api.id}. The exact model ID is ${model.providerID}/${model.api.id}`,
            `Here is some useful information about the environment you are running in:`,
            `<env>`,
            `  Client: ${flags.client === "desktop" ? "RedSpace Desktop GUI (Electron window)" : "RedSpace Terminal TUI"}`,
            `  Working directory: ${ctx.directory}`,
            `  Workspace root folder: ${ctx.worktree}`,
            `  Is directory a git repo: ${ctx.project.vcs === "git" ? "yes" : "no"}`,
            `  Platform: ${process.platform}`,
            // Keep the wall clock out of the cached environment. Prompt assembly dates the
            // first turn and reports subsequent changes alongside the affected messages.
            `</env>`,
            // 260924 Red Soul owns address style; runtime supplies only the capped preference fact.
            // See docs/notes/implemented/architecture/2026-09-24-prompt-instruction-ownership.md.
            ...(address ? [`Preferred form of address: ${address}`] : []),
          ].join("\n"),
        ]
      }),

      skills: Effect.fn("SystemPrompt.skills")(function* (agent: Agent.Info) {
        if (Permission.disabled(["skill"], agent.permission).has("skill")) return { skillNames: "" }

        const ctx = yield* InstanceState.context
        const list = yield* skill.available(agent, ctx.directory)
        const projectRoot = ctx.project.vcs === "git" ? ctx.worktree : ctx.directory
        // The tool and the system section must describe the same snapshot, even
        // if the first tool call creates or removes files matching a skill's paths.
        const skills = [
          "Skills provide specialized instructions and workflows for specific tasks.",
          "Load a skill the user requests or whose workflow the task requires. A keyword match alone is insufficient.",
          // the agents seem to ingest the information about skills a bit better if we present a more verbose
          // version of them here and a less verbose version in tool description, rather than vice versa.
          Skill.fmt(list, { verbose: true, projectRoot }),
        ].join("\n")
        return { skills, skillNames: Skill.fmt(list, { verbose: false, namesOnly: true, projectRoot }) }
      }),
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Skill.defaultLayer),
  Layer.provide(RuntimeFlags.defaultLayer),
  // 260924 Red env 块提供有界的称呼偏好事实，表达方式归 soul。
  Layer.provide(Config.defaultLayer),
)

export * as SystemPrompt from "./system"
