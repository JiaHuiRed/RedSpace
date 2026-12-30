import { describe, expect } from "bun:test"
import { Cause, Effect, Exit, Layer } from "effect"
import fs from "node:fs"
import path from "node:path"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Format } from "@/format"
import { LSP } from "@/lsp/lsp"
import { projectScaffold } from "@/project/scaffold"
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
import { Storage } from "@/storage/storage"
import { ApplyPatchTool } from "@/tool/apply_patch"
import { EditTool } from "@/tool/edit"
import { ReadTool } from "@/tool/read"
import type { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { WriteTool } from "@/tool/write"
import { TestInstance } from "../fixture/fixture"
import { git } from "../fixture/git-reference"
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

const workspace = Effect.fnUntraced(function* (draft: string) {
  const root = (yield* TestInstance).directory
  const filePath = path.join(root, WorkspacePartner.brief)
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, draft)
  const sessions = yield* Session.Service
  const create = Effect.fnUntraced(function* () {
    const session = yield* sessions.create()
    return yield* turn(session.id)
  })
  const ctx = yield* create()
  const read = yield* (yield* ReadTool).init()
  const write = yield* (yield* WriteTool).init()
  const edit = yield* (yield* EditTool).init()
  const patch = yield* (yield* ApplyPatchTool).init()
  return { root, filePath, ctx, create, read, write, edit, patch }
})

describe("workspace partner built-in file tools", () => {
  it.instance(
    "upgrades a legacy notebook on first use without changing project rules or hiding other files",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const ignore = path.join(root, ".redcode/.gitignore")
        fs.mkdirSync(path.dirname(ignore), { recursive: true })
        const rules = "node_modules\r\n/.partner\r\n/RedSpace.md\r\n/souls/"
        fs.writeFileSync(ignore, rules)
        const exclude = path.join(root, ".git/info/exclude")
        fs.writeFileSync(exclude, "# local\r\n/local-only")
        const w = yield* workspace("旧稿\n")
        const files = [WorkspacePartner.brief, ".redcode/.partner-unique.tmp", ".redcode/docs/diary/2026-12.md"]
        const result = yield* git(root, ["check-ignore", "--", ...files, ".redcode/docs/guide.md", ".redcode/other.tmp"])
        expect(result.split(/\r?\n/)).toEqual(files)
        expect(fs.readFileSync(w.filePath, "utf8")).toBe("旧稿\n")
        expect(fs.readFileSync(ignore, "utf8")).toBe(rules)
        const local = fs.readFileSync(exclude, "utf8")
        expect(local).toStartWith("# local\r\n/local-only\r\n")
        expect(local).not.toContain(WorkspacePartner.brief)
        yield* WorkspacePartner.enable(root)
        expect(fs.readFileSync(exclude, "utf8")).toBe(local)

        // An existing V2 window can reach the write guard without a new session.
        fs.writeFileSync(exclude, "# local\n")
        const filePath = w.filePath
        yield* w.read.execute({ filePath }, w.ctx)
        yield* w.edit.execute({ filePath, oldString: "旧稿", newString: "新署名" }, w.ctx)
        expect(fs.readFileSync(filePath, "utf8")).toBe("新署名\n")
        yield* w.write.execute({ filePath: path.join(root, files[2]), content: "故事" }, w.ctx)
        expect((yield* git(root, ["check-ignore", "--", ...files])).split(/\r?\n/)).toEqual(files)
      }),
    { git: true },
  )

  it.instance(
    "seeds a notebook even when config already created its own ignore file",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const ignore = path.join(root, ".redcode/.gitignore")
        fs.mkdirSync(path.dirname(ignore), { recursive: true })
        fs.writeFileSync(ignore, "node_modules\n.gitignore")
        const snapshots = yield* Effect.all([WorkspacePartner.create(root), WorkspacePartner.create(root)], { concurrency: 2 })
        for (const snapshot of snapshots) expect(snapshot.file).toBe(WorkspacePartner.brief)
        expect(fs.readFileSync(path.join(root, WorkspacePartner.brief), "utf8")).toBe(projectScaffold["RedSpace.md"])
        expect(yield* git(root, ["status", "--porcelain"])).toBe("")
        const local = fs.readFileSync(path.join(root, ".git/info/exclude"), "utf8")
        expect(local.split(/\r?\n/).filter((line) => line.startsWith("/.redcode/"))).toHaveLength(3)
      }),
    { git: true },
  )

  it.instance(
    "uses the common Git exclude file for a linked worktree without adding project files",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const tree = path.join(root, "linked")
        yield* git(root, ["worktree", "add", "--detach", tree, "HEAD"])
        fs.mkdirSync(path.join(tree, ".redcode"))
        expect((yield* WorkspacePartner.create(tree)).file).toBe(WorkspacePartner.brief)
        expect(yield* git(tree, ["status", "--porcelain"])).toBe("")
        expect(fs.existsSync(path.join(root, WorkspacePartner.brief))).toBe(false)
        expect(yield* git(root, ["check-ignore", "--", WorkspacePartner.brief])).toBe(WorkspacePartner.brief)
      }),
    { git: true },
  )

  it.instance(
    "does not follow a linked Git info directory or seed an exposed notebook",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const info = path.join(root, ".git/info")
        const other = path.join(root, "other")
        fs.renameSync(info, other)
        fs.symlinkSync(other, info, process.platform === "win32" ? "junction" : "dir")
        const exclude = path.join(other, "exclude")
        fs.writeFileSync(exclude, "# untouched\n")
        fs.mkdirSync(path.join(root, ".redcode"))
        fs.writeFileSync(path.join(root, ".redcode/.gitignore"), "node_modules\n")
        expect((yield* WorkspacePartner.create(root)).file).toBeUndefined()
        expect(fs.readFileSync(exclude, "utf8")).toBe("# untouched\n")
        expect(fs.existsSync(path.join(root, WorkspacePartner.brief))).toBe(false)
      }),
    { git: true },
  )

  it.instance(
    "respects explicit Git exceptions and refuses to adopt a tracked notebook",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const ignore = path.join(root, ".redcode/.gitignore")
        const note = path.join(root, WorkspacePartner.brief)
        fs.mkdirSync(path.dirname(ignore), { recursive: true })
        fs.writeFileSync(ignore, "!/RedSpace.md\n")
        const unavailable = yield* WorkspacePartner.create(root)
        expect(unavailable.file).toBeUndefined()
        expect(WorkspacePartner.reminder(unavailable)).toContain("privacy check failed")
        expect(fs.existsSync(note)).toBe(false)
        fs.writeFileSync(note, "shared\n")
        yield* git(root, ["add", "--", WorkspacePartner.brief])
        fs.writeFileSync(ignore, "*\n")
        const exit = yield* Effect.exit(WorkspacePartner.enable(root))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain("Git already tracks")
        expect(yield* git(root, ["ls-files", "--", WorkspacePartner.brief])).toBe(WorkspacePartner.brief)
        expect(fs.readFileSync(note, "utf8")).toBe("shared\n")
      }),
    { git: true },
  )

  it.instance(
    "keeps a monthly diary local to its main Code workspace and separate from draft history",
    () =>
      Effect.gen(function* () {
        const w = yield* workspace("名字\n\n## 技术交接\n")
        const relative = ".redcode/docs/diary/2026-12.md"
        const filePath = path.join(w.root, relative)
        const input = `*** Begin Patch\n*** Add File: ${relative}\n+第一天\n*** End Patch`
        yield* w.patch.execute({ input }, w.ctx)
        yield* w.read.execute({ filePath }, w.ctx)
        yield* w.edit.execute({ filePath, oldString: "第一天", newString: "第一天\n第二天" }, w.ctx)
        expect(fs.readFileSync(filePath, "utf8")).toBe("第一天\n第二天\n")
        expect(fs.readFileSync(w.filePath, "utf8")).toBe("名字\n\n## 技术交接\n")
        expect(yield* history(w.ctx, { query: "第一天" })).not.toContain("第一天")

        const move = `*** Begin Patch\n*** Update File: ${relative}\n*** Move to: docs/published.md\n@@\n-第一天\n+开头\n*** End Patch`
        expect(Exit.isFailure(yield* Effect.exit(w.patch.execute({ input: move }, w.ctx)))).toBe(true)
        expect(fs.existsSync(path.join(w.root, "docs/published.md"))).toBe(false)
        expect(fs.readFileSync(filePath, "utf8")).toBe("第一天\n第二天\n")

        const child = yield* (yield* Session.Service).create({ parentID: w.ctx.sessionID })
        const other = yield* turn(child.id)
        const next = path.join(w.root, ".redcode/docs/diary/2027-01.md")
        expect(Exit.isFailure(yield* Effect.exit(w.write.execute({ filePath: next, content: "不是主窗" }, other)))).toBe(true)
        expect(fs.existsSync(next)).toBe(false)

        const alias = path.join(w.root, "linked.md")
        fs.linkSync(filePath, alias)
        const edit = `*** Begin Patch\n*** Update File: ${relative}\n@@\n-第一天\n+changed\n*** End Patch`
        expect(Exit.isFailure(yield* Effect.exit(w.patch.execute({ input: edit }, w.ctx)))).toBe(true)
        expect(fs.readFileSync(alias, "utf8")).toBe("第一天\n第二天\n")
      }),
    { git: true },
  )

  it.instance(
    "rejects a tracked diary before a patch touches any file and leaves existing ignore rules alone",
    () =>
      Effect.gen(function* () {
        const root = (yield* TestInstance).directory
        const ignore = path.join(root, ".redcode/.gitignore")
        fs.mkdirSync(path.dirname(ignore), { recursive: true })
        const rules = "/RedSpace.md\n/.partner-*.tmp\n/docs/diary/\n"
        fs.writeFileSync(ignore, rules)
        const w = yield* workspace("名字\n")
        const file = ".redcode/docs/diary/2026-12.md"
        fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true })
        fs.writeFileSync(path.join(root, file), "tracked\n")
        yield* git(root, ["add", "-f", "--", file])
        const input = `*** Begin Patch\n*** Add File: public.md\n+ordinary\n*** Update File: ${file}\n@@\n-tracked\n+private\n*** End Patch`
        const exit = yield* Effect.exit(w.patch.execute({ input }, w.ctx))
        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) expect(Cause.pretty(exit.cause)).toContain(file)
        expect(fs.existsSync(path.join(root, "public.md"))).toBe(false)
        expect(fs.readFileSync(path.join(root, file), "utf8")).toBe("tracked\n")
        expect(yield* git(root, ["ls-files", "--", file])).toBe(file)
        expect(fs.readFileSync(ignore, "utf8")).toBe(rules)
      }),
    { git: true },
  )

  it.instance(
    "writes the opening and technical decisions together and recovers an earlier version",
    () =>
      Effect.gen(function* () {
        const initial = "# RedSpace\n\n## 技术交接\n"
        const w = yield* workspace(initial)
        const filePath = w.filePath
        const other = yield* w.create()
        yield* w.read.execute({ filePath }, other)
        yield* w.read.execute({ filePath }, w.ctx)
        const content = "这里叫我小麦。\n\n## 技术交接\n### 风向\n先看穗尖。[复盘](../docs/wind.md)\n"
        yield* w.write.execute({ filePath, content }, w.ctx)
        expect(fs.readFileSync(filePath, "utf8")).toBe(content)
        expect(Exit.isFailure(yield* Effect.exit(w.write.execute({ filePath, content: "过期稿" }, other)))).toBe(true)
        yield* w.read.execute({ filePath }, other)
        const input = `*** Begin Patch\n*** Update File: ${WorkspacePartner.brief}\n@@\n-这里叫我小麦。\n+这里叫我麦麦。\n*** End Patch`
        yield* w.patch.execute({ input }, other)
        expect(yield* history(other, { query: "小麦" })).toContain(fingerprint(content))
        const next = fs.readFileSync(filePath, "utf8")
        expect(next).toContain("麦麦")
        yield* maintenance({ restore: fingerprint(content), expect: fingerprint(next) })
        expect(fs.readFileSync(filePath, "utf8")).toBe(content)
      }),
    { git: true },
  )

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

})
