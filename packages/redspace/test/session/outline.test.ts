import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Database, eq } from "@/storage/db"
import { build, changed, fold, type Row } from "@/session/outline"
import { type MessageV2 } from "@/session/message-v2"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { PartTable } from "@/session/session.sql"
import { testEffect } from "../lib/effect"

const row = (id: string, role: string, time = 0): Row => ({ id, time, role })
const text = (pairs: Record<string, string>) => new Map(Object.entries(pairs))

describe("Session outline fold", () => {
  test("一条 user + 它之后的 assistant 折成一轮，轮次从 1 起", () => {
    const info = fold(
      "ses_1",
      [row("u1", "user", 10), row("a1", "assistant", 11), row("u2", "user", 20), row("a2", "assistant", 21)],
      text({ u1: "第一问", a1: "第一答", u2: "第二问", a2: "第二答" }),
    )
    expect(info.entries.map((e) => [e.turn, e.messageID, e.prompt, e.response])).toEqual([
      [1, "u1", "第一问", "第一答"],
      [2, "u2", "第二问", "第二答"],
    ])
    expect(info.entries[0]!.time).toBe(10)
  })

  test("一轮里多条 assistant 时，回答取**最后一条带文字**的", () => {
    const info = fold(
      "ses_1",
      [row("u1", "user"), row("a1", "assistant"), row("a2", "assistant"), row("a3", "assistant")],
      text({ u1: "问", a1: "早期草稿", a3: "定稿" }), // a2 没有文字（比如纯工具调用）
    )
    expect(info.entries).toHaveLength(1)
    expect(info.entries[0]!.response).toBe("定稿")
  })

  test("还没出回答的那一轮，response 是空串而不是缺字段", () => {
    const info = fold("ses_1", [row("u1", "user")], text({ u1: "刚发出去" }))
    expect(info.entries[0]!.response).toBe("")
    expect(info.entries[0]!.responseClipped).toBe(false)
  })

  // 历史被压缩或从中间截断时，第一条可能就是 assistant。它不属于任何轮次，
  // 凭空造一轮会让导航栏出现一条点不动的行（跳转锚点是 user 消息 id）。
  test("没有前导 user 的孤儿 assistant 不造轮次", () => {
    const info = fold(
      "ses_1",
      [row("a0", "assistant"), row("u1", "user"), row("a1", "assistant")],
      text({ a0: "孤儿", u1: "问", a1: "答" }),
    )
    expect(info.entries).toHaveLength(1)
    expect(info.entries[0]!.messageID).toBe("u1")
    expect(info.entries[0]!.response).toBe("答")
  })

  test("超预算时截断并置位 clipped，换行折成一行", () => {
    const long = "甲".repeat(200)
    const info = fold("ses_1", [row("u1", "user"), row("a1", "assistant")], text({ u1: `头\n\n  尾`, a1: long }))
    expect(info.entries[0]!.prompt).toBe("头 尾")
    expect(info.entries[0]!.promptClipped).toBe(false)
    expect(info.entries[0]!.responseClipped).toBe(true)
    expect(Array.from(info.entries[0]!.response)).toHaveLength(150)
  })

  // 按码点切，不按 UTF-16 码元：emoji 是代理对，按码元切会留下半个字符。
  test("截断不会切碎代理对", () => {
    const info = fold("ses_1", [row("u1", "user")], text({ u1: "🎯".repeat(100) }))
    expect(Array.from(info.entries[0]!.prompt)).toHaveLength(60)
    expect(info.entries[0]!.prompt).not.toContain("�")
    expect(info.entries[0]!.prompt.endsWith("🎯")).toBe(true)
  })

  test("空会话出空目录，不抛", () => {
    expect(fold("ses_1", [], text({}))).toEqual({ sessionID: "ses_1", entries: [] })
  })
})

const it = testEffect(Session.defaultLayer)

it.instance("keeps a stable outline prefix across appends and repairs the affected suffix", () =>
  Effect.gen(function* () {
    const sessions = yield* Session.Service
    const { id: sessionID } = yield* sessions.create({})
    let partIndex = 0
    const insert = Effect.fnUntraced(function* (
      id: string,
      role: "user" | "assistant",
      time: number,
      text: string,
      synthetic?: boolean,
    ) {
      const messageID = MessageID.make("msg_" + id)
      const partID = PartID.make("prt_" + String(++partIndex).padStart(3, "0"))
      yield* sessions.updateMessage({ id: messageID, sessionID, role, time: { created: time } } as MessageV2.Info)
      yield* sessions.updatePart({ id: partID, sessionID, messageID, type: "text", text, synthetic })
      return { messageID, partID }
    })
    yield* insert("1", "user", 10, "first")
    yield* insert("2", "assistant", 20, "first answer")
    const second = yield* insert("3", "user", 30, "second")
    const initial = build(sessionID)
    const compareFull = () => {
      const next = build(sessionID)
      expect(next).toEqual(Database.transaction(() => build(sessionID)))
      return next
    }

    yield* insert("4", "assistant", 30, "answer at the same timestamp")
    yield* insert("5", "user", 30, "supplement at the same timestamp")
    yield* insert("6", "user", 40, "ignored notification", true)
    const appended = compareFull()
    expect(appended.entries[0]).toBe(initial.entries[0])
    expect(appended.entries.map((entry) => entry.prompt)).toEqual([
      "first",
      "second",
      "supplement at the same timestamp",
    ])
    expect(appended.entries[1]?.response).toBe("answer at the same timestamp")

    yield* sessions.updatePart({
      ...second,
      id: second.partID,
      sessionID,
      type: "text",
      text: "edited earlier prompt",
    })
    expect(compareFull().entries[1]?.prompt).toBe("edited earlier prompt")
    yield* sessions.removePart({ ...second, sessionID })
    const removed = compareFull()
    expect(removed.entries[0]?.response).toBe("answer at the same timestamp")
    expect(removed.entries).toHaveLength(2)
    yield* sessions.removeMessage({ sessionID, messageID: MessageID.make("msg_4") })
    const afterDelete = compareFull()
    expect(afterDelete.entries[0]?.response).toBe("first answer")

    yield* sessions.setRevert({
      sessionID,
      revert: { messageID: MessageID.make("msg_5") },
      summary: { additions: 0, deletions: 0, files: 0 },
    })
    const reverted = compareFull()
    expect(reverted).not.toBe(afterDelete)
    expect(reverted).toEqual(afterDelete)
    yield* sessions.clearRevert(sessionID)

    // A rolled-back transaction sees its own changes but doesn't replace the warmed result.
    const committed = build(sessionID)
    expect(() =>
      Database.transaction((tx) => {
        tx.delete(PartTable).where(eq(PartTable.session_id, sessionID)).run()
        changed(sessionID)
        expect(build(sessionID).entries).toHaveLength(0)
        throw new Error("rollback")
      }),
    ).toThrow("rollback")
    expect(build(sessionID)).toBe(committed)
    yield* sessions.remove(sessionID)
    expect(build(sessionID).entries).toHaveLength(0)
  }),
)
