import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createRoot } from "solid-js"
import { createGroupChat } from "./group-chat-store"
import type { WorkspaceEntry } from "./workspace-sessions"

const people: WorkspaceEntry[] = ["秋秋", "大肥鱼"].map((title, i) => ({
  title, id: String(i), directory: "/" + i, detail: title, companionCreatedAt: i + 1,
}))
type Request = NonNullable<Parameters<OpencodeClient["experimental"]["groupChat"]>[0]>
type Save = NonNullable<Parameters<OpencodeClient["experimental"]["groupMemory"]>[0]>
type Reply = { text: string; next: "self" | "peer" | "end"; memory?: { text: string; personal: boolean } }
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  localStorage.clear()
})

function setup(reply: () => Reply | Promise<Reply>, roster = people, save = () => true) {
  const calls: Request[] = []
  const writes: Save[] = []
  const client = {
    experimental: {
      groupChat: async (input: Request) => {
        calls.push(input)
        return { data: await reply() }
      },
      groupMemory: async (input: Save) => {
        writes.push(input)
        return { data: { saved: save() } }
      },
    },
  } as unknown as OpencodeClient
  const room = createRoot(dispose => {
    cleanups.push(dispose)
    return createGroupChat(client, "test", roster)
  })
  if (!room.ready()) {
    room.model(0, { providerID: "test", modelID: "A" })
    room.model(1, { providerID: "test", modelID: "B" })
  }
  return { room, calls, writes }
}

test("a user can interrupt an exchange even if the transport ignores cancellation", async () => {
  const late = Promise.withResolvers<Reply>()
  const { room, calls, writes } = setup(() => calls.length === 1 ? late.promise : { text: "现在听你说", next: "end" })
  room.draft("还没说完")
  expect(calls).toBeEmpty()
  const running = room.chat()
  expect(calls[0].history).toEqual([])
  expect(room.state.draft).toBe("还没说完")
  room.draft("@大肥鱼 先听我说")
  await room.send()
  late.resolve({ text: "过时的回复", next: "peer", memory: { text: "没说出口", personal: true } })
  await running
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ speakerID: "1", model: { modelID: "B" }, occasion: "answer" })
  expect(room.state.lines.map(line => line.text)).toEqual(["@大肥鱼 先听我说", "现在听你说"])
  expect(room.state.running).toBeUndefined()
  expect(room.state.memories).toBeEmpty()
  expect(writes).toBeEmpty()
})

test("a shared memory survives a failed diary write, retry and reload for its own author only", async () => {
  let fail = true
  const note = { text: "一号群记忆", personal: true }
  const { room, calls, writes } = setup(() => calls.length === 1
    ? { text: "第一条", next: "peer", memory: note }
    : { text: "第二条", next: "end", memory: { text: "二号群记忆", personal: false } }, people, () => !fail)
  room.draft("@大肥鱼 首条消息")
  await room.send()
  expect(calls[0]).toMatchObject({ direct: true, profiles: { speaker: 2, peer: 1 } })
  expect(calls[1].memories).toEqual([{ speaker: "peer", text: note.text }])
  expect(writes).toHaveLength(1)
  expect(writes[0]).toMatchObject({ speakerID: "1", peerID: "0", messageID: room.state.lines[1].id, text: note.text })
  expect(room.state.memories[0].diary).toBe("failed")
  expect(room.state.memories[1].diary).toBeUndefined()
  expect(room.state.failed).toBeUndefined()
  fail = false
  await room.remember(room.state.memories[0].id)
  expect(writes[1]).toEqual(writes[0])
  expect(room.state.memories[0].diary).toBe("saved")
  room.toggle("direct")
  room.toggle("diary")
  const next = setup(() => ({ text: "接着说", next: "end", memory: { text: "三号群记忆", personal: true } }), people.slice().reverse())
  expect(next.room.state.memories[0].diary).toBe("saved")
  next.room.draft("@大肥鱼 然后呢")
  await next.room.send()
  expect(next.calls[0].direct).toBeFalse()
  expect(next.calls[0].memories?.[0]).toEqual({ speaker: "self", text: note.text })
  expect(next.writes).toBeEmpty()
  next.room.forget(next.room.state.memories[0].id)
  expect(next.room.state.memories).toHaveLength(2)
  expect(next.room.state.lines).toHaveLength(5)
})

test("a matching old memory can return after the chat window rolls, without displacing pins", async () => {
  const { room, calls } = setup(() => ({
    text: "好", next: "end", memory: { text: calls.length === 1 ? "旧话题的回忆" : "近期回忆" + calls.length, personal: false },
  }))
  for (let i = 0; i < 34; i++) {
    room.draft("第" + i + "次")
    await room.send()
    if (!i) room.pin(room.state.lines[0])
  }
  expect(calls.at(-1)?.memories?.map(m => m.text)).not.toContain("旧话题的回忆")
  room.draft("旧话题")
  await room.send()
  expect(calls.at(-1)?.history?.[0].text).not.toBe("第0次")
  expect(calls.at(-1)?.memories).toHaveLength(6)
  expect(calls.at(-1)?.memories?.map(m => m.text)).toContain("旧话题的回忆")
  expect(calls.at(-1)?.pins?.[0].text).toBe("第0次")
})

test("an exchange is bounded, changes perspective and resumes only for the same pair", async () => {
  const reply = () => ({ text: "好呀", next: "peer" } as const)
  const { room, calls } = setup(reply)
  await room.chat()
  expect(calls).toHaveLength(6)
  expect(calls[1].speakerID).toBe(calls[0].peerID)
  expect(calls[2].history?.map(line => line.speaker)).toEqual(["self", "peer"])
  expect(room.state.unread).toBe(6)
  room.pin(room.state.lines[0])
  room.quote("只引用这一句")
  const restored = setup(reply, people.slice().reverse())
  expect(restored.calls).toBeEmpty()
  expect(restored.room.state.draft).toContain("> 只引用这一句")
  expect(restored.room.state.pins).toHaveLength(1)
  await restored.room.send()
  expect(restored.calls).toHaveLength(2)
  expect(restored.calls[0].pins).toHaveLength(1)
  const changed = setup(reply, [people[0], { ...people[1], companionCreatedAt: 123 }])
  expect(changed.room.state.lines).toBeEmpty()
  expect(changed.room.state.pins).toBeEmpty()
})
