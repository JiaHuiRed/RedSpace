import { Effect, type Scope } from "effect"
import { Session } from "@/session/session"
import type { SessionID } from "@/session/schema"
import { testEffect } from "../lib/effect"

const it = testEffect(Session.defaultLayer)

type SessionFixture = { session: Session.Interface; sessionID: SessionID }

export const withSession = <A, E, R>(
  fn: (input: SessionFixture) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* Session.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    fn,
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

export function sessionTest<A>(
  title: string,
  run: (input: SessionFixture) => Generator<Effect.Effect<unknown, unknown, Session.Service | Scope.Scope>, A, never>,
) {
  it.instance(title, () => withSession((input) => Effect.gen(() => run(input))))
}
