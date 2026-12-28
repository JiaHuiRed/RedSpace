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

// Scale all warning levels against the actual trigger, including a configured cap below the model window.
function budget(input: Window) {
  const available = usable(input)
  const config = input.cfg.compaction
  if (config?.native?.enabled) {
    const spec = NativeCompaction.resolve(config.native, available)
    return { limit: spec.triggerTokens, soft: spec.softRatio, prune: spec.pruneRatio, exhausted: false }
  }
  // A missing context window can still use an explicit cap. A known, exhausted window triggers immediately.
  const threshold = config?.threshold
  const limit = threshold && available > 0 ? Math.min(threshold, available) : threshold || available
  return { limit, ...RATIOS, exhausted: input.model.limit.context !== 0 && available === 0 }
}

export function assess(input: Usage): { level: Level; count: number; limit: number } | undefined {
  if (input.cfg.compaction?.auto === false) return
  const { limit, soft, prune, exhausted } = budget(input)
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
