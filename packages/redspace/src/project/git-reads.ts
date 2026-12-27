import { Deferred, Effect, Fiber, type Scope } from "effect"
import type { Git } from "@/git"

// Only share identical probes while they are running. The initiating reader
// does not own the process. Cancellation of the last reader does.
export function sharedReads(source: Git.Interface, scope: Scope.Scope) {
  const invalidators: Array<() => void> = []
  const invalidate = () => invalidators.forEach((reset) => reset())
  function share<Args extends unknown[], Result>(probe: (...args: Args) => Effect.Effect<Result>) {
    type Slot = { result: Deferred.Deferred<Result>; readers: number; worker?: Fiber.Fiber<void> }
    const pending = new Map<string, Slot>()
    invalidators.push(() => pending.clear())
    return (...args: Args) => Effect.uninterruptibleMask((restore) =>
      Effect.gen(function* () {
        const key = JSON.stringify(args)
        const existing = pending.get(key)
        const slot: Slot = existing ?? { readers: 0, result: Deferred.makeUnsafe<Result>() }
        const forget = () => {
          if (pending.get(key) === slot) pending.delete(key)
        }
        slot.readers++
        if (!existing) {
          pending.set(key, slot)
          slot.worker = yield* Effect.suspend(() => probe(...args)).pipe(
            Effect.interruptible,
            Effect.onExit((exit) => {
              forget()
              return Deferred.done(slot.result, exit)
            }),
            Effect.ignoreCause,
            Effect.asVoid,
            Effect.forkIn(scope),
          )
        }
        return yield* restore(Deferred.await(slot.result)).pipe(
          Effect.ensuring(Effect.suspend(() => {
            if (--slot.readers > 0) return Effect.void
            forget()
            return slot.worker ? Fiber.interrupt(slot.worker) : Effect.void
          })),
        )
      }),
    )
  }
  const git: Git.Interface = {
    ...source,
    hasHead: share(source.hasHead),
    diff: share(source.diff),
    status: share(source.status),
    stats: share(source.stats),
    patchAll: share(source.patchAll),
  }
  return { git, invalidate }
}
