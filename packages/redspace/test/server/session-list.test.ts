import { afterEach, describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import * as Log from "@redcode-ai/core/util/log"
import { disposeAllInstances, provideInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { mkdir } from "fs/promises"
import path from "path"
import { Database } from "@/storage/db"
import { SessionTable } from "@/session/session.sql"
import { eq } from "drizzle-orm"
import { testEffect } from "../lib/effect"
import { Bus } from "@/bus"
import { Storage } from "@/storage/storage"
import { SyncEvent } from "@/sync"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { BackgroundJob } from "@/background/job"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"

void Log.init({ print: false })
const it = testEffect(
  Layer.mergeAll(
    SessionNs.layer.pipe(
      Layer.provide(Bus.layer),
      Layer.provide(Storage.defaultLayer),
      Layer.provide(SyncEvent.defaultLayer),
      Layer.provide(RuntimeFlags.layer({ experimentalWorkspaces: false })),
      Layer.provide(BackgroundJob.defaultLayer),
    ),
    CrossSpawnSpawner.defaultLayer,
  ),
)

const withSession = (input?: Parameters<SessionNs.Interface["create"]>[0]) =>
  Effect.acquireRelease(SessionNs.use.create(input), (created) =>
    SessionNs.Service.use((session) => session.remove(created.id).pipe(Effect.ignore)),
  )

// 261205 Red 最近列表判据的种子：一个真实持久化的 user message，或一条只有 assistant
// 的会话。故意不写标题/计数字段，证明过滤只看 message 行。
const userMessage = (sessionID: SessionID, text = "first question") =>
  Effect.gen(function* () {
    const message = yield* SessionNs.use.updateMessage({
      id: MessageID.ascending(),
      sessionID,
      role: "user",
      agent: "build",
      model: { providerID: "test", modelID: "test" } as MessageV2.User["model"],
      time: { created: Date.now() },
    })
    yield* SessionNs.use.updatePart({
      id: PartID.ascending(),
      messageID: message.id,
      sessionID,
      type: "text",
      text,
    })
  })

const assistantMessage = (sessionID: SessionID, directory: string) =>
  SessionNs.use.updateMessage({
    id: MessageID.ascending(),
    sessionID,
    role: "assistant",
    parentID: MessageID.ascending(),
    agent: "build",
    mode: "build",
    modelID: "test",
    providerID: "test",
    path: { cwd: directory, root: directory },
    time: { created: Date.now() },
    finish: "end_turn",
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } as MessageV2.Assistant)

const pinUpdated = (ids: SessionID[], updated: number[]) =>
  Effect.sync(() =>
    Database.use((db) => {
      for (const [index, id] of ids.entries())
        db.update(SessionTable)
          .set({ time_updated: updated[index]! })
          .where(eq(SessionTable.id, id))
          .run()
    }),
  )

afterEach(async () => {
  await disposeAllInstances()
})

describe("session.list", () => {
  const windowsTest = process.platform !== "win32" ? it.instance.skip : it.instance
  windowsTest(
    "matches Windows directory separators when listing sessions",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const session = yield* withSession({ title: "separator-check" })
        const forward = test.directory.replaceAll("\\", "/")
        expect(forward).not.toBe(test.directory)
        const ids = (yield* SessionNs.use.list({ directory: forward })).map((item) => item.id)
        expect(ids).toContain(session.id)
        yield* Effect.sync(() =>
          Database.use((db) => db.update(SessionTable).set({ directory: forward }).where(eq(SessionTable.id, session.id)).run()),
        )
        const native = (yield* SessionNs.use.list({ directory: test.directory })).map((item) => item.id)
        expect(native).toContain(session.id)
      }),
    { git: true },
  )

  it.instance(
    "does not filter by directory when directory is omitted",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "redcode"), { recursive: true }))
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const root = yield* withSession({ title: "root" })
        const parent = yield* withSession({ title: "parent" }).pipe(
          provideInstance(path.join(test.directory, "packages")),
        )
        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "redcode")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const ids = (yield* SessionNs.use.list()).map((session) => session.id)
        expect(ids).toContain(root.id)
        expect(ids).toContain(parent.id)
        expect(ids).toContain(current.id)
        expect(ids).toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "filters by directory when directory is provided",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "redcode"), { recursive: true }))
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const root = yield* withSession({ title: "root" })
        const parent = yield* withSession({ title: "parent" }).pipe(
          provideInstance(path.join(test.directory, "packages")),
        )
        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "redcode")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const ids = (yield* SessionNs.Service.use((session) =>
          session.list({ directory: path.join(test.directory, "packages", "redcode") }),
        )).map((session) => session.id)
        expect(ids).not.toContain(root.id)
        expect(ids).not.toContain(parent.id)
        expect(ids).toContain(current.id)
        expect(ids).not.toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "filters by path and ignores directory when path is provided",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() =>
          mkdir(path.join(test.directory, "packages", "redcode", "src", "deep"), { recursive: true }),
        )
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const parent = yield* withSession({ title: "parent" }).pipe(
          provideInstance(path.join(test.directory, "packages", "redcode")),
        )
        const current = yield* withSession({ title: "current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "redcode", "src")),
        )
        const deeper = yield* withSession({ title: "deeper" }).pipe(
          provideInstance(path.join(test.directory, "packages", "redcode", "src", "deep")),
        )
        const sibling = yield* withSession({ title: "sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        const pathIDs = (yield* SessionNs.Service.use((session) =>
          session.list({
            directory: path.join(test.directory, "packages", "app"),
            path: "packages/redcode/src",
          }),
        )).map((session) => session.id)
        expect(pathIDs).not.toContain(parent.id)
        expect(pathIDs).toContain(current.id)
        expect(pathIDs).toContain(deeper.id)
        expect(pathIDs).not.toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "falls back to directory when filtering legacy sessions without path",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "redcode", "src"), { recursive: true }))
        yield* Effect.promise(() => mkdir(path.join(test.directory, "packages", "app"), { recursive: true }))

        const current = yield* withSession({ title: "legacy-current" }).pipe(
          provideInstance(path.join(test.directory, "packages", "redcode", "src")),
        )
        const sibling = yield* withSession({ title: "legacy-sibling" }).pipe(
          provideInstance(path.join(test.directory, "packages", "app")),
        )

        yield* Effect.sync(() =>
          Database.use((db) =>
            db.update(SessionTable).set({ path: null }).where(eq(SessionTable.id, current.id)).run(),
          ),
        )
        yield* Effect.sync(() =>
          Database.use((db) =>
            db.update(SessionTable).set({ path: null }).where(eq(SessionTable.id, sibling.id)).run(),
          ),
        )

        const pathIDs = (yield* SessionNs.Service.use((session) =>
          session.list({
            directory: path.join(test.directory, "packages", "redcode", "src"),
            path: "packages/redcode/src",
          }),
        )).map((session) => session.id)
        expect(pathIDs).toContain(current.id)
        expect(pathIDs).not.toContain(sibling.id)
      }),
    { git: true },
  )

  it.instance(
    "filters root sessions",
    () =>
      Effect.gen(function* () {
        const root = yield* withSession({ title: "root-session" })
        const child = yield* withSession({ title: "child-session", parentID: root.id })

        const sessions = yield* SessionNs.use.list({ roots: true })
        const ids = sessions.map((session) => session.id)

        expect(ids).toContain(root.id)
        expect(ids).not.toContain(child.id)
      }),
    { git: true },
  )

  it.instance(
    "filters by start time",
    () =>
      Effect.gen(function* () {
        yield* withSession({ title: "new-session" })
        const sessions = yield* SessionNs.Service.use((session) => session.list({ start: Date.now() + 86400000 }))
        expect(sessions.length).toBe(0)
      }),
    { git: true },
  )

  it.instance(
    "filters by search term",
    () =>
      Effect.gen(function* () {
        yield* withSession({ title: "unique-search-term-abc" })
        yield* withSession({ title: "other-session-xyz" })

        const sessions = yield* SessionNs.use.list({ search: "unique-search" })
        const titles = sessions.map((session) => session.title)

        expect(titles).toContain("unique-search-term-abc")
        expect(titles).not.toContain("other-session-xyz")
      }),
    { git: true },
  )

  // 261205 Red 最近列表按持久化 user message 判真：首句标题、旧默认 ISO 标题都不算证据，
  // 只有 assistant 的会话与空会话也不算。false 是 true 的补集，供局部复用一个空草稿。
  it.instance(
    "filters by persisted user messages",
    () =>
      Effect.gen(function* () {
        const test = yield* TestInstance
        const first = yield* withSession({ title: "How do I build this project?" })
        yield* userMessage(first.id, "How do I build this project?")
        const legacy = yield* withSession({ title: "New session - 2026-12-05T00:00:00.000Z" })
        yield* userMessage(legacy.id, "hi")
        const assistantOnly = yield* withSession({ title: "assistant only" })
        yield* assistantMessage(assistantOnly.id, test.directory)
        const empty = yield* withSession({ title: "empty" })

        const second = yield* tmpdirScoped({ git: true })
        const foreign = yield* withSession({ title: "other owner" }).pipe(provideInstance(second))
        yield* userMessage(foreign.id).pipe(provideInstance(second))

        const withMessages = (yield* SessionNs.use.list({
          scope: "project",
          roots: true,
          withUserMessages: true,
        })).map((session) => session.id)
        expect(withMessages).toContain(first.id)
        expect(withMessages).toContain(legacy.id)
        expect(withMessages).not.toContain(assistantOnly.id)
        expect(withMessages).not.toContain(empty.id)
        expect(withMessages).not.toContain(foreign.id)

        const withoutMessages = (yield* SessionNs.use.list({
          scope: "project",
          roots: true,
          withUserMessages: false,
        })).map((session) => session.id)
        expect(withoutMessages).toContain(assistantOnly.id)
        expect(withoutMessages).toContain(empty.id)
        expect(withoutMessages).not.toContain(first.id)
        expect(withoutMessages).not.toContain(legacy.id)
        expect(withoutMessages).not.toContain(foreign.id)

        // 缺省保持老客户端行为：不过滤。
        const all = (yield* SessionNs.use.list({ scope: "project", roots: true })).map((session) => session.id)
        expect(all).toContain(first.id)
        expect(all).toContain(legacy.id)
        expect(all).toContain(assistantOnly.id)
        expect(all).toContain(empty.id)
      }),
    { git: true },
  )

  it.instance(
    "applies the user-message filter before the limit truncation",
    () =>
      Effect.gen(function* () {
        const target = yield* withSession({ title: "older real conversation" })
        yield* userMessage(target.id)
        const drafts = [
          yield* withSession({ title: "draft-1" }),
          yield* withSession({ title: "draft-2" }),
          yield* withSession({ title: "draft-3" }),
        ]
        // 把真实会话钉到最旧，空草稿依次更新：未过滤的 limit=1 只会看到最新草稿。
        yield* pinUpdated([target.id, ...drafts.map((draft) => draft.id)], [1_000, 2_000, 3_000, 4_000])

        const filtered = yield* SessionNs.use.list({
          scope: "project",
          roots: true,
          withUserMessages: true,
          limit: 1,
        })
        expect(filtered.map((session) => session.id)).toEqual([target.id])

        const unfiltered = yield* SessionNs.use.list({ scope: "project", roots: true, limit: 1 })
        expect(unfiltered.map((session) => session.id)).toEqual([drafts[2]!.id])

        const onlyDrafts = yield* SessionNs.use.list({
          scope: "project",
          roots: true,
          withUserMessages: false,
          limit: 1,
        })
        expect(onlyDrafts.map((session) => session.id)).toEqual([drafts[2]!.id])
      }),
    { git: true },
  )

  it.instance(
    "respects limit parameter",
    () =>
      Effect.gen(function* () {
        yield* withSession({ title: "session-1" })
        yield* withSession({ title: "session-2" })
        yield* withSession({ title: "session-3" })

        const sessions = yield* SessionNs.use.list({ limit: 2 })
        expect(sessions.length).toBe(2)
      }),
    { git: true },
  )
})
