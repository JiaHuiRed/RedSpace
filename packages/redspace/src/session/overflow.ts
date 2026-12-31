import type { Config } from "@/config/config"
import { NativeCompaction } from "@/config/native-compaction"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import type { MessageV2 } from "./message-v2"

const COMPACTION_BUFFER = 20_000
export const RATIOS = { soft: 0.6, prune: 0.8 } as const
export type Level = "ok" | "soft" | "prune" | "compact"

type Window = { cfg: Config.Info; model: Provider.Model; outputTokenMax?: number }
type Usage = Window & { tokens: MessageV2.Assistant["tokens"] }

export function usable({ cfg, model, outputTokenMax }: Window) {
  const { context, input } = model.limit
  if (context === 0) return 0
  if (!input) return Math.max(0, context - ProviderTransform.maxOutputTokens(model, outputTokenMax))
  const reserved =
    cfg.compaction?.reserved ?? Math.min(COMPACTION_BUFFER, ProviderTransform.maxOutputTokens(model, outputTokenMax))
  return Math.max(0, input - reserved)
}

export function tokenCount(tokens: MessageV2.Assistant["tokens"]) {
  return tokens.total || tokens.input + tokens.output + tokens.cache.read + tokens.cache.write
}

// Preflight, provider usage and the picker must all refer to the same effective limit.
export function budget(input: Window, native?: NativeCompaction.Spec) {
  const available = usable(input)
  const config = input.cfg.compaction
  const override = config?.model_thresholds?.[`${input.model.providerID}/${input.model.id}`] || undefined
  const enabled = config?.auto !== false
  const spec = config?.native?.enabled ? native ?? NativeCompaction.resolve(config.native) : undefined
  const threshold = override ?? spec?.triggerTokens ?? config?.threshold
  const limit = threshold && available > 0 ? Math.min(threshold, available) : threshold || available
  return {
    enabled, limit, available, override,
    soft: spec?.softRatio ?? RATIOS.soft,
    prune: spec?.pruneRatio ?? RATIOS.prune,
  }
}

export function assess(input: Usage): { level: Level; count: number; limit: number } | undefined {
  if (input.cfg.compaction?.auto === false) return
  const { limit, soft, prune, available } = budget(input)
  const exhausted = !input.cfg.compaction?.native?.enabled && input.model.limit.context !== 0 && available === 0
  if (!limit && !exhausted) return
  const count = tokenCount(input.tokens)
  if (exhausted || count >= limit) return { level: "compact", count, limit }
  if (count >= limit * prune) return { level: "prune", count, limit }
  if (count >= limit * soft) return { level: "soft", count, limit }
  return { level: "ok", count, limit }
}

export function level(input: Usage): Level {
  return assess(input)?.level ?? "ok"
}

export function isOverflow(input: Usage) {
  return level(input) === "compact"
}
