import type { Session, SessionStatus } from "@redcode-ai/sdk/v2/client"
import type { AttentionRequests } from "./workbench-home-data"

export const desks = [
  { id: "zhiwei", name: "知微", color: "#ded3fc", icon: "✦", duty: "研发" },
  { id: "karina", name: "敏敏", color: "#80d8c0", icon: "✿", duty: "后勤" },
  { id: "yuqi", name: "雨琦", color: "#f2b878", icon: "◆", duty: "训练" },
  { id: "wonyoung", name: "元英", color: "#f1a7c2", icon: "♥", duty: "财务" },
] as const

export type OfficeDesk = (typeof desks)[number]["id"] | "other"
export type OfficeState = "pending" | "busy" | "retry" | "idle" | "unknown"

export function deskFor(session: Session, companionSouls: ReadonlyMap<string, string>): OfficeDesk {
  const soul = session.mode === "chat" && session.companionID ? companionSouls.get(session.companionID) : session.soul
  return desks.find((desk) => desk.id === soul)?.id ?? "other"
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
