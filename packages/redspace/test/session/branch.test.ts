import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Fiber, Layer } from "effect"
import { Session } from "@/session/session"
import { Database } from "@/storage/db"
import { build as outline } from "@/session/outline"
import { SessionChanges } from "../../src/session/changes"
import { SessionBranch, markIslandRows } from "../../src/session/branch"
import { SessionRevert } from "../../src/session/revert"
import { SessionSummary } from "../../src/session/summary"
import { SessionRunState } from "../../src/session/run-state"
import { MessageV2 } from "../../src/session/message-v2"
import { Snapshot } from "../../src/snapshot"
import { writeReceipt } from "../../src/tool/file-lock"
import * as Log from "@redcode-ai/core/util/log"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { provideTmpdirInstance, inDirectory } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { expectSameHistoryWire } from "../lib/history-wire"

void Log.init({ print: false })

const env = Layer.mergeAll(
  Session.defaultLayer,
  SessionBranch.defaultLayer,
  SessionRevert.defaultLayer,
  SessionSummary.defaultLayer,
  SessionRunState.defaultLayer,
  Snapshot.defaultLayer,
  CrossSpawnSpawner.defaultLayer,
)

const it = testEffect(env)

const model = { providerID: ProviderID.make("openai"), modelID: ModelID.make("gpt-4") }
const tokens = { output: 0, input: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } }

// seeding 一律走 appendMessage（写入契约：新建消息必经 appendMessage，裸行的半物化
// 状态会让树模式 walk 断链——见 2b' 实现记录）。
const user = Effect.fn("test.user")(function* (sessionID: SessionID, text?: string) {
  const ssn = yield* Session.Service
  const msg = yield* ssn.appendMessage({
    id: MessageID.ascending(), role: "user" as const, sessionID, agent: "default",
    model, time: { created: Date.now() },
  })
  if (text)
    yield* ssn.updatePart({ id: PartID.ascending(), messageID: msg.id, sessionID, type: "text" as const, text })
  return msg
})

const assistant = Effect.fn("test.assistant")(function* (sessionID: SessionID, parentID: MessageID, dir: string) {
  const ssn = yield* Session.Service
  return yield* ssn.appendMessage({
    id: MessageID.ascending(), role: "assistant" as const, sessionID, mode: "default",
    agent: "default", path: { cwd: dir, root: dir }, cost: 0, tokens,
    modelID: ModelID.make("gpt-4"), providerID: ProviderID.make("openai"), parentID,
    time: { created: Date.now() }, finish: "end_turn",
  })
})

// 同实际中断收尾：保留这次改动的起点、终点和路径。
const edit = Effect.fn("test.edit")(function* (
  sessionID: SessionID,
  messageID: MessageID,
  file: string,
  content: string,
  preHash: string,
  receipt?: ReturnType<typeof writeReceipt>,
) {
  const ssn = yield* Session.Service
  const snapshot = yield* Snapshot.Service
  yield* ssn.updatePart({ id: PartID.ascending(), messageID, sessionID, type: "step-start", snapshot: preHash })
  yield* Effect.promise(() => fs.writeFile(file, content))
  yield* ssn.updatePart({
    sessionID, messageID, id: PartID.ascending(), type: "tool", tool: "write", callID: "write",
    state: { status: "completed", title: path.basename(file), input: {}, metadata: { filepath: file, ...receipt }, output: "ok", time: { start: 0, end: 1 } },
  })
  const after = yield* snapshot.track()
  if (!after) throw new Error("missing end snapshot")
  yield* ssn.updatePart({ id: PartID.ascending(), messageID, sessionID, type: "snapshot", snapshot: after })
  return yield* ssn.updatePart({
    id: PartID.ascending(), messageID, sessionID, type: "patch" as const,
    hash: preHash, files: [file],
  })
})

const stepFinish = Effect.fn("test.stepFinish")(function* (sessionID: SessionID, messageID: MessageID, cost: number) {
  const ssn = yield* Session.Service
  return yield* ssn.updatePart({
    id: PartID.ascending(), messageID, sessionID, type: "step-finish" as const,
    reason: "end_turn", cost,
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
  })
})

/** revert + cleanup：落 revert 标记并立即分岛（真实入口是下一次 prompt，测试里直呼）。 */
const revertAndIsland = Effect.fn("test.revertAndIsland")(function* (
  revert: SessionRevert.Interface,
  sessionID: SessionID,
  messageID: MessageID,
) {
  yield* revert.revert({ sessionID, messageID })
  const info = yield* Session.Service.use((ssn) => ssn.get(sessionID))
  yield* revert.cleanup(info)
})

const detachMap = Effect.fn("test.detachMap")(function* (sessionID: SessionID) {
  const rows = yield* MessageV2.allIncludingDetached({ sessionID })
  return new Map(rows.map((row) => [row.info.id as string, row.detached]))
})

const ids = (messages: MessageV2.WithParts[]) => messages.map((m) => m.info.id as string)

describe("session.branch.versions", () => {
  it.live(
    "lists sibling versions incl. islands with current selection; mid-island users do not aggregate across islands",
    provideTmpdirInstance(
      (dir) =>
        Effect.gen(function* () {
          const ssn = yield* Session.Service
          const revert = yield* SessionRevert.Service
          const branch = yield* SessionBranch.Service

          const sessionID = (yield* ssn.create({})).id

          const u1 = yield* user(sessionID, "q1")
          const a1 = yield* assistant(sessionID, u1.id, dir)
          const u2 = yield* user(sessionID, "q2")
          const a2 = yield* assistant(sessionID, u2.id, dir)
          const u3 = yield* user(sessionID, "q3")
          const a3 = yield* assistant(sessionID, u3.id, dir)

          expect(yield* branch.versions({ sessionID })).toEqual([])
          // revert 到 u2：岛 = [u2, a2, u3, a3]（u3 在岛链中间），新分支 u2' 落在 a1 下
          yield* revertAndIsland(revert, sessionID, u2.id)
          const u2b = yield* user(sessionID, "q2'")
          const a2b = yield* assistant(sessionID, u2b.id, dir)
          const u3b = yield* user(sessionID, "q3'")
          const a3b = yield* assistant(sessionID, u3b.id, dir)

          const groups = yield* branch.versions({ sessionID })
          expect(groups.length).toBe(1)
          expect(groups[0]!.parentID).toBe(a1.id)
          expect(groups[0]!.versions.map((v) => v.messageID)).toEqual([u2.id, u2b.id])
          expect(groups[0]!.current).toBe(u2b.id)
          // 岛链中间的 u3(parentID=a2) 与可见链的 u3b(parentID=a2b) 不同分叉点，
          // 不跨岛聚合：两组都只有单成员，不出现
          expect(groups.some((g) => g.versions.some((v) => v.messageID === u3.id))).toBe(false)
          expect(groups.some((g) => g.versions.some((v) => v.messageID === u3b.id))).toBe(false)

          // 无关消息不可切换
          const err = yield* branch.select({ sessionID, messageID: a1.id }).pipe(Effect.flip)
          expect(err._tag).toBe("InvalidBranch")
          void a2
          void a3
          void a2b
          void a3b
        }),
      { git: false },
    ),
  )

  it.live("groups root versions (re-rooted first message) and reports the undetached one as current", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service

    const sessionID = (yield* ssn.create({})).id

    const u1 = yield* user(sessionID, "q1")
    yield* assistant(sessionID, u1.id, dir)

    // revert 到首条消息：旧根整链弃岛，新分支成为新根（parentID 缺省）
    yield* revertAndIsland(revert, sessionID, u1.id)
    const u1b = yield* user(sessionID, "q1'")
    yield* assistant(sessionID, u1b.id, dir)

    const groups = yield* branch.versions({ sessionID })
    expect(groups.length).toBe(1)
    expect(groups[0]!.parentID).toBeUndefined()
    expect(groups[0]!.versions.map((v) => v.messageID)).toEqual([u1.id, u1b.id])
    expect(groups[0]!.current).toBe(u1b.id)
  }, { git: false }))
})

describe("session.revise", () => {
  it.live("editing the last user creates a sibling without touching local edits, even on switch-back", inDirectory(function* (dir) {
    const sessions = yield* Session.Service
    const branches = yield* SessionBranch.Service
    const service = yield* SessionRevert.Service
    const sessionID = (yield* sessions.create({})).id
    const old = yield* user(sessionID, "original")
    const reply = yield* assistant(sessionID, old.id, dir)
    const file = path.join(dir, "keep.txt")
    const base = yield* Snapshot.Service.use((s) => s.track())
    if (!base) throw new Error("missing snapshot")
    yield* edit(sessionID, reply.id, file, "first", base)
    yield* Effect.promise(() => fs.writeFile(file, "external"))
    const request = { sessionID, messageID: old.id, action: "edit" as const, text: "revised" }
    const next = yield* service.revise(request)
    yield* assistant(sessionID, next.messageID, dir)
    expect((yield* sessions.messages({ sessionID }))[0]?.parts[0]).toMatchObject({ text: "revised" })
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
    expect((yield* Effect.flip(service.revise(request)))._tag).toBe("RevisionConflict")
    yield* branches.select({ sessionID, messageID: old.id })
    expect((yield* sessions.messages({ sessionID }))[0]?.parts[0]).toMatchObject({ text: "original" })
    yield* branches.select({ sessionID, messageID: next.messageID })
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("external")
  }, { git: true }))

  it.live("file-only undo and redo keep the dialogue and reject new local changes", inDirectory(function* (dir) {
    const sessions = yield* Session.Service
    const service = yield* SessionRevert.Service
    const sessionID = (yield* sessions.create({})).id
    const root = yield* user(sessionID, "make a file")
    const reply = yield* assistant(sessionID, root.id, dir)
    const file = path.join(dir, "made.txt")
    const base = yield* Snapshot.Service.use((s) => s.track())
    if (!base) throw new Error("missing snapshot")
    yield* edit(sessionID, reply.id, file, "agent", base)
    const next = yield* user(sessionID, "thanks")
    const target = { sessionID, messageID: root.id }
    const undo = service.revise({ ...target, action: "undo-files" })
    const redo = service.revise({ ...target, action: "restore-files" })
    yield* undo
    expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
    expect(ids(yield* sessions.messages({ sessionID }))).toEqual([root.id, reply.id, next.id])
    expect((yield* sessions.get(sessionID)).revert).toBeUndefined()
    expect((yield* Effect.flip(undo))._tag).toBe("RevisionConflict")
    yield* Effect.promise(() => fs.writeFile(file, "mine"))
    expect((yield* Effect.flip(redo))._tag).toBe("SnapshotRestoreError")
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("mine")
    yield* Effect.promise(() => fs.unlink(file))
    yield* redo
    expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("agent")
    yield* undo
    yield* service.revert(target)
    yield* service.unrevert({ sessionID })
    expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
  }, { git: true }))

  for (const phase of ["before", "after"]) {
    it.live(`keeps an editor save ${phase} a tool write inside the same snapshot pair`, inDirectory(function* (dir) {
      const sessionID = (yield* Session.Service.use((s) => s.create({}))).id
      const turn = yield* user(sessionID, "change the status")
      const reply = yield* assistant(sessionID, turn.id, dir)
      const file = path.join(dir, "plan.txt")
      yield* Effect.promise(() => fs.writeFile(file, "10 draft"))
      const base = yield* Snapshot.Service.use((s) => s.track())
      if (!base) throw new Error("missing snapshot")
      const budget = phase === "before" ? 20 : 10
      const receipt = writeReceipt(base, `${budget} draft`, `${budget} ready`)
      yield* edit(sessionID, reply.id, file, "20 ready", base, receipt)
      const service = yield* SessionRevert.Service
      const input = { sessionID, messageID: turn.id }
      const error = yield* Effect.flip(service.revise({ ...input, action: "undo-files" }))
      expect(error).toMatchObject({ _tag: "SnapshotRestoreError", file: "plan.txt" })
      expect((yield* Effect.flip(service.revert(input)))._tag).toBe("SnapshotRestoreError")
      expect(yield* Effect.promise(() => fs.readFile(file, "utf8"))).toBe("20 ready")
    }, { git: true }))
  }

  it.live("a foreign edit during the same step cannot be undone as an agent file", inDirectory(function* (dir) {
    const sessions = yield* Session.Service
    const snap = yield* Snapshot.Service
    const service = yield* SessionRevert.Service
    const sessionID = (yield* sessions.create({})).id
    const root = yield* user(sessionID, "write one")
    const reply = yield* assistant(sessionID, root.id, dir)
    const one = path.join(dir, "one")
    const other = path.join(dir, "other")
    const ids = { sessionID, messageID: reply.id }
    const before = yield* snap.track()
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "step-start", snapshot: before })
    yield* Effect.promise(() => fs.writeFile(one, "agent"))
    yield* sessions.updatePart({
      ...ids, id: PartID.ascending(), type: "tool", tool: "write", callID: "write",
      state: { status: "completed", title: "one", input: {}, metadata: { filepath: one }, output: "ok", time: { start: 0, end: 1 } },
    })
    yield* Effect.promise(() => fs.writeFile(other, "another window"))
    const { hash, patch } = yield* snap.finish(before)
    if (!hash || !patch) throw new Error("missing snapshot")
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "snapshot", snapshot: hash })
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "patch", ...patch })
    const action = service.revise({ sessionID, messageID: root.id, action: "undo-files" })
    expect((yield* Effect.flip(action))._tag).toBe("SnapshotRestoreError")
    expect(yield* Effect.promise(() => fs.readFile(other, "utf8"))).toBe("another window")
    expect(yield* Effect.promise(() => fs.readFile(one, "utf8"))).toBe("agent")
  }, { git: true }))

  it.live("latest edits come from settled tool receipts, not snapshots or the last chat turn", inDirectory(function* (dir) {
    const sessions = yield* Session.Service
    const summary = yield* SessionSummary.Service
    const sessionID = (yield* sessions.create({})).id
    const receipt = Effect.fnUntraced(function* (messageID: MessageID, tool: string, metadata: Record<string, unknown>) {
      yield* sessions.updatePart({
        sessionID, messageID, id: PartID.ascending(), type: "tool", tool, callID: "call",
        state: { status: "completed", title: "", input: {}, metadata, output: "ok", time: { start: 0, end: 1 } },
      })
    })
    const old = yield* user(sessionID, "first")
    yield* receipt((yield* assistant(sessionID, old.id, dir)).id, "write", { filepath: path.join(dir, "old"), exists: false })
    const root = yield* user(sessionID, "change")
    const reply = yield* assistant(sessionID, root.id, dir)
    const a = path.join(dir, "a.ts")
    const patch = "@@ -1 +1 @@\n-old\n+agent\n"
    yield* receipt(reply.id, "edit", { diff: patch, filediff: { file: a, patch, additions: 1, deletions: 1 } })
    yield* receipt((yield* assistant(sessionID, root.id, dir)).id, "apply_patch", {
      files: [{ filePath: path.join(dir, "b.ts"), type: "add", patch: "@@ -0,0 +1 @@\n+b\n", additions: 1, deletions: 0 }],
    })
    yield* Effect.promise(() => fs.writeFile(a, "external"))
    const chat = yield* user(sessionID, "no changes")
    const last = yield* assistant(sessionID, chat.id, dir)
    yield* receipt(last.id, "write", { blocked: true, filepath: path.join(dir, "blocked") })
    yield* sessions.updatePart({ sessionID, messageID: last.id, id: PartID.ascending(), type: "patch", hash: "x", files: [path.join(dir, "foreign")] })
    const input = { sessionID, scope: "latest" as const }
    expect((yield* summary.diff({ ...input, patch: false })).map((item) => [item.file, item.patch])).toEqual([
      ["a.ts", undefined], ["b.ts", undefined],
    ])
    expect(yield* summary.diff({ ...input, file: "a.ts" })).toMatchObject([{ patch, additions: 1, deletions: 1 }])
    markIslandRows((yield* sessions.messages({ sessionID })).slice(2))
    expect((yield* summary.diff(input)).map((item) => item.file)).toEqual(["old"])
  }, { git: true }))
})

describe("session.branch.select", () => {
  it.live("legacy text-only snapshots never own a file created while chatting", inDirectory(function* (dir) {
    const sessions = yield* Session.Service
    const snapshot = yield* Snapshot.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service
    const sessionID = (yield* sessions.create({})).id
    const first = yield* user(sessionID, "first")
    yield* assistant(sessionID, first.id, dir)
    yield* revertAndIsland(revert, sessionID, first.id)
    const second = yield* user(sessionID, "second")
    const ids = { sessionID, messageID: (yield* assistant(sessionID, second.id, dir)).id }
    const file = path.join(dir, "manual.md")
    const read = Effect.promise(() => fs.readFile(file, "utf8"))
    const before = yield* snapshot.track()
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "step-start", snapshot: before })
    yield* Effect.promise(() => fs.writeFile(file, "my draft"))
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "text", text: "hello" })
    const { hash, patch } = yield* snapshot.finish(before)
    if (!hash || !patch) throw new Error("missing legacy patch")
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "step-finish", snapshot: hash, reason: "stop", cost: 0, tokens })
    yield* sessions.updatePart({ ...ids, id: PartID.ascending(), type: "patch", ...patch })
    yield* branch.select({ sessionID, messageID: first.id })
    expect(yield* read).toBe("my draft")
    yield* Effect.promise(() => fs.writeFile(file, "my revision"))
    yield* branch.select({ sessionID, messageID: second.id })
    expect(yield* read).toBe("my revision")
    yield* revert.revert({ sessionID, messageID: second.id })
    expect(yield* read).toBe("my revision")
    yield* revert.unrevert({ sessionID })
    expect(yield* read).toBe("my revision")
  }, { git: true }))

  it.live("concurrent selections leave only one visible branch and its files", inDirectory(function* (dir) {
    const sessions = yield* Session.Service
    const branch = yield* SessionBranch.Service
    const revert = yield* SessionRevert.Service
    const snap = yield* Snapshot.Service
    const sessionID = (yield* sessions.create({})).id
    const fork = Effect.fnUntraced(function* (name: string) {
      const root = yield* user(sessionID, name)
      const reply = yield* assistant(sessionID, root.id, dir)
      const before = yield* snap.track()
      if (!before) throw new Error("missing snapshot")
      yield* edit(sessionID, reply.id, path.join(dir, name), name, before)
      yield* revertAndIsland(revert, sessionID, root.id)
      return { sessionID, messageID: root.id }
    })
    const a = yield* fork("a.txt")
    const b = yield* fork("b.txt")
    const third = yield* user(sessionID, "third version")
    yield* assistant(sessionID, third.id, dir)
    yield* Effect.all([branch.select(a), branch.select(b)], { concurrency: 2 })
    const visible = (yield* sessions.messages({ sessionID })).filter((row) => row.info.role === "user")
    expect(visible).toHaveLength(1)
    expect(yield* Effect.promise(() => Bun.file(path.join(dir, "a.txt")).exists())).toBe(visible[0]?.info.id === a.messageID)
    expect(yield* Effect.promise(() => Bun.file(path.join(dir, "b.txt")).exists())).toBe(visible[0]?.info.id === b.messageID)
  }, { git: true }))

  it.live("switches between root versions and keeps the single-visible-chain invariant", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service

    const sessionID = (yield* ssn.create({})).id
    const changes = (after: number) =>
      SessionChanges.page({ sessionID, after, limit: 64, now: Date.now(), config: SessionChanges.resolve() })

    const u1 = yield* user(sessionID, "q1")
    const a1 = yield* assistant(sessionID, u1.id, dir)
    const beforeRevert = changes(-1).latest
    yield* revertAndIsland(revert, sessionID, u1.id)
    expect(changes(beforeRevert)).toMatchObject({ reset: true, changes: [] })
    const u1b = yield* user(sessionID, "q1'")
    const a1b = yield* assistant(sessionID, u1b.id, dir)

    const snap = yield* Snapshot.Service
    const before = yield* snap.track()
    expect(before).toBeDefined()
    const file = path.join(dir, "new-branch.txt")
    yield* edit(sessionID, a1b.id, file, "new branch", before!)

    const beforeSwitch = changes(-1).latest
    expect((yield* branch.versions({ sessionID }))[0]!.current).toBe(u1b.id)
    // 旧根有快照但没有 patch，仍要撤销新根创建的文件。
    yield* branch.select({ sessionID, messageID: u1.id })
    expect(yield* Effect.promise(() => Bun.file(file).exists())).toBe(false)
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1.id, a1.id].map(String))
    let detached = yield* detachMap(sessionID)
    expect(detached.get(u1.id)).toBe(false)
    expect(detached.get(a1.id)).toBe(false)
    expect(detached.get(u1b.id)).toBe(true)
    expect(detached.get(a1b.id)).toBe(true)
    expect((yield* branch.versions({ sessionID }))[0]!.current).toBe(u1.id)

    // 切回新根：往返
    yield* branch.select({ sessionID, messageID: u1b.id })
    expect((yield* branch.versions({ sessionID }))[0]!.current).toBe(u1b.id)
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("new branch")
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1b.id, a1b.id].map(String))
    detached = yield* detachMap(sessionID)
    expect(detached.get(u1b.id)).toBe(false)
    expect(detached.get(u1.id)).toBe(true)

    // An offline reader returns to the same selected root, but IDs from the intermediate
    // branch remain directly readable. Its old watermark must require a display snapshot.
    expect(changes(beforeSwitch)).toMatchObject({ reset: true, changes: [] })

    // 幂等：目标已是当前版本 → 原样返回
    const current = changes(-1).latest
    yield* branch.select({ sessionID, messageID: u1b.id })
    expect(changes(current)).toMatchObject({ reset: false, changes: [] })
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1b.id, a1b.id].map(String))
  }, { git: true }))

  it.live("switches a mid-chain fork by rewriting the parent pointer; pointer survives reads", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service

    const info = yield* ssn.create({})
    const sessionID = info.id

    const u1 = yield* user(sessionID, "q1")
    const a1 = yield* assistant(sessionID, u1.id, dir)
    const u2 = yield* user(sessionID, "q2")
    const a2 = yield* assistant(sessionID, u2.id, dir)

    const history = yield* Effect.acquireRelease(
      Effect.sync(() => MessageV2.createHistoryReader(sessionID)),
      (reader) => Effect.sync(() => reader.dispose()),
    )
    const checkProviderWire = Effect.fnUntraced(function* () {
      const baseline = yield* MessageV2.filterCompactedEffect(sessionID)
      const incremental = yield* MessageV2.filterCompactedEffect(sessionID, history)
      yield* Effect.promise(() => expectSameHistoryWire(baseline, incremental))
    })
    const outlineTurns = () => {
      const current = outline(sessionID)
      expect(current).toEqual(Database.transaction(() => outline(sessionID)))
      return current.entries.map((turn) => turn.messageID)
    }
    expect(outlineTurns()).toEqual([u1.id, u2.id])
    yield* checkProviderWire()
    yield* revertAndIsland(revert, sessionID, u2.id)
    expect(outlineTurns()).toEqual([u1.id])
    yield* checkProviderWire()
    const u2b = yield* user(sessionID, "q2'")
    const a2b = yield* assistant(sessionID, u2b.id, dir)

    expect(outlineTurns()).toEqual([u1.id, u2b.id])
    yield* checkProviderWire()

    // 分叉点父指针 a1.selectedChildID 现指 u2b
    const rows = yield* MessageV2.allIncludingDetached({ sessionID })
    const a1Row = rows.find((row) => row.info.id === a1.id)!
    expect(a1Row.info.role === "assistant" ? a1Row.info.selectedChildID : undefined).toBe(u2b.id)

    yield* branch.select({ sessionID, messageID: u2.id })
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1.id, a1.id, u2.id, a2.id].map(String))
    expect(outlineTurns()).toEqual([u1.id, u2.id])
    yield* checkProviderWire()
    // 指针已改写，且改写经平面读仍正确（page 层排除岛行）
    const rows2 = yield* MessageV2.allIncludingDetached({ sessionID })
    const a1Row2 = rows2.find((row) => row.info.id === a1.id)!
    expect(a1Row2.info.role === "assistant" ? a1Row2.info.selectedChildID : undefined).toBe(u2.id)

    yield* branch.select({ sessionID, messageID: u2b.id })
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1.id, a1.id, u2b.id, a2b.id].map(String))
    expect(outlineTurns()).toEqual([u1.id, u2b.id])
    yield* checkProviderWire()
  }, { git: false }))

  it.live("restores files: undo current suffix patches to fork point, checkout island end state", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const snap = yield* Snapshot.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service

    const sessionID = (yield* ssn.create({})).id
    const file = path.join(dir, "f.txt")

    yield* Effect.promise(() => fs.writeFile(file, "v0"))
    const h0 = yield* snap.track()
    expect(h0).toBeDefined()

    const u1 = yield* user(sessionID, "q1")
    const a1 = yield* assistant(sessionID, u1.id, dir)
    // 旧分支的「编辑」：f.txt v0 → v1，patch 记改动前 tree h0
    yield* edit(sessionID, a1.id, file, "v1", h0!)

    // revert + 分岛：岛快照 = revert 时刻盘面（f=v1）
    yield* revertAndIsland(revert, sessionID, u1.id)
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("v0")

    // 新分支的「编辑」：f.txt v0 → v2，patch 记改动前 tree h0（分叉点盘面）
    const u1b = yield* user(sessionID, "q1'")
    const a1b = yield* assistant(sessionID, u1b.id, dir)
    yield* edit(sessionID, a1b.id, file, "v2", h0!)
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("v2")

    yield* Effect.promise(() => fs.writeFile(file, "manual"))
    expect((yield* Effect.flip(branch.select({ sessionID, messageID: u1.id })))._tag).toBe("SnapshotRestoreError")
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("manual")
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1b.id, a1b.id].map(String))
    yield* Effect.promise(() => fs.writeFile(file, "v2"))

    // 切回旧分支：先退新分支 patch（v2 → v0），再取岛末态（v0 → v1）
    yield* branch.select({ sessionID, messageID: u1.id })
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("v1")
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1.id, a1.id].map(String))

    // 切回新分支：退旧分支 patch（v1 → v0），取新分支岛末态（v0 → v2）
    yield* branch.select({ sessionID, messageID: u1b.id })
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("v2")
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1b.id, a1b.id].map(String))
  }, { git: true }))

  it.live("switching to a legacy island without a snapshot preserves edits and new files on disk", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service

    const sessionID = (yield* ssn.create({})).id
    const file = path.join(dir, "f.txt")
    yield* Effect.promise(() => fs.writeFile(file, "v9"))

    const u1 = yield* user(sessionID, "q1")
    const a1 = yield* assistant(sessionID, u1.id, dir)

    // 模拟 2d 时代存量岛：只打 detached，无 islandSnapshot
    yield* revert.revert({ sessionID, messageID: u1.id })
    yield* Effect.sync(() => markIslandRows([{ info: u1 }, { info: a1 }]))
    yield* Session.Service.use((ssn) => ssn.clearRevert(sessionID))

    const u1b = yield* user(sessionID, "q1'")
    const a1b = yield* assistant(sessionID, u1b.id, dir)
    const snap = yield* Snapshot.Service
    const before = yield* snap.track()
    expect(before).toBeDefined()
    const added = path.join(dir, "added.txt")
    yield* edit(sessionID, a1b.id, file, "current branch", before!)
    yield* edit(sessionID, a1b.id, added, "new file", before!)
    yield* Effect.promise(() => fs.appendFile(file, " + manual edit"))

    yield* branch.select({ sessionID, messageID: u1.id })
    expect(ids(yield* ssn.messages({ sessionID }))).toEqual([u1.id, a1.id].map(String))
    expect(yield* Effect.promise(() => fs.readFile(file, "utf-8"))).toBe("current branch + manual edit")
    expect(yield* Effect.promise(() => fs.readFile(added, "utf-8"))).toBe("new file")
  }, { git: true }))

  it.live("usage rolls back on switch-away (Removed projector) and is re-credited on switch-back", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service

    const sessionID = (yield* ssn.create({})).id

    const u1 = yield* user(sessionID, "q1")
    const a1 = yield* assistant(sessionID, u1.id, dir)
    yield* stepFinish(sessionID, a1.id, 1)
    expect((yield* ssn.get(sessionID)).cost).toBe(1)

    yield* revertAndIsland(revert, sessionID, u1.id)
    // 弃岛：Removed 投影器按 -1 回冲
    expect((yield* ssn.get(sessionID)).cost).toBe(0)

    const u1b = yield* user(sessionID, "q1'")
    const a1b = yield* assistant(sessionID, u1b.id, dir)
    void a1b

    yield* branch.select({ sessionID, messageID: u1.id })
    // 切回补记：+1
    expect((yield* ssn.get(sessionID)).cost).toBe(1)

    yield* branch.select({ sessionID, messageID: u1b.id })
    expect((yield* ssn.get(sessionID)).cost).toBe(0)
  }, { git: false }))

  it.live("rejects while a run is busy and while a revert marker is pending", inDirectory(function* (dir) {
    const ssn = yield* Session.Service
    const revert = yield* SessionRevert.Service
    const branch = yield* SessionBranch.Service
    const state = yield* SessionRunState.Service

    const sessionID = (yield* ssn.create({})).id
    const u1 = yield* user(sessionID, "q1")
    const a1 = yield* assistant(sessionID, u1.id, dir)
    void a1

    // busy：runner 占用中 → SessionBusyError
    const fiber = yield* state
      .ensureRunning(
        sessionID,
        Effect.succeed(undefined as unknown as MessageV2.WithParts),
        Effect.never,
      )
      .pipe(Effect.forkChild)
    yield* pollWithTimeout(
      Effect.map(state.isBusy(sessionID), (busy) => (busy ? true : undefined)),
      "session runner never became busy",
    )
    const busy = yield* branch.select({ sessionID, messageID: u1.id }).pipe(Effect.flip)
    expect(busy._tag).toBe("SessionBusyError")
    yield* state.cancel(sessionID)
    yield* Fiber.interrupt(fiber)

    // 活跃 revert 标记（未 cleanup）→ RevertPending
    yield* revert.revert({ sessionID, messageID: u1.id })
    const pending = yield* branch.select({ sessionID, messageID: u1.id }).pipe(Effect.flip)
    expect(pending._tag).toBe("RevertPending")
    yield* ssn.clearRevert(sessionID)
  }, { git: false }))
})
