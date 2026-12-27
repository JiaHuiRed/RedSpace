import type { Part } from "@redcode-ai/sdk/v2/client"

type Position = { version: string; offset: number; field: string; messageID: string; partID: string }
export type DisplayDelta = Position & { delta: string }
export type DisplayWindow = { revision?: string; tails: (Position & { value: string })[] }

// undefined means that continuity cannot be established. An empty suffix is a
// duplicate or a terminal part. Never manufacture a part from a raw delta.
export function displaySuffix(part: Part, delta: DisplayDelta) {
  if (part.id !== delta.partID || part.messageID !== delta.messageID) return ""
  const current = delta.field === "text" && part.type === "text" && !part.time?.end ? part.text :
    delta.field === "raw" && part.type === "tool" && part.state.status === "pending" ? part.state.raw : undefined
  if (current === undefined) return ""
  if (!Number.isSafeInteger(delta.offset) || delta.offset < 0 || delta.offset > current.length) return
  const common = Math.min(current.length - delta.offset, delta.delta.length)
  if (current.slice(delta.offset, delta.offset + common) !== delta.delta.slice(0, common)) return
  return delta.delta.slice(common)
}
