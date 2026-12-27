import { createHash, randomUUID } from "node:crypto"
import { ComputerPrivacy } from "./computer-privacy"
import type { MessageV2 } from "./message-v2"
import type { SessionID } from "./schema"
import type { Session } from "./session"

type Entry = {
  sessionID: string
  messageID: string
  partID: string
  field: "raw" | "text"
  version: string
  offset: number
  value: string
  active: boolean
  at: number
}

// The journal contains identifiers only. Live display data is transient, never
// serialized to the journal and only returned to an explicit display reader.
// JS string offsets are UTF-16 code units on both sides of this protocol.
export function createLiveWindow() {
  const epoch = randomUUID()
  const entries = new Map<string, Entry>()
  const cap = 32 * 1024
  const maxAge = 120_000

  // Amortize trimming across 4096 UTF-16 units. Copy only the retained
  // suffix so a substring cannot pin an arbitrarily large source buffer.
  function retain(value: string) {
    if (value.length <= cap) return value
    const start = value.length - (cap - 4096)
    const low = value.charCodeAt(start) >= 0xdc00 && value.charCodeAt(start) <= 0xdfff
    return Buffer.from(value.slice(start + Number(low)), "utf16le").toString("utf16le")
  }

  function reset(part: MessageV2.Part) {
    entries.delete(part.id)
    const field = part.type === "text" && part.time && !part.time.end && !part.ignored && !part.synthetic
      ? "text"
      : part.type === "tool" && part.state.status === "pending" && !ComputerPrivacy.isTyping(part.tool)
        ? "raw" : undefined
    if (!field) return
    const value = part.type === "text" ? part.text :
      part.type === "tool" && part.state.status === "pending" ? part.state.raw : ""
    if (entries.size >= 32) entries.delete(entries.keys().next().value!)
    entries.set(part.id, { sessionID: part.sessionID, messageID: part.messageID, partID: part.id,
      field, version: randomUUID(), offset: value.length, value: retain(value),
      active: false, at: Date.now() })
  }

  function append(input: { partID: string; messageID: string; sessionID: string; field: string; delta: string }) {
    const row = entries.get(input.partID)
    if (!row || row.sessionID !== input.sessionID || row.messageID !== input.messageID || row.field !== input.field) return
    const offset = row.offset
    row.offset += input.delta.length
    const fresh = Date.now() - row.at <= maxAge
    row.value = retain(fresh && input.delta.length < cap ? row.value + input.delta : input.delta)
    row.active = true
    row.at = Date.now()
    return { offset, version: row.version }
  }

  function forget(sessionID: SessionID, messageID?: string, partID?: string) {
    for (const entry of entries.values())
      if (entry.sessionID === sessionID && (!messageID || entry.messageID === messageID) &&
        (!partID || entry.partID === partID)) entries.delete(entry.partID)
  }

  function read(session: Session.Info, latest: number, idle: boolean) {
    const tails = []
    let left = cap * 2
    const now = Date.now()
    for (const entry of [...entries.values()].sort((a, b) => b.at - a.at)) {
      if (now - entry.at > maxAge) {
        // Drop old bytes, not the cursor. A later append must remain versioned.
        entry.value = ""
        entry.active = false
        continue
      }
      if (entry.sessionID !== session.id || !entry.active || !entry.value || entry.value.length > left) continue
      const { field, messageID, partID, version, value } = entry
      left -= value.length
      tails.push({ field, messageID, partID, version, value, offset: entry.offset })
    }
    // Revisions are only issued for idle, journalled latest windows.
    const revision = idle && latest >= 0 && !tails.length
      ? createHash("sha256").update(JSON.stringify([epoch, "display-v1", session.projectID, session.workspaceID,
          session.directory, session.id, session.time.updated, session.revert, latest])).digest("hex")
      : undefined
    return { revision, tails }
  }
  return { reset, append, forget, read }
}
