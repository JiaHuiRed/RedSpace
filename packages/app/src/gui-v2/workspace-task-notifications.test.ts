import { afterEach, expect, test } from "bun:test"
import type { Event, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import type { WorkspaceEventSource } from "./session-event-source"
import { workspaceSettingsActions } from "./workspace-settings-state"
import { subscribeTaskNotifications } from "./workspace-task-notifications"

afterEach(() => {
  workspaceSettingsActions.soundFor = () => undefined
  workspaceSettingsActions.playSound = () => {}
})

function soundSource() {
  let receive!: (event: Event, directory: string) => void
  const source: WorkspaceEventSource = {
    listen: () => () => {},
    listenGlobal(handler) {
      receive = handler
      return () => {}
    },
  }
  return { source, emit: (event: Event) => receive(event, "/project/a") }
}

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

const rootSession = { id: "ses_root" } as Session
const childSession = { id: "ses_child", parentID: "ses_root" } as Session

function soundClient() {
  return {
    session: {
      get: ({ sessionID }: { sessionID: string }) =>
        Promise.resolve({
          data: sessionID === "ses_child" ? childSession : rootSession,
        }),
    },
  } as unknown as OpencodeClient
}

test("idle, error and permission events play their channel; questions and child sessions stay silent", async () => {
  const { source, emit } = soundSource()
  const played: string[] = []
  workspaceSettingsActions.soundFor = (kind) =>
    ({
      agent: "complete-sound",
      permissions: "permission-sound",
      errors: "error-sound",
    })[kind]
  workspaceSettingsActions.playSound = (id) => played.push(id)
  const presented: string[] = []
  const off = subscribeTaskNotifications(
    soundClient(),
    source,
    () => true,
    (kind, session) => presented.push(kind + ":" + session.id),
  )

  emit({ type: "session.idle", id: "idle-root", properties: { sessionID: "ses_root" } } as Event)
  emit({ type: "session.idle", id: "idle-child", properties: { sessionID: "ses_child" } } as Event)
  emit({
    type: "session.error",
    id: "error-root",
    properties: { sessionID: "ses_root", error: { name: "UnknownError" } },
  } as Event)
  emit({ type: "permission.asked", id: "permission-root", properties: { id: "per_1", sessionID: "ses_root" } } as Event)
  emit({ type: "question.asked", id: "question-root", properties: { id: "que_1", sessionID: "ses_root" } } as Event)
  await Bun.sleep(0)

  expect(played).toEqual(["complete-sound", "error-sound", "permission-sound"])
  expect(presented).toEqual(["complete:ses_root", "error:ses_root", "approval:ses_root", "question:ses_root"])
  off()
})

test("a disabled sound channel stays silent while its notification still arrives", async () => {
  const { source, emit } = soundSource()
  const played: string[] = []
  workspaceSettingsActions.soundFor = (kind) => (kind === "permissions" ? undefined : "sound")
  workspaceSettingsActions.playSound = (id) => played.push(id)
  const presented: string[] = []
  const off = subscribeTaskNotifications(
    soundClient(),
    source,
    () => true,
    (kind, session) => presented.push(kind + ":" + session.id),
  )

  emit({ type: "permission.asked", id: "permission-root", properties: { id: "per_1", sessionID: "ses_root" } } as Event)
  await Bun.sleep(0)

  expect(played).toEqual([])
  expect(presented).toEqual(["approval:ses_root"])
  off()
})

test("a loop-stop error keeps the error sound but no error notification", async () => {
  const { source, emit } = soundSource()
  const played: string[] = []
  workspaceSettingsActions.soundFor = (kind) => (kind === "errors" ? "error-sound" : undefined)
  workspaceSettingsActions.playSound = (id) => played.push(id)
  const presented: string[] = []
  const off = subscribeTaskNotifications(
    soundClient(),
    source,
    () => true,
    (kind, session) => presented.push(kind + ":" + session.id),
  )

  emit({
    type: "session.error",
    id: "error-loop",
    properties: { sessionID: "ses_root", error: { name: "TextLoopStoppedError" } },
  } as Event)
  await Bun.sleep(0)

  expect(played).toEqual(["error-sound"])
  expect(presented).toEqual([])
  off()
})
