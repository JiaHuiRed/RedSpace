import type { GlobalSessionActivityResponse, OpencodeClient, Session, SessionStatus } from "@redcode-ai/sdk/v2/client"
import { readOnConnect } from "./session-error"
import { pathKey } from "@/utils/path-key"
import type { AttentionRequests } from "./workbench-home-data"

type SoulSummary = { id: string; name: string; displayName: string }
export type OfficeDesk = { id: string; name: string; color: string; variant: number; workspace?: { projectID: string; directory: string } }
export type OfficeState = "pending" | "busy" | "retry" | "idle" | "unknown"
export type OfficeActivity = {
  statuses: Record<string, Pick<SessionStatus, "type">>
  attention: AttentionRequests
}

const colors = ["#ded3fc", "#80d8c0", "#f2b878", "#f1a7c2", "#a6c6fa", "#d2de8d"]

function desk(id: string, name: string): OfficeDesk {
  let hash = 0
  for (const character of id) hash = (Math.imul(hash, 31) + character.codePointAt(0)!) >>> 0
  return { id, name, color: colors[hash % colors.length]!, variant: (hash >>> 3) % 4 }
}

export function officeDesks(souls: readonly SoulSummary[]): OfficeDesk[] {
  return souls.map((soul) => desk(soul.id, soul.displayName.trim() || soul.name.trim() || soul.id))
}

export function workspaceDesk(id: string, projectID: string, directory: string, name: string): OfficeDesk {
  return { ...desk(id, name), workspace: { projectID, directory } }
}

export function deskFor(session: Session, codeIDs: ReadonlySet<string>, workspace?: string): string | null {
  if (session.mode === "chat") return null
  if (session.soul && codeIDs.has(session.soul)) return session.soul
  return workspace ?? null
}

export const stateOrder: Record<OfficeState, number> = { pending: 0, busy: 1, retry: 2, idle: 3, unknown: 4 }

// Notifications, Office and the workbench receive one signal on server.connected.
// Share only the in-flight read. A manual refresh and a new connection get fresh signals.
const activityReads = new WeakMap<AbortSignal, Promise<GlobalSessionActivityResponse | "legacy" | undefined>>()

export function readSessionActivity(client: OpencodeClient, signal: AbortSignal, connected: boolean) {
  const pending = activityReads.get(signal)
  if (pending) return pending
  const request = AbortSignal.any([signal, AbortSignal.timeout(10_000)])
  const read = readOnConnect(request, connected, async () => {
    const { response, data } = await client.global.sessionActivity({ signal: request, throwOnError: false })
    // Older remote servers may serve their SPA for an unknown GET.
    if (response.status === 404 || (response.ok && response.headers.get("content-type")?.includes("text/html")))
      return "legacy" as const
    if (!response.ok) throw new Error("Session activity unavailable", { cause: response })
    if (data && Array.isArray(data.permissions) && Array.isArray(data.questions) && Array.isArray(data.statuses)) return data
  }).finally(() => activityReads.delete(signal))
  activityReads.set(signal, read)
  return read
}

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
