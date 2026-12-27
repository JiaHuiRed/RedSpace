import { expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer } from "effect"
import { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "@/session/message-v2"
import { SessionRunState } from "@/session/run-state"
import { MessageID } from "@/session/schema"
import { Session } from "@/session/session"
import { SessionStatus } from "@/session/status"
import { awaitWithTimeout, testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, SessionRunState.defaultLayer, SessionStatus.defaultLayer))

it.instance("a cancelled runner cannot acknowledge, stop or wake the new owner of the same queued item", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const state = yield* SessionRunState.Service
    const status = yield* SessionStatus.Service
    const { id } = yield* sessions.create({ mode: "code" })
    yield* Effect.addFinalizer(() => sessions.remove(id).pipe(Effect.ignore))
    const info = yield* sessions.appendMessage({
      id: MessageID.ascending(), sessionID: id, role: "user", agent: "build", delivery: "queued",
      time: { created: 1 }, model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    })
    const value = { info, parts: [] } as MessageV2.WithParts
    const started = yield* Deferred.make<void>()
    const closing = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    const resumed = yield* Deferred.make<void>()
    const finish = yield* Deferred.make<void>()
    let cancelled = false
    let staleAck = false
    let staleClaim = false
    const first = yield* state.ensureRunning(id, Effect.succeed(value), Effect.gen(function* () {
      const claimed = yield* sessions.claimQueuedMessage(id)
      yield* Deferred.succeed(started, undefined)
      return yield* Effect.never.pipe(Effect.ensuring(Effect.gen(function* () {
        yield* Deferred.succeed(closing, undefined)
        yield* Deferred.await(release)
        yield* sessions.releaseQueuedMessage(claimed!)
        staleAck = yield* sessions.acknowledgeQueuedMessage(claimed!).pipe(Effect.isSuccess)
        yield* status.set(id, { type: "retry", next: 1, attempt: 1, message: "old" })
        yield* state.markStopped(id)
        yield* status.set(id, { type: "idle" })
        yield* state.cancel(id)
        staleClaim = !!(yield* sessions.claimQueuedMessage(id))
      })))
    })).pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const stopping = yield* state.cancel(id).pipe(Effect.forkChild)
    yield* Deferred.await(closing)
    const second = yield* state.ensureRunning(id, Effect.succeed(value), Effect.gen(function* () {
      yield* status.set(id, { type: "busy" })
      const next = yield* sessions.claimQueuedMessage(id)
      yield* Deferred.succeed(resumed, undefined)
      yield* Deferred.await(finish)
      expect(next?.id).toBe(info.id)
      yield* sessions.acknowledgeQueuedMessage(next!).pipe(Effect.orDie)
      return value
    }), Effect.sync(() => { cancelled = true })).pipe(Effect.forkChild)
    yield* awaitWithTimeout(Deferred.await(resumed), "new run did not start", "5 seconds")
      .pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
    yield* Fiber.join(stopping)
    yield* Fiber.join(first)
    expect(staleAck).toBe(false)
    expect(staleClaim).toBe(false)
    expect(yield* state.isBusy(id)).toBe(true)
    expect((yield* status.get(id)).type).toBe("busy")
    yield* Deferred.succeed(finish, undefined)
    yield* Fiber.join(second)
    expect(cancelled).toBe(false)
    expect((yield* status.get(id)).type).toBe("idle")
    expect((yield* MessageV2.get({ sessionID: id, messageID: info.id })).info).toMatchObject({ delivery: "delivered" })
  }),
)
