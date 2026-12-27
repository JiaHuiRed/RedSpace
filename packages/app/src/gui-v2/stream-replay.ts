import type { Part } from "@redcode-ai/sdk/v2/client"

type Position = { version: string; offset: number; field: string; messageID: string; partID: string }
export type DisplayDelta = Position & { delta: string }
export type DisplayWindow = { revision?: string; tails: (Position & { value: string })[] }

export function replayDelta(tail: DisplayWindow["tails"][number], known?: string): DisplayDelta | undefined {
  const { value, offset, ...position } = tail
  if (!value || !tail.version || !Number.isSafeInteger(offset) || offset < value.length) return
  // A suffix cannot establish the identity of the missing prefix. Only a
  // reader already following this exact version may consume a partial replay.
  if (offset > value.length && known !== tail.version) return
  return { ...position, offset: offset - value.length, delta: value }
}

// On a gap recovery the persisted part may still contain only its start.
// Keep the live prefix only when both the stored start and replay overlap agree.
export function retainStreamPrefix(stored: Part, live: Part, delta: DisplayDelta) {
  if (stored.type !== live.type || stored.id !== live.id || stored.id !== delta.partID ||
    stored.messageID !== live.messageID || stored.messageID !== delta.messageID ||
    stored.sessionID !== live.sessionID || displaySuffix(live, delta) === undefined) return stored
  if (stored.type === "text" && live.type === "text" && delta.field === "text" &&
      !stored.time?.end && !live.time?.end && !stored.ignored && !stored.synthetic && !live.ignored && !live.synthetic &&
      live.text.length > stored.text.length && live.text.startsWith(stored.text)) {
    return { ...stored, text: live.text }
  }
  if (stored.type === "tool" && live.type === "tool" && delta.field === "raw" &&
      stored.state.status === "pending" && live.state.status === "pending" &&
      stored.callID === live.callID && stored.tool === live.tool &&
      live.state.raw.length > stored.state.raw.length && live.state.raw.startsWith(stored.state.raw)) {
    return { ...stored, state: { ...stored.state, raw: live.state.raw } }
  }
  return stored
}

// undefined means that continuity cannot be established. An empty suffix is a
// duplicate or a terminal part. Never manufacture a part from a raw delta.
export function displaySuffix(part: Part, delta: DisplayDelta) {
  if (part.id !== delta.partID || part.messageID !== delta.messageID) return ""
  const current = delta.field === "text" && part.type === "text" && !part.time?.end && !part.synthetic && !part.ignored ? part.text :
    delta.field === "raw" && part.type === "tool" && part.state.status === "pending" ? part.state.raw : undefined
  if (current === undefined) return ""
  if (!Number.isSafeInteger(delta.offset) || delta.offset < 0 || delta.offset > current.length) return
  const common = Math.min(current.length - delta.offset, delta.delta.length)
  if (current.slice(delta.offset, delta.offset + common) !== delta.delta.slice(0, common)) return
  return delta.delta.slice(common)
}
