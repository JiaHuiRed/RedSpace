import type { ModelMessage } from "ai"
import type { Provider } from "@/provider/provider"
import { Token } from "@/util/token"
import { estimateModelMessages } from "./image-tokens"
import type { MessageV2 } from "./message-v2"
import { tokenCount } from "./overflow"
import { Turn } from "./turn"

// Select on the visible branch first. Never search past a model switch for a
// more convenient receipt, or use a pre-compaction receipt in the next window.
export function anchor(history: MessageV2.WithParts[], model: Provider.Model, committedAt: number) {
  const last = history.findLast((m) => m.info.role === "assistant" && !m.info.summary && (m.info.tokens.context ?? 0) > 0)
  if (
    !last || last.info.role !== "assistant" ||
    last.info.providerID !== model.providerID || last.info.modelID !== model.id ||
    last.info.time.created < committedAt
  ) return
  const context = last.info.tokens.context
  if (!context) return
  const receipt = last.parts.findLast((p) => p.type === "step-finish")
  if (receipt?.estimated) return
  // The message's total accumulates across steps. Only a single matched receipt
  // can tell us that the last answer itself reached the limit before going idle.
  const step = receipt?.tokens.context === context
    ? Math.max(context, tokenCount(receipt.tokens))
    : context
  if (receipt && receipt.tokens.context !== context) return
  return {
    id: last.info.id, context, step, completed: Turn.completed(last.info),
    prefixTokens: receipt?.prefixTokens,
    // Historical local-only records have no paired request. Preserve their
    // measured usage rather than treating UI history as the previous payload.
    legacy: !receipt?.requestID && receipt?.prefixTokens === undefined,
  }
}

export function check(input: {
  anchor: ReturnType<typeof anchor>
  covered?: number
  messages: ModelMessage[]
  model: Provider.Model
  system: string[]
  tools: object
  prefixTokens?: number
  limit: number
}): MessageV2.CompactionTrigger & { count: number } {
  const { anchor, covered, messages, model, limit } = input
  const prefix = input.prefixTokens ??
    (Token.estimate(input.system.join("\n")) + Token.estimate(JSON.stringify(input.tools)))
  if (!anchor || covered === undefined || covered < 0 || covered > messages.length) {
    const count = estimateModelMessages(messages, model) + prefix
    return { source: "preflight", limit, count }
  }
  const result = messages[covered]
  const tool = result?.role === "tool" ? estimateModelMessages([result], model) : 0
  const start = result?.role === "tool" ? covered + 1 : covered
  const tail = messages.length > start ? estimateModelMessages(messages.slice(start), model) : 0
  // Compare like with like, including on disk resume. On legacy receipts
  // without the baseline, a lower local estimate cannot erase measured usage.
  const measured = anchor.step + tool + tail
  const count = anchor.prefixTokens === undefined
    ? anchor.legacy ? measured : Math.max(measured, estimateModelMessages(messages, model) + prefix)
    : Math.max(tool + tail, measured + prefix - anchor.prefixTokens)
  return {
    source: anchor.completed && anchor.step >= limit ? "deferred" : "preflight",
    limit,
    // Reaching the window on a completed reply already scheduled a deferred
    // compaction. A temporary restricted repair toolset cannot cancel it.
    count: anchor.completed && anchor.step >= limit ? Math.max(count, measured) : count,
    context: anchor.context,
    step: anchor.step,
    tool_tokens: tool,
    tail_tokens: tail,
  }
}
