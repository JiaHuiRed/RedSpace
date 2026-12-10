import { describe, expect, test } from "bun:test"
import { Database as BunDatabase } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { HistoryParts } from "@/session/history-parts"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_history")
const messageID = MessageID.make("msg_history")
const parts = [{ id: PartID.make("prt_history"), sessionID, messageID, type: "text" as const, text: "cached history" }]

describe("HistoryParts database clients", () => {
  test("Bun SQLite invalidates cached history after another connection commits", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "redspace-history-bun-"))
    const file = path.join(dir, "history.db")
    const client = new BunDatabase(file, { create: true })
    const writer = new BunDatabase(file)
    const db = drizzle({ client })
    const reader = new HistoryParts(sessionID)
    try {
      client.exec("CREATE TABLE history_test (value TEXT)")
      reader.begin(db)
      reader.remember(messageID, parts)
      expect(reader.finish()).toBe(true)
      reader.begin(db)
      expect(reader.read(messageID)).toEqual(parts)
      expect(reader.finish()).toBe(true)
      writer.exec("INSERT INTO history_test VALUES ('external')")
      reader.begin(db)
      expect(reader.read(messageID)).toBeUndefined()
      reader.remember(messageID, parts)
      writer.exec("INSERT INTO history_test VALUES ('during read')")
      expect(reader.finish()).toBe(false)
      reader.begin(db)
      expect(reader.read(messageID)).toBeUndefined()
      expect(reader.finish()).toBe(true)
    } finally {
      reader.dispose()
      writer.close()
      client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("Node SQLite and Drizzle invalidate cached history across connections", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "redspace-history-node-"))
    try {
      const fixture = path.join(dir, "history-node.mjs")
      const build = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "history-parts-node.fixture.ts")],
        target: "node",
        outdir: dir,
        naming: "history-node.mjs",
      })
      expect(build.success).toBe(true)
      const result = spawnSync("node", [fixture, path.join(dir, "history.db")], { encoding: "utf8", timeout: 30_000 })
      expect(result.error).toBeUndefined()
      expect(result.status).toBe(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)
})
