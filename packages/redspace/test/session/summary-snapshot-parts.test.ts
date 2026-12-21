import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect } from "effect"
import { markIslandRows } from "@/session/branch"
import { Session as SessionNs } from "@/session/session"
import { PartTable } from "@/session/session.sql"
import { Database } from "@/storage/db"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import * as Log from "@redcode-ai/core/util/log"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

const it = testEffect(SessionNs.defaultLayer)

// 持久化摘要只取会话与本轮端点；仍按消息时间、消息 ID、分片 ID 选择有效 snapshot。
// user 行保留较大的 summary.diffs，避免夹具退化成只有 step 的简化数据。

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

const user = Effect.fn("Test.user")(function* (
  sessionID: SessionID,
  created: number,
  delivery?: MessageV2.User["delivery"],
) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID,
    role: "user",
    delivery,
    time: { created },
    agent: "test",
    model: { providerID: "test", modelID: "test" },
    tools: {},
    mode: "",
    summary: { diffs: [{ file: "x.ts", patch: "+".repeat(4096), additions: 1, deletions: 0 }] },
  } as unknown as MessageV2.Info)
  return id
})

const assistant = Effect.fn("Test.assistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  created: number,
  id = MessageID.ascending(),
) {
  const session = yield* SessionNs.Service
  yield* session.updateMessage({
    id,
    sessionID,
    parentID,
    role: "assistant",
    time: { created },
    agent: "test",
    mode: "",
    modelID: "test",
    providerID: "test",
    path: { cwd: "/", root: "/" },
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
  } as unknown as MessageV2.Info)
  return id
})

const step = Effect.fn("Test.step")(function* (
  sessionID: SessionID,
  messageID: MessageID,
  type: "step-start" | "step-finish",
  snapshot?: string,
  id = PartID.ascending(),
) {
  const session = yield* SessionNs.Service
  yield* session.updatePart({
    id,
    sessionID,
    messageID,
    type,
    ...(snapshot === undefined ? {} : { snapshot }),
    ...(type === "step-finish"
      ? {
          reason: "stop",
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
        }
      : {}),
  } as unknown as MessageV2.Part)
})

it.instance("checks the stored user role without treating a missing, assistant, or foreign row as a user", () =>
  withSession(({ sessionID }) =>
    Effect.gen(function* () {
      const target = yield* user(sessionID, 1_000)
      const reply = yield* assistant(sessionID, target, 1_001)
      const match = (messageID: MessageID) => MessageV2.hasStoredUserMessage({ sessionID, messageID })
      expect(match(target)).toBe(true)
      expect(match(reply)).toBe(false)
      expect(match(MessageID.ascending())).toBe(false)
      expect(MessageV2.hasStoredUserMessage({ sessionID: SessionID.descending(), messageID: target })).toBe(false)
    }),
  ),
)

it.instance("follows the selected turn for summary refresh and stops at cycles or detached links", () =>
  withSession(({ session, sessionID }) =>
    Effect.gen(function* () {
      const root = yield* user(sessionID, 1_000)
      const sibling = yield* assistant(sessionID, root, 999)
      const first = yield* assistant(sessionID, root, 1_001)
      const second = yield* assistant(sessionID, root, 1_002)
      const queued = yield* user(sessionID, 1_003, "queued")
      const visible = (messageID: MessageID) => MessageV2.getVisibleInfo({ sessionID, messageID })
      expect(visible(queued)?.id).toBe(queued)

      for (const [messageID, selectedChildID] of [
        [root, first],
        [first, second],
        [second, first],
      ] as const) {
        const { info } = yield* MessageV2.get({ sessionID, messageID })
        yield* session.updateMessage({ ...info, selectedChildID })
      }
      expect(visible(second)?.id).toBe(second)
      expect(visible(sibling)).toBeUndefined()
      expect(visible(queued)).toBeUndefined()
      markIslandRows([{ info: { id: first, sessionID } }])
      expect(visible(second)).toBeUndefined()
    }),
  ),
)

describe("MessageV2.snapshotSpans", () => {
  it.instance("returns session and turn spans without changing detached or queued history scope", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const u1 = yield* user(sessionID, 1_000)
        const a1 = yield* assistant(sessionID, u1, 1_001)
        yield* step(sessionID, a1, "step-start", "s1")
        yield* session.updatePart({
          id: PartID.ascending(),
          sessionID,
          messageID: a1,
          type: "text",
          text: "noise",
        } as unknown as MessageV2.Part)
        yield* step(sessionID, a1, "step-finish", "s2")
        const a2 = yield* assistant(sessionID, u1, 1_002)
        yield* step(sessionID, a2, "step-start") // 没有 snapshot：非 git 项目那种，必须被过滤掉
        yield* step(sessionID, a2, "step-start", "s2")
        yield* step(sessionID, a2, "step-finish", "s3")
        const u2 = yield* user(sessionID, 2_000, "queued")
        const a3 = yield* assistant(sessionID, u2, 2_001)
        yield* step(sessionID, a3, "step-start", "s3")
        yield* step(sessionID, a3, "step-finish", "s4")

        markIslandRows([{ info: { id: a2, sessionID } }])

        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u1 })).toEqual({
          session: { from: "s1", to: "s4" },
          turn: { from: "s1", to: "s3" },
        })
        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u2 })).toEqual({
          session: { from: "s1", to: "s4" },
          turn: { from: "s3", to: "s4" },
        })
        expect(yield* MessageV2.snapshotSpans({ sessionID: SessionID.descending(), messageID: u1 })).toEqual({
          session: undefined,
          turn: undefined,
        })
      }),
    ),
  )

  it.instance("uses message time, message ID and part ID instead of insertion or part timestamps", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const target = yield* user(sessionID, 500)
        const last = yield* assistant(sessionID, target, 3_000)
        const firstID = MessageID.ascending()
        const tiedID = MessageID.ascending()
        const tied = yield* assistant(sessionID, target, 1_000, tiedID)
        const first = yield* assistant(sessionID, target, 1_000, firstID)
        const middle = yield* assistant(sessionID, target, 2_000)

        const firstPart = PartID.ascending()
        const laterStart = PartID.ascending()
        const earlierFinish = PartID.ascending()
        const lastPart = PartID.ascending()
        yield* step(sessionID, first, "step-start", "later-start", laterStart)
        yield* step(sessionID, first, "step-start", "first", firstPart)
        yield* step(sessionID, tied, "step-start", "tied-start")
        yield* step(sessionID, middle, "step-finish", "middle-finish")
        yield* step(sessionID, last, "step-finish", "last", lastPart)
        yield* step(sessionID, last, "step-finish", "earlier-finish", earlierFinish)

        // 分片创建时间故意与 ID 顺序相反，避免把排序误换成 part.time_created。
        for (const [id, time] of [
          [firstPart, 9_000],
          [laterStart, 1_000],
          [earlierFinish, 9_000],
          [lastPart, 1_000],
        ] as const) {
          Database.use((db) => db.update(PartTable).set({ time_created: time }).where(eq(PartTable.id, id)).run())
        }

        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: target })).toEqual({
          session: { from: "first", to: "last" },
          turn: { from: "first", to: "last" },
        })
      }),
    ),
  )

  it.instance("ignores empty snapshots, preserves string zero, and requires both endpoints for each span", () =>
    withSession(({ sessionID }) =>
      Effect.gen(function* () {
        const u1 = yield* user(sessionID, 1_000)
        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u1 })).toEqual({
          session: undefined,
          turn: undefined,
        })

        const a1 = yield* assistant(sessionID, u1, 1_001)
        yield* step(sessionID, a1, "step-start", "")
        yield* step(sessionID, a1, "step-finish")
        yield* step(sessionID, a1, "step-start", "0")
        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u1 })).toEqual({
          session: undefined,
          turn: undefined,
        })

        const u2 = yield* user(sessionID, 2_000)
        const a2 = yield* assistant(sessionID, u2, 2_001)
        yield* step(sessionID, a2, "step-start", "")
        yield* step(sessionID, a2, "step-finish", "end")
        yield* step(sessionID, a2, "step-finish", "")
        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u1 })).toEqual({
          session: { from: "0", to: "end" },
          turn: undefined,
        })
        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u2 })).toEqual({
          session: { from: "0", to: "end" },
          turn: undefined,
        })

        yield* step(sessionID, a1, "step-finish", "0")
        expect(yield* MessageV2.snapshotSpans({ sessionID, messageID: u1 })).toEqual({
          session: { from: "0", to: "end" },
          turn: { from: "0", to: "0" },
        })
      }),
    ),
  )
})
