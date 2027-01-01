import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createRoot } from "solid-js"
import { createGroupChat } from "./group-chat-store"
import type { WorkspaceEntry } from "./workspace-sessions"

const people: WorkspaceEntry[] = ["秋秋", "大肥鱼"].map((title, i) => ({ title, id: String(i), directory: "/" + i, detail: title }))
type Request = NonNullable<Parameters<OpencodeClient["experimental"]["groupChat"]>[0]>
type Reply = { text: string; next: "self" | "peer" | "end" }
const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  localStorage.clear()
})

function setup(reply: () => Reply | Promise<Reply>, roster = people) {
  const calls: Request[] = []
  const client = {
    experimental: {
      groupChat: async (input: Request) => {
        calls.push(input)
        return { data: await reply() }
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
  return { room, calls }
}

test("a user can interrupt an exchange even if the transport ignores cancellation", async () => {
  const late = Promise.withResolvers<Reply>()
  const { room, calls } = setup(() => calls.length === 1 ? late.promise : { text: "现在听你说", next: "end" })
  room.draft("还没说完")
  expect(calls).toBeEmpty()
  const running = room.chat()
  expect(calls[0].history).toEqual([])
  expect(room.state.draft).toBe("还没说完")
  room.draft("@大肥鱼 先听我说")
  await room.send()
  late.resolve({ text: "过时的回复", next: "peer" })
  await running
  expect(calls).toHaveLength(2)
  expect(calls[1]).toMatchObject({ speakerID: "1", model: { modelID: "B" }, occasion: "answer" })
  expect(room.state.lines.map(line => line.text)).toEqual(["@大肥鱼 先听我说", "现在听你说"])
  expect(room.state.running).toBeUndefined()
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
