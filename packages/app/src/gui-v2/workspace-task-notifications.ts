import type { Event, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"
import { readOnConnect } from "./session-error"
import { readSessionActivity } from "./session-activity"
import type { WorkspaceEventSource } from "./session-event-source"
import { workspaceSettingsActions, type WorkspaceSoundKind } from "./workspace-settings-state"

type Kind = "approval" | "question" | "complete" | "error" | "compacted" | "loop"

function notificationKind(event: Event): Kind | undefined {
  switch (event.type) {
    case "permission.asked":
      return "approval"
    case "question.asked":
      return "question"
    case "session.idle":
      return "complete"
    case "session.error":
      return event.properties.error?.name === "TextLoopStoppedError" ? undefined : "error"
    case "session.compacted":
      return "compacted"
    case "session.loop_detected":
      return event.properties.type === "stop" ? "loop" : undefined
  }
}

// V1 sound conditions (context/notification.tsx, pages/layout/notification-toasts.ts):
// completion sound for root-session idle, error sound for root-session errors,
// permission sound for permission prompts. Question prompts, compactions and
// loop notices stay silent. The V2 shell has no auto-accept, so every
// permission prompt is a real one; loop-stop errors keep the "no notification"
// classification above but still sound like the error they are.
function soundKind(event: Event): WorkspaceSoundKind | undefined {
  switch (event.type) {
    case "session.idle":
      return "agent"
    case "session.error":
      return "errors"
    case "permission.asked":
      return "permissions"
  }
}

function playChannel(kind: WorkspaceSoundKind | undefined) {
  if (!kind) return
  const id = workspaceSettingsActions.soundFor(kind)
  if (id) workspaceSettingsActions.playSound(id)
}

export function subscribeTaskNotifications(
  client: OpencodeClient,
  source: WorkspaceEventSource,
  enabled: (kind: Kind) => boolean,
  present: (kind: Kind, session: Session) => void,
  inApp?: {
    asked: (key: string, session: Session, historical?: boolean, kind?: "approval" | "question") => void
    replied: (key: string) => void
    completed?: (session: Session) => void
    reset: () => void
    sounds: () => boolean
  },
) {
  const lifetime = new AbortController()
  const seen = new Set<string>()
  const pending = new Map<string, { owner: string; request: AbortController }>()
  const shown = new Map<string, string>()
  // The server also emits idle after a failed or cancelled turn. A null entry
  // suppresses that ending. A new turn invalidates any unfinished title lookup.
  const endings = new Map<string, string | null>()
  const keyOf = (directory: string, id: string) => pathKey(directory) + "\n" + id
  let sync: { controller: AbortController; touched: Set<string>; deleted: Set<string> } | undefined

  function remember(key: string) {
    if (seen.has(key)) return
    if (seen.size >= 128) seen.delete(seen.values().next().value!)
    seen.add(key)
  }

  function remove(key: string) {
    pending.get(key)?.request.abort()
    pending.delete(key)
    if (shown.delete(key)) inApp?.replied(key)
  }

  function disconnected() {
    sync?.controller.abort()
    sync = undefined
    for (const { request } of pending.values()) request.abort()
    pending.clear()
    endings.clear()
    // Keep the last known badges until a successful snapshot proves a request is gone.
  }

  async function restore(connection?: AbortSignal) {
    if (!inApp || lifetime.signal.aborted) return
    sync?.controller.abort()
    const run = { controller: new AbortController(), touched: new Set<string>(), deleted: new Set<string>() }
    sync = run
    const signal = run.controller.signal
    const current = () => !signal.aborted && !connection?.aborted
    try {
      const data = await readSessionActivity(client, connection ?? signal, true)
      if (!current() || !data || data === "legacy") return
      const active = new Set<string>()
      const missing = new Map<string, { directory: string; sessionID: string; keys: string[] }>()
      const questionKeys = new Set(data.questions.map((row) => keyOf(row.directory, row.id)))
      for (const { directory, sessionID, id } of [...data.permissions, ...data.questions]) {
        if (!directory || directory === "global" || !id || !sessionID) continue
        const key = keyOf(directory, id)
        const owner = keyOf(directory, sessionID)
        if (run.touched.has(key) || run.deleted.has(owner) || active.has(key)) continue
        active.add(key)
        if (shown.get(key) === owner || pending.get(key)?.owner === owner) continue
        const group = missing.get(owner) ?? { directory, sessionID, keys: [] }
        group.keys.push(key)
        missing.set(owner, group)
      }
      for (const key of shown.keys()) if (!active.has(key) && !run.touched.has(key)) remove(key)

      // Only look up sessions with missed requests. Never wake every project or replay a sound.
      for (const [owner, { directory, sessionID, keys }] of missing) {
        if (!current()) return
        if (run.deleted.has(owner)) continue
        const detail = AbortSignal.any([signal, AbortSignal.timeout(5000)])
        const row = await readOnConnect(detail, true, () =>
          client.session.get({ directory, sessionID }, { signal: detail, throwOnError: true }),
        ).then(({ data }) => data).catch(() => undefined)
        if (!current()) return
        if (detail.aborted || run.deleted.has(owner) || !row || row.id !== sessionID || !row.directory ||
          pathKey(row.directory) !== pathKey(directory) || row.time?.archived != null) continue
        for (const key of keys) {
          if (run.touched.has(key)) continue
          remember(key)
          shown.set(key, owner)
          inApp.asked(key, row, true, questionKeys.has(key) ? "question" : "approval")
        }
      }
    } catch {
      // Offline, unsupported or unauthorized does not mean an empty list.
    } finally {
      if (sync === run) sync = undefined
    }
  }

  const release = source.listenGlobal(
    (event, directory) => {
      if (!directory || directory === "global" || lifetime.signal.aborted) return
      if (event.type === "session.status") {
        if (event.properties.status.type !== "idle") endings.delete(keyOf(directory, event.properties.sessionID))
        return
      }
      if (event.type === "session.error" && event.properties.sessionID && inApp?.completed) {
        if (endings.size >= 128) endings.delete(endings.keys().next().value!)
        endings.set(keyOf(directory, event.properties.sessionID), null)
      }
      if (event.type === "session.deleted") {
        const owner = keyOf(directory, event.properties.sessionID)
        endings.delete(owner)
        sync?.deleted.add(owner)
        for (const [key, job] of pending) if (job.owner === owner) remove(key)
        for (const [key, value] of shown) if (value === owner) remove(key)
        return
      }
      if (
        event.type === "permission.replied" ||
        event.type === "question.replied" ||
        event.type === "question.rejected"
      ) {
        const key = keyOf(directory, event.properties.requestID)
        sync?.touched.add(key)
        remember(key)
        remove(key)
        return
      }
      const kind = notificationKind(event)
      const channel = !inApp || inApp.sounds() ? soundKind(event) : undefined
      if (!kind && !channel) return
      // A foreground island shares the existing, scoped root-session lookup.
      const notify = !!kind && enabled(kind)
      const sound = !!channel && !!workspaceSettingsActions.soundFor(channel)
      const inAppRequest = event.type === "permission.asked" || event.type === "question.asked" ? inApp : undefined
      const properties = event.properties
      if (!properties || typeof properties !== "object" || !("sessionID" in properties)) return
      const sessionID = properties.sessionID
      if (typeof sessionID !== "string" || !sessionID) return
      const owner = keyOf(directory, sessionID)
      const announce = kind === "complete" && inApp?.completed &&
        endings.get(owner) !== null && workspaceSettingsActions.notificationEnabled("agent")
      if (!notify && !sound && !inAppRequest && !announce) return
      const question = event.type === "permission.asked" || event.type === "question.asked"
      const key = keyOf(directory, question ? event.properties.id : event.id)
      if (seen.has(key) || pending.has(key) || shown.has(key)) return
      remember(key)
      if (inAppRequest) sync?.touched.add(key)
      if (announce) endings.set(owner, key)
      const request = new AbortController()
      if (question) pending.set(key, { owner, request })
      const signal = AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(5000)])
      void client.session
        .get({ directory, sessionID }, { signal })
        .then(({ data }) => {
          if (signal.aborted) return
          if (!data) {
            // V1 plays the error and permission sounds even when the session row
            // is unavailable (it only suppresses a known child session); the
            // completion sound needs the row to prove the session is a root one.
            if (channel !== "agent") playChannel(channel)
            return
          }
          if (data.id !== sessionID || (data.directory && pathKey(data.directory) !== pathKey(directory))) return
          if (data.parentID && !question) return
          playChannel(channel)
          if (announce && endings.get(owner) === key && data.time?.archived == null &&
            workspaceSettingsActions.notificationEnabled("agent")) inApp?.completed?.(data)
          if (inAppRequest && data.directory && data.time?.archived == null) {
            shown.set(key, owner)
            inAppRequest.asked(key, data, false, kind === "question" ? "question" : "approval")
          }
          if (!kind || !enabled(kind)) return
          present(kind, data)
        })
        .catch(() => undefined)
        .finally(() => {
          if (pending.get(key)?.request === request) pending.delete(key)
          if (announce && endings.get(owner) === key) endings.delete(owner)
        })
    },
    (connection) => void restore(connection),
    disconnected,
  )
  return () => {
    lifetime.abort()
    disconnected()
    shown.clear()
    inApp?.reset()
    release()
  }
}
