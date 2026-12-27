import { describe, expect, test } from "bun:test"
import type { Event } from "@redcode-ai/sdk/v2/client"
import { createEventBatch, processBatch, type QueuedEvent } from "./event-batch"

// 261011 Red B1-b: 审计文档 §3.2 的合并矩阵。payload 用最小字段构造，只覆盖
// 文本 Part 的快照/增量语义。
const updated = (partID: string, text: string) =>
  ({
    type: "message.part.updated",
    properties: { part: { id: partID, messageID: "m1", sessionID: "s1", type: "text", text } },
  }) as unknown as Event

const delta = (partID: string, text: string) =>
  ({
    type: "message.part.delta",
    properties: { messageID: "m1", partID, field: "text", delta: text },
  }) as unknown as Event

const drain = (batch: ReturnType<typeof createEventBatch>) => {
  const pulled = batch.pull()
  const emitted: QueuedEvent[] = []
  if (!pulled) return emitted
  processBatch(pulled, (event) => emitted.push(event), false)
  batch.done()
  return emitted
}

describe("createEventBatch", () => {
  test("a focused reader preserves activity before prompts, errors and terminal snapshots", () => {
    const batch = createEventBatch(true)
    const first = delta("a", "before")
    const approval = { type: "permission.asked", properties: {} } as Event
    const completed = updated("a", "done")
    if (completed.type === "message.part.updated" && completed.properties.part.type === "text") {
      completed.properties.part.time = { start: 1, end: 2 }
    }
    const after = updated("a", "after")
    const error = { type: "session.error", properties: { sessionID: "s1" } } as Event
    expect(batch.push("d", first)).toBe(false)
    expect(batch.push("d", approval)).toBe(true)
    expect(batch.push("d", completed)).toBe(true)
    expect(batch.push("d", after)).toBe(false)
    expect(batch.push("d", error)).toBe(true)
    const retry = updated("a", "retry")
    batch.push("d", retry)
    expect(drain(batch).map((item) => item.payload)).toEqual([first, approval, completed, after, error, retry])
    batch.push("d", retry)
    batch.clear()
    expect(batch.pull()).toBeUndefined()
    batch.push("d", after)
    expect(drain(batch).map((item) => item.payload)).toEqual([after])
  })

  test("opt-in merging requires adjacent positions and never crosses another event", () => {
    const batch = createEventBatch(true)
    const chunk = (offset: number, text: string) => ({
      type: "message.part.delta",
      properties: { field: "text", sessionID: "s", messageID: "m", partID: "p", version: "v", offset, delta: text },
    }) as Event
    const first = chunk(0, "🌱")
    batch.push("d", first)
    batch.push("d", chunk(2, "B"))
    batch.push("d", updated("other", "approval"))
    batch.push("d", chunk(3, "C"))
    batch.push("d", chunk(5, "E"))
    const messages = drain(batch)
    expect(messages).toHaveLength(4)
    expect(messages[0]?.payload.properties).toMatchObject({ delta: "🌱B" })
    expect(first.properties).toMatchObject({ delta: "🌱" })
    expect(messages[2]?.payload.properties).toMatchObject({ delta: "C" })
  })

  test("only deltas preceding their own snapshot are superseded", () => {
    const batch = createEventBatch()
    batch.push("d", updated("x", "A"))
    batch.push("d", delta("x", "B"))
    batch.push("d", updated("y", "Y"))
    batch.push("d", updated("x", "AB"))
    batch.push("d", delta("y", "Z"))
    batch.push("d", delta("x", "C"))
    expect(drain(batch).map((event) => event.payload)).toEqual([
      updated("y", "Y"), updated("x", "AB"), delta("y", "Z"), delta("x", "C"),
    ])
  })

  test("part recreation does not move a snapshot across removal or swallow older deltas", () => {
    const batch = createEventBatch()
    batch.push("d", updated("p1", "A"))
    batch.push("d", delta("p1", "B"))
    batch.push("d", {
      type: "message.part.removed",
      properties: { sessionID: "s1", messageID: "m1", partID: "p1" },
    } as Event)
    batch.push("d", updated("p1", "C"))
    batch.push("d", delta("p1", "D"))
    expect(drain(batch).map((event) => event.at)).toEqual([0, 1, 2, 3, 4])
  })

  test("session status stays after idle and never crosses an instance reset", () => {
    const status = (type: "busy" | "idle") =>
      ({
        type: "session.status",
        properties: { sessionID: "s1", status: { type } },
      }) as Event
    const batch = createEventBatch()
    batch.push("d", status("busy"))
    batch.push("d", { type: "session.idle", properties: { sessionID: "s1" } } as Event)
    batch.push("d", status("busy"))
    batch.push("d", { type: "server.instance.disposed", properties: { directory: "d" } } as Event)
    batch.push("d", status("idle"))
    expect(drain(batch).map((event) => event.at)).toEqual([1, 2, 3, 4])
  })

  test("跨 flush 边界不丢不重", () => {
    const batch = createEventBatch()
    batch.push("d", updated("p1", "A"))
    batch.push("d", delta("p1", "B"))
    const first = drain(batch)
    batch.push("d", delta("p1", "C"))
    batch.push("d", updated("p1", "ABC"))
    const second = drain(batch)
    expect(first.map((e) => e.payload)).toEqual([updated("p1", "A"), delta("p1", "B")])
    expect(second.map((e) => e.payload)).toEqual([updated("p1", "ABC")])
  })
})
