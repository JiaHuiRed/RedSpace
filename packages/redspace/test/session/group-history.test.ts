import { expect } from "bun:test"
import path from "node:path"
import { Effect, Schema } from "effect"
import { Companion } from "@/companion/companion"
import { GroupHistory } from "@/session/group-history"
import { seedCompanion } from "../fixture/companion"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Companion.defaultLayer)
const pair = { speakerID: "alice", peerID: "bob", profiles: { speaker: 1, peer: 1 } }
const page = { ...pair, action: "page" } as const
const append = { ...pair, action: "append" } as const
const photo = {
  id: crypto.randomUUID(),
  url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
}
const line = { id: "message", time: 42, text: "hello", from: -1 } as const
const picture = { ...line, id: "snapshot", text: "", images: [photo.id] }

const room = Effect.fnUntraced(function* (folder = "companions") {
  const root = path.join((yield* TestInstance).directory, folder)
  const speaker = yield* seedCompanion({ id: pair.speakerID, root })
  yield* seedCompanion({ id: pair.peerID, root })
  yield* seedCompanion({ id: "carol", root })
  const request = yield* GroupHistory.make
  return (input: GroupHistory.Input, directory = speaker.directory) =>
    request(input, directory).pipe(Effect.provideService(Companion.directory, root))
})

it.instance("pages by immutable sequence across overlapping imports and equal timestamps", function* () {
  const send = yield* room()
  const lines = Array.from({ length: 65 }, (_, i) => ({ ...line, id: `message-${i}` }))
  expect((yield* send({ ...append, lines })).error).toBe("invalid")
  for (const batch of [lines.slice(0, 64), lines.slice(1), lines.slice(0, 64)]) {
    expect((yield* send({ ...append, lines: batch })).error).toBeUndefined()
  }
  const latest = yield* send(page)
  expect(latest.lines).toEqual(lines.slice(1))
  expect(latest.before).toBeGreaterThan(0)
  expect((yield* send({ ...append, lines: [line] })).error).toBeUndefined()
  const older = yield* send({ ...page, before: latest.before })
  expect(older.lines).toEqual(lines.slice(0, 1))
  expect(older.before).toBeUndefined()
  expect((yield* send({ ...page, before: 1.5 })).error).toBe("invalid")
})

it.instance("rolls back images and earlier lines on late conflict; retries preserve the original bytes", function* () {
  const send = yield* room()
  const read = { ...pair, action: "image", imageID: photo.id } as const
  expect((yield* send({ ...append, lines: [line, line] })).error).toBeUndefined()
  const mixed = { ...append, lines: [picture, { ...line, text: "changed" }], photos: [photo] }
  expect((yield* send(mixed)).error).toBe("conflict")
  expect((yield* send(page)).lines).toEqual([line])
  expect((yield* send(read)).error).toBe("invalid")
  for (let i = 0; i < 2; i++) {
    expect((yield* send({ ...append, lines: [picture], photos: [photo] })).error).toBeUndefined()
  }
  const replacement = {
    id: photo.id,
    url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAwZKP8MGSgAB84BmnnKnxUAAAAASUVORK5CYII=",
  }
  expect((yield* send({ ...append, lines: [picture], photos: [replacement] })).error).toBe("conflict")
  expect((yield* send(page)).lines).toEqual([line, picture])
  expect((yield* send(read)).url).toBe(photo.url)
  expect((yield* send({ ...read, peerID: "carol" })).url).toBeUndefined()
  expect((yield* send({ ...page, peerID: "carol" })).lines).toEqual([])
  expect((yield* send({ ...append, lines: [{ ...line, time: 43 }] })).error).toBe("conflict")
  expect((yield* send({ ...append, lines: [{ ...line, from: 0 }] })).error).toBe("conflict")
})

it.instance("requires matching validated originals and rejects empty messages and foreign paths", function* () {
  const send = yield* room()
  expect((yield* send({ ...append, lines: [{ ...line, text: " " }] })).error).toBe("invalid")
  expect((yield* send({ ...append, lines: [{ ...picture, from: 1 }], photos: [photo] })).error).toBe("invalid")
  expect((yield* send({
    ...append, lines: [{ ...picture, images: ["bad"] }], photos: [{ ...photo, id: "bad" }],
  })).error).toBe("invalid")
  for (const photos of [
    [],
    [{ ...photo, id: "other" }],
    [photo, photo],
    [{ ...photo, url: "file:///photo.png" }],
    [{ ...photo, url: photo.url.replace("png", "jpeg") }],
    Array.from({ length: 5 }, () => photo),
  ]) {
    expect((yield* send({ ...append, lines: [picture], photos })).error).toBe("invalid")
  }
  expect((yield* send(page)).lines).toEqual([])
  expect(Schema.is(GroupHistory.Input)({ ...page, speakerID: "../alice" })).toBeFalse()
  expect(Schema.is(GroupHistory.Input)({ ...page, profiles: undefined })).toBeFalse()
  expect((yield* send(page, "unrelated")).error).toBe("identity")
  expect((yield* send({ ...page, speakerID: "bob", peerID: "alice" })).error).toBe("invalid")
  expect((yield* send({ ...page, peerID: "missing" })).error).toBe("identity")
  for (const action of ["page", "append", "image", "settings"] as const) {
    expect((yield* send({ ...pair, action, profiles: { speaker: 1, peer: 2 } })).error).toBe("identity")
  }
})

it.instance("checks settings bytes and CAS and isolates identical profile IDs under a different home", function* () {
  const send = yield* room()
  const save = { ...pair, action: "settings", revision: 0, settings: JSON.stringify({ pins: [line] }) } as const
  expect((yield* send(page)).revision).toBe(0)
  for (const settings of ["{", JSON.stringify("中".repeat(180_000))]) {
    expect((yield* send({ ...save, settings })).error).toBe("invalid")
  }
  expect((yield* send(save)).revision).toBe(1)
  expect((yield* send({ ...save, settings: "{}" })).error).toBe("conflict")
  expect((yield* send(page)).settings).toBe(save.settings)
  expect((yield* send({ ...save, revision: 1, settings: "{}" })).revision).toBe(2)
  expect((yield* send({ ...append, lines: [line] })).revision).toBe(2)
  const other = yield* room("other")
  expect(yield* other(page)).toEqual({ lines: [], revision: 0 })
})
