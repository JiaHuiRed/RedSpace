import type { Session, SessionStatus } from "@redcode-ai/sdk/v2/client"
import type { AttentionRequests } from "./workbench-home-data"

type SoulSummary = { id: string; name: string; displayName: string }
export type OfficeDesk = { id: string; name: string; color: string; icon: string }
export type OfficeState = "pending" | "busy" | "retry" | "idle" | "unknown"

const colors = ["#ded3fc", "#80d8c0", "#f2b878", "#f1a7c2", "#a6c6fa", "#d2de8d"]
const segmenter = new Intl.Segmenter()

export function officeDesks(souls: readonly SoulSummary[]): OfficeDesk[] {
  return souls.map((soul) => {
    let hash = 0
    for (const character of soul.id) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0
    const name = soul.displayName.trim() || soul.name.trim() || soul.id
    return { id: soul.id, name, color: colors[hash % colors.length]!, icon: [...segmenter.segment(name)][0]!.segment }
  })
}

export function deskFor(session: Session, codeIDs: ReadonlySet<string>): string | null {
  // Chat and deleted/unbound Souls keep their verified links in Other. Don't
  // infer a current employee from an old session or from a companion's name.
  return session.mode !== "chat" && session.soul && codeIDs.has(session.soul) ? session.soul : null
}

export const stateOrder: Record<OfficeState, number> = { pending: 0, busy: 1, retry: 2, idle: 3, unknown: 4 }

export function officeState(
  id: string,
  statuses: Record<string, SessionStatus>,
  attention: AttentionRequests,
  fresh: boolean,
): OfficeState {
  if (!fresh) return "unknown"
  if (Object.values(attention.permissions).includes(id) || Object.values(attention.questions).includes(id))
    return "pending"
  return statuses[id]?.type ?? "idle"
}
