import { expect, spyOn, test } from "bun:test"
import { join } from "node:path"
import { Flag } from "@redcode-ai/core/flag/flag"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Effect, Layer } from "effect"
import { sql } from "drizzle-orm"
import { NativeCompaction } from "@/config/native-compaction"
import { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { Database } from "@/storage/db"
import * as History from "@/storage/history"
import { verify, backup } from "@/storage/history-backup"
import { Volumes } from "@/storage/volumes"
import { stats } from "@/storage/capacity"
import { resolve, run } from "@/tool/session-query"
import { attachmentUsage } from "../../script/attachment-usage"
import { provideTmpdirInstance, tmpdir, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, CrossSpawnSpawner.defaultLayer))
const model = { providerID: ProviderID.make("test"), modelID: ModelID.make("test") }
const day = 86400_000

test("rolling volumes reopen by number, reject foreign paths and never publish unflushed data", async () => {
  await using dir = await tmpdir()
  const path = join(dir.path, "volume.db")
  const files = new Volumes(path, 12_288)
  const first = files.write("history", Buffer.from("早期记录".repeat(4096)))
  const next = files.write("history", Buffer.from("下一个分卷"))
  files.flush()
  const aborted = files.write("media", Buffer.from("pending"))
  files.close()
  const reader = new Volumes(path)
  try {
    expect(reader.stats().historyVolumes).toBe(2)
    expect(reader.read("history", first).toString()).toBe("早期记录".repeat(4096))
    expect(reader.read("history", next).toString()).toBe("下一个分卷")
    expect(() => reader.read("media", aborted)).toThrow()
    expect(() => reader.read("history", "../../" + first)).toThrow()
    expect(() => reader.read("media", first)).toThrow()
  } finally {
    reader.close()
  }
})

it.live("archive keeps authorization, search, branch data, originals, resumption and portable recovery", () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const path = join(dir, "history.db")
    const previous = Flag.REDCODE_DB
    Database.close()
    Flag.REDCODE_DB = path
    yield* Effect.addFinalizer(() => Effect.sync(() => {
      Database.close()
      Flag.REDCODE_DB = previous
    }))
    yield* provideTmpdirInstance(() => Effect.gen(function* () {
      const session = yield* Session.Service
      const root = yield* session.create({})
      const child = yield* session.create({ parentID: root.id })
      const now = Date.now()
      const future = now + 31 * day
      const info = yield* session.updateMessage({
        id: MessageID.ascending(), sessionID: root.id, role: "user", model, time: { created: now }, agent: "build",
        summary: { diffs: [{ file: "a.txt", patch: "+abc\n".repeat(2048), additions: 2048, deletions: 0 }] },
      })
      const owner = { sessionID: root.id, messageID: info.id }
      const text: MessageV2.TextPart = {
        ...owner, id: PartID.ascending(), type: "text", text: "原文😄".repeat(900) + "今天的合照",
      }
      const output = "history output".repeat(1024) + "今天的合照"
      const tool: MessageV2.ToolPart = {
        ...owner, id: PartID.ascending(), type: "tool", callID: "tool-history", tool: "edit",
        state: {
          status: "completed", input: { filePath: "a.txt" }, output, title: "edit",
          metadata: { diff: "original edit" }, time: { start: now, end: now },
        },
      }
      const file: MessageV2.FilePart = {
        ...owner, id: PartID.ascending(), type: "file", mime: "image/png",
        url: "data:image/png;base64," + Buffer.alloc(4096, 42).toString("base64"),
      }
      for (const part of [text, tool, file]) yield* session.updatePart(part)
      const db = Database.Client()
      db.run(sql`INSERT INTO group_history_image SELECT 'room', 'pic', 'image/png', digest FROM attachment_blob`)
      db.run(sql`WITH RECURSIVE lines(i) AS (VALUES (1) UNION ALL SELECT i+1 FROM lines WHERE i<66)
        INSERT INTO group_history_line(room_id,id,time_created,sender,text)
        SELECT 'room', 'line-'||i, ${now}, -1, '合照'||i FROM lines`)
      const page = () => MessageV2.page({ sessionID: root.id, limit: 10 })
      const search = (directory: string) => run(Database.Client(), resolve(
        { operation: "search", query: "今天的合照", session_id: root.id, directory },
        directory, SessionID.make("ses_other"), NativeCompaction.resolve({}),
      ), new AbortController().signal)
      const before = yield* page()
      const found = yield* search("*")
      expect(found).toMatchObject({ results: [{ partID: tool.id }, { partID: text.id }] })
      expect([...History.sweep(future)]).toHaveLength(0)
      db.run("INSERT INTO history_config (id,enabled) VALUES(1,1)")
      db.run(sql`UPDATE session SET time_updated=${future} WHERE id=${child.id}`)
      const files = Database.volumes()
      const commit = files.flush.bind(files)
      const interrupted = spyOn(files, "flush").mockImplementationOnce(() => {
        commit()
        throw new Error("interrupt before manifest commit")
      })
      expect(() => [...History.sweep(future)]).toThrow("interrupt before manifest commit")
      interrupted.mockRestore()
      expect(stats().mediaPayloadBytes).toBe(0)
      expect(yield* page()).toEqual(before)
      expect([...History.sweep(future)].at(-1)).toMatchObject({ message: 1, part: 0, attachment_blob: 1, group_history_line: 2 })
      db.run(sql`UPDATE session SET time_updated=${now} WHERE id=${child.id}`)
      for (const delivery of ["queued", "pending_steer"]) {
        db.run(sql`UPDATE message SET data=json_set(data,'$.delivery',${delivery}) WHERE id=${info.id}`)
        expect([...History.sweep(future)].at(-1)?.part).toBe(0)
      }
      db.run(sql`UPDATE message SET data=json_remove(data,'$.delivery') WHERE id=${info.id}`)
      expect([...History.sweep(future)].at(-1)?.part).toBe(2)
      expect(stats()).toMatchObject({ mediaPayloadBytes: 4096, storedBytes: 4096, references: 2, historyEnabled: true })
      expect(attachmentUsage(db.$client)).toMatchObject({ images: 1, bytes: 4096, malformed: 0 })
      expect(verify(path)).toMatchObject({ history: 5, media: 1, attachments: 1 })
      Database.close()
      expect(yield* page()).toEqual(before)
      expect(MessageV2.getPart({ ...owner, partID: tool.id })).toEqual(tool)
      expect(yield* search("*")).toEqual(found)
      expect(yield* search("/a-different-project")).toMatchObject({ results: [] })
      const prompt = MessageV2.readPromptSource(root.id, info.id)!
      expect(prompt.info.summary).not.toHaveProperty("diffs")
      expect(prompt.parts[1]).toMatchObject({ state: { output, metadata: {} } })
      expect((yield* MessageV2.allIncludingDetached({ sessionID: root.id }))[0].parts).toEqual(before.items[0].parts)
      const copy = join(dir, "portable.db")
      expect(backup(path, copy)).toMatchObject({ history: 5, media: 1 })
      expect(verify(copy)).toMatchObject({ history: 0, media: 0, attachments: 1 })
      const fork = yield* session.fork({ sessionID: root.id })
      expect((yield* MessageV2.page({ sessionID: fork.id, limit: 10 })).items[0].parts[2]).toMatchObject({ url: file.url })
      yield* session.updatePart({ ...text, text: "续聊" })
      const follow = yield* session.appendMessage({
        id: MessageID.ascending(), sessionID: root.id, role: "user", model, time: { created: now + 1 }, agent: "build",
      })
      const after = yield* page()
      expect(after.items[0].info).toMatchObject({ selectedChildID: follow.id, summary: info.summary })
      expect(after.items[0].parts[0]).toMatchObject({ text: "续聊" })
      yield* session.remove(root.id)
      yield* session.remove(fork.id)
      expect(stats().references).toBe(1)
      Database.Client().run("DELETE FROM group_history_image WHERE room_id = 'room'")
      expect(stats().uniqueFiles).toBe(0)
    }))
  }),
)
