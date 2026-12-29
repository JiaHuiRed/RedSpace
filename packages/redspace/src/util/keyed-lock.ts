import { Effect, Semaphore } from "effect"

// A waiter must keep the same semaphore alive as its holder. Deleting the key
// when just the holder exits would let a newcomer bypass the queued waiter.
export function createKeyedLock<Key>(waitSpan?: string) {
  const entries = new Map<Key, { semaphore: Semaphore.Semaphore; users: number }>()

  const withLock = (key: Key) => <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => {
        let entry = entries.get(key)
        if (!entry) {
          entry = { semaphore: Semaphore.makeUnsafe(1), users: 0 }
          entries.set(key, entry)
        }
        entry.users++
        return entry
      }),
      (entry) =>
        waitSpan === undefined
          ? entry.semaphore.withPermits(1)(effect)
          : Semaphore.withPermitsTraced(entry.semaphore, 1, waitSpan)(effect),
      (entry) =>
        Effect.sync(() => {
          entry.users--
          if (entry.users === 0) entries.delete(key)
        }),
    )

  return { withLock, size: () => entries.size }
}
