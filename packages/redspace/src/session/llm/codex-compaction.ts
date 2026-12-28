import { createHash } from "node:crypto"
import { APICallError, type ModelMessage, type streamText } from "ai"
import type { Auth } from "@/auth"
import { gptAtLeast } from "@/provider/gpt-version"
import type { Provider } from "@/provider/provider"

export type Checkpoint = {
  scope: string
  itemId: string
  encryptedContent: string
  tokens: number
}

export type Replay = { text: string; item: Checkpoint }
export type Trigger = {
  maxBytes: number
  maxTokens: number
  accept: (item: Checkpoint) => void
}

// Do not probe a rejected provider capability on every subsequent step.
const unsupported = new Set<string>()

export function scope(model: Provider.Model, auth: Auth.Info | undefined) {
  if (auth?.type !== "oauth" || !auth.accountId || model.providerID !== "openai" ||
    model.api.npm !== "@ai-sdk/openai" || !gptAtLeast(model.api.id, 6)) return
  const key = createHash("sha256").update(JSON.stringify([auth.accountId, model.id, model.api.id, model.api.url])).digest("hex")
  return unsupported.has(key) ? undefined : key
}

// The newest checkpoint precedes the portable ledger. Keep every protected record
// and the live turn after it, even for a window selected to the right of that turn.
export function restore(messages: ModelMessage[], key: string, replay?: Replay) {
  if (!replay || replay.item.scope !== key) return messages
  const present = messages.some(m => (m.role === "assistant" || m.role === "user") &&
    (typeof m.content === "string" ? m.content === replay.text : m.content.some(p => p.type === "text" && p.text === replay.text)))
  if (!present) return messages
  const { itemId, encryptedContent } = replay.item
  const at = messages.findIndex(m => m.role !== "system")
  const checkpoint: ModelMessage = {
    role: "assistant",
    content: [{
      type: "custom", kind: "openai.compaction",
      providerOptions: { openai: { type: "compaction", itemId, encryptedContent } },
    }],
  }
  return [...messages.slice(0, at), checkpoint, ...messages.slice(at)]
}

type Result = ReturnType<typeof streamText>
type Event = Result["fullStream"] extends AsyncIterable<infer T> ? T : never

function rejected(error: unknown) {
  return APICallError.isInstance(error) && (error.statusCode === 400 || error.statusCode === 422) &&
    /compaction|encrypted.content|unsupported_parameter/i.test(error.responseBody ?? error.message)
}

// Only an explicit protocol rejection before generation may retry as plain text.
// Never convert a disconnect, quota error, partial checkpoint or cancellation to success.
export function run(input: {
  build: (messages: ModelMessage[], trigger?: boolean) => Result
  messages: ModelMessage[]
  scope: string
  trigger?: Trigger
  replay?: Replay
  signal: AbortSignal
  fallback: () => void
}) {
  const { messages, trigger, scope } = input
  const restored = restore(messages, scope, input.replay)
  if (!trigger && restored === messages) return input.build(messages)
  // The last message on a summary request is the portable summarizer instruction.
  const result = input.build(trigger ? restored.slice(0, -1) : restored, !!trigger)
  const fullStream = (async function* (): AsyncGenerator<Event> {
    let started = false
    let completed = false
    let item: Omit<Checkpoint, "tokens"> | undefined
    let accepted: Checkpoint | undefined
    for await (const event of result.fullStream) {
      if (event.type === "ping" || event.type === "steering-message") continue
      if (event.type === "error" && !started && !input.signal.aborted && rejected(event.error)) {
        if (unsupported.size >= 32) unsupported.clear()
        unsupported.add(scope)
        input.fallback()
        yield* input.build(messages).fullStream
        return
      }
      if (event.type !== "start") started = true
      if (!trigger) {
        yield event
        continue
      }
      switch (event.type) {
        case "reset-step":
          if (accepted) throw new Error("Cannot reset a completed Codex compaction")
          item = undefined
          completed = false
          yield event
          break
        case "raw": {
          const raw = event.rawValue
          if (raw && typeof raw === "object" && "type" in raw && raw.type === "response.completed") completed = true
          break
        }
        case "custom": {
          const meta = event.providerMetadata?.openai
          const id = meta?.itemId
          const data = meta?.encryptedContent
          if (event.kind !== "openai.compaction" || item || completed ||
            typeof id !== "string" || !id.trim() || id.length > 256 ||
            typeof data !== "string" || !data.trim() || Buffer.byteLength(data) > trigger.maxBytes)
            throw new Error("Invalid or duplicate Codex compaction item")
          item = { scope, itemId: id, encryptedContent: data }
          break
        }
        case "finish-step": {
          const tokens = event.usage.outputTokens ?? trigger.maxTokens
          if (!item || !completed || event.finishReason !== "stop" || tokens > trigger.maxTokens || input.signal.aborted)
            throw new Error("Incomplete Codex compaction response")
          accepted = { ...item, tokens }
          yield event
          break
        }
        case "finish":
          if (!accepted || input.signal.aborted) throw new Error("Missing Codex compaction receipt")
          trigger.accept(accepted)
          yield event
          break
        case "start":
        case "start-step":
        case "error":
        case "abort":
          yield event
          break
        case "reasoning-start":
        case "reasoning-delta":
        case "reasoning-end":
          break
        default:
          throw new Error("Unexpected output in Codex compaction response")
      }
    }
  })()
  return { fullStream, response: result.response }
}
