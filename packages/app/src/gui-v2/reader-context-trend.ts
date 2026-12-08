import type { SessionFeedRow } from "./session-feed"

export type ContextSample = { turn: string; tokens: number; compacted: boolean }

/** One measured request per user turn. Do not page history or treat compaction estimates as readings. */
export function readerContextSamples(rows: readonly SessionFeedRow[]): ContextSample[] {
  const turns = new Map<string, ContextSample>()
  let compacted = false
  for (const { info, parts } of rows.slice(-160)) {
    if (parts.some((part) => part.type === "compaction" && typeof part.tokens_after === "number")) compacted = true
    if (info.role !== "assistant" || info.summary) continue
    const tokens = info.tokens.context
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens <= 0) continue
    const prior = turns.get(info.parentID)
    turns.set(info.parentID, { turn: info.parentID, tokens, compacted: compacted || !!prior?.compacted })
    compacted = false
  }
  return [...turns.values()].slice(-7)
}
