import { expect, test } from "bun:test"
import type { Event, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import type { WorkspaceEventSource } from "./session-event-source"
import { subscribeTaskNotifications } from "./workspace-task-notifications"

test("desktop notices use the scoped session and ignore an approval answered while lookup was pending", async () => {
  let receive!: (event: Event, directory: string) => void
  let released = false
  const source: WorkspaceEventSource = {
    listen: () => () => {},
    listenGlobal(handler) {
      receive = handler
      return () => {
        released = true
      }
    },
  }
  const first = Promise.withResolvers<{ data: Session }>()
  const calls: { directory: string; sessionID: string }[] = []
  const got: string[] = []
  const row = { id: "ses_b", title: "Build B" } as Session
  const client = {
    session: {
      get(input: { directory: string; sessionID: string }) {
        calls.push(input)
        return calls.length === 1 ? first.promise : Promise.resolve({ data: row })
      },
    },
  } as unknown as OpencodeClient
  const off = subscribeTaskNotifications(
    client,
    source,
    (kind) => kind !== "error",
    (kind, session) => got.push(kind + ":" + session.id),
  )
  const emit = (type: string, id: string, properties: object, directory: string) =>
    receive({ type, id, properties } as Event, directory)
  emit("permission.asked", "event-a", { id: "per_a", sessionID: "ses_a" }, "/project/a")
  emit("permission.replied", "event-r", { requestID: "per_a", sessionID: "ses_a" }, "/project/a")
  first.resolve({ data: { id: "ses_a" } as Session })
  emit("question.asked", "event-b", { id: "que_b", sessionID: "ses_b" }, "/project/b")
  emit("question.asked", "event-b-repeat", { id: "que_b", sessionID: "ses_b" }, "/project/b")
  emit("session.error", "event-error", { sessionID: "ses_b" }, "/project/b")
  await Promise.resolve()
  expect(calls).toEqual([
    { directory: "/project/a", sessionID: "ses_a" },
    { directory: "/project/b", sessionID: "ses_b" },
  ])
  expect(got).toEqual(["question:ses_b"])
  off()
  expect(released).toBe(true)
})
