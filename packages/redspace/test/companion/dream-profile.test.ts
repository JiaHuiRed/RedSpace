import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Companion } from "@/companion/companion"
import { advanceDreamTime } from "@/companion/dream-state"
import { Soul } from "@/soul"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Companion.defaultLayer, Soul.defaultLayer, CrossSpawnSpawner.defaultLayer))

const dreamModel = { providerID: "test-provider", modelID: "test-dream-model" }

type Fixture = { root: string; souls: string }

function setup(body: (value: Fixture) => Effect.Effect<void, unknown, Companion.Service>) {
  return Effect.gen(function* () {
    const temp = yield* tmpdirScoped()
    const value = { root: path.join(temp, "companions"), souls: path.join(temp, "souls") }
    yield* body(value).pipe(
      Effect.provideService(Companion.directory, value.root),
      Effect.provideService(Soul.directory, value.souls),
    )
  })
}

// Dream timestamps must not depend on the host timezone, so pin the profile to UTC.
function createCompanion(root: string) {
  return Effect.gen(function* () {
    const service = yield* Companion.Service
    const created = yield* service.create()
    const file = path.join(root, created.profile.id, "profile.json")
    const stored = yield* Effect.promise(async () => JSON.parse(await fs.readFile(file, "utf8")))
    stored.profile.timezone = "UTC"
    yield* Effect.promise(() => fs.writeFile(file, JSON.stringify(stored, null, 2)))
    return created.profile.id
  })
}

describe("companion dream profile", () => {
  it.live(
    "reports dreams off by default and an absent diary as empty",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const id = yield* createCompanion(value.root)
        const details = yield* service.details(id)
        expect(details.dream).toEqual({ phase: "off", onlineMs: 0, idleMs: 0 })
        expect(yield* service.dreamDiary(id)).toEqual({ content: "" })
      }),
    ),
  )

  it.live(
    "enables dreams through a dream-only update without rewriting the profile, and reconfiguring the same model is a no-op",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const id = yield* createCompanion(value.root)
        const file = path.join(value.root, id, "profile.json")
        const before = yield* Effect.promise(() => fs.readFile(file, "utf8"))
        const revision = yield* service.contextRevision(id)

        const enabled = yield* service.update(id, { dreamModel })
        expect(enabled.dream?.phase).toBe("awake")
        expect(enabled.dream?.model).toEqual(dreamModel)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(before)
        expect(yield* service.contextRevision(id)).toBe(revision)

        // A measured minute of awake time survives a repeated enrollment of the same model.
        advanceDreamTime(60_000)
        const repeated = yield* service.update(id, { dreamModel })
        expect(repeated.dream?.model).toEqual(dreamModel)
        expect(repeated.dream?.onlineMs).toBe(60_000)
        expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe(before)
      }),
    ),
  )

  it.live(
    "disables dreams when the update sets dreamModel to null",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const id = yield* createCompanion(value.root)
        yield* service.update(id, { dreamModel })
        const disabled = yield* service.update(id, { dreamModel: null })
        expect(disabled.dream?.phase).toBe("off")
        expect(disabled.dream?.model).toBeUndefined()
        expect(disabled.dream?.onlineMs).toBe(0)
      }),
    ),
  )

  it.live(
    "creates DREAMS.md on the first dream and appends the next one without erasing it",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const id = yield* createCompanion(value.root)
        const first = yield* service.appendDream(
          { id, runID: "run-one", text: "A quiet dream.", now: Date.parse("2026-12-03T10:05:00Z") },
          () => true,
        )
        expect(first).toEqual({ path: "DREAMS.md", created: true })
        const second = yield* service.appendDream(
          { id, runID: "run-two", text: "Another dream.", now: Date.parse("2026-12-03T10:10:00Z") },
          () => true,
        )
        expect(second).toEqual({ path: "DREAMS.md", created: false })
        const diary = yield* service.dreamDiary(id)
        expect(diary.path).toBe("DREAMS.md")
        expect(diary.content).toBe(
          "# Dreams\n\n## 2026-12-03 10:05\n\nA quiet dream.\n<!-- companion-dream:run-one -->\n" +
            "\n## 2026-12-03 10:10\n\nAnother dream.\n<!-- companion-dream:run-two -->\n",
        )
      }),
    ),
  )

  it.live(
    "repeats a run id without a second entry and writes nothing when the dream is no longer current",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const id = yield* createCompanion(value.root)
        yield* service.appendDream(
          { id, runID: "run-one", text: "Kept.", now: Date.parse("2026-12-03T10:05:00Z") },
          () => true,
        )
        const before = (yield* service.dreamDiary(id)).content
        const repeat = yield* service.appendDream(
          { id, runID: "run-one", text: "Must not appear.", now: Date.parse("2026-12-03T10:06:00Z") },
          () => true,
        )
        expect(repeat.created).toBe(false)
        expect((yield* service.dreamDiary(id)).content).toBe(before)
        expect(before.split("companion-dream:run-one")).toHaveLength(2)

        const blank = yield* service.appendDream(
          { id, runID: "run-blank", text: "   \n ", now: Date.parse("2026-12-03T10:07:00Z") },
          () => true,
        )
        expect(blank.created).toBe(false)
        expect((yield* service.dreamDiary(id)).content).toBe(before)

        const stale = yield* service
          .appendDream(
            { id, runID: "run-two", text: "Stale.", now: Date.parse("2026-12-03T10:08:00Z") },
            () => false,
          )
          .pipe(Effect.flip)
        expect(stale._tag).toBe("CompanionConflict")
        expect((yield* service.dreamDiary(id)).content).toBe(before)
      }),
    ),
  )

  it.live(
    "reuses a lowercase dreams.md and refuses a directory or link with that name",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const id = yield* createCompanion(value.root)
        const directory = (yield* service.details(id)).profile.directory

        yield* Effect.promise(() => fs.writeFile(path.join(directory, "dreams.md"), "# Dreams\n"))
        const appended = yield* service.appendDream(
          { id, runID: "run-lower", text: "Lowercase dream.", now: Date.parse("2026-12-03T10:05:00Z") },
          () => true,
        )
        expect(appended).toEqual({ path: "dreams.md", created: false })
        expect((yield* service.dreamDiary(id)).path).toBe("dreams.md")
        const names = yield* Effect.promise(() => fs.readdir(directory))
        expect(names.filter((name) => name.toLowerCase() === "dreams.md")).toEqual(["dreams.md"])

        yield* Effect.promise(() => fs.rm(path.join(directory, "dreams.md")))
        yield* Effect.promise(() => fs.mkdir(path.join(directory, "dreams.md")))
        const asDirectory = yield* service
          .appendDream({ id, runID: "run-dir", text: "Refused.", now: 0 }, () => true)
          .pipe(Effect.flip)
        expect(asDirectory._tag).toBe("CompanionInvalidInput")
        expect((yield* service.dreamDiary(id).pipe(Effect.flip))._tag).toBe("CompanionInvalidInput")

        yield* Effect.promise(() => fs.rm(path.join(directory, "dreams.md"), { recursive: true }))
        const outside = path.join(value.root, "outside-dreams")
        yield* Effect.promise(async () => {
          await fs.mkdir(outside)
          await fs.symlink(outside, path.join(directory, "dreams.md"), "junction")
        })
        const asLink = yield* service
          .appendDream({ id, runID: "run-link", text: "Refused too.", now: 0 }, () => true)
          .pipe(Effect.flip)
        expect(asLink._tag).toBe("CompanionInvalidInput")
        expect((yield* service.dreamDiary(id).pipe(Effect.flip))._tag).toBe("CompanionInvalidInput")
        expect(yield* Effect.promise(() => fs.readdir(outside))).toEqual([])
      }),
    ),
  )
})
