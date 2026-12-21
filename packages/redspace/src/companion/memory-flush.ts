// 压缩前的静默提取默认关闭，失败不阻断压缩。通过 Companion.remember 写入日记。
// docs/notes/archived/architecture/2026-11-18-qiuqiu-full-migration.md
import type { MessageV2 } from "@/session/message-v2"
import { modelList, truncate } from "./model-text"

export const MAX_ENTRIES = 3
export const MAX_ENTRY_BYTES = 1024
export const MAX_CONTEXT_BYTES = 12_000
export const MIN_CONTEXT_BYTES = 200

export const enabled = () => process.env["REDCODE_EXPERIMENTAL_COMPANION_MEMORY_FLUSH"] === "1"

export function parse(raw: string): string[] {
  return modelList(raw, "entries")
    .flatMap((item) => {
      const text =
        typeof item === "string"
          ? item
          : item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string"
            ? (item as { text: string }).text
            : undefined
      const trimmed = text?.trim()
      return trimmed ? [truncate(trimmed, MAX_ENTRY_BYTES)] : []
    })
    .slice(0, MAX_ENTRIES)
}

// 261120 Red 每条记录用独立 JSON 行，避免正文伪造角色边界，裁剪也保留完整的消息元数据。
export function context(
  messages: readonly {
    info:
      | Pick<MessageV2.User, "role" | "id" | "time" | "delivery">
      | Pick<MessageV2.Assistant, "role" | "id" | "time" | "summary">
    parts: readonly { type: string; text?: string; synthetic?: boolean; ignored?: boolean }[]
  }[],
  bytes = MAX_CONTEXT_BYTES,
) {
  const blocks: string[] = []
  let used = 0
  let contentBytes = 0
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!
    const info = message.info
    if (info.role === "user" && (info.delivery === "queued" || info.delivery === "pending_steer")) continue
    const text = message.parts
      .flatMap((part) => (part.type === "text" && !part.synthetic && !part.ignored && part.text ? [part.text.trim()] : []))
      .filter(Boolean)
      .join("\n")
    if (!text) continue
    const header = JSON.stringify({
      role: info.role === "assistant" && info.summary ? "summary" : info.role,
      messageID: info.id,
      createdAt: info.time.created,
    })
    const prefix = header.slice(0, -1) + ',"text":'
    const overhead = (blocks.length ? 1 : 0) + Buffer.byteLength(prefix) + 1
    const remaining = bytes - used - overhead
    if (remaining <= 2) break
    let clipped = truncate(text, remaining - 2)
    let encoded = JSON.stringify(clipped)
    while (Buffer.byteLength(encoded) > remaining) {
      clipped = truncate(clipped, Math.floor((Buffer.byteLength(clipped) * remaining) / Buffer.byteLength(encoded)))
      encoded = JSON.stringify(clipped)
    }
    if (!clipped) break
    blocks.unshift(prefix + encoded + "}")
    used += overhead + Buffer.byteLength(encoded)
    contentBytes += Buffer.byteLength(clipped)
    if (clipped !== text) break
  }
  return { text: blocks.join("\n"), contentBytes }
}

export * as MemoryFlush from "./memory-flush"
