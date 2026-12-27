import { afterEach, describe, expect } from "bun:test"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { Cause, Effect, Exit, Layer } from "effect"
import { Flag } from "@redcode-ai/core/flag/flag"
import { registerAdapter } from "../../src/control-plane/adapters"
import type { WorkspaceAdapter } from "../../src/control-plane/types"
import { Workspace } from "../../src/control-plane/workspace"
import { PermissionID } from "../../src/permission/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { InstanceBootstrap } from "../../src/project/bootstrap"
import { InstanceBootstrap as InstanceBootstrapService } from "../../src/project/bootstrap-service"
import { InstanceStore } from "../../src/project/instance-store"
import { Project } from "../../src/project/project"
import { Server } from "../../src/server/server"
import * as HttpSessionError from "../../src/server/routes/instance/httpapi/handlers/session-errors"
import { SessionPaths } from "../../src/server/routes/instance/httpapi/groups/session"
import { Session } from "@/session/session"
import * as WebQaPreview from "@/session/webqa-preview"
import { MessageID, PartID, SessionID, type SessionID as SessionIDType } from "../../src/session/schema"
import { MessageV2 } from "../../src/session/message-v2"
import { Database } from "@/storage/db"
import { MessageTable, SessionMessageTable, SessionTable } from "@/session/session.sql"
import { loadPhoton } from "@/image/photon"
import { imageDimensions } from "@/util/media"
import { SessionMessage } from "@redcode-ai/core/session-message"
import { ModelV2 } from "@redcode-ai/core/model"
import { ProviderV2 } from "@redcode-ai/core/provider"
import * as DateTime from "effect/DateTime"
import * as Log from "@redcode-ai/core/util/log"
import { eq, sql } from "drizzle-orm"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

const originalWorkspaces = Flag.REDCODE_EXPERIMENTAL_WORKSPACES
const workspaceLayer = Workspace.defaultLayer.pipe(
  Layer.provide(InstanceStore.defaultLayer),
  Layer.provide(InstanceBootstrap.defaultLayer),
)
const instanceStoreLayer = InstanceStore.defaultLayer.pipe(
  Layer.provide(
    Layer.succeed(InstanceBootstrapService.Service, InstanceBootstrapService.Service.of({ run: Effect.void })),
  ),
)
const it = testEffect(Layer.mergeAll(instanceStoreLayer, Project.defaultLayer, Session.defaultLayer, workspaceLayer))

function app() {
  return Server.Default().app
}

function pathFor(path: string, params: Record<string, string>) {
  return Object.entries(params).reduce((result, [key, value]) => result.replace(`:${key}`, value), path)
}

function createSession(input?: Session.CreateInput) {
  return Session.use.create(input)
}

function createTextMessage(sessionID: SessionIDType, text: string) {
  return Effect.gen(function* () {
    const svc = yield* Session.Service
    const info = yield* svc.updateMessage({
      id: MessageID.ascending(),
      role: "user",
      sessionID,
      agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
      time: { created: Date.now() },
    })
    const part = yield* svc.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: info.id,
      type: "text",
      text,
    })
    return { info, part }
  })
}

const localAdapter = (directory: string): WorkspaceAdapter => ({
  name: "Local Test",
  description: "Create a local test workspace",
  configure: (info) => ({ ...info, name: "local-test", directory }),
  create: async () => {
    await mkdir(directory, { recursive: true })
  },
  async remove() {},
  target: () => ({ type: "local" as const, directory }),
})

const createLocalWorkspace = (input: { projectID: Project.Info["id"]; type: string; directory: string }) =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      registerAdapter(input.projectID, input.type, localAdapter(input.directory))
      return yield* Workspace.Service.use((svc) =>
        svc.create({
          type: input.type,
          branch: null,
          extra: null,
          projectID: input.projectID,
        }),
      )
    }),
    (info) => Workspace.use.remove(info.id).pipe(Effect.ignore),
  )

const insertLegacyAssistantMessage = (sessionID: SessionIDType, time = 1) =>
  Effect.sync(() => {
    const message = new SessionMessage.Assistant({
      id: SessionMessage.ID.create(),
      type: "assistant",
      agent: "build",
      model: {
        id: ModelV2.ID.make("model"),
        providerID: ProviderV2.ID.make("provider"),
        variant: ModelV2.VariantID.make("default"),
      },
      time: { created: DateTime.makeUnsafe(time) },
      content: [],
    })
    Database.use((db) =>
      db
        .insert(SessionMessageTable)
        .values([
          {
            id: message.id,
            session_id: sessionID,
            type: message.type,
            time_created: time,
            data: {
              time: { created: time },
              agent: message.agent,
              model: message.model,
              content: message.content,
            } as NonNullable<(typeof SessionMessageTable.$inferInsert)["data"]>,
          },
        ])
        .run(),
    )
    return message.id
  })

const insertCorruptV2Message = (sessionID: SessionIDType, time = 1) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .insert(SessionMessageTable)
        .values([
          {
            id: SessionMessage.ID.create(),
            session_id: sessionID,
            type: "assistant",
            time_created: time,
            data: {} as NonNullable<(typeof SessionMessageTable.$inferInsert)["data"]>,
          },
        ])
        .run(),
    ),
  )

const setLegacySummaryDiff = (sessionID: SessionIDType) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .update(SessionTable)
        .set({
          summary_additions: 1,
          summary_deletions: 0,
          summary_files: 1,
          summary_diffs: [{ additions: 1, deletions: 0 }],
        })
        .where(eq(SessionTable.id, sessionID))
        .run(),
    ),
  )

const getWorkspaceID = (sessionID: SessionIDType) =>
  Effect.sync(() =>
    Database.use((db) =>
      db
        .select({ workspaceID: SessionTable.workspace_id })
        .from(SessionTable)
        .where(eq(SessionTable.id, sessionID))
        .get(),
    ),
  )

const clearSessionPath = (sessionID: SessionIDType) =>
  Effect.sync(() =>
    Database.use((db) => db.update(SessionTable).set({ path: null }).where(eq(SessionTable.id, sessionID)).run()),
  )

function request(path: string, init?: RequestInit) {
  return Effect.promise(async () => app().request(path, init))
}

function json<T>(response: Response) {
  return Effect.promise(async () => {
    if (response.status !== 200) throw new Error(await response.text())
    return (await response.json()) as T
  })
}

function responseJson(response: Response) {
  return Effect.promise(() => response.json())
}

function requestJson<T>(path: string, init?: RequestInit) {
  return request(path, init).pipe(Effect.flatMap(json<T>))
}

afterEach(async () => {
  Flag.REDCODE_EXPERIMENTAL_WORKSPACES = originalWorkspaces
  await disposeAllInstances()
  await resetDatabase()
})

describe("session HttpApi", () => {
  it.effect("maps busy sessions to public session busy errors", () =>
    Effect.gen(function* () {
      const sessionID = SessionID.descending()
      const exit = yield* HttpSessionError.mapBusy(Effect.fail(new Session.BusyError({ sessionID }))).pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        expect(Cause.squash(exit.cause)).toMatchObject({
          _tag: "SessionBusyError",
          sessionID,
          message: `Session is busy: ${sessionID}`,
        })
      }
    }),
  )

  it.instance(
    "returns declared not found errors for read routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const missingSession = SessionID.descending()
        const missingSessionBody = {
          name: "NotFoundError",
          data: { message: `Session not found: ${missingSession}` },
        }

        const get = yield* request(pathFor(SessionPaths.get, { sessionID: missingSession }), { headers })
        expect(get.status).toBe(404)
        expect(yield* responseJson(get)).toEqual(missingSessionBody)

        const children = yield* request(pathFor(SessionPaths.children, { sessionID: missingSession }), { headers })
        expect(children.status).toBe(404)
        expect(yield* responseJson(children)).toEqual(missingSessionBody)

        const todo = yield* request(pathFor(SessionPaths.todo, { sessionID: missingSession }), { headers })
        expect(todo.status).toBe(404)
        expect(yield* responseJson(todo)).toEqual(missingSessionBody)

        const messages = yield* request(pathFor(SessionPaths.messages, { sessionID: missingSession }), { headers })
        expect(messages.status).toBe(404)
        expect(yield* responseJson(messages)).toEqual(missingSessionBody)

        const remove = yield* request(pathFor(SessionPaths.remove, { sessionID: missingSession }), {
          headers,
          method: "DELETE",
        })
        expect(remove.status).toBe(404)
        expect(yield* responseJson(remove)).toEqual(missingSessionBody)

        const prompt = yield* request(pathFor(SessionPaths.prompt, { sessionID: missingSession }), {
          headers: { ...headers, "content-type": "application/json" },
          method: "POST",
          body: JSON.stringify({ agent: "build", noReply: true, parts: [{ type: "text", text: "hello" }] }),
        })
        expect(prompt.status).toBe(404)
        expect(yield* responseJson(prompt)).toEqual(missingSessionBody)

        const abort = yield* request(pathFor(SessionPaths.abort, { sessionID: missingSession }), {
          headers,
          method: "POST",
        })
        expect(abort.status).toBe(200)
        expect(yield* responseJson(abort)).toBe(true)

        const session = yield* createSession({ title: "missing message" })
        const missingMessage = MessageID.ascending()
        const message = yield* request(
          pathFor(SessionPaths.message, { sessionID: session.id, messageID: missingMessage }),
          { headers },
        )
        expect(message.status).toBe(404)
        expect(yield* responseJson(message)).toEqual({
          name: "NotFoundError",
          data: { message: `Message not found: ${missingMessage}` },
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves uncached live WebQA frames only for the matching session and directory",
    () =>
      Effect.gen(function* () {
        const instance = yield* TestInstance
        const session = yield* createSession()
        const other = yield* createSession()
        const owner = { directory: session.directory, sessionID: session.id, run: "test", call: "tool" }
        const headers = { "x-redcode-directory": instance.directory }
        const url = (sessionID: string) => pathFor(SessionPaths.webQaPreview, { sessionID })
        yield* Effect.promise(() => WebQaPreview.withPreview(owner, async () => {
          WebQaPreview.accept(owner, WebQaPreview.PREFIX + "start")
          WebQaPreview.accept(owner, WebQaPreview.PREFIX + JSON.stringify({
            jpeg: "/9j/AAAA",
            location: "http://localhost:5173/workspaces?token=private#state",
          }))
        }))
        const response = yield* request(url(session.id), { headers })
        expect(response.status).toBe(200)
        expect(response.headers.get("Cache-Control")).toBe("private, no-store")
        const body = (yield* responseJson(response)) as {
          snapshot: { run: string; active: boolean; revision: number; jpeg: string }
        }
        expect(body.snapshot).toMatchObject({ run: "test", active: false, jpeg: "/9j/AAAA", location: "http://localhost:5173/workspaces" })
        expect(yield* requestJson(`${url(session.id)}?after=${body.snapshot.revision}`, { headers })).toEqual({
          snapshot: { run: "test", active: false, revision: body.snapshot.revision, location: "http://localhost:5173/workspaces" },
        })
        expect(yield* requestJson(url(other.id), { headers })).toEqual({})
        expect(yield* requestJson(url(session.id), { headers: { "x-redcode-directory": path.dirname(instance.directory) } }))
          .toEqual({})
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves read routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const parent = yield* createSession({ title: "parent" })
        const child = yield* createSession({ title: "child", parentID: parent.id })
        const message = yield* createTextMessage(parent.id, "hello")
        yield* createTextMessage(parent.id, "world")

        const listed = yield* requestJson<Session.Info[]>(`${SessionPaths.list}?roots=true`, { headers })
        expect(listed.map((item) => item.id)).toContain(parent.id)
        expect(Object.hasOwn(listed[0]!, "parentID")).toBe(false)

        expect(yield* requestJson<Record<string, unknown>>(SessionPaths.status, { headers })).toEqual({})

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.get, { sessionID: parent.id }), { headers }),
        ).toMatchObject({ id: parent.id, title: "parent" })

        expect(
          (yield* requestJson<Session.Info[]>(pathFor(SessionPaths.children, { sessionID: parent.id }), {
            headers,
          })).map((item) => item.id),
        ).toEqual([child.id])

        expect(
          yield* requestJson<unknown[]>(pathFor(SessionPaths.todo, { sessionID: parent.id }), { headers }),
        ).toEqual([])

        expect(
          yield* requestJson<unknown[]>(pathFor(SessionPaths.diff, { sessionID: parent.id }), { headers }),
        ).toEqual([])

        const messages = yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1`, {
          headers,
        })
        const messagePage = yield* json<MessageV2.WithParts[]>(messages)
        const nextCursor = messages.headers.get("x-next-cursor")
        expect(nextCursor).toBeTruthy()
        expect(messagePage[0]?.parts[0]).toMatchObject({ type: "text" })

        expect(
          (yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?before=${nextCursor}`, {
            headers,
          })).status,
        ).toBe(400)
        expect(
          (yield* request(`${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1&before=invalid`, {
            headers,
          })).status,
        ).toBe(400)

        // 260918 Red before 也接受一条消息的 id。前端 message_trimmed 场景手里只有「内存里最旧
        //   那条」的 id 与 time，游标对它不透明；以前这条路径必 400（9/15、9/17 各爆过一次上万次
        //   请求的自动重试风暴）。这里用刚取到的最旧一条的 id 当 before，应当能继续往回翻。
        expect(messagePage[0]).toBeTruthy()
        const byMessageID = yield* request(
          `${pathFor(SessionPaths.messages, { sessionID: parent.id })}?limit=1&before=${messagePage[0]!.info.id}`,
          { headers },
        )
        expect(byMessageID.status).toBe(200)
        expect((yield* json<MessageV2.WithParts[]>(byMessageID)).length).toBeGreaterThan(0)

        expect(
          yield* requestJson<MessageV2.WithParts>(
            pathFor(SessionPaths.message, { sessionID: parent.id, messageID: message.info.id }),
            { headers },
          ),
        ).toMatchObject({ info: { id: message.info.id } })

        yield* insertLegacyAssistantMessage(parent.id)

        expect(
          (yield* requestJson<{ items: SessionMessage.Message[] }>(`/api/session/${parent.id}/message`, { headers }))
            .items,
        ).toMatchObject([{ type: "assistant" }])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  for (const resource of ["sessions", "messages"]) {
    for (const order of ["asc", "desc"]) {
      it.instance(
        `round trips v2 ${resource} in ${order} order across equal timestamps`,
        () =>
          Effect.gen(function* () {
            const test = yield* TestInstance
            const headers = { "x-redcode-directory": test.directory }
            const owner = yield* createSession({ title: "outside the search" })
            const messages = resource === "messages"
            const ids: string[] = []
            for (const time of [1, 2, 2, 2, 2, 3]) {
              if (messages) {
                ids.push(yield* insertLegacyAssistantMessage(owner.id, time))
                continue
              }
              const row = yield* createSession({ title: "match" })
              Database.use((db) =>
                db.update(SessionTable).set({ time_updated: time }).where(eq(SessionTable.id, row.id)).run(),
              )
              ids.push(row.id)
            }
            // Both page boundaries split the same timestamp. Exercise the opaque cursors returned by the API.
            const sorted = ids.slice(0, 1).concat(ids.slice(1, -1).sort(), ids.slice(-1))
            const expected = order === "asc" ? sorted : sorted.toReversed()
            const route = messages ? `/api/session/${owner.id}/message` : "/api/session"
            const initial = messages ? `order=${order}` : `order=${order}&search=match`
            type Page = { items: { id: string }[]; cursor: { previous: string; next: string } }
            const page = (cursor?: string) =>
              requestJson<Page>(`${route}?limit=2&${cursor ? `cursor=${cursor}` : initial}`, { headers })
            const first = yield* page()
            const middle = yield* page(first.cursor.next)
            const last = yield* page(middle.cursor.next)
            expect([...first.items, ...middle.items, ...last.items].map((row) => row.id)).toEqual(expected)
            expect((yield* page(last.cursor.previous)).items).toEqual(middle.items)
            expect((yield* page(middle.cursor.previous)).items).toEqual(first.items)
            expect((yield* page(first.cursor.previous)).items).toEqual([])
            expect((yield* page(last.cursor.next)).items).toEqual([])
          }),
        { git: true, config: { formatter: false, lsp: false } },
      )
    }
  }

  it.instance(
    "returns v2 public request errors for cursor and workspace query failures",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const session = yield* createSession({ title: "v2 cursor" })
        yield* insertLegacyAssistantMessage(session.id, 1)
        yield* insertLegacyAssistantMessage(session.id, 2)

        const sessionPage = yield* request(`/api/session?limit=1`, { headers })
        const sessionCursor = (yield* json<{ cursor: { next?: string } }>(sessionPage)).cursor.next
        expect(sessionCursor).toBeTruthy()

        const cursorWithFilter = yield* request(`/api/session?cursor=${sessionCursor}&search=v2`, { headers })
        expect(cursorWithFilter.status).toBe(400)
        expect(yield* responseJson(cursorWithFilter)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor cannot be combined with order or filters",
        })

        const invalidSessionCursor = yield* request(`/api/session?cursor=invalid`, { headers })
        expect(invalidSessionCursor.status).toBe(400)
        expect(yield* responseJson(invalidSessionCursor)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Invalid cursor",
        })

        const mismatchedRouting = yield* request(`/api/session?cursor=${sessionCursor}&directory=/elsewhere`, {
          headers,
        })
        expect(mismatchedRouting.status).toBe(400)
        expect(yield* responseJson(mismatchedRouting)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor does not match requested directory or workspace",
        })

        const workspace = yield* createLocalWorkspace({
          projectID: session.projectID,
          type: "session-cursor-workspace",
          directory: path.join(test.directory, ".workspace-local"),
        })
        const mismatchedWorkspace = yield* request(`/api/session?cursor=${sessionCursor}&workspace=${workspace.id}`, {
          headers,
        })
        expect(mismatchedWorkspace.status).toBe(400)
        expect(yield* responseJson(mismatchedWorkspace)).toMatchObject({ _tag: "InvalidCursorError" })

        const invalidWorkspace = yield* request(`/api/session?workspace=bad`, { headers })
        expect(invalidWorkspace.status).toBe(400)
        expect(yield* responseJson(invalidWorkspace)).toMatchObject({
          _tag: "InvalidRequestError",
          message: "Invalid workspace query parameter",
          field: "workspace",
        })

        const messagePage = yield* request(`/api/session/${session.id}/message?limit=1`, { headers })
        const messageCursor = (yield* json<{ cursor: { next?: string } }>(messagePage)).cursor.next
        expect(messageCursor).toBeTruthy()

        const messageCursorWithOrder = yield* request(
          `/api/session/${session.id}/message?cursor=${messageCursor}&order=asc`,
          { headers },
        )
        expect(messageCursorWithOrder.status).toBe(400)
        expect(yield* responseJson(messageCursorWithOrder)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Cursor cannot be combined with order",
        })

        const invalidMessageCursor = yield* request(`/api/session/${session.id}/message?cursor=invalid`, { headers })
        expect(invalidMessageCursor.status).toBe(400)
        expect(yield* responseJson(invalidMessageCursor)).toMatchObject({
          _tag: "InvalidCursorError",
          message: "Invalid cursor",
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns v2 public not found errors for missing sessions",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const missing = SessionID.descending()
        const expected = {
          _tag: "SessionNotFoundError",
          sessionID: missing,
          message: `Session not found: ${missing}`,
        }

        const messages = yield* request(`/api/session/${missing}/message`, { headers })
        expect(messages.status).toBe(404)
        expect(yield* responseJson(messages)).toEqual(expected)

        const context = yield* request(`/api/session/${missing}/context`, { headers })
        expect(context.status).toBe(404)
        expect(yield* responseJson(context)).toEqual(expected)

        const compact = yield* request(`/api/session/${missing}/compact`, { method: "POST", headers })
        expect(compact.status).toBe(404)
        expect(yield* responseJson(compact)).toEqual(expected)

        const wait = yield* request(`/api/session/${missing}/wait`, { method: "POST", headers })
        expect(wait.status).toBe(404)
        expect(yield* responseJson(wait)).toEqual(expected)

        const prompt = yield* request(`/api/session/${missing}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: { text: "hello" } }),
        })
        expect(prompt.status).toBe(404)
        expect(yield* responseJson(prompt)).toEqual(expected)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns v2 public unavailable errors for unfinished session mutations",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const session = yield* createSession({ title: "v2 unavailable" })

        const prompt = yield* request(`/api/session/${session.id}/prompt`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ prompt: { text: "hello" } }),
        })
        expect(prompt.status).toBe(503)
        expect(yield* responseJson(prompt)).toEqual({
          _tag: "ServiceUnavailableError",
          message: "V2 session prompt is not available yet",
          service: "v2.session.prompt",
        })

        const compact = yield* request(`/api/session/${session.id}/compact`, { method: "POST", headers })
        expect(compact.status).toBe(503)
        expect(yield* responseJson(compact)).toEqual({
          _tag: "ServiceUnavailableError",
          message: "V2 session compact is not available yet",
          service: "v2.session.compact",
        })

        const wait = yield* request(`/api/session/${session.id}/wait`, { method: "POST", headers })
        expect(wait.status).toBe(503)
        expect(yield* responseJson(wait)).toEqual({
          _tag: "ServiceUnavailableError",
          message: "V2 session wait is not available yet",
          service: "v2.session.wait",
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "returns safe v2 unknown errors for corrupt projected messages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "v2 corrupt message" })
        yield* insertCorruptV2Message(session.id)

        const messages = yield* request(`/api/session/${session.id}/message`, {
          headers: { "x-redcode-directory": test.directory },
        })
        const messagesBody = yield* responseJson(messages)
        expect(messages.status).toBe(500)
        expect(messagesBody).toMatchObject({
          _tag: "UnknownError",
          message: "Unexpected server error. Check server logs for details.",
        })
        expect((messagesBody as { ref?: unknown }).ref).toMatch(/^err_[0-9a-f-]{8}$/)
        expect(JSON.stringify(messagesBody)).not.toContain("assistant")

        const context = yield* request(`/api/session/${session.id}/context`, {
          headers: { "x-redcode-directory": test.directory },
        })
        const contextBody = yield* responseJson(context)
        expect(context.status).toBe(500)
        expect(contextBody).toMatchObject({
          _tag: "UnknownError",
          message: "Unexpected server error. Check server logs for details.",
        })
        expect((contextBody as { ref?: unknown }).ref).toMatch(/^err_[0-9a-f-]{8}$/)
        expect(JSON.stringify(contextBody)).not.toContain("assistant")
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves sessions with migrated summary diffs missing file details",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "legacy diff" })
        yield* setLegacySummaryDiff(session.id)

        const response = yield* request(pathFor(SessionPaths.get, { sessionID: session.id }), {
          headers: { "x-redcode-directory": test.directory },
        })

        expect(response.status).toBe(200)
        expect((yield* json<Session.Info>(response)).summary?.diffs).toEqual([{ additions: 1, deletions: 0 }])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves lifecycle mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory, "content-type": "application/json" }

        const createdEmpty = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
        })
        expect(createdEmpty.id).toBeTruthy()

        const created = yield* requestJson<Session.Info>(SessionPaths.create, {
          method: "POST",
          headers,
          body: JSON.stringify({ title: "created" }),
        })
        expect(created.title).toBe("created")

        const updated = yield* requestJson<Session.Info>(pathFor(SessionPaths.update, { sessionID: created.id }), {
          method: "PATCH",
          headers,
          body: JSON.stringify({ title: "updated", time: { archived: 1 } }),
        })
        expect(updated).toMatchObject({ id: created.id, title: "updated", time: { archived: 1 } })

        const forked = yield* requestJson<Session.Info>(pathFor(SessionPaths.fork, { sessionID: created.id }), {
          method: "POST",
          headers,
        })
        expect(forked.id).not.toBe(created.id)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.abort, { sessionID: created.id }), {
            method: "POST",
            headers,
          }),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(pathFor(SessionPaths.remove, { sessionID: created.id }), {
            method: "DELETE",
            headers,
          }),
        ).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "persists selected workspace id when creating a session",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        Flag.REDCODE_EXPERIMENTAL_WORKSPACES = true
        const project = yield* Project.use.fromDirectory(test.directory)
        const workspace = yield* createLocalWorkspace({
          projectID: project.project.id,
          type: "session-create-workspace",
          directory: path.join(test.directory, ".workspace-local"),
        })

        const created = yield* requestJson<Session.Info>(`${SessionPaths.create}?workspace=${workspace.id}`, {
          method: "POST",
          headers: { "x-redcode-directory": test.directory, "content-type": "application/json" },
          body: JSON.stringify({ title: "workspace session" }),
        })
        const messages = yield* request(
          `${pathFor(SessionPaths.messages, { sessionID: created.id })}?workspace=${workspace.id}`,
          {
            headers: { "x-redcode-directory": test.directory },
          },
        )

        expect(created).toMatchObject({ id: created.id, workspaceID: workspace.id })
        expect(messages.status).toBe(200)
        expect(yield* getWorkspaceID(created.id)).toEqual({ workspaceID: workspace.id })
      }),
    { git: true, config: { formatter: false, lsp: false, share: "disabled" } },
  )

  it.instance(
    "paginates project roots without skipping equal timestamps and filters before limiting",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const a = yield* createSession({ title: "A" })
        const b = yield* createSession({ title: "B" })
        const c = yield* createSession({ title: "C" })
        const archive = yield* createSession({ title: "Archive" })
        const child = yield* createSession({ title: "Child", parentID: a.id })
        yield* Effect.sync(() => Database.use((db) => {
          for (const row of [a, b, c, archive, child]) {
            db.update(SessionTable)
              .set({ time_updated: 1700000000000, time_archived: row === archive ? 1700000000000 : null })
              .where(eq(SessionTable.id, row.id)).run()
          }
        }))
        const query = new URLSearchParams({ scope: "project", roots: "true", mode: "code", archivedOnly: "false", limit: "2" })
        const first = yield* request(`${SessionPaths.list}?${query}`, { headers })
        expect(first.status).toBe(200)
        const leading = yield* json<Session.Info[]>(first)
        expect(leading).toHaveLength(2)
        const cursor = first.headers.get("x-next-cursor")
        expect(cursor).toBeTruthy()
        expect(first.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("x-next-cursor")
        query.set("cursor", cursor!)
        const second = yield* request(`${SessionPaths.list}?${query}`, { headers })
        const trailing = yield* json<Session.Info[]>(second)
        expect(trailing).toHaveLength(1)
        expect(second.headers.get("x-next-cursor")).toBeNull()
        expect([...leading, ...trailing].map((row) => row.id)).toEqual([a.id, b.id, c.id].sort().reverse())
        query.delete("cursor")
        query.set("archivedOnly", "true")
        const archived = yield* request(`${SessionPaths.list}?${query}`, { headers })
        expect((yield* json<Session.Info[]>(archived)).map((row) => row.id)).toEqual([archive.id])
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "validates archived timestamp values",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "archived" })
        const body = JSON.stringify({ time: { archived: -1 } })

        const response = yield* request(pathFor(SessionPaths.update, { sessionID: session.id }), {
          method: "PATCH",
          headers,
          body,
        })
        expect(response.status).toBe(200)
        expect((yield* json<Session.Info>(response)).time.archived).toBe(-1)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "uses project-scoped path and directory precedence",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const currentDir = path.join(test.directory, "packages", "redcode", "src")
        yield* Effect.promise(() => mkdir(currentDir, { recursive: true }))

        const store = yield* InstanceStore.Service
        const { pathSession, pathlessSession } = yield* store.provide(
          { directory: currentDir },
          Effect.gen(function* () {
            return {
              pathSession: yield* createSession(),
              pathlessSession: yield* createSession(),
            }
          }).pipe(Effect.provideService(TestInstance, { directory: currentDir }), Effect.provide(Session.defaultLayer)),
        )
        yield* clearSessionPath(pathlessSession.id)

        const query = new URLSearchParams({
          scope: "project",
          path: "packages/redcode/src",
          directory: currentDir,
        })
        const headers = { "x-redcode-directory": test.directory }
        const sessions = (yield* json<Session.Info[]>(
          yield* request(`${SessionPaths.list}?${query}`, { headers }),
        )).map((item) => item.id)

        expect(sessions).toContain(pathSession.id)
        expect(sessions).not.toContain(pathlessSession.id)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance("projects stored tool images in history and returns bounded previews and original bytes", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const headers = { "x-redcode-directory": test.directory }
      const session = yield* createSession()
      const other = yield* createSession()
      const message = yield* createTextMessage(session.id, "image")
      const photon = yield* Effect.promise(loadPhoton)
      const source = new photon.PhotonImage(new Uint8Array(640 * 480 * 4).fill(255), 640, 480)
      const original = source.get_bytes()
      source.free()
      const location = { sessionID: session.id, messageID: message.info.id }
      const url = `data:image/png;base64,${Buffer.from(original).toString("base64")}`
      const file = { ...location, id: PartID.ascending(), type: "file" as const, mime: "image/png", url }
      const svc = yield* Session.Service
      const tool = yield* svc.updatePart({
        ...location,
        id: PartID.ascending(),
        type: "tool",
        tool: "read",
        callID: "image",
        state: {
          status: "completed",
          title: "Image read",
          input: {},
          output: "Read",
          metadata: {},
          time: { start: 1, end: 2 },
          attachments: [file, { ...file, id: PartID.ascending(), metadata: { trust: "untrusted" } }],
        },
      })

      const messages = pathFor(SessionPaths.messages, location)
      const item = pathFor(SessionPaths.message, location)
      const [history] = yield* requestJson<MessageV2.WithParts[]>(
        `${messages}?limit=20&view=display&attachments=reference`,
        { headers },
      )
      const single = yield* requestJson<MessageV2.WithParts>(`${item}?view=display&attachments=reference`, { headers })
      const full = yield* requestJson<MessageV2.WithParts>(item, { headers })
      const getTool = (message: MessageV2.WithParts) => message.parts.find((part) => part.id === tool.id)
      for (const record of [history!, single]) {
        expect(getTool(record)).toMatchObject({
          state: { attachments: [{ url: "redcode-attachment:0" }, { url: "redcode-attachment:1" }] },
        })
        expect(JSON.stringify(record)).not.toContain(url)
      }
      expect(getTool(full)).toEqual(tool)

      const attachment = (index: string, sessionID = session.id) =>
        pathFor(SessionPaths.toolAttachment, { ...location, sessionID, partID: tool.id, index })
      const exact = yield* request(attachment("0"), { headers })
      expect(exact.status).toBe(200)
      expect(exact.headers.get("content-type")).toBe("image/png")
        expect(new Uint8Array(yield* Effect.promise(() => exact.arrayBuffer()))).toEqual(new Uint8Array(original))

      const preview = yield* request(`${attachment("0")}?variant=thumbnail`, { headers })
      expect(preview.status).toBe(200)
      expect(preview.headers.get("content-type")).toBe("image/webp")
      const previewBytes = new Uint8Array(yield* Effect.promise(() => preview.arrayBuffer()))
      expect(previewBytes.byteLength).toBeLessThanOrEqual(96 * 1024)
      expect(imageDimensions(previewBytes, "image/webp")).toMatchObject({ width: 320, height: 240 })
      expect((yield* request(`${attachment("1")}?variant=thumbnail`, { headers })).status).toBe(404)
      expect((yield* request(attachment("2"), { headers })).status).toBe(404)
      expect((yield* request(attachment("0", other.id), { headers })).status).toBe(404)
    }),
  )

  it.instance("uses the latest visible compaction boundary for the initial history page", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const headers = { "x-redcode-directory": test.directory }
      const session = yield* createSession()
      const svc = yield* Session.Service
      const before = yield* createTextMessage(session.id, "before")
      expect(yield* svc.latestCompactionCursor(session.id)).toBeUndefined()
      const boundary = yield* createTextMessage(session.id, "boundary")
      const kept = yield* createTextMessage(session.id, "keep")
      const detached = yield* createTextMessage(session.id, "abandoned boundary")
      const incomplete = yield* createTextMessage(session.id, "uncommitted boundary")
      for (const [message, tail] of [
        [boundary, before.info.id],
        [detached, before.info.id],
        [incomplete, undefined],
      ] as const) {
        yield* svc.updatePart({
          id: PartID.ascending(),
          sessionID: session.id,
          messageID: message.info.id,
          type: "compaction",
          auto: true,
          tail_start_id: tail,
        })
      }
      Database.use((db) =>
        db
          .update(MessageTable)
          .set({ data: sql`json_set(${MessageTable.data}, '$.detached', 1)` })
          .where(eq(MessageTable.id, detached.info.id))
          .run(),
      )
      const root = pathFor(SessionPaths.messages, { sessionID: session.id })
      const initial = yield* requestJson<MessageV2.WithParts[]>(`${root}?limit=20`, { headers })
      expect(initial.map((entry) => entry.info.id)).toEqual([kept.info.id, incomplete.info.id])
      const older = yield* requestJson<MessageV2.WithParts[]>(`${root}?limit=20&before=${kept.info.id}`, { headers })
      expect(older.map((entry) => entry.info.id)).toEqual([before.info.id, boundary.info.id])
    }),
  )

  it.instance(
    "serves paginated message link headers",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory }
        const session = yield* createSession({ title: "messages" })
        const first = yield* createTextMessage(session.id, "first")
        const second = yield* createTextMessage(session.id, "second")
        const route = `${pathFor(SessionPaths.messages, { sessionID: session.id })}?limit=1`

        const response = yield* request(route, { headers })

        const forward = yield* requestJson<MessageV2.WithParts[]>(`${route}&after=${first.info.id}`, { headers })
        expect(forward.map((row) => row.info.id)).toEqual([second.info.id])
        const other = yield* createSession()
        const foreign = yield* createTextMessage(other.id, "other session")
        expect((yield* request(`${route}&before=${foreign.info.id}`, { headers })).status).toBe(400)
        expect(response.headers.get("x-next-cursor")).toBeTruthy()
        expect(response.headers.get("link")).toContain("limit=1")
        expect(response.headers.get("access-control-expose-headers")?.toLowerCase()).toContain("x-next-cursor")
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves message mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "messages" })
        const first = yield* createTextMessage(session.id, "first")
        const second = yield* createTextMessage(session.id, "second")

        const updated = yield* requestJson<MessageV2.Part>(
          pathFor(SessionPaths.updatePart, {
            sessionID: session.id,
            messageID: first.info.id,
            partID: first.part.id,
          }),
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...first.part, text: "updated" }),
          },
        )
        expect(updated).toMatchObject({ id: first.part.id, type: "text", text: "updated" })

        expect(
          yield* requestJson<boolean>(
            pathFor(SessionPaths.deletePart, {
              sessionID: session.id,
              messageID: first.info.id,
              partID: first.part.id,
            }),
            { method: "DELETE", headers },
          ),
        ).toBe(true)

        expect(
          yield* requestJson<boolean>(
            pathFor(SessionPaths.deleteMessage, { sessionID: session.id, messageID: second.info.id }),
            { method: "DELETE", headers },
          ),
        ).toBe(true)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "rejects part updates whose path and body ids disagree",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "part mismatch" })
        const message = yield* createTextMessage(session.id, "first")
        const response = yield* request(
          pathFor(SessionPaths.updatePart, {
            sessionID: session.id,
            messageID: message.info.id,
            partID: message.part.id,
          }),
          {
            method: "PATCH",
            headers,
            body: JSON.stringify({ ...message.part, id: PartID.ascending() }),
          },
        )

        expect(response.status).toBe(400)
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "rewind without a provable file state fails before the session boundary changes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* createSession({ title: "missing checkpoint" })
        const message = yield* createTextMessage(session.id, "change file")
        const sessions = yield* Session.Service
        yield* sessions.updatePart({
          id: PartID.ascending(), messageID: message.info.id, sessionID: session.id,
          type: "patch", hash: "0".repeat(40), files: [path.join(test.directory, "missing.txt")],
        })
        const response = yield* request(pathFor(SessionPaths.revert, { sessionID: session.id }), {
          method: "POST",
          headers: { "x-redcode-directory": test.directory, "content-type": "application/json" },
          body: JSON.stringify({ messageID: message.info.id }),
        })
        expect(response.status).toBe(400)
        expect(yield* responseJson(response)).toMatchObject({ _tag: "InvalidRequestError", kind: "snapshot" })
        expect((yield* sessions.get(session.id)).revert).toBeUndefined()
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )

  it.instance(
    "serves remaining non-LLM session mutation routes",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const headers = { "x-redcode-directory": test.directory, "content-type": "application/json" }
        const session = yield* createSession({ title: "remaining" })

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.revert, { sessionID: session.id }), {
            method: "POST",
            headers,
            body: JSON.stringify({ messageID: MessageID.ascending() }),
          }),
        ).toMatchObject({ id: session.id })

        expect(
          yield* requestJson<Session.Info>(pathFor(SessionPaths.unrevert, { sessionID: session.id }), {
            method: "POST",
            headers,
          }),
        ).toMatchObject({ id: session.id })

        const permissionID = String(PermissionID.ascending())
        const permission = yield* request(
          pathFor(SessionPaths.permissions, {
            sessionID: session.id,
            permissionID,
          }),
          {
            method: "POST",
            headers,
            body: JSON.stringify({ response: "once" }),
          },
        )
        expect(permission.status).toBe(404)
        expect(yield* responseJson(permission)).toEqual({
          _tag: "PermissionNotFoundError",
          requestID: permissionID,
          message: `Permission request not found: ${permissionID}`,
        })
      }),
    { git: true, config: { formatter: false, lsp: false } },
  )
})
