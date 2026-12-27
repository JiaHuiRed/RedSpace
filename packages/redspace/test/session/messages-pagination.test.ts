import { HistoryParts } from "../../src/session/history-parts"
import { describe, expect, test } from "bun:test"
import { Effect, Option } from "effect"
import { Session as SessionNs } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { markIslandRows } from "../../src/session/branch"
import { MessageID, PartID, type SessionID } from "../../src/session/schema"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { NotFoundError } from "@/storage/storage"
import * as Log from "@redcode-ai/core/util/log"
import { testEffect } from "../lib/effect"
import { expectSameHistoryWire } from "../lib/history-wire"
import { Database } from "@/storage/db"
import { PartTable } from "@/session/session.sql"
import { eq } from "drizzle-orm"

void Log.init({ print: false })

const it = testEffect(SessionNs.defaultLayer)

const withSession = <A, E, R>(
  fn: (input: { session: SessionNs.Interface; sessionID: SessionID }) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})
      return { session, sessionID: created.id }
    }),
    fn,
    (input) => input.session.remove(input.sessionID).pipe(Effect.ignore),
  )

// Helper functions using Effect.gen
const fill = Effect.fn("Test.fill")(function* (
  sessionID: SessionID,
  count: number,
  // Keep seeded turns before a reply created immediately after fill(), even on a fast clock.
  time = (i: number) => i + 1,
) {
  const session = yield* SessionNs.Service
  const ids = [] as MessageID[]
  for (let i = 0; i < count; i++) {
    const id = MessageID.ascending()
    ids.push(id)
    yield* session.updateMessage({
      id,
      sessionID,
      role: "user",
      time: { created: time(i) },
      agent: "test",
      model: { providerID: "test", modelID: "test" },
      tools: {},
      mode: "",
    } as unknown as MessageV2.Info)
    yield* session.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text: `m${i}`,
    })
  }
  return ids
})

const historyReader = (sessionID: SessionID) =>
  Effect.acquireRelease(
    Effect.sync(() => MessageV2.createHistoryReader(sessionID)),
    (reader) => Effect.sync(() => reader.dispose()),
  )

const expectHistoryMatch = Effect.fnUntraced(function* (
  sessionID: SessionID,
  reader: ReturnType<typeof MessageV2.createHistoryReader>,
) {
  const baseline = yield* MessageV2.filterCompactedEffect(sessionID)
  const incremental = yield* MessageV2.filterCompactedEffect(sessionID, reader)
  expect(incremental).toEqual(baseline)
  yield* Effect.promise(() => expectSameHistoryWire(baseline, incremental))
  return incremental
})

const addUser = Effect.fn("Test.addUser")(function* (sessionID: SessionID, text?: string) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
    tools: {},
    mode: "",
  } as unknown as MessageV2.Info)
  if (text) {
    yield* session.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text,
    })
  }
  return id
})

const addAssistant = Effect.fn("Test.addAssistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  opts?: { summary?: boolean; finish?: string; error?: MessageV2.Assistant["error"] },
) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID,
    role: "assistant",
    time: { created: Date.now() },
    parentID,
    modelID: ModelID.make("test"),
    providerID: ProviderID.make("test"),
    mode: "",
    agent: "default",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    summary: opts?.summary,
    finish: opts?.finish,
    error: opts?.error,
  } as unknown as MessageV2.Info)
  return id
})

// 261114 Red 走 appendMessage 接线契约的 seeding（对照 addUser/addAssistant 的
// 裸 updateMessage）：review finding 1 的 DB 回归要验「落库行自带树父」。
const appendUser = Effect.fn("Test.appendUser")(function* (
  sessionID: SessionID,
  text?: string,
  delivery?: MessageV2.User["delivery"],
) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.appendMessage({
    id,
    sessionID,
    role: "user",
    time: { created: Date.now() },
    agent: "test",
    delivery,
    model: { providerID: "test", modelID: "test" },
    tools: {},
    mode: "",
  } as unknown as MessageV2.Info)
  if (text) {
    yield* session.updatePart({
      id: PartID.ascending(),
      sessionID,
      messageID: id,
      type: "text",
      text,
    })
  }
  return id
})

const appendAssistant = Effect.fn("Test.appendAssistant")(function* (sessionID: SessionID, parentID: MessageID) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.appendMessage({
    id,
    sessionID,
    role: "assistant",
    time: { created: Date.now() },
    parentID,
    modelID: ModelID.make("test"),
    providerID: ProviderID.make("test"),
    mode: "",
    agent: "default",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  } as unknown as MessageV2.Info)
  return id
})

const addCompactionPart = Effect.fn("Test.addCompactionPart")(function* (
  sessionID: SessionID,
  messageID: MessageID,
  tailStartID?: MessageID,
) {
  const session = yield* SessionNs.Service
  yield* session.updatePart({
    id: PartID.ascending(),
    sessionID,
    messageID,
    type: "compaction",
    auto: true,
    tail_start_id: tailStartID,
  } as any)
})

describe("MessageV2.page", () => {
  it.instance("pages backward with opaque cursors", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 6)

        const a = yield* MessageV2.page({ sessionID, limit: 2 })
        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(a.items.every((item) => item.parts.length === 1)).toBe(true)
        expect(a.more).toBe(true)
        expect(a.cursor).toBeTruthy()

        const b = yield* MessageV2.page({ sessionID, limit: 2, before: a.cursor! })
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(-4, -2))
        expect(b.more).toBe(true)
        expect(b.cursor).toBeTruthy()

        const c = yield* MessageV2.page({ sessionID, limit: 2, before: b.cursor! })
        expect(c.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
        expect(c.more).toBe(false)
        expect(c.cursor).toBeUndefined()
      }),
    ),
  )

  it.instance("prompt trims completed edit previews only and isolates cached full reads", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const uid = yield* addUser(sessionID, "hello")
        const aid = yield* addAssistant(sessionID, uid)
        const diff = "+内容".repeat(4000)
        const metadata = { diff, filediff: { file: "a", patch: diff }, diagnostics: { a: [diff] }, output: "partial" }
        const common = { sessionID, messageID: aid, type: "tool" as const, tool: "edit" }
        const state = { input: { filePath: "a" }, metadata, time: { start: 1, end: 2 } }
        yield* session.updatePart({
          ...common, id: PartID.ascending(), callID: "success",
          state: { ...state, status: "completed", title: "done", output: "ok" },
        })
        yield* session.updatePart({
          ...common, id: PartID.ascending(), callID: "failure",
          state: { ...state, status: "error", error: "interrupted" },
        })
        yield* session.updatePart({
          ...common, id: PartID.ascending(), callID: "file-only", tool: "write",
          state: { ...state, status: "completed", metadata: { filediff: metadata.filediff }, title: "done", output: "ok" },
        })
        const history = new HistoryParts(sessionID)
        const read = Effect.fnUntraced(function* (projection?: "prompt") {
          return (yield* MessageV2.page({ sessionID, limit: 2, history, projection })).items.at(-1)!.parts
        })
        const before = yield* read()
        const slim = yield* read("prompt")
        expect(slim[0]).toMatchObject({ callID: "success", state: { output: "ok", metadata: { output: "partial" } } })
        expect(JSON.stringify(slim[0])).not.toContain(diff)
        expect(slim[1]).toEqual(before[1])
        expect(JSON.stringify(before[2])).toContain(diff)
        expect(slim[2]).toMatchObject({ callID: "file-only", state: { metadata: {}, output: "ok" } })
        expect(JSON.stringify(slim[2])).not.toContain(diff)
        expect(JSON.stringify(slim[1])).toContain(diff)
        expect(JSON.stringify(before[0])).toContain(diff)
        expect(yield* read()).toEqual(before)
        history.dispose()
      }),
    ),
  )

  it.instance("prompt projection omits user diff patches while preserving page semantics", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 3)
        const assistantID = yield* addAssistant(sessionID, ids[2]!, { summary: true })
        const messages = yield* session.messages({ sessionID })
        const target = messages.findLast((item) => item.info.id === ids[2]!)
        expect(target).toBeDefined()
        const patch = "LARGE-PATCH-".repeat(32 * 1024)
        yield* session.updateMessage({
          ...target!.info,
          summary: {
            diffs: [{ file: "large.ts", before: "", after: "+next", additions: 1, deletions: 0, patch }],
          },
        } as unknown as MessageV2.Info)

        const full = yield* MessageV2.page({ sessionID, limit: 3 })
        const slim = yield* MessageV2.page({ sessionID, limit: 3, projection: "prompt" })
        expect(slim.items.map((item) => item.info.id)).toEqual(full.items.map((item) => item.info.id))
        expect(slim.items.map((item) => item.info.id)).toEqual([ids[1], ids[2], assistantID])
        expect(slim.more).toBe(full.more)
        expect(slim.cursor).toBe(full.cursor)

        const fullUser = full.items.find((item) => item.info.id === ids[2]!)!
        const slimUser = slim.items.find((item) => item.info.id === ids[2]!)!
        expect(fullUser.info.role).toBe("user")
        expect(slimUser.info.role).toBe("user")
        expect((fullUser.info as MessageV2.User).summary?.diffs?.[0]?.patch).toBe(patch)
        expect((slimUser.info as MessageV2.User).summary?.diffs).toBeUndefined()
        const { summary: _fullSummary, ...fullRest } = fullUser.info
        const { summary: _slimSummary, ...slimRest } = slimUser.info
        expect(slimRest).toEqual(fullRest)
        expect(slim.items.find((item) => item.info.id === assistantID)?.info.summary).toBe(true)

        const fullNext = yield* MessageV2.page({ sessionID, limit: 3, before: full.cursor })
        const slimNext = yield* MessageV2.page({ sessionID, limit: 3, before: slim.cursor, projection: "prompt" })
        expect(slimNext.items.map((item) => item.info.id)).toEqual(fullNext.items.map((item) => item.info.id))
      }),
    ),
  )

  it.instance("returns empty items for session with no messages", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const result = yield* MessageV2.page({ sessionID, limit: 10 })
        expect(result.items).toEqual([])
        expect(result.more).toBe(false)
        expect(result.cursor).toBeUndefined()
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent session", () =>
    Effect.gen(function* () {
      const fake = "non-existent-session" as SessionID
      const error = yield* Effect.flip(MessageV2.page({ sessionID: fake, limit: 10 }))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Session not found: ${fake}`)
    }),
  )

  it.instance("returns the full ordered page without a cursor at or above the exact limit", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 10)

        for (const limit of [ids.length, 100]) {
          const result = yield* MessageV2.page({ sessionID, limit })
          expect(result.items.map((item) => item.info.id)).toEqual(ids)
          expect(result.more).toBe(false)
          expect(result.cursor).toBeUndefined()
        }
      }),
    ),
  )

  it.instance("limit of 1 returns single newest message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 5)

        const result = yield* MessageV2.page({ sessionID, limit: 1 })
        expect(result.items).toHaveLength(1)
        expect(result.items[0].info.id).toBe(ids[ids.length - 1])
        expect(result.more).toBe(true)
      }),
    ),
  )

  it.instance("accepts cursors from fractional timestamps", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 4, (i: number) => 1000.5 + i)

        const a = yield* MessageV2.page({ sessionID, limit: 2 })
        const b = yield* MessageV2.page({ sessionID, limit: 2, before: a.cursor! })

        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
      }),
    ),
  )

  it.instance("pages same-timestamp messages by id in both directions", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 4, () => 1000)

        const a = yield* MessageV2.page({ sessionID, limit: 2 })
        expect(a.items.map((item) => item.info.id)).toEqual(ids.slice(-2))
        expect(a.more).toBe(true)

        const b = yield* MessageV2.page({ sessionID, limit: 2, before: a.cursor! })
        expect(b.items.map((item) => item.info.id)).toEqual(ids.slice(0, 2))
        expect(b.more).toBe(false)

        const c = yield* MessageV2.page({
          sessionID,
          limit: 2,
          after: MessageV2.cursor.encode({ time: 1000, id: ids[0]! }),
          direction: "newer",
        })
        expect(c.items.map((item) => item.info.id)).toEqual(ids.slice(1, 3))
        expect(c.more).toBe(true)
        const d = yield* MessageV2.page({ sessionID, limit: 2, after: c.cursor!, direction: "newer" })
        expect(d.items.map((item) => item.info.id)).toEqual(ids.slice(3))
        expect(d.more).toBe(false)
      }),
    ),
  )
})

describe("MessageV2.stream", () => {
  // 261017 Red 原生压缩把过滤下推到分页层：整页都被覆盖时不能当成流结束。
  it.instance("streams newest first across pages even when one page is filtered out", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 60)
        const all = Array.from(MessageV2.stream(sessionID))
        expect(all.map((item) => item.info.id)).toEqual(ids.toReversed())

        const hidden = new Set(ids.slice(-50))
        const items = Array.from(MessageV2.stream(sessionID, (info) => !hidden.has(info.id)))
        expect(items.map((item) => item.info.id)).toEqual(ids.slice(0, 10).reverse())
        const reader = yield* historyReader(sessionID)
        expect(Array.from(MessageV2.streamUncovered(sessionID, hidden, reader))).toEqual(items)

        // An entire read can also consist of discarded branches. The older
        // anchor and uncovered turns must still be returned on a warm read.
        markIslandRows(all.slice(0, 50))
        hidden.clear()
        hidden.add(ids[5]!)
        const expected = items.filter((item) => !hidden.has(item.info.id))
        expect(Array.from(MessageV2.streamUncovered(sessionID, hidden, reader))).toEqual(expected)
      }),
    ),
  )

  // 261017 Red 过滤只影响返回项，不能影响游标推进：被跳过的消息同样占翻页位置。
  it.instance("page keeps the cursor on the raw slice when filtering", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 6)
        const hidden = new Set([ids[4]])
        const filter = (info: MessageV2.Info) => !hidden.has(info.id)

        const first = yield* MessageV2.page({ sessionID, limit: 3, filter })
        expect(first.items.map((item) => item.info.id)).toEqual([ids[3], ids[5]])
        expect(first.more).toBe(true)

        const second = yield* MessageV2.page({ sessionID, limit: 3, before: first.cursor!, filter })
        expect(second.items.map((item) => item.info.id)).toEqual([ids[0], ids[1], ids[2]])
        expect(second.more).toBe(false)
      }),
    ),
  )

  it.instance("yields nothing for empty session", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const items = Array.from(MessageV2.stream(sessionID))
        expect(items).toHaveLength(0)
      }),
    ),
  )

  it.instance("yields a single message synchronously and then ends", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const [id] = yield* fill(sessionID, 1)

        const gen = MessageV2.stream(sessionID)
        expect(gen.next()).toMatchObject({ done: false, value: { info: { id } } })
        expect(gen.next().done).toBe(true)
      }),
    ),
  )
})

describe("MessageV2.get", () => {
  it.instance("fails with NotFoundError for non-existent message", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const messageID = MessageID.ascending()
        const error = yield* Effect.flip(MessageV2.get({ sessionID, messageID }))
        expect(error).toBeInstanceOf(NotFoundError)
        expect(error.message).toBe(`Message not found: ${messageID}`)
      }),
    ),
  )

  it.instance("returns assistant message with correct role", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const uid = yield* addUser(sessionID, "hello")
        const aid = yield* addAssistant(sessionID, uid)

        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: aid,
          type: "text",
          text: "response",
        })

        const result = yield* MessageV2.get({ sessionID, messageID: aid })
        expect(result.info.role).toBe("assistant")
        expect(result.parts).toHaveLength(1)
        expect((result.parts[0] as MessageV2.TextPart).text).toBe("response")
      }),
    ),
  )
})

describe("Session.messages", () => {
  it.instance("returns all messages in chronological order across pages", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 55)
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual(ids)
      }),
    ),
  )

  // 261114 Red 消息树分支（Phase 1）：无分支数据读出即线性序，且不派生任何树字段
  //   （读侧零变更，物化是 Phase 2 写入契约）；带显式分支字段的数据只返回选中链。
  it.instance("keeps branchless history byte-identical without deriving tree fields", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "q1")
        const a1 = yield* addAssistant(sessionID, u1)
        const u2 = yield* addUser(sessionID, "q2")
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual([u1, a1, u2])
        for (const item of result) {
          expect(item.info).not.toHaveProperty("selectedChildID")
          if (item.info.role === "user" && item.info.id !== u1) {
            expect(item.info).not.toHaveProperty("parentID")
          }
        }
      }),
    ),
  )

  it.instance("returns the selected branch when tree fields are explicit", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "q1")
        const a1 = yield* addAssistant(sessionID, u1)
        const a2 = yield* addAssistant(sessionID, u1)
        // Phase 2 的写入形态：把 u1 的选中指针改到 a2（重新生成的新回答）
        const u1msg = yield* MessageV2.get({ sessionID, messageID: u1 }).pipe(Effect.orDie)
        if (u1msg.info.role !== "user") throw new Error("unreachable")
        yield* session.updateMessage({ ...u1msg.info, selectedChildID: a2 } as MessageV2.Info)
        const result = yield* session.messages({ sessionID })
        // 被弃的 a1 从可见路径消失，选中链 [u1, a2] 保留
        expect(result.map((item) => item.info.id)).toEqual([u1, a2])
      }),
    ),
  )

  // 261114 Red 消息树分支 Phase 3：弃岛行（detached）对读侧统一隐形（2d 建立的
  //   不变量——任一时刻每个分叉点恰一条未 detach 链）。平面读（page，时序序）因此
  //   天然等于可见路径：全量与 limit 两条路都无需树化。limit=4 是判别性断言——
  //   不排除岛行时会混入 [a1, u2, a2, u2b]。
  it.instance("excludes detached island rows from full and limit paths", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const appendUser = Effect.fn("Test.appendUser")(function* (text: string) {
          const msg = yield* session.appendMessage({
            id: MessageID.ascending(),
            role: "user" as const,
            sessionID,
            agent: "test",
            model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
            time: { created: Date.now() },
          })
          yield* session.updatePart({
            id: PartID.ascending(),
            sessionID,
            messageID: msg.id,
            type: "text",
            text,
          })
          return msg
        })
        const appendAssistant = (parentID: MessageID) =>
          session.appendMessage({
            id: MessageID.ascending(),
            role: "assistant" as const,
            sessionID,
            mode: "",
            agent: "default",
            path: { cwd: "/", root: "/" },
            cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            modelID: ModelID.make("test"),
            providerID: ProviderID.make("test"),
            parentID,
            time: { created: Date.now() },
            finish: "end_turn",
          })

        const u1 = yield* appendUser("q1")
        const a1 = yield* appendAssistant(u1.id)
        const u2 = yield* appendUser("q2")
        const a2 = yield* appendAssistant(u2.id)

        // 分岛 [u2, a2]（revert cleanup 形态，这里直接打标记），新分支经 appendMessage
        // 接到 a1 下——链尾探测排除岛行，接线落在可见尾
        yield* Effect.sync(() => markIslandRows([{ info: u2 }, { info: a2 }]))
        const u2b = yield* appendUser("q2'")
        const a2b = yield* appendAssistant(u2b.id)

        const full = yield* session.messages({ sessionID })
        expect(full.map((item) => item.info.id)).toEqual([u1.id, a1.id, u2b.id, a2b.id])
        const limited = yield* session.messages({ sessionID, limit: 4 })
        expect(limited.map((item) => item.info.id)).toEqual([u1.id, a1.id, u2b.id, a2b.id])
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent session", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const fake = "non-existent-session" as SessionID
      const error = yield* Effect.flip(session.messages({ sessionID: fake }))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Session not found: ${fake}`)
    }),
  )

  // 261114 Red 消息树分支：物化指针（写入方 2b 形态）下读侧正向走链仍与线性序
  //   逐条一致（Phase 1 等价性在树形态数据上成立）。
  it.instance("keeps linear order on materialized pointers via the forward walk", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 4)
        // 写入方形态：每条消息物化 parentID/selectedChildID（除首条无父）
        for (let i = 0; i < ids.length; i++) {
          const msg = yield* MessageV2.get({ sessionID, messageID: ids[i]! }).pipe(Effect.orDie)
          const info = msg.info as { parentID?: MessageID; selectedChildID?: MessageID }
          if (i > 0) info.parentID = ids[i - 1]!
          if (i < ids.length - 1) info.selectedChildID = ids[i + 1]!
          yield* session.updateMessage(msg.info)
        }
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual(ids)
      }),
    ),
  )

  // 261114 Red review finding 1 回归：appendMessage 必须「先落完整行、再接尾边」。
  // 旧实现先接线后落库——parentID 的 json_set 打在尚未落库的行上（0 行生效），
  // 新 user 落库即缺树父，要等下一条 assistant 追加时被物化门顺手自愈；链尾
  // user（流式进行中/崩溃窗口）则永久缺失，selectVersion 会把它误认成根版本。
  // 下面的断言在旧代码下失败（u2.parentID 为 undefined）。
  it.instance("appendMessage carries the user parent pointer into the inserted row", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* appendUser(sessionID, "q1")
        const a1 = yield* appendAssistant(sessionID, u1)
        const u2 = yield* appendUser(sessionID, "q2")
        // 链尾 user 落库即带树父，不等下一条 assistant 自愈
        const u2msg = yield* MessageV2.get({ sessionID, messageID: u2 }).pipe(Effect.orDie)
        expect(u2msg.info.parentID).toBe(a1)
        const u1msg = yield* MessageV2.get({ sessionID, messageID: u1 }).pipe(Effect.orDie)
        expect(u1msg.info.parentID).toBeUndefined()
        expect(u1msg.info.selectedChildID).toBe(a1)
        // 连续追加 u→a→u→a：重读校验每个 user 的父指针及整条可见链（评审建议）
        const a2 = yield* appendAssistant(sessionID, u2)
        const a2msg = yield* MessageV2.get({ sessionID, messageID: a2 }).pipe(Effect.orDie)
        expect(a2msg.info.parentID).toBe(u2)
        const a1msg = yield* MessageV2.get({ sessionID, messageID: a1 }).pipe(Effect.orDie)
        expect(a1msg.info.selectedChildID).toBe(u2)
        const u2wired = yield* MessageV2.get({ sessionID, messageID: u2 }).pipe(Effect.orDie)
        expect(u2wired.info.selectedChildID).toBe(a2)
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual([u1, a1, u2, a2])
      }),
    ),
  )

  it.instance("reusing a user message ID never links the tail back to itself or an ancestor", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const first = yield* appendUser(sessionID, "first")
        const reply = yield* appendAssistant(sessionID, first)
        const id = yield* appendUser(sessionID, "initialize")
        const input = {
          id,
          sessionID,
          role: "user" as const,
          time: { created: Date.now() },
          agent: "test",
          model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
        }
        yield* session.appendMessage({ ...input })
        const tail = yield* MessageV2.get({ sessionID, messageID: id })
        expect(tail.info.parentID).toBe(reply)
        expect(tail.info.selectedChildID).toBeUndefined()

        const answer = yield* appendAssistant(sessionID, id)
        yield* session.appendMessage({ ...input })
        const next = yield* appendUser(sessionID, "continue")
        const messages = yield* session.messages({ sessionID })
        expect(messages.map((m) => m.info.id)).toEqual([first, reply, id, answer, next])
        expect(messages[2].info.parentID).toBe(reply)
        expect(messages[2].info.selectedChildID).toBe(answer)
      }),
    ),
  )

  // 261114 Red 旧写入方损伤的按行修复：链尾 user 裸落库（无 parentID）但前驱 sel
  //   已指向它（旧代码先 json_set 尾边、后落库的产物）。尾边在 ⇒ 探测走快路径，
  //   此时按行补 parentID，不触发全量物化。
  it.instance("heals a legacy parent-less tail row whose chain edge is already wired", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* appendUser(sessionID, "q1")
        const a1 = yield* appendAssistant(sessionID, u1)
        // 模拟旧损伤：u2 裸落库（裸 updateMessage，无接线），再手工接前驱 sel
        const u2 = yield* addUser(sessionID, "q2")
        const a1msg = yield* MessageV2.get({ sessionID, messageID: a1 }).pipe(Effect.orDie)
        yield* session.updateMessage({ ...a1msg.info, selectedChildID: u2 } as MessageV2.Info)
        const a2 = yield* appendAssistant(sessionID, u2)
        const u2msg = yield* MessageV2.get({ sessionID, messageID: u2 }).pipe(Effect.orDie)
        expect(u2msg.info.parentID).toBe(a1)
        expect(u2msg.info.selectedChildID).toBe(a2)
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual([u1, a1, u2, a2])
      }),
    ),
  )

  // 261114 Red 链尾探测把「已接线的排队行」算作链成员：acknowledge 要到模型响应
  //   发出才把 queued 翻成 delivered，本回合 assistant 的接线若把 claimed 排队行
  //   排除，尾边会被改写到别处、排队消息从链上掉队（旧过滤条件的问题）。
  it.instance("keeps a claimed queued message on the chain across the acknowledge window", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* appendUser(sessionID, "q1")
        const a1 = yield* appendAssistant(sessionID, u1)
        // 提交即排队（落裸行，不接线），claim 边界接线——此刻 delivery 仍是 queued
        const u2 = MessageID.ascending()
        yield* session.appendMessage({
          id: u2,
          sessionID,
          role: "user",
          time: { created: Date.now() },
          agent: "test",
          model: { providerID: "test", modelID: "test" },
          tools: {},
          mode: "",
          delivery: "queued",
        } as unknown as MessageV2.Info)
        const claimed = yield* session.claimQueuedMessage(sessionID)
        expect(claimed?.id).toBe(u2)
        // acknowledge 之前（模型响应尚未发出）本回合 assistant 追加——u2 必须仍在链上
        const a2 = yield* appendAssistant(sessionID, u2)
        const a1msg = yield* MessageV2.get({ sessionID, messageID: a1 }).pipe(Effect.orDie)
        expect(a1msg.info.selectedChildID).toBe(u2)
        const u2msg = yield* MessageV2.get({ sessionID, messageID: u2 }).pipe(Effect.orDie)
        expect(u2msg.info.parentID).toBe(a1)
        expect(u2msg.info.selectedChildID).toBe(a2)
        const result = yield* session.messages({ sessionID })
        expect(result.map((item) => item.info.id)).toEqual([u1, a1, u2, a2])
      }),
    ),
  )

  it.instance("appends to the last delivered steer, not just the newest stored message", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const reader = yield* historyReader(sessionID)
        const root = yield* appendUser(sessionID, "original question")
        const previous = yield* appendAssistant(sessionID, root)
        yield* expectHistoryMatch(sessionID, reader)
        const first = yield* appendUser(sessionID, "first correction", "pending_steer")
        const second = yield* appendUser(sessionID, "second correction", "pending_steer")
        const followup = yield* appendUser(sessionID, "after stop")
        yield* session.promotePendingSteer(sessionID)
        const reply = yield* appendAssistant(sessionID, followup)
        const continuation = yield* appendAssistant(sessionID, followup)
        const history = yield* expectHistoryMatch(sessionID, reader)
        expect(history.map((message) => message.info.id)).toEqual([
          root, previous, followup, first, second, reply, continuation,
        ])
        const queued = yield* appendUser(sessionID, "queued next question", "queued")
        yield* expectHistoryMatch(sessionID, reader)
        const claim = yield* session.claimQueuedMessage(sessionID)
        expect(claim?.id).toBe(queued)
        yield* appendAssistant(sessionID, queued)
        yield* session.acknowledgeQueuedMessage(claim!)
        yield* expectHistoryMatch(sessionID, reader)
      }),
    ),
  )

  it.instance("reclaiming an already linked queue item does not link the tail back to it", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const root = yield* appendUser(sessionID)
        const queued = yield* appendUser(sessionID, "wait for receipt", "queued")
        const first = yield* session.claimQueuedMessage(sessionID)
        const interrupted = yield* appendAssistant(sessionID, queued)
        yield* session.releaseQueuedMessage(first!)
        const followup = yield* appendUser(sessionID)
        const claim = yield* session.claimQueuedMessage(sessionID)
        expect(claim?.id).toBe(queued)
        expect(claim).not.toBe(first)
        yield* session.releaseQueuedMessage(first!)
        const conflict = yield* session.acknowledgeQueuedMessage(first!).pipe(Effect.flip)
        expect(conflict).toBeInstanceOf(SessionNs.QueuedMessageConflict)
        expect(yield* session.claimQueuedMessage(sessionID)).toBeUndefined()
        expect((yield* MessageV2.get({ sessionID, messageID: queued })).info).toMatchObject({ delivery: "queued" })
        const retried = yield* appendAssistant(sessionID, queued)
        yield* session.acknowledgeQueuedMessage(claim!)
        const history = yield* session.messages({ sessionID })
        expect(history.map((message) => message.info.id)).toEqual([root, queued, interrupted, followup, retried])
        expect(history[1]?.info.parentID).toBe(root)
      }),
    ),
  )
})

describe("Session.findMessage", () => {
  it.instance("searches newest-first", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 3)
        const result = yield* session.findMessage(sessionID, () => true)
        expect(Option.isSome(result) ? result.value.info.id : undefined).toBe(ids.at(-1))
      }),
    ),
  )

  it.instance("fails with NotFoundError for non-existent session", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const fake = "non-existent-session" as SessionID
      const error = yield* Effect.flip(session.findMessage(fake, () => true))
      expect(error).toBeInstanceOf(NotFoundError)
      expect(error.message).toBe(`Session not found: ${fake}`)
    }),
  )
})

describe("MessageV2.filterCompacted", () => {
  it.instance("returns all messages when no compaction", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 5)

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))
        expect(result).toHaveLength(5)
        // reversed from newest-first to chronological
        expect(result.map((item) => item.info.id)).toEqual(ids)
      }),
    ),
  )

  it.instance("stops at compaction boundary and returns chronological order", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        // Chronological: u1(+compaction part), a1(summary, parentID=u1), u2, a2
        // Stream (newest first): a2, u2, a1(adds u1 to completed), u1(in completed + compaction) -> break
        const u1 = yield* addUser(sessionID, "first question")
        const a1 = yield* addAssistant(sessionID, u1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "summary",
        })
        yield* addCompactionPart(sessionID, u1)

        const u2 = yield* addUser(sessionID, "new question")
        const a2 = yield* addAssistant(sessionID, u2)
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "new response",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))
        // Includes compaction boundary: u1, a1, u2, a2
        expect(result[0].info.id).toBe(u1)
        expect(result.length).toBe(4)
      }),
    ),
  )

  it.instance("folds identically for chronological and display-order input", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        // Regression 260824: compaction.ts feeds filterCompacted the *display order*
        // ([parent, summary, tail, rest]) from filterCompactedEffect's output, which is
        // NOT chronological. The from-newest-back fold loop silently skipped and returned
        // everything, so the divider showed full history (534k → 535k). filterCompacted
        // now normalizes input order with compareTime, so any order must fold identically.
        const reader = yield* historyReader(sessionID)
        const h1 = yield* addUser(sessionID, "head user")
        yield* addAssistant(sessionID, h1)
        const t0 = yield* addUser(sessionID, "tail start user")
        const ta0 = yield* addAssistant(sessionID, t0)
        yield* expectHistoryMatch(sessionID, reader)
        const u1 = yield* addUser(sessionID, "compaction boundary")
        yield* addCompactionPart(sessionID, u1, t0)
        const a1 = yield* addAssistant(sessionID, u1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "summary",
        })
        const u2 = yield* addUser(sessionID, "new question")
        const a2 = yield* addAssistant(sessionID, u2)
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "new response",
        })

        // Baseline from the canonical path (stream = newest first). Head [h1, ha1] is folded away.
        const baseline = yield* expectHistoryMatch(sessionID, reader)
        expect(baseline.map((item) => item.info.id)).toEqual([u1, a1, t0, ta0, u2, a2])

        // Chronological full input (oldest first, includes head) must fold identically.
        const chronological = [...MessageV2.stream(sessionID)].reverse()
        const folded = MessageV2.filterCompacted(chronological)
        expect(folded.map((item) => item.info.id)).toEqual([u1, a1, t0, ta0, u2, a2])

        // Display order (what compaction.ts:477/723 receives) must be idempotent.
        const display = MessageV2.filterCompacted([...baseline])
        expect(display.map((item) => item.info.id)).toEqual([u1, a1, t0, ta0, u2, a2])
      }),
    ),
  )

  it.instance("retains fresh persisted parts through updates, removals, and plugin mutation", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const reader = yield* historyReader(sessionID)
        const id = yield* addUser(sessionID)
        const partID = PartID.ascending()
        const body = { id: partID, sessionID, messageID: id, type: "text", text: "before", metadata: { nested: { value: "persisted" } } } as const
        yield* session.updatePart(body)

        const read = () => MessageV2.filterCompactedEffect(sessionID, reader)
        const plugin = (yield* read())[0].parts[0] as MessageV2.TextPart
        ;(plugin.metadata!.nested as { value: string }).value = "changed by plugin"
        const fresh = (yield* read())[0].parts[0] as MessageV2.TextPart
        expect(fresh.metadata!.nested).toEqual({ value: "persisted" })

        yield* session.updatePart({ ...body, text: "after!" })
        yield* expectHistoryMatch(sessionID, reader)
        expect(((yield* read())[0].parts[0] as MessageV2.TextPart).text).toBe("after!")

        expect(() => Database.transaction((tx) => {
          tx.update(PartTable).set({ data: { type: "text", text: "transaction only" } as never }).where(eq(PartTable.id, partID)).run()
          const uncommitted = Effect.runSync(read())
          expect((uncommitted[0].parts[0] as MessageV2.TextPart).text).toBe("transaction only")
          throw new Error("rollback")
        })).toThrow("rollback")
        expect(((yield* read())[0].parts[0] as MessageV2.TextPart).text).toBe("after!")
        yield* session.removePart({ sessionID, messageID: id, partID })
        expect((yield* read())[0].parts).toEqual([])
      }),
    ),
  )

  it.live("handles empty iterable", () =>
    Effect.sync(() => {
      const result = MessageV2.filterCompacted([])
      expect(result).toEqual([])
    }),
  )

  it.instance("does not break on compaction part without matching summary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "hello")
        yield* addCompactionPart(sessionID, u1)
        yield* addUser(sessionID, "world")

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))
        expect(result).toHaveLength(2)
      }),
    ),
  )

  it.instance("skips assistant with error even if marked as summary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "hello")
        yield* addCompactionPart(sessionID, u1)

        const error = new MessageV2.APIError({
          message: "boom",
          isRetryable: true,
        }).toObject() as MessageV2.Assistant["error"]
        yield* addAssistant(sessionID, u1, { summary: true, finish: "end_turn", error })
        yield* addUser(sessionID, "retry")

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))
        // Error assistant doesn't add to completed, so compaction boundary never triggers
        expect(result).toHaveLength(3)
      }),
    ),
  )

  it.instance("skips assistant without finish even if marked as summary", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "hello")
        yield* addCompactionPart(sessionID, u1)

        // summary=true but no finish
        yield* addAssistant(sessionID, u1, { summary: true })
        yield* addUser(sessionID, "next")

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))
        expect(result).toHaveLength(3)
      }),
    ),
  )

  it.instance("a summary at a page boundary loads only retained parts and a blank summary hides nothing", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        yield* addUser(sessionID, "old".repeat(100_000))
        const marker = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, marker)
        const summary = yield* addAssistant(sessionID, marker, { summary: true, finish: "end_turn" })
        const id = PartID.ascending()
        const text = { id, sessionID, messageID: summary, type: "text" as const }
        yield* session.updatePart({ ...text, text: "summary" })
        for (let i = 0; i < 49; i++) yield* addUser(sessionID, "tail " + i)
        const reader = yield* historyReader(sessionID)
        const messages = yield* MessageV2.filterCompactedEffect(sessionID, reader, "prompt")
        expect(messages).toHaveLength(51)
        expect(reader.usage().messages).toBe(51)
        expect(reader.usage().bytes).toBeLessThan(100_000)
        yield* session.updatePart({ ...text, text: " " })
        const full = yield* MessageV2.filterCompactedEffect(sessionID, reader, "prompt")
        expect(full).toHaveLength(52)
        expect(full[0].parts[0]).toMatchObject({ text: "old".repeat(100_000) })
      }),
    ),
  )

  it.instance("retains original tail when compaction stores tail_start_id", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "first")
        const a1 = yield* addAssistant(sessionID, u1, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = yield* addUser(sessionID, "second")
        const a2 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c1, u2)
        const s1 = yield* addAssistant(sessionID, c1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = yield* addUser(sessionID, "third")
        const a3 = yield* addAssistant(sessionID, u3, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))

        expect(result.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])
        const reader = yield* historyReader(sessionID)
        const incremental = yield* MessageV2.filterCompactedEffect(sessionID, reader, "prompt")
        expect(incremental.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])
        expect(reader.usage().messages).toBe(6)
        yield* Effect.promise(() => expectSameHistoryWire(result, incremental))
      }),
    ),
  )

  it.instance("forked tool images keep their own identity and bytes after the original session is removed", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const source = yield* session.create({})
      const user = yield* addUser(source.id, "inspect")
      const assistant = yield* addAssistant(source.id, user, { finish: "end_turn" })
      const file = {
        id: PartID.ascending(), type: "file" as const, mime: "image/png", filename: "shot.png",
        sessionID: source.id, messageID: assistant, url: "data:image/png;base64," + "A".repeat(70_000),
      }
      yield* session.updatePart({
        id: PartID.ascending(), type: "tool", sessionID: source.id, messageID: assistant, tool: "read", callID: "read",
        state: {
          status: "completed", title: "read", output: "ok", input: {}, time: { start: 1, end: 2 },
          metadata: {}, attachments: [file],
        },
      })
      const child = yield* session.fork({ sessionID: source.id })
      yield* session.remove(source.id)
      const cache = new HistoryParts(child.id)
      try {
        const rows = yield* MessageV2.filterCompactedEffect(child.id, cache, "prompt")
        const message = rows.find((row) => row.info.role === "assistant")!
        const part = message.parts.find((item) => item.type === "tool")
        if (part?.state.status !== "completed") throw new Error("missing forked tool result")
        const copy = part.state.attachments![0]!
        expect(copy.id).not.toBe(file.id)
        expect(copy).toEqual({ ...file, id: copy.id, sessionID: child.id, messageID: message.info.id })
        expect(cache.usage().images).toBe(1)
      } finally {
        cache.dispose()
        yield* session.remove(child.id)
      }
    }),
  )

  it.instance("fork remaps compaction tail_start_id for filterCompacted", () =>
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      const created = yield* session.create({})

      const u1 = yield* addUser(created.id, "first")
      const a1 = yield* addAssistant(created.id, u1, { finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: a1,
        type: "text",
        text: "first reply",
      })

      const u2 = yield* addUser(created.id, "second")
      const a2 = yield* addAssistant(created.id, u2, { finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: a2,
        type: "text",
        text: "second reply",
      })

      const c1 = yield* addUser(created.id)
      yield* addCompactionPart(created.id, c1, u2)
      const s1 = yield* addAssistant(created.id, c1, { summary: true, finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: s1,
        type: "text",
        text: "summary",
      })

      const u3 = yield* addUser(created.id, "third")
      const a3 = yield* addAssistant(created.id, u3, { finish: "end_turn" })
      yield* session.updatePart({
        id: PartID.ascending(),
        sessionID: created.id,
        messageID: a3,
        type: "text",
        text: "third reply",
      })

      const parentFiltered = MessageV2.filterCompacted(MessageV2.stream(created.id))
      expect(parentFiltered.map((item) => item.info.id)).toEqual([c1, s1, u2, a2, u3, a3])

      const forked = yield* session.fork({ sessionID: created.id })
      const childFiltered = MessageV2.filterCompacted(MessageV2.stream(forked.id))
      expect(childFiltered).toHaveLength(parentFiltered.length)

      const tailPart = childFiltered.flatMap((m) => m.parts).find((p) => p.type === "compaction")
      expect(tailPart?.type).toBe("compaction")
      if (!tailPart || tailPart.type !== "compaction") throw new Error("Expected forked compaction part")
      expect(tailPart.tail_start_id).toBeDefined()
      expect(childFiltered.some((m) => m.info.id === tailPart.tail_start_id)).toBe(true)

      yield* session.remove(forked.id)
      yield* session.remove(created.id)
    }),
  )

  it.instance("retains an assistant tail when compaction starts inside a turn", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "first")
        const a1 = yield* addAssistant(sessionID, u1, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = yield* addUser(sessionID, "second")
        const a2 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "second reply",
        })
        const a3 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a3,
          type: "text",
          text: "tail reply",
        })

        const c1 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c1, a3)
        const s1 = yield* addAssistant(sessionID, c1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s1,
          type: "text",
          text: "summary",
        })

        const u3 = yield* addUser(sessionID, "third")
        const a4 = yield* addAssistant(sessionID, u3, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a4,
          type: "text",
          text: "third reply",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))

        expect(result.map((item) => item.info.id)).toEqual([c1, s1, a3, u3, a4])
      }),
    ),
  )

  it.instance("prefers latest compaction boundary when repeated compactions exist", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* addUser(sessionID, "first")
        const a1 = yield* addAssistant(sessionID, u1, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "first reply",
        })

        const u2 = yield* addUser(sessionID, "second")
        const a2 = yield* addAssistant(sessionID, u2, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a2,
          type: "text",
          text: "second reply",
        })

        const c1 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c1, u2)
        const s1 = yield* addAssistant(sessionID, c1, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s1,
          type: "text",
          text: "summary one",
        })

        const u3 = yield* addUser(sessionID, "third")
        const a3 = yield* addAssistant(sessionID, u3, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a3,
          type: "text",
          text: "third reply",
        })

        const c2 = yield* addUser(sessionID)
        yield* addCompactionPart(sessionID, c2, u3)
        const s2 = yield* addAssistant(sessionID, c2, { summary: true, finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: s2,
          type: "text",
          text: "summary two",
        })

        const u4 = yield* addUser(sessionID, "fourth")
        const a4 = yield* addAssistant(sessionID, u4, { finish: "end_turn" })
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a4,
          type: "text",
          text: "fourth reply",
        })

        const result = MessageV2.filterCompacted(MessageV2.stream(sessionID))

        expect(result.map((item) => item.info.id)).toEqual([c2, s2, u3, a3, u4, a4])
      }),
    ),
  )

  test("works with array input", () => {
    // filterCompacted accepts any Iterable, not just generators
    const id = MessageID.ascending()
    const items: MessageV2.WithParts[] = [
      {
        info: {
          id,
          sessionID: "s1",
          role: "user",
          time: { created: 1 },
          agent: "test",
          model: { providerID: "test", modelID: "test" },
        } as unknown as MessageV2.Info,
        parts: [{ type: "text", text: "hello" }] as unknown as MessageV2.Part[],
      },
    ]
    const result = MessageV2.filterCompacted(items)
    expect(result).toHaveLength(1)
    expect(result[0].info.id).toBe(id)
  })
})

describe("MessageV2.cursor", () => {
  test("encode/decode roundtrip", () => {
    const input = { id: MessageID.ascending(), time: 1234567890 }
    const encoded = MessageV2.cursor.encode(input)
    const decoded = MessageV2.cursor.decode(encoded)
    expect(decoded.id).toBe(input.id)
    expect(decoded.time).toBe(input.time)
  })

  test("encode/decode with fractional time", () => {
    const input = { id: MessageID.ascending(), time: 1234567890.5 }
    const encoded = MessageV2.cursor.encode(input)
    const decoded = MessageV2.cursor.decode(encoded)
    expect(decoded.time).toBe(1234567890.5)
  })

  test("encoded cursor is base64url", () => {
    const encoded = MessageV2.cursor.encode({ id: MessageID.ascending(), time: 0 })
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
  })
})

describe("MessageV2 consistency", () => {
  it.instance("hydrates ordered parts consistently across page, stream, get and parts", () =>
    withSession(({ session, sessionID }) =>
      Effect.gen(function* () {
        const ids = yield* fill(sessionID, 3)
        for (const text of ["second", "third"]) {
          yield* session.updatePart({
            id: PartID.ascending(),
            sessionID,
            messageID: ids[0],
            type: "text",
            text,
          })
        }

        const paged = yield* MessageV2.page({ sessionID, limit: 10 })
        expect(paged.items.map((item) => item.info.id)).toEqual(ids)
        expect(Array.from(MessageV2.stream(sessionID))).toEqual(paged.items.toReversed())

        const expectedText = [["m0", "second", "third"], ["m1"], ["m2"]]
        for (const [index, item] of paged.items.entries()) {
          const messageID = ids[index]
          expect(item.info).toMatchObject({ id: messageID, sessionID, role: "user" })
          expect(item.parts).toHaveLength(expectedText[index].length)
          for (const [partIndex, text] of expectedText[index].entries()) {
            expect(item.parts[partIndex]).toMatchObject({ type: "text", text, sessionID, messageID })
          }
          expect(yield* MessageV2.get({ sessionID, messageID })).toEqual(item)
          expect(MessageV2.parts(messageID)).toEqual(item.parts)
        }
      }),
    ),
  )

  it.instance("returns empty parts for a message without parts and for an unknown id", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const messageID = yield* addUser(sessionID)
        const result = yield* MessageV2.get({ sessionID, messageID })

        expect(result.info.id).toBe(messageID)
        expect(result.parts).toEqual([])
        expect(MessageV2.parts(messageID)).toEqual([])
        expect(MessageV2.parts(MessageID.ascending())).toEqual([])
      }),
    ),
  )

  it.instance("scopes page and get to the requested session", () =>
    withSession(({ sessionID: first }) =>
      withSession(({ sessionID: second }) =>
        Effect.gen(function* () {
          const firstIDs = yield* fill(first, 3)
          const secondIDs = yield* fill(second, 2)

          const firstPage = yield* MessageV2.page({ sessionID: first, limit: 10 })
          const secondPage = yield* MessageV2.page({ sessionID: second, limit: 10 })
          expect(firstPage.items.every((item) => item.info.sessionID === first)).toBe(true)
          expect(secondPage.items.every((item) => item.info.sessionID === second)).toBe(true)
          expect(firstPage.items.map((item) => item.info.id)).toEqual(firstIDs)
          expect(secondPage.items.map((item) => item.info.id)).toEqual(secondIDs)

          const [messageID] = firstIDs
          const error = yield* Effect.flip(MessageV2.get({ sessionID: second, messageID }))
          expect(error).toBeInstanceOf(NotFoundError)
          expect(error.message).toBe(`Message not found: ${messageID}`)
          const result = yield* MessageV2.get({ sessionID: first, messageID })
          expect(result.info.id).toBe(messageID)
        }),
      ),
    ),
  )
})
