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
  return { id: last.info.id, context, step, completed: Turn.completed(last.info) }
}

export function check(input: {
  anchor: ReturnType<typeof anchor>
  covered?: number
  messages: ModelMessage[]
  model: Provider.Model
  system: string[]
  tools: object
  limit: number
}): MessageV2.CompactionTrigger & { count: number } {
  const { anchor, covered, messages, model, limit } = input
  if (!anchor || covered === undefined) {
    const count = estimateModelMessages(messages, model) +
      Token.estimate(input.system.join("\n")) + Token.estimate(JSON.stringify(input.tools))
    return { source: "preflight", limit, count }
  }
  const result = messages[covered]
  const tool = result?.role === "tool" ? estimateModelMessages([result], model) : 0
  const start = result?.role === "tool" ? covered + 1 : covered
  const tail = messages.length > start ? estimateModelMessages(messages.slice(start), model) : 0
  return {
    source: anchor.completed && anchor.step >= limit ? "deferred" : "preflight",
    limit,
    count: anchor.step + tool + tail,
    context: anchor.context,
    step: anchor.step,
    tool_tokens: tool,
    tail_tokens: tail,
  }
}
