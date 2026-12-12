import type { GlobalSessionActivityResponse, Session, SessionStatus } from "@redcode-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"
import type { AttentionRequests } from "./workbench-home-data"

type SoulSummary = { id: string; name: string; displayName: string }
export type OfficeDesk = { id: string; name: string; color: string; variant: number }
export type OfficeState = "pending" | "busy" | "retry" | "idle" | "unknown"
export type OfficeActivity = {
  statuses: Record<string, Pick<SessionStatus, "type">>
  attention: AttentionRequests
}

const colors = ["#ded3fc", "#80d8c0", "#f2b878", "#f1a7c2", "#a6c6fa", "#d2de8d"]

export function officeDesks(souls: readonly SoulSummary[]): OfficeDesk[] {
  return souls.map((soul) => {
    let hash = 0
    for (const character of soul.id) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0
    const name = soul.displayName.trim() || soul.name.trim() || soul.id
    return { id: soul.id, name, color: colors[hash % colors.length]!, variant: (hash >>> 3) % 4 }
  })
}

export function deskFor(session: Session, codeIDs: ReadonlySet<string>): string | null {
  // Chat and deleted/unbound Souls keep their verified links in Other. Don't
  // infer a current employee from an old session or from a companion's name.
  return session.mode !== "chat" && session.soul && codeIDs.has(session.soul) ? session.soul : null
}

export const stateOrder: Record<OfficeState, number> = { pending: 0, busy: 1, retry: 2, idle: 3, unknown: 4 }

export function activityByDirectory(snapshot: GlobalSessionActivityResponse) {
  const groups = new Map<string, OfficeActivity>()
  function group(directory: string): OfficeActivity {
    const key = pathKey(directory)
    const existing = groups.get(key)
    if (existing) return existing
    const activity = { statuses: {}, attention: { permissions: {}, questions: {} } }
    groups.set(key, activity)
    return activity
  }
  for (const { directory, sessionID, type } of snapshot.statuses) group(directory).statuses[sessionID] = { type }
  for (const kind of ["permissions", "questions"] as const) {
    for (const { directory, sessionID, id } of snapshot[kind]) group(directory).attention[kind][id] = sessionID
  }
  return groups
}

export function officeState(
  id: string,
  statuses: OfficeActivity["statuses"],
  attention: AttentionRequests,
  fresh: boolean,
): OfficeState {
  if (!fresh) return "unknown"
  if (Object.values(attention.permissions).includes(id) || Object.values(attention.questions).includes(id))
    return "pending"
  return statuses[id]?.type ?? "idle"
}
