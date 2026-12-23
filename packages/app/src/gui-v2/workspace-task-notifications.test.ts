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

test("island completions respect settings and ignore child, failed, replayed and superseded turns", async () => {
  const { source, emit } = soundSource()
  const delayed = Promise.withResolvers<{ data: Session }>()
  const reads: string[] = []
  const replies: string[] = []
  const client = {
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        reads.push(sessionID)
        if (sessionID === "slow") return delayed.promise
        if (sessionID === "archived") return { data: { id: sessionID, time: { archived: 1 } } }
        return { data: sessionID === childSession.id ? childSession : rootSession }
      },
    },
  } as unknown as OpencodeClient
  const enabled = workspaceSettingsActions.notificationEnabled
  const idle = (id: string, sessionID = rootSession.id) =>
    emit({ type: "session.idle", id, properties: { sessionID } } as Event)
  const busy = (sessionID: string) =>
    emit({ type: "session.status", id: "status", properties: { sessionID, status: { type: "busy" } } } as Event)
  const off = subscribeTaskNotifications(client, source, () => false, () => {}, {
    asked() {}, replied() {}, reset() {}, sounds: () => false,
    completed: (session) => replies.push(session.id),
  })
  try {
    workspaceSettingsActions.notificationEnabled = () => false
    idle("disabled")
    expect(reads).toEqual([])
    workspaceSettingsActions.notificationEnabled = (kind) => kind === "agent"
    idle("child", childSession.id)
    idle("archived", "archived")
    emit({ type: "session.error", id: "error", properties: { sessionID: rootSession.id } } as Event)
    idle("after-error")
    expect(reads).not.toContain(rootSession.id)
    idle("late", "slow")
    busy("slow")
    delayed.resolve({ data: { id: "slow" } as Session })
    await Bun.sleep(0)
    expect(replies).toEqual([])
    busy(rootSession.id)
    idle("finished")
    idle("finished")
    await Bun.sleep(0)
    expect(replies).toEqual([rootSession.id])
  } finally {
    off()
    workspaceSettingsActions.notificationEnabled = enabled
  }
})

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

const atlas = { directory: "D:/Atlas", id: "ses_atlas", projectID: "proj_a", title: "Atlas" } as Session
const request = { directory: atlas.directory, id: "per_atlas", sessionID: atlas.id }
const snapshot = (permissions: typeof request[], status = 200) => ({
  response: new Response("", { status }), data: { statuses: [], permissions, questions: [] },
})

function approvals(
  load: () => Promise<ReturnType<typeof snapshot>>,
  get: (signal: AbortSignal) => Promise<{ data?: Session }> = async () => ({ data: atlas }),
) {
  let emit!: (event: Event, directory: string) => void
  let connect!: (signal?: AbortSignal) => void
  let disconnect!: () => void
  const rows = new Map<string, Session>()
  const notices: string[] = []
  const sounds: string[] = []
  const restored: string[] = []
  let reads = 0
  const client = {
    global: { sessionActivity: load },
    session: { get: (_: unknown, { signal }: { signal: AbortSignal }) => { reads++; return get(signal) } },
  } as unknown as OpencodeClient
  workspaceSettingsActions.soundFor = () => "sound"
  workspaceSettingsActions.playSound = (id) => sounds.push(id)
  const off = subscribeTaskNotifications(client, {
    listen: () => () => {},
    listenGlobal(onEvent, connected, disconnected) {
      emit = onEvent
      connect = connected
      disconnect = disconnected ?? (() => {})
      return () => {}
    },
  }, () => true, (kind) => notices.push(kind), {
    sounds: () => true,
    asked(key: string, session: Session, historical?: boolean) {
      rows.set(key, session)
      if (historical) restored.push(key)
    },
    replied: (key) => rows.delete(key),
    reset: () => rows.clear(),
  })
  return {
    rows, notices, restored, sounds, connect, disconnect, off, reads: () => reads,
    ask: (id = request.id) => emit({ type: "permission.asked", properties: { id, sessionID: atlas.id } } as Event, atlas.directory),
    reply: (id = request.id) => emit({ type: "permission.replied", properties: { requestID: id, sessionID: atlas.id } } as Event, "D:\\Atlas\\"),
    remove: () => emit({ type: "session.deleted", properties: { sessionID: atlas.id } } as Event, atlas.directory),
  }
}

test("approval reconnect retains the same pending request silently and removes an offline reply", async () => {
  let pending = [request]
  const app = approvals(async () => snapshot(pending))
  try {
    app.ask()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(1)
    app.disconnect()
    app.connect()
    app.ask()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(1)
    expect(app.notices).toEqual(["approval"])
    expect(app.sounds).toEqual(["sound"])
    expect(app.reads()).toBe(1)
    pending = []
    app.connect()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(0)
  } finally { app.off() }
})

test("approval reconnect recovers missed IDs once per session without a sound, popup or replay", async () => {
  const app = approvals(async () => snapshot([request, { ...request, id: "per_second" }]))
  try {
    app.connect()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(2)
    expect(app.restored).toHaveLength(2)
    app.ask()
    app.reply()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(1)
    expect(app.reads()).toBe(1)
    expect(app.notices).toHaveLength(0)
    expect(app.sounds).toHaveLength(0)
  } finally { app.off() }
})

test("approval deletion cancels late details even when the client ignores abort", async () => {
  const wait = Promise.withResolvers<{ data: Session }>()
  const app = approvals(async () => snapshot([]), () => wait.promise)
  try {
    app.ask()
    app.remove()
    wait.resolve({ data: atlas })
    await Bun.sleep(0)
    expect(app.rows.size).toBe(0)
    expect(app.notices).toHaveLength(0)
    expect(app.sounds).toHaveLength(0)
  } finally { app.off() }
})

test("approval snapshot cannot restore a live reply, remove a new request or replace a newer generation", async () => {
  const older = Promise.withResolvers<ReturnType<typeof snapshot>>()
  const latest = Promise.withResolvers<ReturnType<typeof snapshot>>()
  let calls = 0
  const app = approvals(() => ++calls === 1 ? older.promise : latest.promise)
  try {
    app.connect()
    app.connect()
    app.reply()
    app.ask("per_live")
    latest.resolve(snapshot([request, { ...request, id: "per_missing" }]))
    await Bun.sleep(0)
    older.resolve(snapshot([]))
    await Bun.sleep(0)
    expect(app.rows.size).toBe(2)
    expect(app.restored).toHaveLength(1)
    expect(app.notices).toEqual(["approval"])
    app.reply("per_missing")
    app.reply("per_live")
    expect(app.rows.size).toBe(0)
  } finally { app.off() }
})

test("approval snapshot failure is not an empty list and never fans out to other directories", async () => {
  const app = approvals(async () => snapshot([], 403))
  try {
    app.ask()
    await Bun.sleep(0)
    app.connect()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(1)
    expect(app.reads()).toBe(1)
    app.reply()
    expect(app.rows.size).toBe(0)
  } finally { app.off() }
})

test("approval backfill never links a foreign session or an unresolved detail after disconnect", async () => {
  const wait = Promise.withResolvers<{ data: Session }>()
  let read = 0
  const app = approvals(async () => snapshot([request]), async () =>
    ++read === 1 ? { data: { ...atlas, directory: "D:/Atlas-other" } } : wait.promise,
  )
  try {
    app.connect()
    await Bun.sleep(0)
    expect(app.rows.size).toBe(0)
    app.connect()
    await Bun.sleep(0)
    app.disconnect()
    wait.resolve({ data: atlas })
    await Bun.sleep(0)
    expect(app.reads()).toBe(2)
    expect(app.rows.size).toBe(0)
  } finally { app.off() }
})

test("approval snapshot retries a transient failure without re-opening the shared stream", async () => {
  let calls = 0
  const app = approvals(async () => ++calls === 1 ? snapshot([], 503) : snapshot([request]))
  try {
    app.connect()
    await Bun.sleep(550)
    expect(calls).toBe(2)
    expect(app.rows.size).toBe(1)
    expect(app.sounds).toHaveLength(0)
    expect(app.notices).toHaveLength(0)
  } finally { app.off() }
})
