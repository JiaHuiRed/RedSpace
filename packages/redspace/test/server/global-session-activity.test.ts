import { expect } from "bun:test"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Effect, Fiber, Layer } from "effect"
import { Permission } from "@/permission"
import { Question } from "@/question"
import { Server } from "@/server/server"
import { SessionID } from "@/session/schema"
import { SessionStatus } from "@/session/status"
import { provideTmpdirInstance, TestInstance } from "../fixture/fixture"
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
        expect(yield* snapshot).toEqual({
          statuses: expect.arrayContaining([first, { directory: other, sessionID: two, type: "retry" }]),
          permissions: [pending],
          questions: [{ directory: other, sessionID: two, id: request.id }],
        })
      }),
    ))
    expect(yield* snapshot).toEqual({ statuses: [first], permissions: [pending], questions: [] })
    yield* status.set(one, { type: "idle" })
    expect(yield* snapshot).toEqual({ statuses: [], permissions: [pending], questions: [] })
    yield* permission.reply({ requestID: approval.id, reply: "once" })
    yield* Fiber.join(asking)
    expect(yield* snapshot).toEqual({ statuses: [], permissions: [], questions: [] })
  }),
)
