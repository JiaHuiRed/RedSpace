import type { Event, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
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
) {
  const lifetime = new AbortController()
  const seen = new Set<string>()
  const pending = new Map<string, AbortController>()
  const release = source.listenGlobal(
    (event, directory) => {
      if (!directory || directory === "global") return
      if (
        event.type === "permission.replied" ||
        event.type === "question.replied" ||
        event.type === "question.rejected"
      ) {
        const key = directory + "\n" + event.properties.requestID
        pending.get(key)?.abort()
        pending.delete(key)
        return
      }
      const kind = notificationKind(event)
      const channel = soundKind(event)
      if (!kind && !channel) return
      // Sound and OS notifications are separate switches in settings.v3, so an
      // event is worth a session lookup when either one wants to fire.
      const notify = !!kind && enabled(kind)
      const sound = !!channel && !!workspaceSettingsActions.soundFor(channel)
      if (!notify && !sound) return
      const properties = event.properties
      if (!properties || typeof properties !== "object" || !("sessionID" in properties)) return
      const sessionID = properties.sessionID
      if (typeof sessionID !== "string" || !sessionID) return
      const question = event.type === "permission.asked" || event.type === "question.asked"
      const key = directory + "\n" + (question ? event.properties.id : event.id)
      if (seen.has(key)) return
      if (seen.size >= 128) seen.delete(seen.values().next().value!)
      seen.add(key)
      const request = new AbortController()
      if (question) pending.set(key, request)
      void client.session
        .get(
          { directory, sessionID },
          {
            signal: AbortSignal.any([lifetime.signal, request.signal, AbortSignal.timeout(5000)]),
          },
        )
        .then(({ data }) => {
          if (request.signal.aborted || lifetime.signal.aborted) return
          if (!data) {
            // V1 plays the error and permission sounds even when the session row
            // is unavailable (it only suppresses a known child session); the
            // completion sound needs the row to prove the session is a root one.
            if (channel !== "agent") playChannel(channel)
            return
          }
          if (data.parentID && !question) return
          playChannel(channel)
          if (!kind || !enabled(kind)) return
          present(kind, data)
        })
        .catch(() => undefined)
        .finally(() => pending.delete(key))
    },
    () => undefined,
  )
  return () => {
    lifetime.abort()
    pending.clear()
    release()
  }
}
