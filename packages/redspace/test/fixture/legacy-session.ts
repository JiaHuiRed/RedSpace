import { Effect } from "effect"
import { Session } from "@/session/session"
import { SessionTable } from "@/session/session.sql"
import { saveSoulVersion } from "@/session/soul"
import { Soul } from "@/soul"
import { Database, eq } from "@/storage/db"
import { Storage } from "@/storage/storage"

// Reproduce the persisted binding of an existing, pre-V2 Code session.
export const legacySession = Effect.fnUntraced(function* (id: string) {
  const sessions = yield* Session.Service
  const info = yield* (yield* Soul.Service).get(id)
  if (!info) throw new Error(`Missing test persona ${id}`)
  const session = yield* sessions.create()
  const hash = saveSoulVersion(info)
  yield* Storage.Service.use((storage) => storage.remove(["session_partner", session.id])).pipe(Effect.provide(Storage.defaultLayer))
  Database.use((db) => db.update(SessionTable).set({ soul: id, soul_body_hash: hash }).where(eq(SessionTable.id, session.id)).run())
  return yield* sessions.get(session.id)
})
