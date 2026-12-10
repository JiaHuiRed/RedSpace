import { describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { HistoryParts } from "@/session/history-parts"
import type { Database } from "@/storage/db"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_history")
const messageID = MessageID.make("msg_history")
const parts = [
  {
    id: PartID.make("prt_history"),
    sessionID,
    messageID,
    type: "text" as const,
    text: "cached history",
  },
]

describe("HistoryParts database clients", () => {
  test("Bun SQLite can begin, cache and finish a history read", () => {
    const db = drizzle({ client: new BunDatabase(":memory:") })
    const reader = new HistoryParts(sessionID)
    try {
      expect(() => reader.begin(db)).not.toThrow()
      reader.remember(messageID, parts)
      expect(reader.finish()).toBe(true)

      expect(() => reader.begin(db)).not.toThrow()
      expect(reader.read(messageID)).toEqual(parts)
    } finally {
      reader.dispose()
      db.$client.close()
    }
  })

  test("Node SQLite's prepare-only client can begin and finish", () => {
    // node:sqlite exposes prepare(), while Bun SQLite additionally exposes query().
    const db = {
      $client: {
        prepare: () => ({ get: () => ({ data_version: 1 }) }),
      },
    } as unknown as Database.TxOrDb
    const reader = new HistoryParts(sessionID)
    try {
      expect(() => reader.begin(db)).not.toThrow()
      reader.remember(messageID, parts)
      expect(reader.finish()).toBe(true)
    } finally {
      reader.dispose()
    }
  })
})
