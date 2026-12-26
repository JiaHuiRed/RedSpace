import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import fs from "node:fs"
import path from "node:path"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Hash } from "@redcode-ai/core/util/hash"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Format } from "@/format"
import { LSP } from "@/lsp/lsp"
import { ModelID, ProviderID } from "@/provider/schema"
import { Reference } from "@/reference/reference"
import { Instruction } from "@/session/instruction"
import { history, maintenance } from "@/session/partner-guard"
import * as Recovery from "@/session/recovery"
import { fingerprint } from "@/session/partner-history"
import { MessageID, type SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { Snippet } from "@/session/snippet"
import { WorkspacePartner } from "@/session/workspace-partner"
import { Soul } from "@/soul"
import { Storage } from "@/storage/storage"
import { ApplyPatchTool } from "@/tool/apply_patch"
import { EditTool } from "@/tool/edit"
import { ReadTool } from "@/tool/read"
import type { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { WriteTool } from "@/tool/write"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    Agent.defaultLayer,
    AppFileSystem.defaultLayer,
    Bus.layer,
    CrossSpawnSpawner.defaultLayer,
    Format.defaultLayer,
    Instruction.defaultLayer,
    LSP.defaultLayer,
    Reference.defaultLayer,
    RuntimeFlags.defaultLayer,
    Session.defaultLayer,
    Snippet.defaultLayer,
    Storage.defaultLayer,
    Truncate.defaultLayer,
  ),
)

const turn = Effect.fnUntraced(function* (sessionID: SessionID) {
  const sessions = yield* Session.Service
  yield* sessions.updateMessage({
    id: MessageID.ascending(),
    sessionID,
    role: "user",
    agent: "build",
    time: { created: Date.now() },
    model: { modelID: ModelID.make("test"), providerID: ProviderID.make("test") },
  })
  return {
    sessionID,
    messageID: MessageID.ascending(),
    agent: "build",
    abort: AbortSignal.any([]),
    messages: yield* sessions.messages({ sessionID }),
    ask: () => Effect.void,
    metadata: () => Effect.void,
  } satisfies Tool.Context
})

const workspace = Effect.fnUntraced(function* (draft: string, enabled = true) {
  const root = (yield* TestInstance).directory
  const filePath = path.join(root, WorkspacePartner.brief)
  if (enabled) yield* WorkspacePartner.enable(root)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, draft)
  const source = yield* tmpdirScoped()
  for (const id of ["sky", "lake"]) {
    fs.writeFileSync(path.join(source, `${id}.md`), `---\nid: ${id}\nname: ${id}\n---\n\nOriginal seed.\n`)
  }
  const sessions = yield* Session.Service
  const create = Effect.fnUntraced(function* (soul: string) {
    const session = yield* sessions.create({ soul }).pipe(Effect.provideService(Soul.directory, source))
    expect(session.soul).toBe(soul)
    const binding = yield* WorkspacePartner.restore(yield* Storage.Service, session.id)
    expect(binding?.draft).toBe(enabled ? draft : undefined)
    return yield* turn(session.id)
  })
  const ctx = yield* create("sky")
  const read = yield* (yield* ReadTool).init()
  const write = yield* (yield* WriteTool).init()
  const edit = yield* (yield* EditTool).init()
  const patch = yield* (yield* ApplyPatchTool).init()
  return { root, filePath, ctx, create, read, write, edit, patch }
})

function rejected<A, E, R>(operation: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const exit = yield* Effect.exit(operation)
    if (Exit.isSuccess(exit)) throw new Error("Expected a partner guard rejection")
    expect(String(Cause.squash(exit.cause))).toMatch(/partner/i)
  })
}

describe("workspace partner built-in file tools", () => {
  it.instance(
    "editing a guarded draft with a recovery checkpoint commits after atomic rename",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("draft\n")
        yield* w.read.execute({ filePath: w.filePath }, w.ctx)
        const sessions = yield* Session.Service
        const user = yield* sessions.updateMessage({
          id: MessageID.ascending(),
          sessionID: w.ctx.sessionID,
          role: "user",
          agent: "build",
          time: { created: Date.now() },
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
        })
        const session = yield* sessions.get(w.ctx.sessionID)
        const run = Recovery.start(session!, user.id)!
        const checkpoint = Recovery.plan(run, user.id, "edit", "write")
        const ctx = { ...w.ctx, checkpoint }
        yield* w.edit.execute({ filePath: w.filePath, oldString: "draft", newString: "draft updated" }, ctx)
        expect(fs.readFileSync(w.filePath, "utf8")).toBe("draft updated\n")
      }),
    { git: true },
  )

  it.instance(
    "write warns on crossing 80%, read reminds next turn, and write blocks net growth at 90%",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("Old decision.\n")
        const filePath = w.filePath
        const initial = yield* w.read.execute({ filePath }, w.ctx)
        expect(initial.output).not.toContain("partner/v1.2")
        const content = "决定🌊\r\n".repeat(820) // 9,840 UTF-8 bytes
        const saved = yield* w.write.execute({ filePath, content }, w.ctx)
        expect(saved.output).toContain("partner/v1.2")
        expect(saved.output).toContain("memory")
        expect(fs.readFileSync(filePath, "utf8")).toBe(content)
        const next = yield* turn(w.ctx.sessionID)
        const reminder = yield* w.read.execute({ filePath }, next)
        expect(reminder.output).toContain("partner/v1.2")
        expect(reminder.output).toContain("memory")
        yield* rejected(w.write.execute({ filePath, content: content + "x".repeat(1220) }, next))
        expect(fs.readFileSync(filePath, "utf8")).toBe(content)
      }),
    { git: true },
  )

  it.instance(
    "classic and hashline edits reject oversized replacements and allow shrinking a full draft",
    () =>
      Effect.gen(function* () {
        const draft = "界".repeat(4096)
        const w = yield* workspace(draft)
        const filePath = w.filePath
        yield* w.read.execute({ filePath }, w.ctx)
        yield* rejected(w.edit.execute({ filePath, oldString: draft, newString: draft + "!" }, w.ctx))
        expect(fs.readFileSync(filePath, "utf8")).toBe(draft)
        const input = `[${filePath}#${Hash.fileTag(draft)}]\nreplace 1..1:\n+ ${draft}!`
        yield* rejected(w.edit.execute({ input }, w.ctx))
        expect(fs.readFileSync(filePath, "utf8")).toBe(draft)
        const smaller = draft.slice(0, -1)
        yield* w.edit.execute({ filePath, oldString: draft, newString: smaller }, w.ctx)
        expect(fs.readFileSync(filePath, "utf8")).toBe(smaller)
      }),
    { git: true },
  )

  it.instance(
    "apply_patch checks the entire batch before changing an earlier ordinary file",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("draft\n")
        const ordinary = path.join(w.root, "other.txt")
        fs.writeFileSync(ordinary, "old\n")
        yield* w.read.execute({ filePath: w.filePath }, w.ctx)
        const input = `*** Begin Patch
*** Update File: other.txt
@@
-old
+new
*** Update File: ${WorkspacePartner.brief}
@@
-draft
+${"🌊".repeat(3072)}
*** End Patch`
        yield* rejected(w.patch.execute({ input }, w.ctx))
        expect(fs.readFileSync(ordinary, "utf8")).toBe("old\n")
        expect(fs.readFileSync(w.filePath, "utf8")).toBe("draft\n")
      }),
    { git: true },
  )

  it.instance(
    "another identity and the owner's subtask cannot append to the owner's private Soul",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("shared\n")
        const other = yield* w.create("lake")
        const child = yield* (yield* Session.Service).create({ parentID: w.ctx.sessionID })
        const filePath = path.join(w.root, ".redcode/souls/sky.md")
        const original = fs.readFileSync(filePath, "utf8")
        const input = `*** Begin Patch
*** Update File: .redcode/souls/sky.md
@@
 Original seed.
+Personal note.
*** End Patch`
        for (const ctx of [other, yield* turn(child.id)]) {
          yield* rejected(w.patch.execute({ input }, ctx))
          expect(fs.readFileSync(filePath, "utf8")).toBe(original)
        }
        yield* w.read.execute({ filePath }, w.ctx)
        yield* w.patch.execute({ input }, w.ctx)
        expect(fs.readFileSync(filePath, "utf8")).toBe(original + "Personal note.\n")
      }),
    { git: true },
  )

  it.instance(
    "two windows cannot overwrite a concurrent edit, even with the same timestamp; recovery checks both versions",
    () =>
      Effect.gen(function* () {
        const original = "Before.\n"
        const w = yield* workspace(original)
        const other = yield* w.create("lake")
        const filePath = w.filePath
        yield* w.read.execute({ filePath }, w.ctx)
        yield* w.read.execute({ filePath }, other)
        const current = "After.\n"
        yield* w.write.execute({ filePath, content: current }, w.ctx)
        const input = `*** Begin Patch\n*** Update File: ${WorkspacePartner.brief}\n@@\n-After.\n+Lost.\n*** End Patch`
        yield* rejected(w.patch.execute({ input }, other))
        expect(fs.readFileSync(filePath, "utf8")).toBe(current)
        expect(yield* history(other, "project", { query: "Before." })).toContain(fingerprint(original))
        expect(yield* history(other, "self", {})).not.toContain("Before.")
        yield* rejected(maintenance({ expect: fingerprint(original), restore: fingerprint(original) }))
        const oversized = "界".repeat(4097)
        fs.writeFileSync(filePath, oversized)
        expect(yield* Effect.isFailure(WorkspacePartner.open(w.root))).toBe(true)
        expect(yield* maintenance({})).toContain("12291/12288")
        yield* maintenance({ restore: fingerprint(original), expect: fingerprint(oversized) })
        expect((yield* WorkspacePartner.open(w.root))?.draft).toBe(original)
        expect(yield* maintenance({ query: "界" })).toContain(fingerprint(oversized))
      }),
    { git: true },
  )

  it.instance(
    "legacy copies are append-only until pinned; private history is not shared with another Soul",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("Shared.\n")
        const soul = "lake"
        const filePath = path.join(w.root, ".redcode/souls/lake.md")
        const base = "---\nid: lake\nname: Lake\n---\n\nOriginal.\n"
        const old = base + "Old note.\n"
        fs.writeFileSync(filePath, old)
        const lake = yield* w.create(soul)
        yield* w.read.execute({ filePath }, lake)
        yield* rejected(w.write.execute({ filePath, content: base }, lake))
        yield* w.write.execute({ filePath, content: old + "New note.\n" }, lake)
        yield* maintenance({ soul, expect: fingerprint(old + "New note.\n"), pinLines: 6 })
        yield* rejected(w.write.execute({ filePath, content: base.replace("Original", "Other") }, lake))
        yield* w.write.execute({ filePath, content: base + "New note.\n" }, lake)
        expect(yield* history(lake, "self", { query: "Old note" })).toContain("Old note")
        expect(yield* history(w.ctx, "self", {})).not.toContain("Old note")
        expect(yield* history(lake, "project", {})).not.toContain("Old note")
      }),
    { git: true },
  )

  it.instance(
    "exact Git ignores protect the temporary file too; moving onto the draft is rejected",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("Shared.\n")
        const filePath = w.filePath
        const rules = "/.partner\n/RedSpace.md\n"
        const gitignore = path.join(w.root, ".redcode/.gitignore")
        fs.writeFileSync(gitignore, rules)
        yield* w.read.execute({ filePath }, w.ctx)
        yield* rejected(w.write.execute({ filePath, content: "Next.\n" }, w.ctx))
        fs.writeFileSync(gitignore, rules + "/souls/\n")
        yield* w.write.execute({ filePath, content: "Next.\n" }, w.ctx)
        const source = path.join(w.root, "move.md")
        fs.writeFileSync(source, "Source.\n")
        const input = `*** Begin Patch\n*** Update File: move.md\n*** Move to: ${WorkspacePartner.brief}\n@@\n-Source.\n+Replace.\n*** End Patch`
        yield* rejected(w.patch.execute({ input }, w.ctx))
        expect(fs.readFileSync(source, "utf8")).toBe("Source.\n")
        expect(fs.readFileSync(filePath, "utf8")).toBe("Next.\n")
      }),
    { git: true },
  )

  it.instance(
    "an unmarked workspace treats the same path as an ordinary file",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("ordinary\n", false)
        yield* w.read.execute({ filePath: w.filePath }, w.ctx)
        const content = "界".repeat(4097)
        const saved = yield* w.write.execute({ filePath: w.filePath, content }, w.ctx)
        expect(saved.output).not.toContain("partner/v1.2")
        expect(fs.readFileSync(w.filePath, "utf8")).toBe(content)
      }),
    { git: true },
  )
})
