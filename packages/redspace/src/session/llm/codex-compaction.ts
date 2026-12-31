import { createHash } from "node:crypto"
import { APICallError, type ModelMessage } from "ai"
import type { AISDKEvent, Result } from "./ai-sdk"
import type { Auth } from "@/auth"
import { gptAtLeast } from "@/provider/gpt-version"
import type { Provider } from "@/provider/provider"
import { isRecord } from "@/util/record"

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

// A rejected item belongs to one ledger. Only a protocol rejection applies to
// other sessions on this route, and a provider upgrade must be discoverable.
const unsupported = new Map<string, number>()
const rejectedItems = new Set<string>()
const probeAfter = 30 * 60_000

function itemKey(item: Checkpoint) {
  return JSON.stringify([item.scope, item.itemId])
}

export function usable(item: Checkpoint) {
  return !rejectedItems.has(itemKey(item))
}

export function scope(model: Provider.Model, auth: Auth.Info | undefined) {
  if (auth?.type !== "oauth" || !auth.accountId || model.providerID !== "openai" ||
    model.api.npm !== "@ai-sdk/openai" || !gptAtLeast(model.api.id, 6)) return
  const key = createHash("sha256").update(JSON.stringify([auth.accountId, model.id, model.api.id, model.api.url])).digest("hex")
  const until = unsupported.get(key)
  if (until && until > Date.now()) return
  if (until) unsupported.delete(key)
  return key
}

export function inHistory(messages: ModelMessage[], replay?: Replay) {
  if (!replay || !usable(replay.item)) return
  const present = messages.some(m => (m.role === "assistant" || m.role === "user") &&
    (typeof m.content === "string" ? m.content === replay.text : m.content.some(p => p.type === "text" && p.text === replay.text)))
  if (present) return replay
}

// The newest checkpoint precedes the portable ledger. Keep every protected record
// and the live turn after it, even for a window selected to the right of that turn.
export function restore(messages: ModelMessage[], key: string, replay?: Replay) {
  if (!replay || replay.item.scope !== key || !inHistory(messages, replay)) return messages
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

function rejected(error: unknown, replayed: boolean) {
  if (!APICallError.isInstance(error) || (error.statusCode !== 400 && error.statusCode !== 422)) return false
  // An unrelated unsupported_parameter must not disable V2 for other sessions.
  const detail = isRecord(error.data) && isRecord(error.data.error) ? error.data.error : undefined
  const param = typeof detail?.param === "string" ? detail.param : ""
  const protocol = param === "compaction_trigger" || param === "compaction"
  const items = isRecord(error.requestBodyValues) && Array.isArray(error.requestBodyValues.input)
    ? error.requestBodyValues.input : []
  // Reasoning items also have encrypted_content. Use the SDK's actual indices,
  // which include any developer message before the checkpoint.
  const indexed = /^input(?:\[(\d+)\]|\.(\d+))(?:\.(\w+))?$/.exec(param)
  if (indexed) {
    const item = items[Number(indexed[1] ?? indexed[2])]
    if (item?.type !== "compaction" && item?.type !== "compaction_trigger") return false
    if (indexed[3] === "encrypted_content") return replayed && item.type === "compaction" && "item"
  } else if (!protocol && param && param !== "input" && param !== "encrypted_content") return false

  const message = detail ? error.message : error.responseBody || error.message
  const encrypted = param === "encrypted_content" || detail?.code === "invalid_encrypted_content" ||
    /\bencrypted[ _]content\b/i.test(message)
  if (replayed && encrypted)
    return (!!indexed || !items.some(item => item?.type === "reasoning" && item.encrypted_content)) && "item"
  if (protocol) return "protocol"
  // Merely listing compaction_trigger among the allowed values is not a rejection.
  return (/\b(?:unsupported|unknown|invalid|unrecognized|unexpected|does not support)(?: (?:input|item|type|value|parameter|argument))*[:\s'"]+compaction(?:_trigger)?\b/i.test(message) ||
    /\bcompaction(?:_trigger)?\b['"]? (?:is )?(?:unsupported|not supported|invalid|unknown)\b/i.test(message)) && "protocol"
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
  const stream = (async function* (): AsyncGenerator<AISDKEvent> {
    let started = false
    let completed = false
    let item: Omit<Checkpoint, "tokens"> | undefined
    let accepted: Checkpoint | undefined
    for await (const event of result.stream) {
      if (event.type === "ping" || event.type === "steering-message") continue
      const rejection = event.type === "error" && !started && !input.signal.aborted && rejected(event.error, restored !== messages)
      if (rejection) {
        if (rejection === "item" && input.replay) {
          if (rejectedItems.size >= 256) rejectedItems.delete(rejectedItems.values().next().value!)
          rejectedItems.add(itemKey(input.replay.item))
        } else if (rejection === "protocol") {
          if (unsupported.size >= 32) unsupported.delete(unsupported.keys().next().value!)
          unsupported.set(scope, Date.now() + probeAfter)
        }
        input.fallback()
        yield* input.build(messages).stream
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
  return { stream }
}
