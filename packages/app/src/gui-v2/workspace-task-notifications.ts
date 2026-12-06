import type { Event, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import type { WorkspaceEventSource } from "./session-event-source"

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
      if (!kind || !enabled(kind)) return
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
          if (request.signal.aborted || lifetime.signal.aborted || !data || !enabled(kind)) return
          if (data.parentID && !question) return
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
