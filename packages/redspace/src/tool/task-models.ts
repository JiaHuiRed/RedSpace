import type { ModelTier, TaskModelConfig } from "./task-model-config"
import { Provider } from "@/provider/provider"
import { ProviderError } from "@/provider/error"
import { MessageV2 } from "@/session/message-v2"

export function modelTiers(config: TaskModelConfig | undefined, agent: string) {
  const pair = agent === "explore" || agent === "execute" ? config?.[agent] : undefined
  return pair === "inherit" ? undefined : pair
}

export function selectTaskModel(pair: Exclude<TaskModelConfig["explore"], "inherit" | undefined>, tier: ModelTier = "light") {
  const model = Provider.parseModel(pair[tier])
  const otherTier = tier === "light" ? "strong" : "light"
  const other = Provider.parseModel(pair[otherTier])
  return {
    model,
    tier,
    // A provider generally shares its account quota across models.
    fallback: model.providerID !== other.providerID ? { model: other, tier: otherTier } : undefined,
  }
}

export function isInitialQuotaRefusal(result: MessageV2.WithParts, promptID: MessageV2.User["id"]) {
  const info = result.info
  return info.role === "assistant" &&
    info.parentID === promptID &&
    result.parts.length <= 1 &&
    result.parts.every((part) => part.type === "step-start") &&
    info.tokens.output === 0 &&
    info.tokens.reasoning === 0 &&
    MessageV2.APIError.isInstance(info.error) &&
    ProviderError.isQuotaExhausted(info.error.data)
}
