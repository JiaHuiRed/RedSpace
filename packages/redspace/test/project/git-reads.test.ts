import { expect, test } from "bun:test"
import { Deferred, Effect, Fiber } from "effect"
import type { Git } from "@/git"
import { sharedReads } from "@/project/git-reads"

test("matching Git probes overlap only in flight and cancelling a single reader does not cancel another", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const release = yield* Deferred.make<void>()
    const started = yield* Deferred.make<void>()
    let calls = 0
    const source = {
      hasHead: (directory: string) => Effect.gen(function* () {
        calls++
        yield* Deferred.succeed(started, undefined)
        yield* Deferred.await(release)
        return directory === "A"
      }),
    } as unknown as Git.Interface
    const { git, invalidate } = sharedReads(source, yield* Effect.scope)
    const first = yield* git.hasHead("A").pipe(Effect.forkChild)
    yield* Deferred.await(started)
    const second = yield* git.hasHead("A").pipe(Effect.forkChild({ startImmediately: true }))
    yield* Fiber.interrupt(first)
    expect(calls).toBe(1)
    const other = yield* git.hasHead("B").pipe(Effect.forkChild({ startImmediately: true }))
    invalidate()
    const changed = yield* git.hasHead("A").pipe(Effect.forkChild({ startImmediately: true }))
    yield* Deferred.succeed(release, undefined)
    expect(yield* Fiber.join(second)).toBe(true)
    expect(yield* Fiber.join(other)).toBe(false)
    expect(yield* Fiber.join(changed)).toBe(true)
    expect(calls).toBe(3)
    expect(yield* git.hasHead("A")).toBe(true)
    expect(calls).toBe(4)
  }))),
)

test("cancelling the last Git reader stops its process and releases its slot", () =>
  Effect.runPromise(Effect.scoped(Effect.gen(function* () {
    const started = yield* Deferred.make<void>()
    const stopped = yield* Deferred.make<void>()
    let count = 0
    const source = {
      hasHead: () => ++count > 1 ? Effect.succeed(true) :
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(stopped, undefined)),
        ),
    } as unknown as Git.Interface
    const { git, invalidate } = sharedReads(source, yield* Effect.scope)
    const one = yield* git.hasHead("A").pipe(Effect.forkChild)
    yield* Deferred.await(started)
    invalidate()
    yield* Fiber.interrupt(one)
    expect(yield* Deferred.isDone(stopped)).toBe(true)
    expect(yield* git.hasHead("A")).toBe(true)
  }))),
)
