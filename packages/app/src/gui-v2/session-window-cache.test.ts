import { expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSessionWindowCache, type SessionWindowScope, type SessionWindowSnapshot } from "./session-window-cache"

const scope: SessionWindowScope = {
  client: {} as OpencodeClient,
  server: "local",
  directory: "/project",
  sessionID: "session-a",
  revision: 1,
  generation: 1,
}
const windowOf = (text: string): SessionWindowSnapshot => ({
  rows: [
    {
      info: { id: "message-a", sessionID: scope.sessionID, role: "user", time: { created: 1 } },
      parts: [{ id: "part-a", sessionID: scope.sessionID, messageID: "message-a", type: "text", text }],
    },
  ] as SessionWindowSnapshot["rows"],
  more: true,
  newer: true,
})

test("cached windows are copied on release and transferred only to the same authenticated client and scope", () => {
  const cache = createSessionWindowCache()
  const value = windowOf("saved")
  cache.put(scope, value)
  ;(value.rows[0]!.parts[0] as { text: string }).text = "mutated"
  for (const other of [
    { ...scope, client: {} as OpencodeClient },
    { ...scope, server: "another-server" },
    { ...scope, directory: "/another-project" },
    { ...scope, sessionID: "another-session" },
  ])
    expect(cache.take(other)).toBeUndefined()
  expect(cache.take(scope)).toEqual(windowOf("saved"))
  expect(cache.take(scope)).toBeUndefined()
})

test("two authenticated clients can independently resume the same session identity", () => {
  const cache = createSessionWindowCache()
  const other = { ...scope, client: {} as OpencodeClient }
  cache.put(scope, windowOf("first account"))
  cache.put(other, windowOf("second account"))
  expect(cache.take(scope)).toEqual(windowOf("first account"))
  expect(cache.take(other)).toEqual(windowOf("second account"))
})

test("identity revisions and network generations invalidate a saved display window", () => {
  const cache = createSessionWindowCache()
  for (const fresh of [
    { ...scope, revision: 2 },
    { ...scope, generation: 2 },
  ]) {
    cache.put(scope, windowOf("old"))
    expect(cache.take(fresh)).toBeUndefined()
    expect(cache.take(scope)).toBeUndefined()
  }
})

test("the retained window budget evicts oldest entries and rejects oversized replacement bodies", () => {
  const cache = createSessionWindowCache({ entries: 8, bytes: 7000, entryBytes: 3500 })
  const large = windowOf("x".repeat(1000))
  cache.put(scope, large)
  cache.put({ ...scope, sessionID: "session-b" }, large)
  cache.put({ ...scope, sessionID: "session-c" }, large)
  expect(cache.take(scope)).toBeUndefined()
  expect(cache.take({ ...scope, sessionID: "session-b" })).toEqual(large)
  expect(cache.take({ ...scope, sessionID: "session-c" })).toEqual(large)

  cache.put(scope, windowOf("small"))
  cache.put(scope, windowOf("x".repeat(10000)))
  expect(cache.take(scope)).toBeUndefined()
})

test("the recent-session count is bounded even when all previews are small", () => {
  const cache = createSessionWindowCache({ entries: 2, bytes: 1024 * 1024, entryBytes: 1024 * 1024 })
  const value = windowOf("small")
  for (const sessionID of ["a", "b", "c"]) cache.put({ ...scope, sessionID }, value)
  expect(cache.take({ ...scope, sessionID: "a" })).toBeUndefined()
  expect(cache.take({ ...scope, sessionID: "b" })).toEqual(value)
  expect(cache.take({ ...scope, sessionID: "c" })).toEqual(value)
})
