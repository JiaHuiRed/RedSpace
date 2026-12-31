import type { ModelTier, TaskModelConfig } from "./task-model-config"
import { isUserTurn } from "@redcode-ai/core/util/message-turn"
import { Effect, Option } from "effect"
import { Provider } from "@/provider/provider"
import { ProviderError } from "@/provider/error"
import { MessageV2 } from "@/session/message-v2"
import type { Session } from "@/session/session"

export function modelTiers(config: TaskModelConfig | undefined, agent: string) {
  const pair = agent === "explore" || agent === "execute" ? config?.[agent] : undefined
  return pair === "inherit" ? undefined : pair
}

export function tierLabel(pair: NonNullable<ReturnType<typeof modelTiers>>) {
  return `model_tier: light=${pair.light} (default), strong=${pair.strong}.`
}

export function selectTaskModel(pair: Exclude<TaskModelConfig["explore"], "inherit" | undefined>, tier: ModelTier = "light") {
  const select = (tier: ModelTier) => ({ model: Provider.parseModel(pair[tier]), variant: pair[`${tier}_variant`], tier })
  const selected = select(tier)
  const other = select(tier === "light" ? "strong" : "light")
  return {
    ...selected,
    // A provider generally shares its account quota across models.
    fallback: selected.model.providerID !== other.model.providerID ? other : undefined,
  }
}

export const resumedTaskModel = Effect.fnUntraced(function* (session: Session.Info, sessions: Session.Interface) {
  if (session.model) {
    const model = { modelID: session.model.id, providerID: session.model.providerID }
    if (session.model.variant !== "default") return { model, variant: session.model.variant }
    // The session row also stores "default" when the prompt omitted its variant.
    const latest = yield* sessions.findMessage(session.id, (item) => isUserTurn(item.info, item.parts))
    const user = Option.getOrUndefined(latest)?.info
    const explicitDefault =
      user?.role === "user" &&
      user.model.providerID === model.providerID &&
      user.model.modelID === model.modelID &&
      user.model.variant === "default"
    return { model, variant: explicitDefault ? "default" : undefined }
  }
  // Sessions predating the saved model still have the model on their assistant turns.
  const prior = yield* sessions.findMessage(session.id, (item) => item.info.role === "assistant")
  const info = Option.getOrUndefined(prior)?.info
  if (info?.role === "assistant") {
    const model = { modelID: info.modelID, providerID: info.providerID }
    if (info.variant !== undefined) return { model, variant: info.variant }
    const parent = yield* MessageV2.get({ sessionID: session.id, messageID: info.parentID }).pipe(
      Effect.catchTag("NotFoundError", () => Effect.succeed(undefined)),
    )
    const user = parent?.info
    const variant = user?.role === "user" && user.model.modelID === model.modelID && user.model.providerID === model.providerID
      ? user.model.variant
      : undefined
    return { model, variant }
  }
})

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
