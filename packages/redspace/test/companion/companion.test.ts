import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { Companion } from "@/companion/companion"
import { Soul } from "@/soul"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { seedCompanion } from "../fixture/companion"
import { tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.mergeAll(Companion.defaultLayer, Soul.defaultLayer, CrossSpawnSpawner.defaultLayer))
const soul = "# Example Companion\n\nWarm, curious, and remembers shared history.\n"
const memory = "# Long-term memory\n\nWe named our shared project RedGarden.\n"

function maple(files: Record<string, string | Uint8Array> = {}) {
  return seedCompanion({
    id: "maple",
    name: "Maple",
    soul,
    timezone: "Asia/Hong_Kong",
    files: {
      "MEMORY.md": memory,
      "memory/2026-03-09.md": "# First day\n\nWe planted a maple tree together.\n",
      ...files,
    },
    archive: {
      "source/workspace/SOUL.md": soul,
      "source/workspace/AGENTS.md": "Legacy runtime instructions must remain inactive.",
    },
  })
}

type Fixture = { temp: string; root: string; souls: string }

function setup(body: (value: Fixture) => Effect.Effect<void, unknown, Companion.Service | Soul.Service>) {
  return Effect.gen(function* () {
    const temp = yield* tmpdirScoped()
    const value = { temp, root: path.join(temp, "companions"), souls: path.join(temp, "souls") }
    yield* body(value).pipe(
      Effect.provideService(Companion.directory, value.root),
      Effect.provideService(Soul.directory, value.souls),
    )
  })
}

describe("companion profiles and memories", () => {
  it.live(
    "creates two companions, retries one request without consuming another place, and keeps initialize idempotent",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const first = yield* service.create({ requestID: "first-request" })
        const second = yield* service.create({ requestID: "second-request" })
        expect(first.created).toBe(true)
        expect(second.created).toBe(true)
        expect(first.profile.introduction).toBe("available")
        const retry = yield* service.create({ requestID: "first-request" })
        expect(retry.profile.id).toBe(first.profile.id)
        expect(retry.created).toBe(false)
        expect((yield* service.create({ requestID: "third-request" }).pipe(Effect.flip))._tag).toBe("CompanionConflict")
        expect((yield* service.create({ requestID: "invalid request" }).pipe(Effect.flip))._tag).toBe(
          "CompanionInvalidInput",
        )
        expect((yield* service.initialize()).profile.id).toBe(first.profile.id)
        expect(yield* service.list()).toHaveLength(2)
      }),
    ),
  )

  it.live(
    "skips a corrupted archive instead of failing the whole list",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const first = yield* service.create({ requestID: "good-one" })
        const second = yield* service.create({ requestID: "good-two" })
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(value.root, "broken/workspace"), { recursive: true })
          await fs.writeFile(path.join(value.root, "broken/profile.json"), "{ not valid json")
        })
        const listed = yield* service.list()
        expect(listed.map((profile) => profile.id).sort()).toEqual([first.profile.id, second.profile.id].sort())
      }),
    ),
  )

  it.live(
    "shares the roster lock between separate service instances",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* service.create({ requestID: "first" })
        const other = yield* Companion.Service.pipe(Effect.provide(Companion.defaultLayer))
        const results = yield* Effect.all(
          [
            service.create({ requestID: "second" }).pipe(Effect.exit),
            other.create({ requestID: "third" }).pipe(Effect.exit),
          ],
          { concurrency: "unbounded" },
        )
        expect(results.filter((result) => result._tag === "Success")).toHaveLength(1)
        expect(results.filter((result) => result._tag === "Failure")).toHaveLength(1)
        expect(yield* service.list()).toHaveLength(2)
      }),
    ),
  )

  it.live(
    "counts existing profiles toward capacity and preserves a legacy roster larger than two",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* maple()
        yield* service.create({ requestID: "native" })
        expect((yield* service.initialize()).profile.id).toBe("maple")
        expect((yield* service.create().pipe(Effect.flip))._tag).toBe("CompanionConflict")
        yield* seedCompanion({ id: "legacy", name: "Legacy", soul: "An existing identity." })
        expect(yield* service.list()).toHaveLength(3)
        expect((yield* service.create().pipe(Effect.flip))._tag).toBe("CompanionConflict")
        expect((yield* service.initialize()).created).toBe(false)
        const edited = yield* service.update("legacy", { userName: "Friend" })
        expect(edited.userName).toBe("Friend")
        expect(Companion.introductionOf(edited.profile)).toBe("complete")
        expect(yield* service.list()).toHaveLength(3)
      }),
    ),
  )

  it.live(
    "keeps names optional, preserves unmanaged notes, and changes introduction only when explicitly requested",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const created = yield* service.create()
        const user = "# Existing user notes\r\nDo not rewrite me.\r\n"
        const identity = "# Existing identity\nKeep the original body.\n"
        const before = yield* service.details(created.profile.id)
        yield* Effect.promise(async () => {
          await fs.writeFile(before.paths.user, user)
          await fs.writeFile(before.paths.identity, identity)
        })
        const changed = yield* service.update(created.profile.id, { name: "Luna", userName: "Rowan" })
        expect(changed.companionName).toBe("Luna")
        expect(changed.userName).toBe("Rowan")
        expect(changed.user.endsWith(user)).toBe(true)
        expect((yield* Effect.promise(() => fs.readFile(changed.paths.identity, "utf8"))).endsWith(identity)).toBe(true)
        expect(changed.profile.introduction).toBe("available")
        expect((yield* service.bootstrap(created.profile.id)).text).not.toContain("### Getting acquainted")
        const initialRevision = yield* service.contextRevision(created.profile.id)
        yield* service.update(created.profile.id, { introduction: "active" })
        expect(yield* service.contextRevision(created.profile.id)).not.toBe(initialRevision)
        expect((yield* service.bootstrap(created.profile.id)).text).toContain("### Getting acquainted")
        yield* service.update(created.profile.id, { introduction: "paused" })
        expect((yield* service.bootstrap(created.profile.id)).text).not.toContain("### Getting acquainted")
        const cleared = yield* service.update(created.profile.id, { name: "", userName: "", introduction: "complete" })
        expect(cleared.profile.name).toBe("Chat")
        expect(cleared.profile.needsSetup).toBe(false)
        expect(cleared.companionName).toBe("")
        expect(cleared.userName).toBe("")
        expect(cleared.user).toBe(user)
        expect(yield* Effect.promise(() => fs.readFile(cleared.paths.identity, "utf8"))).toBe(identity)
        expect(yield* Effect.promise(() => fs.readFile(before.paths.soul, "utf8"))).toContain('name: "Chat"')
        expect((yield* service.update(created.profile.id, { user, userName: "Other" }).pipe(Effect.flip))._tag).toBe(
          "CompanionInvalidInput",
        )
      }),
    ),
  )

  it.live(
    "initializes one neutral companion with a private Soul and no global registration",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const results = yield* Effect.all([service.initialize(), service.initialize()], { concurrency: "unbounded" })
        expect(results.filter((result) => result.created)).toHaveLength(1)
        expect(results[0].profile.id).toBe(results[1].profile.id)
        expect(yield* service.list()).toHaveLength(1)
        const detail = yield* service.details(results[0].profile.id)
        expect(detail.profile.needsSetup).toBe(true)
        expect(detail.user).toBe("")
        expect(detail.paths.soul).toBe(path.join(value.root, detail.profile.id, "souls", `${detail.profile.soulID}.md`))
        expect(yield* (yield* Soul.Service).get(detail.profile.soulID)).toBeUndefined()
        expect(yield* Effect.promise(() => fs.readFile(detail.paths.soul, "utf8"))).toContain(
          "Do not assume personal details",
        )
      }),
    ),
  )

  it.live(
    "adopts the exact legacy binding once and does not fall back to Code after migration",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const souls = yield* Soul.Service
        const legacySoul = [
          "---",
          "id: shared",
          'name: "Original"',
          'display_name: "Pinned name"',
          'commit_prefix: "Original label"',
          "---",
          "",
          "Edited after import.",
          "",
        ].join("\r\n")
        const globalPath = path.join(value.souls, "shared.md")
        const profilePath = path.join(value.root, "old", "profile.json")
        yield* Effect.promise(async () => {
          const workspace = path.join(value.root, "old", "workspace")
          await fs.mkdir(workspace, { recursive: true })
          await fs.writeFile(path.join(workspace, "SOUL.md"), "Older import copy.", "utf8")
          await fs.writeFile(
            profilePath,
            JSON.stringify({
              version: 1,
              profile: {
                id: "old",
                soulID: "shared",
                name: "Old",
                directory: workspace,
                createdAt: 0,
                files: 1,
                warnings: [],
                timezone: "UTC",
              },
              digest: "legacy",
            }),
            "utf8",
          )
        })
        expect((yield* service.details("old").pipe(Effect.flip)).message).toContain("Soul is unavailable: shared")
        yield* souls.create({ markdown: legacySoul })
        const [first, second] = yield* Effect.all([service.details("old"), service.details("old")], {
          concurrency: "unbounded",
        })
        expect(second.paths.soul).toBe(first.paths.soul)
        expect(first.paths.soul).toBe(path.join(value.root, "old", "souls", "shared.md"))
        expect(yield* Effect.promise(() => fs.readFile(first.paths.soul, "utf8"))).toBe(legacySoul)
        expect(yield* Effect.promise(() => fs.readFile(globalPath, "utf8"))).toBe(legacySoul)
        yield* souls.update("shared", { content: "A later Code edit." })
        expect(yield* Effect.promise(() => fs.readFile(first.paths.soul, "utf8"))).toBe(legacySoul)
        yield* Effect.promise(() => fs.unlink(first.paths.soul))
        const missing = yield* service.details("old").pipe(Effect.flip)
        expect(missing.message).toContain("Soul is unavailable: shared")
        expect((yield* souls.get("shared"))?.content).toBe("A later Code edit.")
      }),
    ),
  )

  it.live(
    "uses an existing companion without changing its identity or memories",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const profile = yield* maple()
        const before = yield* Effect.promise(() => fs.readFile(path.join(value.root, "maple/profile.json"), "utf8"))
        const result = yield* service.initialize()
        expect(result).toEqual(new Companion.InitializeResult({ profile, created: false }))
        expect(result.profile.needsSetup).toBeUndefined()
        expect(yield* Effect.promise(() => fs.readFile(path.join(value.root, "maple/profile.json"), "utf8"))).toBe(
          before,
        )
      }),
    ),
  )

  it.live(
    "edits bounded user notes verbatim while preserving memories, the private Soul and archive sources",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* maple()
        const before = yield* service.details("maple")
        const beforeSoul = yield* Effect.promise(() => fs.readFile(before.paths.soul, "utf8"))
        const user = "# 关于我\n\n称呼：小红\n保留原来的换行。\n"
        const updated = yield* service.update("maple", { name: "枫", user })
        expect(updated.profile.name).toBe("枫")
        expect(updated.profile.needsSetup).toBe(false)
        expect(updated.user).toBe(user)
        expect(yield* Effect.promise(() => fs.readFile(updated.paths.memory, "utf8"))).toBe(memory)
        expect(
          yield* Effect.promise(() => fs.readFile(path.join(value.root, "maple/source/workspace/SOUL.md"), "utf8")),
        ).toBe(soul)
        expect(yield* Effect.promise(() => fs.readFile(updated.paths.soul, "utf8"))).toBe(beforeSoul)
        const invalid = yield* service
          .update("maple", { name: "Changed", user: "x".repeat(Companion.Limits.profile + 1) })
          .pipe(Effect.flip)
        expect(invalid._tag).toBe("CompanionInvalidInput")
        expect((yield* service.details("maple")).profile.name).toBe("枫")
        expect((yield* service.details("maple")).user).toBe(user)
        expect((yield* service.update("maple", {})).user).toBe(user)
      }),
    ),
  )

  it.live(
    "rejects user-note symlinks without changing the target",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const result = yield* service.initialize()
        const user = path.join(result.profile.directory, "USER.md")
        const outside = path.join(value.temp, "outside.md")
        yield* Effect.promise(async () => {
          await fs.writeFile(outside, "outside")
          await fs.unlink(user)
          await fs.symlink(outside, user)
        })
        expect((yield* service.update(result.profile.id, { user: "replacement" }).pipe(Effect.flip))._tag).toBe(
          "CompanionInvalidInput",
        )
        expect(yield* Effect.promise(() => fs.readFile(outside, "utf8"))).toBe("outside")
      }),
    ),
  )

  it.live(
    "anchors long Chinese and emoji search hits to readable UTF-8 byte positions",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const profile = yield* maple()
        for (const separator of ["", "\r\n"]) {
          const content = `${"🔴中文".repeat(2000)}${separator}TARGET_NEEDLE 后面的原话。`
          yield* Effect.promise(() => fs.writeFile(path.join(profile.directory, "MEMORY.md"), content))
          const result = yield* service.search({ id: "maple", query: "TARGET_NEEDLE" })
          expect(result.results[0].text).toContain("TARGET_NEEDLE")
          expect(result.results[0].byteOffset).toBeGreaterThan(0)
          const read = yield* service.read({
            id: "maple",
            path: result.results[0].path,
            byteOffset: result.results[0].byteOffset,
          })
          expect(read.text).toContain("TARGET_NEEDLE 后面的原话。")
          expect(read.text).not.toContain("\uFFFD")
        }
      }),
    ),
  )

  it.live(
    "continues past the scan budget without making old memories unreachable",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const profile = yield* maple()
        yield* Effect.promise(async () => {
          for (const day of [10, 11, 12])
            await fs.writeFile(
              path.join(profile.directory, `memory/2026-11-${day}.md`),
              `${"x".repeat(3 * 1024 * 1024)}\n${day === 10 ? "older-unrecorded-detail" : ""}`,
            )
        })
        const first = yield* service.search({ id: "maple", query: "older-unrecorded-detail" })
        expect(first.results).toEqual([])
        expect(first.nextCursor).toBeDefined()
        const next = yield* service.search({ id: "maple", query: "older-unrecorded-detail", cursor: first.nextCursor })
        expect(next.results.some((result) => result.path === "memory/2026-11-10.md")).toBe(true)
        const hit = next.results.find((result) => result.path === "memory/2026-11-10.md")!
        expect(hit.text).toContain("older-unrecorded-detail")
        expect((yield* service.read({ id: "maple", path: hit.path, byteOffset: hit.byteOffset })).text).toContain(
          "older-unrecorded-detail",
        )
        expect(next.nextCursor).toBeUndefined()
        expect(Buffer.byteLength(JSON.stringify(first))).toBeLessThanOrEqual(Companion.Limits.search)
        expect(Buffer.byteLength(JSON.stringify(next))).toBeLessThanOrEqual(Companion.Limits.search)
        const changed = yield* service
          .search({ id: "maple", query: "different", cursor: first.nextCursor })
          .pipe(Effect.flip)
        expect(changed._tag).toBe("CompanionInvalidInput")
        yield* Effect.promise(() =>
          fs.writeFile(path.join(profile.directory, "memory/2026-11-13.md"), "a newer source"),
        )
        const stale = yield* service
          .search({ id: "maple", query: "older-unrecorded-detail", cursor: first.nextCursor })
          .pipe(Effect.flip)
        expect(stale._tag).toBe("CompanionInvalidInput")
      }),
    ),
  )

  it.live(
    "returns the canonical workspace when the companion root is a directory alias",
    setup((value) =>
      Effect.gen(function* () {
        const alias = path.join(path.dirname(value.root), "companion-alias")
        yield* Effect.promise(async () => {
          await fs.mkdir(value.root, { recursive: true })
          await fs.symlink(value.root, alias, process.platform === "win32" ? "junction" : "dir")
        })
        const service = yield* Companion.Service
        yield* Effect.gen(function* () {
          const { profile } = yield* service.create()
          const canonical = yield* Effect.promise(() => fs.realpath(profile.directory))
          expect(profile.directory).toBe(canonical)
          expect((yield* service.get(profile.id))?.directory).toBe(canonical)
          expect((yield* service.list())[0]?.directory).toBe(canonical)
          expect((yield* service.initialize()).profile.directory).toBe(canonical)
        }).pipe(Effect.provideService(Companion.directory, alias))
      }),
    ),
  )

  it.live(
    "keeps the best two memory lines and preserves earlier equal-score matches",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const lines = [
          "alpha",
          "none",
          "none",
          "none",
          "alpha beta first",
          "none",
          "none",
          "none",
          "alpha beta second",
          "none",
          "none",
          "none",
          "alpha beta third",
        ]
        yield* maple({ "MEMORY.md": lines.join("\n") })
        const all = yield* service.search({ id: "maple", query: "ALPHA BETA", limit: 10 })
        const restricted = yield* service.search({
          id: "maple",
          query: "alpha beta",
          paths: ["MEMORY.md", "MEMORY.md"],
          limit: 10,
        })
        expect(all).toEqual(restricted)
        expect(all.results.map((item) => item.startLine)).toEqual([4, 8])
        expect(all.results[0]?.text).toContain("alpha beta first")
        expect(all.results[1]?.text).toContain("alpha beta second")
        expect((yield* service.search({ id: "maple", query: "absent" })).results).toEqual([])
        expect((yield* service.search({ id: "maple", query: "third" })).results).toHaveLength(1)
      }),
    ),
  )

  it.live(
    "keeps an existing private identity independent of a same-ID Code Soul and ignores inactive source files",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const souls = yield* Soul.Service
        yield* souls.create({ id: "maple", name: "Code Maple", content: "I only work on code." })
        yield* maple()
        const details = yield* service.details("maple")
        expect(details.profile.name).toBe("Maple")
        expect(details.profile.soulID).toBe("maple")
        expect(details.profile.timezone).toBe("Asia/Hong_Kong")
        expect((yield* service.getSoul("maple"))?.content).toBe(soul.trim())
        expect((yield* souls.get("maple"))?.content).toBe("I only work on code.")
        expect((yield* service.read({ id: "maple", path: "MEMORY.md" })).text).toBe(memory)
        expect((yield* service.bootstrap("maple")).text).not.toContain("Legacy runtime instructions")
        expect((yield* service.search({ id: "maple", query: "Legacy runtime instructions" })).results).toEqual([])
        expect(
          (yield* service.read({ id: "maple", path: "../source/workspace/AGENTS.md" }).pipe(Effect.flip))._tag,
        ).toBe("CompanionInvalidInput")
        expect(yield* service.list()).toHaveLength(1)
      }),
    ),
  )

  it.live(
    "reads a new service from disk, recalls original passages, and preserves independently bound profiles",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* maple()
        yield* service.remember({
          id: "maple",
          text: "我们一起吃了辣子鸡。",
          source: "session:one/message:one",
          idempotencyKey: "turn-one",
        })
        const recalled = yield* Effect.gen(function* () {
          const fresh = yield* Companion.Service
          const profile = yield* fresh.get("maple")
          expect(profile?.name).toBe("Maple")
          expect((yield* fresh.bootstrap("maple")).text).toContain("辣子鸡")
          return yield* fresh.search({ id: "maple", query: "辣子鸡" })
        }).pipe(Effect.provide(Companion.defaultLayer))
        expect(recalled.results[0].text).toContain("辣子鸡")
        expect(recalled.results[0].startLine).toBeGreaterThan(0)
        yield* seedCompanion({ id: "other", name: "Other" })
        expect((yield* service.search({ id: "other", query: "辣子鸡" })).results).toEqual([])
      }),
    ),
  )

  it.live(
    "bounds UTF-8 bootstrap and reads the newest end of the most recent diary",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* maple({
          "MEMORY.md": "共同经历。".repeat(10000),
          "memory/2026-10-07.md": "EARLY\n" + "较早的记录。".repeat(2000) + "\nLATEST_EVENT\n",
        })
        const bootstrap = yield* service.bootstrap("maple")
        expect(Buffer.byteLength(bootstrap.text)).toBeLessThanOrEqual(Companion.Limits.bootstrap)
        expect(bootstrap.text).toContain("LATEST_EVENT")
        expect(bootstrap.text).not.toContain("EARLY")
        expect(bootstrap.text).not.toContain("\uFFFD")
        expect(bootstrap.text).toContain("truncated")
        expect(bootstrap.sources).toContain("memory/2026-03-09.md")
      }),
    ),
  )

  it.live(
    "rejects undecodable diary entries without rewriting them or hiding the other memories",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const file = "memory/2026-10-08.md"
        const invalid = Buffer.from([0x61, 0xff, 0x62])
        const profile = yield* maple({ [file]: invalid })
        const bootstrap = yield* service.bootstrap("maple")
        expect(bootstrap.warnings.some((warning) => warning.includes(file) && warning.includes("UTF-8"))).toBe(true)
        expect(bootstrap.text).toContain("RedGarden")
        expect((yield* service.read({ id: "maple", path: file }).pipe(Effect.flip))._tag).toBe("CompanionInvalidInput")
        expect(yield* Effect.promise(() => fs.readFile(path.join(profile.directory, file)))).toEqual(invalid)
      }),
    ),
  )

  it.live(
    "recalls saved conversation history after a restart while keeping it out of bootstrap",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const history = "history/openclaw-abcdef012345.md"
        yield* maple({
          [history]: [
            "## User | 2026-03-01T08:00:00.000Z | JSONL line 1",
            "I chose silver thread for our lantern.",
            "## Assistant | 2026-03-01T08:00:01.000Z | JSONL line 2",
            "我记得那个安静的傍晚。🏮",
          ].join("\n\n"),
          "history/private.md": "UNLISTED_SENTINEL",
        })
        const manifest = path.join(value.root, "maple/profile.json")
        const legacy = { format: "openclaw", agentID: "main" }
        yield* Effect.promise(async () => {
          const stored = JSON.parse(await fs.readFile(manifest, "utf8"))
          await fs.writeFile(manifest, JSON.stringify({ ...stored, source: legacy, historyDigest: "saved" }))
        })
        yield* service.update("maple", { userName: "Friend" })
        const updated = yield* Effect.promise(() => fs.readFile(manifest, "utf8"))
        expect(JSON.parse(updated)).toMatchObject({ source: legacy, historyDigest: "saved" })
        const saved = yield* service.remember({
          id: "maple",
          text: "A newer living memory.",
          time: Date.UTC(2026, 10, 17),
        })
        const result = yield* service.search({ id: "maple", query: "silver thread" })
        expect(result.results).toHaveLength(1)
        expect(result.results[0].path).toBe(history)
        const original = yield* service.read({ id: "maple", path: result.results[0].path })
        expect(original.text).toContain("I chose silver thread for our lantern.")
        expect(original.text).toContain("## User | 2026-03-01T08:00:00.000Z | JSONL line 1")
        expect(original.text).toContain("## Assistant |")
        expect(original.text).toContain("我记得那个安静的傍晚。🏮")
        expect((yield* service.search({ id: "maple", query: "安静的傍晚" })).results[0].path).toBe(history)
        expect((yield* service.read({ id: "maple", path: saved.path })).text).toContain("A newer living memory.")
        expect((yield* service.search({ id: "maple", query: "SENTINEL" })).results).toEqual([])
        expect((yield* service.bootstrap("maple")).text).not.toContain("silver thread")
        yield* Effect.gen(function* () {
          const reloaded = yield* Companion.Service
          expect((yield* reloaded.search({ id: "maple", query: "silver thread" })).results).toEqual(result.results)
          expect((yield* reloaded.read({ id: "maple", path: saved.path })).text).toContain("A newer living memory.")
        }).pipe(Effect.provide(Companion.layer))
      }),
    ),
  )

  it.live(
    "loads bounded identity and user context and searches only the authorized recall sources",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* maple({
          "USER.md": "Violet user likes quiet mornings.\n" + "用户资料。".repeat(1000) + "USER_TAIL",
          "IDENTITY.md": "Violet identity remembers our shared name.\n" + "身份资料。".repeat(1000) + "IDENTITY_TAIL",
        })
        const bootstrap = yield* service.bootstrap("maple")
        expect(bootstrap.sources).toContain("USER.md")
        expect(bootstrap.sources).toContain("IDENTITY.md")
        expect(bootstrap.text).toContain("Violet user")
        expect(bootstrap.text).toContain("Violet identity")
        expect(bootstrap.text).not.toContain("USER_TAIL")
        expect(bootstrap.text).not.toContain("IDENTITY_TAIL")
        expect(Buffer.byteLength(bootstrap.text)).toBeLessThanOrEqual(Companion.Limits.bootstrap)
        expect(yield* service.sources("maple")).toEqual(["IDENTITY.md", "MEMORY.md", "USER.md", "memory/2026-03-09.md"])
        const all = yield* service.search({ id: "maple", query: "Violet" })
        expect(new Set(all.results.map((result) => result.path))).toEqual(new Set(["USER.md", "IDENTITY.md"]))
        const allowed = yield* service.search({ id: "maple", query: "Violet", paths: ["USER.md"] })
        expect(allowed.results.length).toBeGreaterThan(0)
        expect(allowed.results.every((result) => result.path === "USER.md")).toBe(true)
        expect((yield* service.search({ id: "maple", query: "Violet", paths: [] })).results).toEqual([])
        for (const file of ["SOUL.md", "../profile.json", "memory/2099-01-01.md"])
          expect((yield* service.search({ id: "maple", query: "Violet", paths: [file] }).pipe(Effect.flip))._tag).toBe(
            "CompanionInvalidInput",
          )
      }),
    ),
  )

  it.live(
    "continues byte-bounded multiline and long UTF-8 line excerpts without skipping source text",
    setup(() =>
      Effect.gen(function* () {
        const content =
          "\uFEFF" +
          Array.from({ length: 50 }, (_, index) => `${index}: ${"共同经历。".repeat(100)}\r\n`).join("") +
          "很长的一行：" +
          "一直相伴。".repeat(10000) +
          "\r\nTHE_END"
        const service = yield* Companion.Service
        yield* maple({ "MEMORY.md": content })
        const first = yield* service.read({ id: "maple", path: "MEMORY.md", offset: 1, limit: 200 })
        expect(first.endLine).toBeLessThan(50)
        expect(first.byteOffset).toBe(0)
        expect(first.nextByteOffset).toBe(Buffer.byteLength(first.text))
        const chunks = [first.text]
        let page = first
        let partial = false
        while (page.nextByteOffset !== undefined) {
          const offset = page.nextByteOffset
          page = yield* service.read({ id: "maple", path: "MEMORY.md", byteOffset: offset, limit: 200 })
          expect(page.byteOffset).toBe(offset)
          expect(Buffer.byteLength(page.text)).toBeLessThanOrEqual(Companion.Limits.read)
          expect(page.text).not.toContain("\uFFFD")
          if (page.startLine === 51 && page.endLine === 51) partial = true
          chunks.push(page.text)
        }
        expect(partial).toBe(true)
        expect(page.truncated).toBe(false)
        expect(page.endLine).toBe(52)
        expect(chunks.join("")).toBe(content)
        expect(
          (yield* service.read({ id: "maple", path: "MEMORY.md", offset: 1, byteOffset: 0 }).pipe(Effect.flip))._tag,
        ).toBe("CompanionInvalidInput")
        expect((yield* service.read({ id: "maple", path: "MEMORY.md", byteOffset: 1 }).pipe(Effect.flip))._tag).toBe(
          "CompanionInvalidInput",
        )
      }),
    ),
  )

  it.live(
    "uses the authorized timestamp's diary and refuses directory or file links during append",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const profile = yield* maple()
        const time = Date.parse("2026-11-17T16:30:00Z")
        const file = Companion.diaryPath(profile.timezone, time)
        expect(file).toBe("memory/2026-11-18.md")
        const saved = yield* service.remember({ id: "maple", text: "A memory with a stable local date.", time })
        expect(saved.path).toBe(file)
        const external = path.join(value.temp, "outside")
        yield* Effect.promise(async () => {
          await fs.mkdir(external)
          await fs.writeFile(path.join(external, path.basename(file)), "UNTOUCHED")
          await fs.rename(path.join(profile.directory, "memory"), path.join(profile.directory, "original-memory"))
          await fs.symlink(external, path.join(profile.directory, "memory"), "junction")
        })
        expect(
          (yield* service.remember({ id: "maple", text: "Must stay private.", time }).pipe(Effect.flip))._tag,
        ).toBe("CompanionInvalidInput")
        expect(yield* Effect.promise(() => fs.readFile(path.join(external, path.basename(file)), "utf8"))).toBe(
          "UNTOUCHED",
        )
        // Windows file symlinks require a privilege not granted on every developer machine; the junction above covers that platform.
        if (process.platform !== "win32") {
          yield* Effect.promise(async () => {
            await fs.unlink(path.join(profile.directory, "memory"))
            await fs.mkdir(path.join(profile.directory, "memory"))
            await fs.symlink(path.join(external, path.basename(file)), path.join(profile.directory, file))
          })
          expect(
            (yield* service.remember({ id: "maple", text: "Must stay private too.", time }).pipe(Effect.flip))._tag,
          ).toBe("CompanionInvalidInput")
          expect(yield* Effect.promise(() => fs.readFile(path.join(external, path.basename(file)), "utf8"))).toBe(
            "UNTOUCHED",
          )
        }
      }),
    ),
  )

  it.live(
    "keeps concurrent remembers and writes an idempotent entry exactly once",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        yield* maple()
        const results = yield* Effect.all(
          Array.from({ length: 8 }, (_, index) =>
            Effect.gen(function* () {
              const separate = yield* Companion.Service
              return yield* separate.remember({
                id: "maple",
                text: `New memory ${index}.`,
                idempotencyKey: `turn-${index}`,
              })
            }).pipe(Effect.provide(Companion.defaultLayer)),
          ),
          { concurrency: "unbounded" },
        )
        const repeats = yield* Effect.all(
          Array.from({ length: 4 }, () =>
            service.remember({
              id: "maple",
              text: "New memory 0.",
              idempotencyKey: "turn-0",
            }),
          ),
          { concurrency: "unbounded" },
        )
        expect(repeats.every((result) => !result.created)).toBe(true)
        const diary = yield* service.read({ id: "maple", path: results[0].path })
        for (let index = 0; index < 8; index++) expect(diary.text.split(`New memory ${index}.`)).toHaveLength(2)
        expect(
          (yield* service.remember({ id: "maple", text: "Different", idempotencyKey: "turn-0" }).pipe(Effect.flip))
            ._tag,
        ).toBe("CompanionConflict")
      }),
    ),
  )

  it.live(
    "returns line-based source excerpts, bounds serialized search, and refuses reads outside the archive",
    setup((value) =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const profile = yield* maple({
          "MEMORY.md": "Header\n" + ("RedGarden " + "内容".repeat(1500) + "\n").repeat(5),
        })
        const read = yield* service.read({ id: "maple", path: "MEMORY.md", offset: 1, limit: 1 })
        expect(read.text).toBe("Header\n")
        expect(read.startLine).toBe(1)
        expect(read.endLine).toBe(1)
        expect(read.truncated).toBe(true)
        const found = yield* service.search({ id: "maple", query: "RedGarden", limit: 10 })
        expect(Buffer.byteLength(JSON.stringify(found))).toBeLessThanOrEqual(Companion.Limits.search)
        expect(found.results.length).toBeGreaterThan(0)
        expect((yield* service.read({ id: "maple", path: "../../profile.json" }).pipe(Effect.flip))._tag).toBe(
          "CompanionInvalidInput",
        )
        const external = path.join(value.temp, "outside")
        yield* Effect.promise(() => fs.mkdir(external))
        yield* Effect.promise(() => fs.writeFile(path.join(external, "2026-10-09.md"), "outside"))
        yield* Effect.promise(() =>
          fs.rename(path.join(profile.directory, "memory"), path.join(profile.directory, "original-memory")),
        )
        yield* Effect.promise(() => fs.symlink(external, path.join(profile.directory, "memory"), "junction"))
        expect((yield* service.read({ id: "maple", path: "memory/2026-10-09.md" }).pipe(Effect.flip))._tag).toBe(
          "CompanionInvalidInput",
        )
      }),
    ),
  )

  it.live(
    "reads existing Unicode diaries and exposes a saved workspace avatar within its size limit",
    setup(() =>
      Effect.gen(function* () {
        const service = yield* Companion.Service
        const avatar = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
        const profile = yield* maple({
          "memory/2026-01-05.md": "# 日记\n\n## 晚间总结\n\n完成了 RedMon 游戏项目。\n",
          "qiuqiu-avatar.jpg": avatar,
        })
        const found = yield* service.search({ id: "maple", query: "晚间总结" })
        expect(found.results.some((result) => result.path === "memory/2026-01-05.md")).toBe(true)
        const details = yield* service.details("maple")
        expect(details.avatar).toBe(`data:image/jpeg;base64,${avatar.toString("base64")}`)
        yield* Effect.promise(() =>
          fs.writeFile(path.join(profile.directory, "qiuqiu-avatar.jpg"), Buffer.alloc(Companion.Limits.avatar + 1)),
        )
        expect((yield* service.details("maple")).avatar).toBeUndefined()
      }),
    ),
  )
})
