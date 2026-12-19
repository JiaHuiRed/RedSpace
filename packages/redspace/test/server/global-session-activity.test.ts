import { expect, spyOn } from "bun:test"
import path from "node:path"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Effect, Fiber, Layer, Schema } from "effect"
import { Permission } from "@/permission"
import { Question } from "@/question"
import { Server } from "@/server/server"
import { GlobalRuntimeStats } from "@/server/routes/instance/httpapi/groups/global"
import * as Recorder from "@/session/flight-request-writer"
import { SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { provideTmpdirInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffectShared } from "../lib/effect"

// The server and the producers must observe the same live instance caches.
const it = testEffectShared(
  Layer.mergeAll(SessionStatus.defaultLayer, Permission.defaultLayer, Question.defaultLayer, CrossSpawnSpawner.defaultLayer),
)

const snapshot = Effect.promise(async () => {
  const response = await Server.Default().app.request("/global/session-activity")
  expect(response.status).toBe(200)
  return response.json()
})

const runtimeStats = (directory?: string) =>
  Effect.promise(async () => {
    const query = directory ? `?directory=${encodeURIComponent(directory)}` : ""
    const response = await Server.Default().app.request(`/global/runtime-stats${query}`)
    expect(response.status).toBe(200)
    return Schema.decodeUnknownSync(GlobalRuntimeStats, { onExcessProperty: "error" })(await response.json())
  })

it.live("runtime stats read live caches without opening the requested project or returning configuration details", () =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped({ git: true })
    const before = yield* runtimeStats()
    const recording = Recorder.stats()
    const spy = yield* Effect.acquireRelease(
      Effect.sync(() => spyOn(Recorder, "stats")),
      (spy) => Effect.sync(() => spy.mockRestore()),
    )
    spy.mockReturnValue({ ...recording, cleanup: { ...recording.cleanup, configError: "private configuration" } })
    const after = yield* runtimeStats(directory)

    expect(after.sampledAt).toBeGreaterThanOrEqual(before.sampledAt)
    expect(after.server.uptimeSeconds).toBeGreaterThanOrEqual(before.server.uptimeSeconds)
    expect(after.server.rssBytes).toBeGreaterThan(0)
    expect(after.server.heapUsedBytes).toBeGreaterThan(0)
    expect(after.instances).toEqual(before.instances)
    expect(after.mcp).toEqual(before.mcp)
    expect(after.lsp).toEqual(before.lsp)
    expect(after.pty).toEqual(before.pty)
    expect(after.background).toEqual(before.background)
    expect(after.recorder).toEqual({
      pending: recording.pending,
      capacity: Recorder.MAX_PENDING,
      dropped: recording.dropped,
      batches: recording.batches,
      lastWriteMs: recording.lastWriteMs,
      cleanupFailures: recording.cleanup.failures,
      cleanupDeleted: recording.cleanup.deleted,
      cleanupActive: recording.cleanup.active,
      ready: recording.cleanup.ready,
      configFailed: true,
    })
    expect(yield* Effect.promise(() => Bun.file(path.join(directory, ".redcode", "MEMORY.md")).exists())).toBe(false)
  }),
)

it.instance("global activity reports only live IDs in their owning directories and drops disposed instances", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const status = yield* SessionStatus.Service
    const permission = yield* Permission.Service
    const question = yield* Question.Service
    const one = SessionID.make("ses_activity_one")
    const two = SessionID.make("ses_activity_two")
    yield* status.set(one, { type: "busy", phase: "preparing" })
    const asking = yield* permission.ask({
      sessionID: one,
      permission: "read",
      patterns: ["private.txt"],
      metadata: { detail: "not part of the activity snapshot" },
      always: [],
      ruleset: [{ permission: "read", pattern: "*", action: "ask" }],
    }).pipe(Effect.forkScoped)
    const approval = yield* pollWithTimeout(permission.list().pipe(Effect.map((items) => items[0])), "permission pending")
    const first = { directory, sessionID: one, type: "busy" }
    const pending = { directory, sessionID: one, id: approval.id }

    yield* Effect.scoped(provideTmpdirInstance((other) =>
      Effect.gen(function* () {
        yield* status.set(two, { type: "retry", attempt: 1, message: "private error", next: 0 })
        yield* question.ask({
          sessionID: two,
          questions: [{ header: "Private", question: "Not for the overview", options: [] }],
        }).pipe(Effect.forkScoped)
        const request = yield* pollWithTimeout(question.list().pipe(Effect.map((items) => items[0])), "question pending")
        expect((yield* runtimeStats()).sessions).toEqual({ busy: 1, retry: 1, permissions: 1, questions: 1 })
        expect(yield* snapshot).toEqual({
          statuses: expect.arrayContaining([first, { directory: other, sessionID: two, type: "retry" }]),
          permissions: [pending],
          questions: [{ directory: other, sessionID: two, id: request.id }],
        })
      }),
    ))
    expect(yield* snapshot).toEqual({ statuses: [first], permissions: [pending], questions: [] })
    expect((yield* runtimeStats()).sessions).toEqual({ busy: 1, retry: 0, permissions: 1, questions: 0 })
    yield* status.set(one, { type: "idle" })
    expect(yield* snapshot).toEqual({ statuses: [], permissions: [pending], questions: [] })
    yield* permission.reply({ requestID: approval.id, reply: "once" })
    yield* Fiber.join(asking)
    expect(yield* snapshot).toEqual({ statuses: [], permissions: [], questions: [] })
    expect((yield* runtimeStats()).sessions).toEqual({ busy: 0, retry: 0, permissions: 0, questions: 0 })
  }),
)
