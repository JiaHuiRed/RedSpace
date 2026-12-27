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
  test("repeated images share a reader budget but retain independent metadata and release the last owner", () => {
    const client = new BunDatabase(":memory:")
    const db = drizzle({ client })
    const reader = new HistoryParts(sessionID)
    const other = new HistoryParts(SessionID.make("ses_other"))
    const make = (id: MessageID, fill: string, owner = sessionID) => [{
      type: "file" as const, id: PartID.ascending(), sessionID: owner, messageID: id, mime: "image/png",
      url: "data:image/png;base64," + fill.repeat(768 * 1024), filename: id + ".png",
    }]
    try {
      reader.begin(db)
      const ids = Array.from({ length: 12 }, () => MessageID.ascending())
      for (const id of ids) reader.remember(id, make(id, "A"))
      expect(reader.usage()).toMatchObject({ messages: 12, images: 1, imageReferences: 12 })
      expect(reader.usage().bytes).toBeLessThan(2 * 1024 * 1024)
      const head = reader.read(ids[0])![0]
      if (head.type !== "file") throw new Error("missing image")
      head.filename = "changed"
      expect(reader.read(ids[1])![0]).toMatchObject({ filename: ids[1] + ".png" })
      const changed = MessageID.ascending()
      reader.remember(changed, make(changed, "B"))
      expect(reader.usage().images).toBe(2)
      const rejected = MessageID.ascending()
      reader.remember(rejected, [...make(rejected, "C"), { ...parts[0], text: "z".repeat(6 * 1024 * 1024) }])
      expect(reader.read(rejected)).toBeUndefined()
      expect(reader.usage()).toMatchObject({ images: 2, imageReferences: 13 })
      other.begin(db)
      other.remember(ids[0], make(ids[0], "A", other.sessionID))
      expect(other.usage()).toMatchObject({ images: 1, imageReferences: 1 })
      for (const id of ids) reader.invalidate(id)
      expect(reader.usage()).toMatchObject({ images: 1, imageReferences: 1 })
      reader.invalidate(changed)
      expect(reader.usage().bytes).toBe(0)
      expect(other.read(ids[0])).toHaveLength(1)
      other.selectProjection("prompt")
      expect(other.usage().bytes).toBe(0)
    } finally {
      reader.dispose()
      other.dispose()
      client.close()
    }
  })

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
