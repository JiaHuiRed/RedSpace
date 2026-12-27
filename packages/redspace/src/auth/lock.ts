import path from "node:path"
import { Effect } from "effect"
import { Flock } from "@redcode-ai/core/util/flock"

// Shared by CLI, desktop and workers. Only hold the lease over the local
// read/check/replace, never a browser login or a request to the issuer.
export function credentialLock(file: string) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.scoped(Effect.gen(function* () {
    yield* Flock.effect(path.basename(file), {
      dir: path.join(path.dirname(file), ".locks"),
      timeoutMs: 10_000,
      baseDelayMs: 12,
      maxDelayMs: 150,
    })
    return yield* effect
  }))
}
