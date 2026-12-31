import { createHash } from "node:crypto"
import { authRevision } from "@/auth/revision"
import type { Provider } from "@/provider/provider"
import { isRecord } from "@/util/record"
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BASE64_BYTES } from "./image-tokens"
import type { MessageV2 } from "./message-v2"

// Only the final Chat Completions transport can attest to this shape. In
// particular, a prepared prompt may still lose images to the provider byte cap.
export type Receipt = { route: string; hashes: ReadonlySet<string> }
export type Snapshot = { route: string; parts: ReadonlyMap<string, string> }

function hash(value: string) {
  return createHash("sha256").update(value).digest("hex")
}

export function route(model: Provider.Model) {
  // Preserve placeholders on unmeasured routes, including compatible proxies.
  if (model.providerID !== "opencode-go" || model.api.id !== "deepseek-v4.1-flash" ||
      model.api.url !== "https://opencode.ai/inference/go/openai/v1" ||
      model.api.npm !== "@ai-sdk/openai-compatible" || !model.capabilities.input.image) return
  return hash(JSON.stringify([model.providerID, model.api.id, model.api.url, authRevision(model.providerID)]))
}

function inline(url: string) {
  return url.length <= MAX_ATTACHMENT_BASE64_BYTES && /^data:image\/(?:png|jpeg|webp|gif);base64,/.test(url)
}

export function receipt(model: Provider.Model, body: Record<string, unknown>): Receipt | undefined {
  const scope = route(model)
  if (!scope || body.model !== model.api.id || !Array.isArray(body.messages)) return
  const hashes = new Set<string>()
  for (const message of body.messages) {
    if (!isRecord(message) || message.role !== "user" || !Array.isArray(message.content)) continue
    for (const item of message.content) {
      if (!isRecord(item) || item.type !== "image_url" || !isRecord(item.image_url)) continue
      const url = item.image_url.url
      if (typeof url !== "string" || !inline(url)) continue
      hashes.add(hash(url))
      if (hashes.size > MAX_ATTACHMENTS) return
    }
  }
  if (hashes.size) return { route: scope, hashes }
}

function key(part: MessageV2.FilePart) {
  return `${part.sessionID}:${part.messageID}:${part.id}`
}

export function acknowledge(
  receipt: Receipt | undefined,
  rows: readonly MessageV2.WithParts[],
  evicted: ReadonlySet<string>,
): Snapshot | undefined {
  if (!receipt) return
  const parts = new Map<string, string>()
  const seen = new Set<string>()
  let candidates = 0
  for (const row of rows) {
    for (const part of row.parts) {
      // Compatible providers move tool images into synthetic user messages.
      // A duplicate cannot prove which source survived the transport cap.
      if (part.type === "tool" && part.state.status === "completed") {
        for (const file of part.state.attachments ?? []) {
          if (!inline(file.url)) continue
          if (++candidates > MAX_ATTACHMENTS) return
          const digest = hash(file.url)
          if (seen.has(digest)) return
          seen.add(digest)
        }
      }
      if (row.info.role !== "user" || part.type !== "file" || evicted.has(part.id) ||
          !inline(part.url) || !part.url.startsWith(`data:${part.mime};`)) continue
      if (++candidates > MAX_ATTACHMENTS) return
      const digest = hash(part.url)
      if (!receipt.hashes.has(digest)) continue
      if (seen.has(digest)) return
      seen.add(digest)
      parts.set(key(part), digest)
    }
  }
  if (parts.size) return { route: receipt.route, parts }
}

export function select(sent: Snapshot, head: readonly MessageV2.WithParts[], evicted: ReadonlySet<string>) {
  const selected = new Set<string>()
  for (const row of head) {
    if (row.info.role !== "user") continue
    for (const part of row.parts) {
      if (part.type !== "file" || evicted.has(part.id)) continue
      const previous = sent.parts.get(key(part))
      if (previous && inline(part.url) && part.url.startsWith(`data:${part.mime};`) && previous === hash(part.url))
        selected.add(part.id)
    }
  }
  return selected
}

export const instruction =
  "Use images only for durable task facts. Never transcribe passwords, access tokens, verification codes or temporary identifiers from them."

// Applied to a complete part before publication, not to individual deltas:
// providers routinely split a single verification code across several chunks.
export function redact(text: string) {
  return text
    .replace(/((?:密码|口令|验证码|动态码|\b(?:password|passcode|otp|api[ _-]?key|access[ _-]?token)\b)[ \t]*(?:[:：=]|为|是)[ \t]*|\bbearer[ \t]+)[^\s,，;；。]+/giu, "$1[redacted]")
    .replace(/(?<![a-zA-Z\p{N}_])\p{Nd}{3}[\u200b -]?\p{Nd}{3}(?![a-zA-Z\p{N}_])/gu, "[redacted]")
}
