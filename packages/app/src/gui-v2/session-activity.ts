import type { GlobalSessionActivityResponse, OpencodeClient, SessionStatus } from "@redcode-ai/sdk/v2/client"
import { readOnConnect } from "./session-error"
import { pathKey } from "@/utils/path-key"
import type { AttentionRequests } from "./workbench-home-data"

export type SessionActivity = {
  statuses: Record<string, Pick<SessionStatus, "type">>
  attention: AttentionRequests
}

// Notifications and the workbench receive one signal on server.connected.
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
    if (data && Array.isArray(data.permissions) && Array.isArray(data.questions) && Array.isArray(data.statuses))
      return data
  }).finally(() => activityReads.delete(signal))
  activityReads.set(signal, read)
  return read
}

export function activityByDirectory(snapshot: GlobalSessionActivityResponse) {
  const groups = new Map<string, SessionActivity>()
  function group(directory: string): SessionActivity {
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
