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
  value?: string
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
      field, version: randomUUID(), offset: value.length, value: value.length <= cap ? value : undefined,
      active: false, at: Date.now() })
  }

  function append(input: { partID: string; messageID: string; sessionID: string; field: string; delta: string }) {
    const row = entries.get(input.partID)
    if (!row || row.sessionID !== input.sessionID || row.messageID !== input.messageID || row.field !== input.field) return
    // Keep sending positions after dropping an oversized body. Otherwise a
    // reconnect across the limit could append a suffix to an unrelated prefix.
    const offset = row.offset
    row.offset += input.delta.length
    row.value = row.value !== undefined && row.offset <= cap ? row.value + input.delta : undefined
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
    for (const entry of entries.values()) {
      if (Date.now() - entry.at > maxAge) {
        entries.delete(entry.partID)
        continue
      }
      if (entry.sessionID !== session.id || !entry.active || !entry.value || entry.value.length > left) continue
      const { field, messageID, partID, version, value } = entry
      left -= value.length
      tails.push({ field, messageID, partID, version, value, offset: value.length })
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
