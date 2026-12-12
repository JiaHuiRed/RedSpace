/** @jsxImportSource @opentui/solid */
import { afterEach, describe, expect, test } from "bun:test"
import type { AssistantMessage as AssistantMessageInfo, Message, Part, UserMessage } from "@redcode-ai/sdk/v2"
import { AssistantMessage } from "@tui/routes/session/index"
import { indexTurns, turnStats } from "@tui/routes/session/turn-stats"
import { destroyFrame, renderFrame } from "./lib/transcript"

afterEach(destroyFrame)

function user(id: string, created: number) {
  return { id, role: "user", sessionID: "ses", time: { created } } as UserMessage
}

function assistant(input: {
  id: string
  parentID: string
  created: number
  completed?: number
  finish?: string
}) {
  return {
    id: input.id,
    role: "assistant",
    sessionID: "ses",
    parentID: input.parentID,
    finish: input.finish,
    time: { created: input.created, completed: input.completed },
  } as AssistantMessageInfo
}

function tool(callID: string) {
  return { id: `p_${callID}`, type: "tool", callID } as unknown as Part
}

const text = (id: string) => ({ id, type: "text", text: "x", synthetic: false }) as unknown as Part

describe("indexTurns", () => {
  test("按 parentID 归组 assistant step 并保留轮首 user 消息", () => {
    const messages: Message[] = [
      user("u1", 0),
      assistant({ id: "a1", parentID: "u1", created: 10 }),
      user("u2", 100),
      assistant({ id: "a2", parentID: "u2", created: 110, completed: 120, finish: "stop" }),
    ]
    const turns = indexTurns(messages)
    expect(turns.get("u1")?.user?.id).toBe("u1")
    expect(turns.get("u1")?.assistants.map((x) => x.id)).toEqual(["a1"])
    expect(turns.get("u2")?.assistants.map((x) => x.id)).toEqual(["a2"])
  })
})

describe("turnStats", () => {
  const messages = (): Message[] => [
    user("u1", 1_000),
    assistant({ id: "s1", parentID: "u1", created: 1_100 }),
    assistant({ id: "s2", parentID: "u1", created: 1_200 }),
    assistant({ id: "reply", parentID: "u1", created: 1_500, completed: 2_000, finish: "stop" }),
    assistant({ id: "late", parentID: "u1", created: 2_500, completed: 2_600, finish: "stop" }),
    user("u2", 3_000),
    assistant({ id: "other", parentID: "u2", created: 3_100 }),
  ]
  const parts: Record<string, Part[]> = {
    s1: [tool("same"), tool("same"), tool("other")],
    s2: [tool("same")],
    reply: [text("t1")],
    late: [tool("later")],
    other: [tool("unrelated")],
  }
  const readPart = (id: string) => parts[id]

  test("耗时覆盖整个 user turn，工具数跨 step 去重并按完成时间截断", () => {
    const reply = messages().find((x) => x.id === "reply") as AssistantMessageInfo
    expect(turnStats(indexTurns(messages()).get("u1"), readPart, reply)).toEqual({
      duration: 1_000,
      toolCalls: 3,
    })
  })

  test("完成时间之后的同轮 step 不计入工具数", () => {
    const mid = assistant({ id: "mid", parentID: "u1", created: 1_250, completed: 1_300, finish: "stop" })
    const all = [...messages().slice(0, 3), mid, ...messages().slice(3)]
    expect(turnStats(indexTurns(all).get("u1"), readPart, mid)).toEqual({ duration: 300, toolCalls: 3 })
  })

  test("非最终 step、缺完成时间或没有轮首 user 时均为零", () => {
    const step = messages()[1] as AssistantMessageInfo
    expect(turnStats(indexTurns(messages()).get("u1"), readPart, step)).toEqual({ duration: 0, toolCalls: 0 })
    const unfinished = assistant({ id: "unfinished", parentID: "u1", created: 1_300, finish: "stop" })
    expect(turnStats({ user: user("u1", 1_000), assistants: [unfinished] }, readPart, unfinished)).toEqual({
      duration: 0,
      toolCalls: 0,
    })
    expect(turnStats(undefined, readPart, unfinished)).toEqual({ duration: 0, toolCalls: 0 })
  })

  test("耗时恰为零时与旧实现一样不显示工具数", () => {
    const same = assistant({ id: "same", parentID: "u1", created: 1_000, completed: 1_000, finish: "stop" })
    expect(
      turnStats({ user: user("u1", 1_000), assistants: [same] }, () => [tool("x")], same),
    ).toEqual({ duration: 0, toolCalls: 0 })
  })
})

describe("AssistantMessage 使用 Session 预建索引", () => {
  const reply = {
    id: "msg_reply",
    role: "assistant",
    sessionID: "ses_snapshot",
    modelID: "deepseek-v4-flash",
    providerID: "deepseek",
    agent: "build",
    mode: "build",
    parentID: "msg_user",
    finish: "stop",
    time: { created: 1_756_000_001_000, completed: 1_756_000_004_000 },
  } as never
  const messages = [
    user("msg_user", 1_756_000_000_000),
    assistant({ id: "msg_step", parentID: "msg_user", created: 1_756_000_001_000 }),
    { id: "msg_reply", role: "assistant", parentID: "msg_user", time: { created: 1_756_000_001_000, completed: 1_756_000_004_000 } },
    { id: "msg_other", role: "assistant", parentID: "msg_other_user", time: { created: 1_756_000_002_000 } },
    { id: "msg_later", role: "assistant", parentID: "msg_user", time: { created: 1_756_000_005_000 } },
  ] as never as Message[]
  const parts = {
    msg_step: [tool("same"), tool("same"), tool("other")],
    msg_reply: [tool("same")],
    msg_other: [tool("unrelated")],
    msg_later: [tool("later")],
  }

  test("传入 turn 与缺省现建索引渲染同一组统计", async () => {
    const frame = await renderFrame(
      () => (
        <AssistantMessage
          message={reply}
          parts={[text("t_reply")] as never}
          last={true}
          turn={indexTurns(messages).get("msg_user")}
        />
      ),
      {
        width: 72,
        height: 14,
        sync: { data: { config: {}, message: { ses_snapshot: messages }, part: parts } },
      },
    )
    expect(frame).toContain("4.0s")
    expect(frame).toContain("3 toolcalls")
  })
})
