import { afterEach, describe, expect, test } from "bun:test"
import { Effect, Layer } from "effect"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import type { Info } from "../../src/soul/schema"
import { PromptCaches } from "../../src/session/prompt-caches"
import { render, sessionSoul } from "../../src/session/soul"
import type { Interface as SoulService } from "../../src/soul"
import { testEffect } from "../lib/effect"
import { Session as SessionNs } from "@/session/session"
import { Soul } from "@/soul"
import { BackgroundJob } from "@/background/job"
import { Bus } from "@/bus"
import { Storage } from "@/storage/storage"
import { SyncEvent } from "@/sync"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { TestInstance, provideInstance, tmpdirScoped } from "../fixture/fixture"
import { WorkspacePartner } from "@/session/workspace-partner"
import { Git } from "@/git"
import { Instruction } from "@/session/instruction"
import fs from "node:fs"
import { Database, eq } from "@/storage/db"
import { SessionTable, SoulVersionTable } from "@/session/session.sql"
import path from "node:path"

const info = (overrides: Partial<Info> = {}): Info => ({
  id: "karina",
  name: "Karina",
  displayName: "敏敏",
  commitPrefix: "Karina",
  path: "/souls/karina.md",
  content: "Voice body",
  ...overrides,
})

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Soul.defaultLayer,
    SessionNs.layer.pipe(
      Layer.provide(Bus.layer),
      Layer.provide(Storage.defaultLayer),
      Layer.provide(SyncEvent.defaultLayer),
      Layer.provide(RuntimeFlags.layer({ experimentalWorkspaces: false })),
      Layer.provide(BackgroundJob.defaultLayer),
    ),
  ),
)

function service(initial?: Info) {
  let current = initial
  let defaultID = "karina"
  const souls: Pick<SoulService, "get" | "defaultForClient"> = {
    defaultForClient: () => Effect.succeed(defaultID),
    get: (id) => {
      return Effect.succeed(id === current?.id ? current : undefined)
    },
  }
  return {
    souls,
    set: (value: Info | undefined) => (current = value),
    setDefault: (value: string) => (defaultID = value),
  }
}

describe("session.soul", () => {
  afterEach(() => {
    for (const sessionID of [
      "soul-session",
      "deleted-session",
      "missing-session",
      "unknown-session",
      "plain-session",
      "oversized-session",
      "parent-session",
      "child-session",
    ]) {
      PromptCaches.souls.delete(sessionID)
    }
  })

  test("keeps commit attribution separate from the identity text", () => {
    const rendered = render(info())
    expect(rendered.displayName).toBe("敏敏")
    expect(rendered.commitPrefix).toBe("Karina")
    expect(rendered.prompt).toBe(`# ${rendered.displayName}\n\nVoice body`)
  })

  test("falls back commit prefix through displayName, name, then AI", () => {
    expect(render(info({ commitPrefix: "", displayName: "Shown" })).commitPrefix).toBe("Shown")
    expect(render(info({ commitPrefix: "", displayName: "" })).commitPrefix).toBe("Karina")
    expect(render(info({ commitPrefix: "", displayName: "", name: "" })).commitPrefix).toBe("AI")
  })

  test("caps metadata labels so the wrapper stays bounded", () => {
    const rendered = render(info({ displayName: "名".repeat(300), commitPrefix: "前".repeat(300) }))
    expect(Buffer.byteLength(rendered.displayName, "utf8")).toBeLessThanOrEqual(256)
    expect(Buffer.byteLength(rendered.commitPrefix, "utf8")).toBeLessThanOrEqual(256)
  })

  test("pins Soul content per session across edits, defaults, and model switches", async () => {
    const registry = service(info())
    const first = await Effect.runPromise(sessionSoul("soul-session", "karina", registry.souls))
    registry.set(info({ displayName: "Edited name", content: "edited body" }))
    registry.setDefault("yuqi")
    expect(await Effect.runPromise(registry.souls.defaultForClient("tui"))).toBe("yuqi")
    const otherModel = await Effect.runPromise(sessionSoul("soul-session", "karina", registry.souls))
    expect(otherModel).toBe(first)
    expect(otherModel.prompt).toContain("Voice body")
    expect(otherModel.prompt).not.toContain("edited body")
    expect(otherModel.id).toBe("karina")
    expect(otherModel.info?.displayName).toBe("敏敏")
  })

  test("missing pinned files retain the cached body and never select another Soul", async () => {
    const registry = service(info())
    const original = await Effect.runPromise(sessionSoul("deleted-session", "karina", registry.souls))
    registry.set(undefined)
    const stillPinned = await Effect.runPromise(sessionSoul("deleted-session", "yuqi", registry.souls))
    expect(stillPinned).toBe(original)
    expect(stillPinned.prompt).toContain("Voice body")
    expect(stillPinned.id).toBe("karina")
  })

  test("missing and unknown pinned Soul use a minimal no-soul snapshot", async () => {
    const registry = service()
    const missing = await Effect.runPromise(sessionSoul("missing-session", "deleted", registry.souls))
    const unknown = await Effect.runPromise(sessionSoul("unknown-session", "not-in-registry", registry.souls))
    const none = await Effect.runPromise(sessionSoul("plain-session", undefined, registry.souls))
    expect(missing.prompt).toContain('pinned Soul "deleted" is unavailable')
    expect(unknown.prompt).toContain("do not infer identity from client")
    expect(none.prompt).toContain("No Soul is bound")
    for (const snapshot of [missing, unknown, none]) {
      expect(snapshot.prompt).not.toContain("Commit attribution:")
      expect(snapshot.commitPrefix).toBe("AI")
    }
    expect(none.id).toBe("")
  })

  test("oversized Soul is rejected without exposing its body", async () => {
    const registry = service(info({ content: "x".repeat(16 * 1024 + 1) }))
    const snapshot = await Effect.runPromise(sessionSoul("oversized-session", "karina", registry.souls))
    expect(snapshot.prompt).toContain("is unavailable")
    expect(snapshot.prompt).not.toContain("x".repeat(100))
  })

  test("child session can pin inherited attribution independently", async () => {
    const registry = service(info())
    const parent = await Effect.runPromise(sessionSoul("parent-session", "karina", registry.souls))
    const child = await Effect.runPromise(sessionSoul("child-session", parent.id, registry.souls))
    expect(child.prompt).toBe(parent.prompt)
    expect(child).not.toBe(parent)
  })

  it.instance("freezes Soul before session publication and restores the frozen body after restart", () =>
    Effect.gen(function* () {
      const test = yield* TestInstance
      const file = path.join(test.directory, "karina.md")
      yield* Effect.promise(() =>
        Bun.write(
          file,
          "---\nid: karina\nname: V1\ndisplay_name: Name V1\ncommit_prefix: CommitV1\n---\n\nOriginal body V1",
        ),
      )
      const service = yield* SessionNs.Service
      const parent = yield* service
        .create({ soul: "karina" })
        .pipe(Effect.provideService(Soul.directory, test.directory))
      expect(parent.soulBodyHash).toBeTruthy()
      // 261017 Red 按本次创建的 hash 查，不能用无 where 的 .get()：测试库是进程级共享的，
      // 前面任何创建过 soul session 的文件都会往这张表写行，.get() 可能拿到别人的记录。
      const stored = Database.use((db) =>
        db.select().from(SoulVersionTable).where(eq(SoulVersionTable.hash, parent.soulBodyHash!)).get(),
      )
      expect(stored?.body).toContain("Original body V1")

      yield* Effect.promise(() =>
        Bun.write(
          file,
          "---\nid: karina\nname: V2\ndisplay_name: Name V2\ncommit_prefix: CommitV2\n---\n\nOriginal body V2",
        ),
      )
      PromptCaches.souls.delete(parent.id)
      const souls = yield* Soul.Service
      const restored = yield* sessionSoul(parent.id, parent.soul, souls).pipe(
        Effect.provideService(Soul.directory, test.directory),
      )
      expect(restored.commitPrefix).toBe("CommitV1")
      expect(restored.prompt).toContain("Original body V1")
      expect(restored.prompt).not.toContain("Original body V2")
      PromptCaches.souls.delete(parent.id)
      const withoutHint = yield* sessionSoul(parent.id, undefined, souls)
      expect(withoutHint.prompt).toBe(restored.prompt)
      PromptCaches.souls.delete(parent.id)
      const wrongHint = yield* sessionSoul(parent.id, "yuqi", souls)
      expect(wrongHint.id).toBe("karina")
      expect(wrongHint.prompt).toBe(restored.prompt)

      const next = yield* service.create({ soul: "karina" }).pipe(Effect.provideService(Soul.directory, test.directory))
      yield* Effect.promise(() => Bun.write(file, "---\nid: karina\nname: V2 metadata\n---\n\nOriginal body V2"))
      const metadataOnly = yield* service
        .create({ soul: "karina" })
        .pipe(Effect.provideService(Soul.directory, test.directory))
      expect(metadataOnly.soulBodyHash).not.toBe(next.soulBodyHash)
      yield* Effect.promise(() =>
        Bun.write(
          file,
          "---\nid: karina\nname: V2\ndisplay_name: Name V2\ncommit_prefix: CommitV2\n---\n\nOriginal body V2",
        ),
      )
      const duplicate = yield* service
        .create({ soul: "karina" })
        .pipe(Effect.provideService(Soul.directory, test.directory))
      expect(next.soulBodyHash).not.toBe(parent.soulBodyHash)
      expect(duplicate.soulBodyHash).toBe(next.soulBodyHash)
      expect(
        Database.use(
          (db) => db.select().from(SoulVersionTable).where(eq(SoulVersionTable.hash, parent.soulBodyHash!)).get()?.body,
        ),
      ).toContain("Original body V1")
      yield* Effect.sync(() =>
        Database.use((db) => db.delete(SoulVersionTable).where(eq(SoulVersionTable.hash, parent.soulBodyHash!)).run()),
      )
      PromptCaches.souls.delete(parent.id)
      const fallback = yield* sessionSoul(parent.id, parent.soul, souls).pipe(
        Effect.provideService(Soul.directory, test.directory),
      )
      expect(fallback.prompt).toContain("Original body V2")
      expect(
        Database.use((db) =>
          db
            .select({ soul_body_hash: SessionTable.soul_body_hash })
            .from(SessionTable)
            .where(eq(SessionTable.id, parent.id))
            .get(),
        )?.soul_body_hash,
      ).toBe(parent.soulBodyHash)

      const child = yield* service.create({ parentID: parent.id })
      const fork = yield* service.fork({ sessionID: parent.id })
      expect(child.soulBodyHash).toBe(parent.soulBodyHash)
      expect(fork.soulBodyHash).toBe(parent.soulBodyHash)
      yield* service.remove(parent.id)
      yield* service.remove(child.id)
      yield* service.remove(fork.id)
      yield* service.remove(next.id)
      yield* service.remove(metadataOnly.id)
      yield* service.remove(duplicate.id)
      PromptCaches.souls.delete(parent.id)
    }),
  )

  it.instance(
    "workspace partner opts in per root, never overwrites an existing copy and isolates the same ID in another project",
    () =>
      Effect.gen(function* () {
        const a = (yield* TestInstance).directory
        const b = yield* tmpdirScoped({ git: true })
        const source = yield* tmpdirScoped()
        const seed = "---\nid: sky\nname: Sky\n---\n\nStarting point."
        const local = ".redcode/souls/sky.md"
        fs.writeFileSync(path.join(source, "one.md"), seed)
        const sessions = yield* SessionNs.Service
        const create = sessions.create({ soul: "sky" }).pipe(Effect.provideService(Soul.directory, source))
        const original = yield* create
        expect(fs.existsSync(path.join(a, local))).toBe(false)
        yield* WorkspacePartner.enable(a)
        expect(fs.existsSync(path.join(a, local))).toBe(false)
        expect(fs.existsSync(path.join(a, ".redcode/MEMORY.md"))).toBe(false)
        const [one, two] = yield* Effect.all([create, create], { concurrency: 2 })
        expect(one.soulBodyHash).toBe(original.soulBodyHash)
        expect(two.soulBodyHash).toBe(original.soulBodyHash)
        fs.appendFileSync(path.join(a, local), "\nJust in A.")
        fs.writeFileSync(path.join(a, WorkspacePartner.brief), "Handoff A.")
        yield* WorkspacePartner.enable(a)
        const next = yield* create
        expect(next.soulBodyHash).not.toBe(original.soulBodyHash)
        expect(fs.readFileSync(path.join(a, WorkspacePartner.brief), "utf8")).toBe("Handoff A.")
        const inventory = yield* Instruction.Service.use((svc) => svc.describe()).pipe(Effect.provide(Instruction.defaultLayer))
        expect(inventory.sources).toContainEqual(expect.objectContaining({
          path: path.join(a, WorkspacePartner.brief), kind: "memory", status: "injected", bytes: 10,
        }))
        yield* WorkspacePartner.enable(b)
        const other = yield* create.pipe(provideInstance(b))
        expect(other.soulBodyHash).toBe(original.soulBodyHash)
        expect(fs.readFileSync(path.join(b, local), "utf8")).toBe(seed)
        expect(fs.readFileSync(path.join(b, WorkspacePartner.brief), "utf8")).not.toContain("Handoff A.")
        const file = path.join(a, local)
        const invalid = seed.replace("id: sky", "id: lake")
        fs.writeFileSync(file, invalid)
        expect((yield* create.pipe(Effect.flip)).message).toContain("mismatched id")
        expect(fs.readFileSync(file, "utf8")).toBe(invalid)
        fs.writeFileSync(file, "🌊".repeat(4097))
        expect((yield* create.pipe(Effect.flip)).message).toContain("16384")
        const storage = yield* Storage.Service.pipe(Effect.provide(Storage.defaultLayer))
        expect((yield* WorkspacePartner.restore(storage, next.id))?.draft).toBe("Handoff A.")
        yield* sessions.remove(next.id)
        expect(yield* WorkspacePartner.restore(storage, next.id)).toBeUndefined()
      }),
    { git: true },
  )

  it.instance(
    "workspace partner bounds an oversized legacy index without altering the file or splitting Unicode",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        yield* WorkspacePartner.enable(root)
        const file = path.join(root, WorkspacePartner.legacyIndex)
        const text = "旧项目🐳".repeat(2000)
        fs.writeFileSync(file, text)
        const opened = yield* WorkspacePartner.open(root)
        expect(opened?.handoff).toBe("index")
        expect(Buffer.byteLength(opened!.draft)).toBeLessThanOrEqual(12 * 1024)
        expect(opened?.draft).toContain("Legacy index truncated")
        expect(opened?.draft).not.toContain("�")
        expect(fs.readFileSync(file, "utf8")).toBe(text)
      }),
    { git: true },
  )

  it.instance(
    "workspace partner rejects tracked files, ignore exceptions, linked directories and oversized drafts before copying",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const source = yield* tmpdirScoped()
        const file = path.join(root, ".redcode/souls/sky.md")
        const draft = path.join(root, WorkspacePartner.brief)
        const registry = yield* Soul.Service
        fs.writeFileSync(path.join(source, "sky.md"), "# Sky\nPrivate seed.")
        const seed = yield* registry.get("sky").pipe(Effect.provideService(Soul.directory, source))
        expect(seed?.id).toBe("sky")
        yield* WorkspacePartner.enable(root)
        const open = WorkspacePartner.open(root, seed)
        fs.writeFileSync(draft, "界".repeat(4097))
        expect((yield* open.pipe(Effect.flip)).message).toContain("12288")
        fs.writeFileSync(draft, "private")
        fs.writeFileSync(path.join(root, ".redcode/.gitignore"), "*\n!souls/\n!souls/*.md\n")
        expect((yield* open.pipe(Effect.flip)).message).toContain("ignored, untracked")
        expect(fs.existsSync(file)).toBe(false)
        fs.writeFileSync(path.join(root, ".redcode/.gitignore"), "*\n")
        const outside = yield* tmpdirScoped()
        fs.symlinkSync(outside, path.dirname(file), process.platform === "win32" ? "junction" : "dir")
        expect(yield* Effect.isFailure(open)).toBe(true)
        expect(fs.existsSync(path.join(outside, "sky.md"))).toBe(false)
        fs.unlinkSync(path.dirname(file))
        const git = yield* Git.Service.pipe(Effect.provide(Git.defaultLayer))
        expect((yield* git.run(["add", "-f", WorkspacePartner.brief], { cwd: root })).exitCode).toBe(0)
        expect((yield* open.pipe(Effect.flip)).message).toContain("ignored, untracked")
        expect(fs.existsSync(file)).toBe(false)
        expect(fs.readFileSync(draft, "utf8")).toBe("private")
      }),
    { git: true },
  )
})
