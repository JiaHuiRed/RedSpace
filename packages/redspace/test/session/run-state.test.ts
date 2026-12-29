import { expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Latch, Tracer } from "effect"
import { SessionRunState } from "@/session/run-state"
import { SessionID } from "@/session/schema"
import { fileLockCount, withFileLock } from "@/tool/file-lock"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(SessionRunState.defaultLayer)

function checkWait(name: string, guard: (body: Effect.Effect<void>) => Effect.Effect<void>) {
  const waits: Tracer.Span[] = []
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options)
      if (span.name === name) waits.push(span)
      return span
    },
  })
  const gate = Latch.makeUnsafe()
  return Effect.gen(function* () {
    const fork = (body: Effect.Effect<void>) => Effect.forkChild(guard(body), { startImmediately: true })
    const statuses = () => waits.map((span) => span.status._tag)
    const entered: string[] = []
    const owner = yield* fork(gate.await)
    expect(waits).toHaveLength(0)
    const cancelled = yield* fork(Effect.sync(() => void entered.push("cancelled")))
    const waiter = yield* fork(
      Effect.sync(() => {
        expect(statuses()).toEqual(["Ended", "Ended"])
        entered.push("waiter")
      }),
    )
    expect(statuses()).toEqual(["Started", "Started"])
    yield* Fiber.interrupt(cancelled)
    expect(statuses()).toEqual(["Ended", "Started"])
    expect(entered).toEqual([])
    yield* gate.open
    yield* Fiber.join(owner)
    yield* Fiber.join(waiter)
    expect(entered).toEqual(["waiter"])
    yield* guard(Effect.void)
    expect(waits).toHaveLength(2)
  }).pipe(Effect.ensuring(gate.open), Effect.provideService(Tracer.Tracer, tracer))
}

it.instance("compaction admission traces only queued waits, including interrupted ones", () =>
  Effect.gen(function* () {
    const state = yield* SessionRunState.Service
    const id = SessionID.make("ses_admission")
    yield* state.isBusy(id)
    // Stop at preparation so each attempt exercises admission without starting a runner.
    yield* checkWait("SessionRunState.compactionAdmission.wait", (body) =>
      state.scheduleCompaction(id, Effect.andThen(body, Effect.fail("stop")), Effect.never).pipe(Effect.ignore),
    )
  }),
)

it.instance("file locks trace only queued waits and release interrupted users", () =>
  Effect.gen(function* () {
    const file = path.join((yield* TestInstance).directory, "private.txt")
    yield* checkWait("FileLock.wait", (body) => withFileLock(file, body))
    expect(fileLockCount()).toBe(0)
  }),
)
