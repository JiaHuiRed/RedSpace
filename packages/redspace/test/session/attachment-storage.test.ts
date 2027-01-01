import { expect, spyOn, test } from "bun:test"
import { Database as SQLite } from "bun:sqlite"
import { join } from "node:path"
import { Flag } from "@redcode-ai/core/flag/flag"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import * as Attachment from "@/storage/attachment"
import * as Capacity from "@/storage/capacity"
import { Database } from "@/storage/db"
import { inDirectory, provideTmpdirInstance, tmpdirScoped } from "../fixture/fixture"
import { attachmentUsage } from "../../script/attachment-usage"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, CrossSpawnSpawner.defaultLayer))
const url = (n: number, bytes = 4096) => "data:image/png;base64," + Buffer.alloc(bytes, n).toString("base64")

function fixture() {
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const source = yield* session.create({})
    const message = yield* session.updateMessage({
      id: MessageID.ascending(), sessionID: source.id, role: "user", agent: "build",
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test-model") },
      time: { created: Date.now() },
    })
    const owner = { sessionID: source.id, messageID: message.id }
    const file = (n: number): MessageV2.FilePart => ({
      ...owner,
      id: PartID.ascending(), type: "file", mime: "image/png", filename: "same.png",
      url: url(n),
    })
    return { session, owner, file }
  })
}

function body(id: PartID) {
  return Database.Client().$client.query<{ data: string }, [string]>("SELECT data FROM part WHERE id = ?").get(id)!.data
}

// Simulate an older writer without rewinding the whole test database.
function legacy({ id, messageID, sessionID, ...data }: MessageV2.Part) {
  Database.Client().$client.run("UPDATE part SET data = ? WHERE id = ?", [JSON.stringify(data), id])
}

function finish(action: "scan" | "apply", token?: string, mode?: "duplicates" | "compact") {
  let result = Capacity.attachments({ action, token, mode })
  while (result.phase === "scanning" || result.phase === "applying")
    result = Capacity.attachments({ action: "continue", token: result.token })
  return result
}

it.live("shares only bytes, restores file and tool URLs, and releases only the last reference", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const before = Capacity.stats()
  const first = file(1)
  const second = { ...file(1), filename: "other.png", metadata: { trust: "untrusted" } }
  const third = file(2)
  const tool: MessageV2.ToolPart = {
    ...owner,
    id: PartID.ascending(), type: "tool", tool: "read", callID: "1",
    state: {
      status: "completed", title: "read", metadata: {}, input: {},
      output: "", time: { start: 1, end: 2 }, attachments: [file(1), file(1), file(2)],
    },
  }
  for (const part of [first, second, third, tool]) yield* session.updatePart(part)
  expect(Capacity.stats()).toMatchObject({
    uniqueFiles: before.uniqueFiles + 2, references: before.references + 6,
    storedBytes: before.storedBytes + 8192, sourceBytes: before.sourceBytes + 6 * 4096,
  })
  expect(body(first.id)).toContain(Attachment.marker)
  expect(body(tool.id)).not.toContain("base64")
  const projected = MessageV2.parts(owner.messageID, "reference")
  expect(projected.slice(0, 3)).toEqual([first, second, third])
  expect(projected[3]).toMatchObject({
    state: { attachments: [0, 1, 2].map((index) => ({ url: `redcode-attachment:${index}` })) },
  })
  expect(MessageV2.parts(owner.messageID)).toEqual([first, second, third, tool])
  expect(MessageV2.getPart({ ...owner, partID: second.id })).toEqual(second)
  expect(MessageV2.readPromptSource(owner.sessionID, owner.messageID)?.parts).toEqual([first, second, third, tool])
  const fork = yield* session.fork({ sessionID: owner.sessionID })
  expect(Capacity.stats().uniqueFiles).toBe(before.uniqueFiles + 2)
  yield* session.updatePart({ ...tool, state: { ...tool.state, attachments: [file(2)] } })
  expect(Capacity.stats().references).toBe(before.references + 10)
  yield* session.remove(owner.sessionID)
  expect(Capacity.stats().references).toBe(before.references + 6)
  const copy = yield* session.messages({ sessionID: fork.id })
  expect(copy[0]?.parts[1]).toMatchObject({ filename: second.filename, url: second.url, metadata: second.metadata })
  yield* session.remove(fork.id)
  expect(Capacity.stats()).toMatchObject({ uniqueFiles: before.uniqueFiles, references: before.references })
}))

it.live("reference reads check tool ownership without decoding the original", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const db = Database.Client().$client
  const id = PartID.ascending()
  const image = file(21)
  yield* session.updatePart({
    ...owner, id, type: "tool", tool: "read", callID: "image",
    state: { status: "completed", title: "", metadata: {}, input: {}, output: "", time: { start: 1, end: 2 }, attachments: [image] },
  })
  const { digest, data } = Attachment.decode(image)!
  db.run("UPDATE attachment_blob SET data = ? WHERE digest = ?", [Buffer.from("broken"), digest])
  try {
    const page = yield* MessageV2.page({ sessionID: owner.sessionID, limit: 1, attachments: "reference" })
    expect(page.items[0].parts[0]).toMatchObject({ state: { attachments: [{ url: "redcode-attachment:0" }] } })
    expect(() => MessageV2.readStored(owner)).toThrow("failed verification")
  } finally {
    db.run("UPDATE attachment_blob SET data = ? WHERE digest = ?", [data, digest])
  }
  db.run("DELETE FROM part_attachment WHERE part_id = ?", [id])
  expect(() => MessageV2.readStored({ ...owner, attachments: "reference" })).toThrow("Missing attachment payload")
  yield* session.remove(owner.sessionID)
}))

it.live("a scan is read-only, token-bound and rechecks edits before replacing duplicate inline URLs", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const before = Capacity.stats()
  const images = attachmentUsage(Database.Client().$client).images
  const parts = [file(9), file(9), file(9), file(10)]
  for (const part of parts) {
    yield* session.updatePart(part)
    legacy(part)
  }
  const raw = parts.map((p) => body(p.id))
  const preview = finish("scan")
  expect(preview).toMatchObject({
    phase: "ready", duplicates: 2, duplicateBytes: 8192, inlineFiles: 4,
    mode: "duplicates", targetFiles: 3, targetParts: 3, changedParts: 0,
    estimatedPayloadSavingsBytes: 3 * (Buffer.byteLength(url(9)) - 96) - 4096,
  })
  expect(JSON.stringify(preview)).not.toContain("same.png")
  expect(finish("apply", "wrong").phase).toBe("expired")
  expect(parts.map((p) => body(p.id))).toEqual(raw)
  Capacity.attachments({ action: "cancel", token: preview.token })
  expect(finish("apply", preview.token).phase).toBe("expired")
  const next = finish("scan")
  const changed = { ...parts[2]!, filename: "changed.png" }
  legacy(changed)
  expect(finish("apply", next.token)).toMatchObject({ phase: "done", changedParts: 2, skippedParts: 1 })
  expect(Capacity.stats().uniqueFiles).toBe(before.uniqueFiles + 1)
  expect(attachmentUsage(Database.Client().$client).images).toBe(images + 4)
  expect(body(parts[3]!.id)).toBe(raw[3]!)
  expect(MessageV2.parts(owner.messageID)).toEqual([parts[0]!, parts[1]!, changed, parts[3]!])
  const last = finish("scan")
  expect(last.duplicates).toBe(1)
  expect(finish("apply", last.token).changedParts).toBe(1)
  expect(finish("scan").duplicates).toBe(0)
  yield* session.remove(owner.sessionID)
  expect(Capacity.stats().uniqueFiles).toBe(before.uniqueFiles)
}))

it.live("only a confirmed compact scan moves a single 64 KiB file, with no duplicates", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const small = { ...file(1), url: url(1, 65_535) }
  const large = { ...file(2), url: url(2, 65_536), filename: "原图.png", metadata: { trust: "untrusted" } }
  const invalid = { ...file(3), url: url(3, 65_536) + "#not-canonical" }
  const parts = [small, large, invalid]
  for (const part of parts) {
    yield* session.updatePart(part)
    legacy(part)
  }
  const db = Database.Client().$client
  const updated = () => db.query("SELECT time_updated FROM part WHERE id = ?").get(large.id)
  const time = updated()
  const raw = parts.map((p) => body(p.id))
  const original = finish("scan")
  expect(original).toMatchObject({ mode: "duplicates", duplicates: 0, targetParts: 0, estimatedPayloadSavingsBytes: 0 })
  expect(finish("apply", original.token, "compact").phase).toBe("expired")
  const preview = finish("scan", undefined, "compact")
  expect(preview).toMatchObject({
    phase: "ready", mode: "compact", duplicates: 0, inlineFiles: 2, targetParts: 1, targetFiles: 1,
    estimatedPayloadSavingsBytes: Buffer.byteLength(large.url) - 96 - 65_536,
  })
  expect(JSON.stringify(preview)).not.toMatch(/原图|base64|digest|prt_/)
  expect(finish("apply", original.token).phase).toBe("expired")
  expect(finish("apply", preview.token, "duplicates").phase).toBe("expired")
  expect(Capacity.attachments({ action: "continue", token: preview.token }).phase).toBe("ready")
  expect(parts.map((p) => body(p.id))).toEqual(raw)
  expect(finish("apply", preview.token)).toMatchObject({ mode: "compact", phase: "done", changedParts: 1, skippedParts: 0 })
  expect(body(small.id)).toBe(raw[0])
  expect(body(large.id)).toContain(Attachment.marker)
  expect(body(invalid.id)).toBe(raw[2])
  expect(updated()).toEqual(time)
  expect(MessageV2.parts(owner.messageID)).toEqual(parts)
  expect(finish("scan", undefined, "compact")).toMatchObject({ targetFiles: 0, targetParts: 0, estimatedPayloadSavingsBytes: 0 })
  yield* session.remove(owner.sessionID)
}))

it.live("compact counts each URL, charges each new original once and leaves unrelated small files inline", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const other = yield* fixture()
  const before = Capacity.stats()
  const large = { ...file(11), url: url(11, 80_000) }
  const small = file(12)
  const unique = file(13)
  const tool: MessageV2.ToolPart = {
    ...owner, id: PartID.ascending(), type: "tool", tool: "read", callID: "many",
    state: {
      status: "completed", title: "", metadata: {}, input: {}, output: "unchanged", time: { start: 1, end: 2 },
      attachments: [large, small, unique, { ...small, filename: "another.png" }],
    },
  }
  const shared = { ...other.file(11), mime: "image/webp", url: large.url.replace("image/png", "image/webp") }
  for (const part of [tool, shared]) {
    yield* session.updatePart(part)
    legacy(part)
  }
  const preview = finish("scan", undefined, "compact")
  const savings = [large, shared, small, small].reduce((n, f) => n + Buffer.byteLength(f.url) - 96, 0) - 80_000 - 4096
  expect(preview).toMatchObject({
    targetFiles: 4, targetParts: 2, inlineFiles: 5, duplicates: 2, duplicateBytes: 84_096,
    estimatedPayloadSavingsBytes: savings,
  })
  expect(finish("apply", preview.token)).toMatchObject({ changedParts: 2, targetParts: 2 })
  expect(body(tool.id)).toContain(unique.url)
  expect(Capacity.stats()).toMatchObject({ references: before.references + 4, uniqueFiles: before.uniqueFiles + 2 })
  expect(MessageV2.parts(owner.messageID)).toEqual([tool])
  yield* session.remove(owner.sessionID)
  expect(MessageV2.parts(other.owner.messageID)).toEqual([shared])
  yield* session.remove(other.owner.sessionID)
  expect(Capacity.stats()).toMatchObject({ references: before.references, uniqueFiles: before.uniqueFiles })
}))

it.live("a mixed tool keeps existing copies of the same digest in its link count", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const before = Capacity.stats()
  const image = file(15)
  const tool = {
    ...owner, id: PartID.ascending(), type: "tool", tool: "read", callID: "mixed",
    state: {
      status: "completed", title: "", metadata: {}, input: {}, output: "", time: { start: 1, end: 2 },
      attachments: [image],
    },
  } satisfies MessageV2.ToolPart
  yield* session.updatePart(tool)
  const stored = { ...image, url: Attachment.marker + Attachment.decode(image)!.digest }
  legacy({ ...tool, state: { ...tool.state, attachments: [image, stored, image] } })
  const scan = finish("scan", undefined, "compact")
  expect(scan).toMatchObject({
    targetFiles: 2, targetParts: 1, duplicates: 2, estimatedPayloadSavingsBytes: 2 * (Buffer.byteLength(image.url) - 96),
  })
  expect(finish("apply", scan.token).changedParts).toBe(1)
  expect(Capacity.stats().references).toBe(before.references + 3)
  expect(MessageV2.parts(owner.messageID)).toMatchObject([{ state: { attachments: [image, image, image] } }])
  yield* session.updatePart(tool)
  expect(Capacity.stats().references).toBe(before.references + 1)
  // An inline copy must not grant ownership to a dangling marker, even when
  // another part in this message owns a valid BLOB with the same digest.
  yield* session.updatePart(image)
  legacy({ ...tool, state: { ...tool.state, attachments: [stored, image] } })
  const next = finish("scan", undefined, "compact")
  const db = Database.Client().$client
  db.run("DELETE FROM part_attachment WHERE part_id = ?", [tool.id])
  const raw = body(tool.id)
  expect(() => finish("apply", next.token)).toThrow("Missing attachment payload")
  expect(body(tool.id)).toBe(raw)
  expect(() => MessageV2.parts(owner.messageID)).toThrow("Missing attachment payload")
  expect(finish("apply", next.token).phase).toBe("expired")
  yield* session.remove(owner.sessionID)
}))

it.live("a preview cannot recreate a shared original released by another session", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const other = yield* fixture()
  const small = file(38)
  yield* session.updatePart(other.file(38))
  yield* session.updatePart(small)
  legacy(small)
  const raw = body(small.id)
  const preview = finish("scan", undefined, "compact")
  expect(preview).toMatchObject({ targetFiles: 1, duplicates: 1, estimatedPayloadSavingsBytes: Buffer.byteLength(small.url) - 96 })
  yield* session.remove(other.owner.sessionID)
  expect(finish("apply", preview.token)).toMatchObject({ changedParts: 0, skippedParts: 1 })
  expect(body(small.id)).toBe(raw)
  expect(finish("scan", undefined, "compact").targetFiles).toBe(0)
  yield* session.remove(owner.sessionID)
}))

it.live("compact skips entire historical parts exceeding the JSON size bound", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const part = { ...file(40), url: url(40, 65_536) }
  yield* session.updatePart(part)
  legacy(part)
  const db = Database.Client().$client
  db.run("UPDATE part SET data = data || printf('%*s', ?, '') WHERE id = ?", [48 * 1024 * 1024, part.id])
  const scan = finish("scan", undefined, "compact")
  expect(scan).toMatchObject({ skippedParts: 1, targetFiles: 0, targetParts: 0, estimatedPayloadSavingsBytes: 0 })
  expect(finish("apply", scan.token).changedParts).toBe(0)
  yield* session.remove(owner.sessionID)
}))

it.live("cancel preserves committed slices; a fresh scan skips subsequent edits and removals", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const parts = [41, 42, 43, 44].map((n) => ({ ...file(n), url: url(n, 65_536) }))
  for (const part of parts) {
    yield* session.updatePart(part)
    legacy(part)
  }
  const scan = finish("scan", undefined, "compact")
  {
    let t = 0
    using clock = spyOn(performance, "now").mockImplementation(() => t += 26)
    const first = Capacity.attachments({ action: "apply", token: scan.token })
    expect(first).toMatchObject({ phase: "applying", changedParts: 1, targetParts: 4 })
    expect(Capacity.attachments({ action: "scan" }).phase).toBe("busy")
    expect(Capacity.attachments({ action: "continue", mode: "duplicates", token: scan.token }).phase).toBe("expired")
    expect(Capacity.attachments({ action: "cancel", token: scan.token })).toMatchObject({ phase: "cancelled", changedParts: 1 })
  }
  expect(finish("apply", scan.token).phase).toBe("expired")
  const again = finish("scan", undefined, "compact")
  expect(again.targetParts).toBe(3)
  const edited = { ...parts[1]!, filename: "changed.png" }
  legacy(edited)
  Database.Client().$client.run("DELETE FROM part WHERE id = ?", [parts[2]!.id])
  expect(finish("apply", again.token)).toMatchObject({ phase: "done", changedParts: 1, skippedParts: 2 })
  expect(MessageV2.parts(owner.messageID)).toEqual([parts[0], edited, parts[3]])
  const last = finish("scan", undefined, "compact")
  expect(last.targetParts).toBe(1)
  expect(finish("apply", last.token).changedParts).toBe(1)
  expect(finish("scan", undefined, "compact").targetParts).toBe(0)
  yield* session.remove(owner.sessionID)
}))

test("external, noncanonical and tiny URLs stay inline and a wire URL cannot resolve a stored digest", () => {
  const file: MessageV2.FilePart = {
    id: PartID.ascending(), sessionID: SessionID.make("ses_test"), messageID: MessageID.ascending(),
    type: "file", mime: "image/png", url: url(42),
  }
  for (const input of ["file:///tmp/example", "https://example.org", "data:image/png;base64,AQ==", url(42) + "#bad"]) {
    expect(Attachment.prepare({ ...file, url: input }).pending.size).toBe(0)
  }
  const oversized = "data:image/png;base64," + "A".repeat(Math.ceil((Attachment.maximumBytes + 1) / 3) * 4)
  expect(Attachment.decode({ ...file, url: oversized })).toBeUndefined()
  expect(() => Attachment.prepare(Attachment.prepare(file).stored)).toThrow("cannot be submitted")
})

it.live("a failed binary verification rolls back a historical rewrite and leaves its original URL readable", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const first = file(6)
  const second = file(6)
  yield* session.updatePart(first)
  yield* session.updatePart(second)
  legacy(second)
  const original = body(second.id)
  const preview = finish("scan")
  const db = Database.Client().$client
  const { digest, data } = Attachment.decode(first)!
  db.run("UPDATE attachment_blob SET data = ? WHERE digest = ?", [Buffer.from("broken"), digest])
  try {
    expect(() => finish("apply", preview.token)).toThrow("Conflicting attachment payload")
    expect(body(second.id)).toBe(original)
    expect(MessageV2.getPart({ ...owner, partID: second.id })).toEqual(second)
    expect(() => MessageV2.getPart({ ...owner, partID: first.id })).toThrow("failed verification")
  } finally {
    db.run("UPDATE attachment_blob SET data = ? WHERE digest = ?", [data, digest])
    yield* session.remove(owner.sessionID)
  }
}))

it.live("a page fetches shared originals together but still requires a separate link for every part", inDirectory(function* () {
  const { session, owner, file } = yield* fixture()
  const db = Database.Client().$client
  const text: MessageV2.TextPart = { ...owner, id: PartID.ascending(), type: "text", text: "no attachments" }
  yield* session.updatePart(text)
  const parts = [file(19), file(19), file(20)]
  const prepare = spyOn(db, "prepare")
  const query = spyOn(db, "query")
  const reads = () => [...prepare.mock.calls, ...query.mock.calls].filter(([sql]) => sql.includes("attachment_blob"))
  try {
    yield* MessageV2.page({ sessionID: owner.sessionID, limit: 50 })
    expect(reads()).toHaveLength(0)
    for (const part of parts) yield* session.updatePart(part)
    prepare.mockClear()
    query.mockClear()
    const page = yield* MessageV2.page({ sessionID: owner.sessionID, limit: 50 })
    expect(page.items[0].parts).toEqual([text, ...parts])
    expect(reads()).toHaveLength(1)
  } finally {
    prepare.mockRestore()
    query.mockRestore()
  }
  // A broken link must not borrow a neighbouring part's matching payload.
  db.run("DELETE FROM part_attachment WHERE part_id = ?", [parts[1].id])
  expect(() => MessageV2.parts(owner.messageID)).toThrow("Missing attachment payload")
  yield* session.remove(owner.sessionID)
}))

it.live("part readers keep one WAL snapshot when another connection replaces or deletes an attachment", () =>
  Effect.gen(function* () {
    const path = join(yield* tmpdirScoped(), "attachments.db")
    const previous = Flag.REDCODE_DB
    Database.close()
    Flag.REDCODE_DB = path
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        Database.close()
        Flag.REDCODE_DB = previous
      }),
    )
    yield* provideTmpdirInstance(() =>
      Effect.gen(function* () {
        const { session, owner, file } = yield* fixture()
        const writer = new SQLite(path, { readwrite: true })
        yield* Effect.addFinalizer(() => Effect.sync(() => writer.close()))
        writer.run("PRAGMA foreign_keys = ON")
        expect(writer.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" })
        const tool: MessageV2.ToolPart = {
          ...owner,
          id: PartID.ascending(),
          type: "tool",
          tool: "read",
          callID: "wal",
          state: {
            status: "completed",
            title: "read",
            metadata: {},
            input: {},
            output: "",
            time: { start: 1, end: 2 },
            attachments: [file(31)],
          },
        }
        const key = { ...owner, partID: tool.id }
        const reads = [
          MessageV2.page({ sessionID: owner.sessionID, limit: 50 }).pipe(Effect.map((page) => page.items[0].parts[0])),
          Effect.sync(() => Database.use(() => MessageV2.parts(owner.messageID)[0])),
          Effect.sync(() => MessageV2.getPart(key)),
          session.getPart(key),
          Effect.sync(() => MessageV2.findToolPartByCallID(owner.messageID, tool.callID)),
        ]
        const restore = Attachment.restore
        for (const [index, read] of reads.entries()) {
          yield* session.updatePart(tool)
          const remove = index % 2 === 1
          // Commit after the part SELECT has finished but before the real link/BLOB lookup.
          const hook = spyOn(Attachment, "restore").mockImplementationOnce((parts) => {
            if (remove) writer.run("DELETE FROM part WHERE id = ?", [tool.id])
            else writer.run("UPDATE part SET data = ? WHERE id = ?", [JSON.stringify({ type: "text", text: "new" }), tool.id])
            return restore(parts)
          })
          const result = yield* Effect.ensuring(read, Effect.sync(() => hook.mockRestore()))
          expect(result).toEqual(tool)
          expect(MessageV2.getPart(key)?.type).toBe(remove ? undefined : "text")
        }
        yield* session.remove(owner.sessionID)
      }),
    )
  }),
)
