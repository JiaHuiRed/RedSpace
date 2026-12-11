import { expect } from "bun:test"
import { Effect, Fiber, Latch, Layer } from "effect"
import { createKeyedLock } from "@/util/keyed-lock"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

it.live("keyed locks count waiters, isolate keys and release cancelled or failed users", () =>
  Effect.gen(function* () {
    const { withLock, size } = createKeyedLock<string>()
    const gate = yield* Latch.make()
    const events: string[] = []
    const record = (name: string) => Effect.sync(() => events.push(name))
    const fork = (name: string, effect: Effect.Effect<unknown>) =>
      Effect.forkChild(withLock(name)(effect), { startImmediately: true })

    const owner = yield* fork("a", gate.await)
    const cancelled = yield* fork("a", record("cancelled"))
    const waiter = yield* fork("a", record("waiter"))
    yield* Fiber.interrupt(cancelled)
    yield* withLock("b")(record("other"))
    const late = yield* fork("a", record("late"))
    expect(events).toEqual(["other"])
    expect(size()).toBe(1)

    yield* gate.open
    yield* Fiber.join(owner)
    yield* Fiber.join(waiter)
    yield* Fiber.join(late)
    expect(events).toEqual(["other", "waiter", "late"])
    expect(size()).toBe(0)

    yield* withLock("a")(Effect.fail("failed")).pipe(Effect.flip)
    const interrupted = yield* fork("a", Effect.never)
    yield* Fiber.interrupt(interrupted)
    expect(size()).toBe(0)
  }),
)
