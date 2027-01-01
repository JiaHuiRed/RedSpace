import { createHash } from "node:crypto"
import { Effect, Option, Schema } from "effect"
import { Companion } from "@/companion/companion"
import { putBlob, readBlob } from "@/storage/attachment"
import { and, Database, desc, eq, lt } from "@/storage/db"
import { groupText } from "@/storage/history"
import { GroupChat } from "./group-chat"
import {
  GroupHistoryImageTable as Image,
  GroupHistoryLineTable as Line,
  GroupHistorySettingsTable as Settings,
} from "./group-history.sql"

const PAGE = 64
const SETTINGS_BYTES = 512 * 1024
const decodeSettings = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))
const ID = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/))
const Message = Schema.Struct({
  id: ID,
  from: Schema.Literals([-1, 0, 1]),
  time: Schema.Int,
  text: Schema.String.check(Schema.isMaxLength(4000)),
  images: Schema.optional(Schema.Array(ID).check(Schema.isMaxLength(4))),
}).annotate({ identifier: "GroupHistoryLine" })
const Cursor = Schema.Int.check(Schema.isGreaterThan(0))
const Revision = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Input = Schema.Struct({
  ...GroupChat.Pair,
  profiles: GroupChat.Profiles,
  action: Schema.Literals(["page", "append", "settings", "image"]),
  before: Schema.optional(Cursor),
  lines: Schema.optional(Schema.Array(Message).check(Schema.isMaxLength(PAGE))),
  photos: Schema.optional(Schema.Array(Schema.Struct({ id: ID, url: GroupChat.ImageURL })).check(Schema.isMaxLength(4))),
  settings: Schema.optional(Schema.String.check(Schema.isMaxLength(SETTINGS_BYTES))),
  imageID: Schema.optional(ID),
  revision: Schema.optional(Revision),
})
export type Input = typeof Input.Type
export const Reply = Schema.Struct({
  lines: Schema.Array(Message),
  before: Schema.optional(Cursor),
  settings: Schema.optional(Schema.String),
  revision: Revision,
  url: Schema.optional(Schema.String),
  error: Schema.optional(Schema.Literals(["identity", "invalid", "conflict", "failed"])),
}).annotate({ identifier: "GroupHistoryReply" })
type Reply = typeof Reply.Type

function error(code: NonNullable<Reply["error"]>, revision = 0): Reply {
  return { lines: [], revision, error: code }
}

function message(row: typeof Line.$inferSelect): typeof Message.Type {
  return {
    id: row.id,
    time: row.time_created,
    from: row.sender,
    text: groupText(row.text, row.storage),
    images: row.images ?? undefined,
  }
}

function image(tx: Database.TxOrDb, room: string, id: string) {
  return tx.select().from(Image).where(and(eq(Image.room_id, room), eq(Image.image_id, id))).get()
}

// A late conflict must roll back earlier lines, image links and any newly inserted blobs.
class Conflict extends Error {}

function append(tx: Database.TxOrDb, room: string, input: Input, photos: { bytes: Buffer; mime: string }[]) {
  for (const [index, photo] of (input.photos ?? []).entries()) {
    const { bytes, mime } = photos[index]
    const previous = image(tx, room, photo.id)
    if (previous) {
      if (previous.mime !== mime || !readBlob(tx, previous.digest).equals(bytes)) throw new Conflict()
      continue
    }
    tx.insert(Image).values({ room_id: room, image_id: photo.id, mime, digest: putBlob(tx, bytes) }).run()
  }
  for (const line of input.lines ?? []) {
    const existing = tx.select().from(Line).where(and(eq(Line.room_id, room), eq(Line.id, line.id))).get()
    if (existing) {
      const saved = message(existing)
      if (
        saved.from !== line.from || saved.time !== line.time || saved.text !== line.text ||
        JSON.stringify(saved.images ?? []) !== JSON.stringify(line.images ?? [])
      ) throw new Conflict()
      continue
    }
    tx.insert(Line).values({
      room_id: room, id: line.id, sender: line.from, time_created: line.time, text: line.text, images: line.images,
    }).run()
  }
}

function run(room: string, input: Input): Reply {
  const photos = input.photos ?? []
  const decoded = input.action === "append" ? GroupChat.decodeImages(photos.map((photo) => photo.url)) : []
  if (!decoded) return error("invalid")
  if (input.action === "append") {
    if (!input.lines?.length || input.lines.some((line) =>
      line.images?.length ? line.from !== -1 || line.images.some(id => !/^[0-9a-f-]{36}$/.test(id)) : !line.text.trim()
    )) return error("invalid")
    const ids = new Set(input.lines.flatMap((line) => line.images ?? []))
    if (photos.length !== ids.size || photos.some((photo) => !ids.delete(photo.id))) return error("invalid")
  }
  return Database.transaction((tx): Reply => {
    const current = tx.select({
      revision: Settings.revision,
      ...(input.action === "page" && { settings: Settings.settings }),
    }).from(Settings).where(eq(Settings.room_id, room)).get()
    const revision = current?.revision ?? 0
    switch (input.action) {
      case "settings": {
        if (
          input.settings === undefined || input.revision === undefined ||
          Buffer.byteLength(input.settings) > SETTINGS_BYTES || Option.isNone(decodeSettings(input.settings))
        ) return error("invalid")
        if (input.revision !== revision) return error("conflict", revision)
        const next = { settings: input.settings, revision: revision + 1 }
        tx.insert(Settings).values({ room_id: room, ...next }).onConflictDoUpdate({ target: Settings.room_id, set: next }).run()
        return { lines: [], revision: next.revision }
      }
      case "image": {
        const link = input.imageID && image(tx, room, input.imageID)
        if (!link) return error("invalid")
        return { lines: [], revision, url: `data:${link.mime};base64,${readBlob(tx, link.digest).toString("base64")}` }
      }
      case "append":
        append(tx, room, input, decoded)
        return { lines: [], revision }
      case "page": {
        const rows = tx.select().from(Line)
          .where(and(eq(Line.room_id, room), input.before === undefined ? undefined : lt(Line.seq, input.before)))
          .orderBy(desc(Line.seq)).limit(PAGE + 1).all()
        return {
          lines: rows.slice(0, PAGE).reverse().map(message),
          before: rows.length > PAGE ? rows[PAGE - 1].seq : undefined,
          settings: current?.settings,
          revision,
        }
      }
    }
  }, { behavior: input.action === "settings" || input.action === "append" ? "immediate" : "deferred" })
}

export const make = Effect.gen(function* () {
  const companions = yield* Companion.Service
  return Effect.fn("GroupHistory.request")(
    function* (input: Input, directory?: string) {
      if (!Schema.is(Input)(input) || input.speakerID >= input.peerID) return error("invalid")
      const pair = yield* GroupChat.members(companions, input)
      if (!pair || (directory !== undefined && directory !== pair.speaker.directory && directory !== pair.peer.directory))
        return error("identity")
      // Only current roster paths participate in the key, never a caller-supplied workspace or session.
      const room = createHash("sha256").update(JSON.stringify(
        [pair.speaker, pair.peer].map((person) => [person.id, person.createdAt, person.directory]),
      )).digest("hex")
      return yield* Effect.try({
        try: () => run(room, input),
        catch: (cause) => cause instanceof Conflict ? error("conflict") : error("failed"),
      }).pipe(Effect.catch((reply) => Effect.succeed(reply)))
    },
    Effect.catch(() => Effect.succeed(error("identity"))),
  )
})

export * as GroupHistory from "./group-history"
