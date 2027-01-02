import { afterEach, expect, spyOn, test } from "bun:test"
import { createOpencodeClient, type OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createRoot } from "solid-js"
import { render } from "solid-js/web"
import { GroupChatPanel } from "./group-chat"
import { createGroupChat, type GroupMessage } from "./group-chat-store"
import * as groupImages from "./group-chat-images"
import { identityChanged } from "./account-change"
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

test("only the current group exchange and its retry receive the attached screenshot", async () => {
  // Happy DOM supports canvas bitmaps but not Blob sources. Chromium covers actual PNG decoding.
  const bitmap = await createImageBitmap(document.createElement("canvas"))
  using decode = spyOn(globalThis, "createImageBitmap").mockResolvedValue(bitmap)
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
  const file = new File([Buffer.from(png, "base64")], "screen.png", { type: "image/png" })
  const { room, calls } = setup(() => {
    if (calls.length === 2) return { text: "", next: "end", error: "vision" }
    return { text: "收到", next: calls.length === 1 ? "peer" : "end" }
  })
  room.draft("@秋秋 看这张")
  const reading = room.attach([file])
  expect(room.canSend()).toBeFalse()
  await reading
  await room.send()
  expect(room.state.needsVision).toBeTrue()
  expect(room.state.draftImages).toBeEmpty()
  expect(room.state.lines[0].images).toHaveLength(1)
  room.pin(room.state.lines[0])
  room.model(1, { providerID: "test", modelID: "vision" })
  await room.retry()
  expect(calls.map(call => call.speakerID)).toEqual(["0", "1", "1"])
  expect(calls[2].model?.modelID).toBe("vision")
  for (const call of calls) expect(call.images).toEqual(["data:image/png;base64," + png])
  room.draft("下一条")
  await room.send()
  expect(calls).toHaveLength(4)
  expect(JSON.stringify(calls[3])).not.toContain(png)
  expect(calls[3].pins).toEqual([{ speaker: "human", text: "@秋秋 看这张" }])
  const saved = Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!)).join("")
  expect(saved).toContain(room.state.lines[0].id)
  expect(saved).not.toContain(png)
})

test("a rejected image selection keeps the existing group draft and cannot send extra files", async () => {
  const { room, calls } = setup(() => ({ text: "", next: "end" }))
  const bad = new File(["not an image"], "screen.png", { type: "image/png" })
  room.draft("保留说明")
  await room.attach(Array(5).fill(bad))
  expect(room.state.imageError).toBe("limit")
  await room.attach([bad])
  expect(room.state.imageError).toBe("read")
  expect(room.state.draft).toBe("保留说明")
  room.draft("")
  await room.send()
  expect(calls).toBeEmpty()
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

const historyKey = 'RedSpace.gui-v2.group.v1:["desktop:local",["0","/0",1],["1","/1",2]]'
const models = ["A", "B"].map(modelID => ({ providerID: "test", modelID }))
type History = NonNullable<Parameters<OpencodeClient["experimental"]["groupHistory"]>[0]>

function historyRoom(history: (input: History) => unknown, server = "desktop:local", roster = people) {
  const chats: Request[] = []
  const client = {
    config: { providers: async () => ({ data: { providers: [] } }) },
    companion: { get: async () => ({ data: {} }) },
    provider: { quota: async () => ({ data: [] }) },
    experimental: {
      groupHistory: async (input: History) => ({ data: await history(input) }),
      groupChat: async (input: Request) => {
        chats.push(input)
        return { data: { next: "end", text: "" } }
      },
    },
  } as unknown as OpencodeClient
  return createRoot(dispose => {
    cleanups.push(dispose)
    return { room: createGroupChat(client, server, roster), dispose, chats, client }
  })
}

function historyLines(count: number): GroupMessage[] {
  return Array.from({ length: count }, (_, index) => ({ id: `line-${index}`, text: `消息 ${index}`, time: index, from: -1 }))
}

test("the generated SDK sends history to the speaker directory with the sorted profile pair", async () => {
  const calls: { url: URL; method: string; body: History }[] = []
  const client = createOpencodeClient({
    baseUrl: "http://group-chat.test",
    fetch: Object.assign(async (input: RequestInfo | URL) => {
      const request = new Request(input)
      const body = await request.json() as History
      calls.push({ url: new URL(request.url), method: request.method, body })
      return Response.json({ lines: [], revision: body.action === "settings" ? 1 : 0 })
    }, { preconnect() {} }),
  })
  localStorage.setItem(historyKey, JSON.stringify({ models, lines: historyLines(1) }))
  const room = createRoot(dispose => {
    cleanups.push(dispose)
    return createGroupChat(client, "desktop:local", people.slice().reverse())
  })
  await room.initialized
  expect(room.state.syncFailed).toBeFalse()
  expect(calls.map(c => c.body.action)).toEqual(["page", "append", "settings"])
  for (const { url, method, body } of calls) {
    expect(method).toBe("POST")
    expect(url.pathname).toBe("/experimental/group-history")
    expect(url.searchParams.get("directory")).toBe("/0")
    expect(body).toMatchObject({ speakerID: "0", peerID: "1", profiles: { speaker: 1, peer: 2 } })
  }
  expect(calls[1].body.lines).toEqual(historyLines(1))
  expect(calls[2].body.revision).toBe(0)
})

test("desktop migration checkpoints batches and legacy photos, leaves the original intact and never uploads drafts", async () => {
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
  const photo = crypto.randomUUID()
  const blob = new Blob([Buffer.from(png, "base64")], { type: "image/png" })
  const reads: string[] = []
  using storage = spyOn(groupImages, "groupImageStorage").mockImplementation(room => ({
    async read(ids) {
      reads.push(...ids)
      return ids.map(id => [id, room === historyKey && id === photo ? blob : undefined] as [string, Blob | undefined])
    },
    async write() { throw new Error("Unexpected write") },
    close() {},
  }))
  const lines = historyLines(515)
  lines[64].images = [photo]
  const legacy = JSON.stringify({ lines, models, pins: [lines[1]], direct: false, draftImages: [] })
  localStorage.setItem(historyKey, legacy)
  localStorage.setItem(historyKey + ":draft", "never send this")
  const calls: History[] = []
  const database: GroupMessage[] = []
  let settings: string | undefined
  let fail = true
  function history(input: History) {
    calls.push(input)
    if (input.action === "page") {
      const end = input.before ?? database.length
      return { lines: database.slice(Math.max(end - 64, 0), end), before: end > 64 ? end - 64 : undefined, settings, revision: settings ? 1 : 0 }
    }
    if (input.action === "append") {
      if (database.length === 65 && fail) throw new Error("interrupted")
      database.push(...input.lines!)
    }
    if (input.action === "settings") settings = input.settings
    return { lines: [], revision: settings ? 1 : 0 }
  }
  const first = historyRoom(history, "desktop:local", people.slice().reverse())
  await first.room.initialized
  expect(calls[0]).toMatchObject({ speakerID: "0", peerID: "1", profiles: { speaker: 1, peer: 2 }, directory: "/0" })
  expect(first.room.state.syncFailed).toBeTrue()
  expect(database).toHaveLength(65)
  expect(first.room.state.lines).toHaveLength(515)
  expect(calls[2].photos).toEqual([{ id: photo, url: "data:image/png;base64," + png }])
  expect(calls[2].lines).toHaveLength(1)
  first.dispose()
  fail = false
  const second = historyRoom(history)
  await second.room.initialized
  expect(second.room.state.syncFailed).toBeFalse()
  expect(database.map(line => line.id)).toEqual(lines.map(line => line.id))
  expect(calls.every(call => (call.lines?.length ?? 0) <= 64)).toBeTrue()
  expect(calls.filter(call => call.photos?.length)).toHaveLength(1)
  expect(JSON.stringify(calls)).not.toContain("never send this")
  expect(JSON.parse(settings!)).toMatchObject({ direct: false, models })
  expect(JSON.parse(settings!)).not.toHaveProperty("lines")
  expect(JSON.parse(settings!)).not.toHaveProperty("draftImages")
  expect(localStorage.getItem(historyKey)).toBe(legacy)
  second.dispose()
  calls.length = reads.length = 0
  const restored = historyRoom(history)
  await restored.room.initialized
  expect(restored.room.state.lines).toHaveLength(64)
  expect(restored.room.state.draft).toBe("never send this")
  expect(restored.room.state.pins[0].id).toBe(lines[1].id)
  const start = restored.room.state.start
  while (restored.room.state.before !== undefined) expect(await restored.room.older()).toBeTrue()
  expect(restored.room.state.lines.map(line => line.id)).toEqual(lines.map(line => line.id))
  expect(restored.room.state.start).toBe(start)
  expect(reads).toBeEmpty()
  expect(calls.every(call => call.action === "page")).toBeTrue()
  await restored.room.chat()
  expect(restored.chats[0].history?.[0].text).toBe(lines.find(line => line.id === start)?.text)
  expect(restored.chats[0].images).toBeUndefined()
})

test("old sidecar stays usable; a lost append receipt replays the same ID without resending to the model", async () => {
  const offline = historyRoom(() => { throw new Error("404") }, "sidecar")
  await offline.room.initialized
  expect(offline.room.state.syncFailed).toBeTrue()
  offline.room.model(0, models[0])
  offline.room.model(1, models[1])
  offline.room.draft("offline")
  await offline.room.send()
  const id = offline.room.state.lines[0].id
  offline.dispose()
  const attempts: string[] = []
  const online = historyRoom(input => {
    if (input.action === "append") {
      attempts.push(input.lines![0].id)
      if (attempts.length === 1) throw new Error("lost receipt")
    }
    return { revision: 0, lines: [] }
  }, "sidecar")
  await online.room.initialized
  expect(online.room.state.syncFailed).toBeTrue()
  await online.room.retrySync()
  expect(online.room.state.syncFailed).toBeFalse()
  expect(online.chats).toBeEmpty()
  expect(attempts).toEqual([id, id])
  expect(online.room.state.lines.map(line => line.id)).toEqual([id])
})

test("a second window's checkpoint cannot drop another window's unsent messages", async () => {
  const offline = () => { throw new Error("offline") }
  const a = historyRoom(offline)
  const b = historyRoom(offline)
  await Promise.all([a.room.initialized, b.room.initialized])
  for (const [index, window] of [a, b].entries()) {
    window.room.model(0, models[0])
    window.room.model(1, models[1])
    window.room.draft("message-" + index)
    await window.room.send()
    window.dispose()
  }
  const saved: string[] = []
  const next = historyRoom(input => {
    if (input.action === "append") saved.push(...input.lines!.map(line => line.id))
    return { lines: [], revision: 0 }
  })
  await next.room.initialized
  expect(saved.sort()).toEqual([a.room.state.lines[0].id, b.room.state.lines[0].id].sort())
})

test("a lost receipt keeps the server's order in the view, model history and offline cache", async () => {
  const lines = historyLines(2)
  const first = lines[0]
  first.images = [crypto.randomUUID()]
  const slot = historyKey + ":outbox:" + first.id
  localStorage.setItem(slot, JSON.stringify({ order: 1, line: first }))
  const calls: string[] = []
  const { room, chats, dispose } = historyRoom(input => {
    calls.push(input.action!)
    return { lines, revision: 0, settings: JSON.stringify({ models }) }
  })
  await room.initialized
  expect(room.state.lines.map(l => l.id)).toEqual(lines.map(l => l.id))
  expect(calls).toEqual(["page"])
  expect(localStorage.getItem(slot)).toBeNull()
  await room.chat()
  expect(chats[0].history?.map(line => line.text)).toEqual(lines.map(line => line.text))
  dispose()
  const offline = historyRoom(() => { throw new Error("offline") })
  await offline.room.initialized
  expect(offline.room.state.lines.map(l => l.id)).toEqual(lines.map(l => l.id))
})

test("a replay older than the latest page returns to its original page, not the next request", async () => {
  const lines = historyLines(65)
  const first = lines[0]
  localStorage.setItem(historyKey + ":outbox:" + first.id, JSON.stringify({ order: 1, line: first }))
  const { room, chats } = historyRoom(input => {
    if (input.action === "append") return { lines: [], revision: 1 }
    if (input.before) return { lines: [first], revision: 1 }
    return { lines: lines.slice(1), before: 2, revision: 1, settings: JSON.stringify({ models }) }
  })
  await room.initialized
  expect(room.state.lines.map(l => l.id)).toEqual(lines.slice(1).map(l => l.id))
  expect(await room.older()).toBeTrue()
  expect(room.state.lines.map(l => l.id)).toEqual(lines.map(l => l.id))
  await room.chat()
  expect(chats[0].history?.at(-1)?.text).toBe(lines.at(-1)!.text)
})

test("desktop never publishes an attachment ID when the original could not be staged", async () => {
  const bitmap = await createImageBitmap(document.createElement("canvas"))
  using decode = spyOn(globalThis, "createImageBitmap").mockResolvedValue(bitmap)
  using storage = spyOn(groupImages, "groupImageStorage").mockImplementation(() => ({
    async read() { return [] },
    async write() { throw new Error("quota") },
    close() {},
  }))
  const { room } = historyRoom(() => ({ lines: [], revision: 0, settings: JSON.stringify({ models }) }))
  await room.initialized
  const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg=="
  await room.attach([new File([Buffer.from(png, "base64")], "draft.png", { type: "image/png" })])
  expect(room.state.imageError).toBe("storage")
  expect(room.state.draftImages).toBeEmpty()
  expect(room.canSend()).toBeFalse()
  room.draft("text still works")
  expect(room.canSend()).toBeTrue()
})

test("a missing original stays recoverable without blocking subsequent messages or settings", async () => {
  const [photo, text] = historyLines(2)
  const id = crypto.randomUUID()
  photo.images = [id]
  let original: Blob | undefined
  using storage = spyOn(groupImages, "groupImageStorage").mockImplementation(() => ({
    async read() { return [[id, original]] },
    async write() {},
    close() {},
  }))
  const prefix = historyKey + ":outbox:"
  for (const [order, line] of [photo, text].entries())
    localStorage.setItem(prefix + line.id, JSON.stringify({ order, line }))
  const saved: GroupMessage[] = []
  const settings: string[] = []
  const { room, chats } = historyRoom(input => {
    if (input.action === "append") saved.push(...input.lines!)
    if (input.action === "settings") settings.push(input.settings!)
    return { revision: 0, lines: [], settings: JSON.stringify({ models }) }
  })
  await room.initialized
  expect(saved.map(l => l.id)).toEqual([text.id])
  expect(room.state.pendingPhotos).toBe(true)
  expect(room.state.syncFailed).toBe(false)
  expect(localStorage.getItem(prefix + photo.id)).toContain(photo.text)
  expect(localStorage.getItem(prefix + text.id)).toBeNull()
  room.draft("later")
  await room.send()
  expect(saved.map(l => l.text)).toEqual([text.text, "later"])
  original = new Blob([Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==", "base64")], { type: "image/png" })
  await room.retrySync()
  expect(saved.at(-1)).toEqual(photo)
  expect(settings).toHaveLength(1)
  expect(localStorage.getItem(prefix + photo.id)).toBeNull()
  expect(room.state.pendingPhotos).toBe(false)
  expect(chats).toHaveLength(1)
})

test("a settings conflict never silently overwrites a newer revision", async () => {
  const calls: History[] = []
  localStorage.setItem(historyKey, JSON.stringify({ models, direct: false }))
  const { room } = historyRoom(input => {
    calls.push(input)
    if (input.action === "page") return { lines: [], settings: JSON.stringify({ direct: true }), revision: 3 }
    if (input.revision !== 3) return { lines: [], revision: 3, error: "conflict" }
    return { lines: [], revision: 4 }
  })
  await room.initialized
  expect(room.state.conflict).toBeTrue()
  expect(calls.filter(call => call.action === "settings").map(call => call.revision)).toEqual([0])
  await room.retrySync()
  expect(room.state.conflict).toBeFalse()
  expect(calls.at(-1)?.revision).toBe(3)
  expect(JSON.parse(calls.at(-1)!.settings!).direct).toBeFalse()
})

test("remote or incomplete profiles never probe history, and a replaced profile cannot claim the backup", async () => {
  const calls: History[] = []
  const history = (input: History) => {
    calls.push(input)
    return { revision: 0, lines: [] }
  }
  const lines = historyLines(513)
  const legacy = JSON.stringify({ lines, models })
  localStorage.setItem(historyKey, legacy)
  localStorage.setItem(historyKey.replace("desktop:local", "remote"), legacy)
  const remote = historyRoom(history, "remote")
  remote.room.draft("one more")
  await remote.room.send()
  expect(historyRoom(history, "remote").room.state.lines).toHaveLength(514)
  await historyRoom(history, "desktop:local", [people[0], { ...people[1], companionCreatedAt: undefined }]).room.initialized
  expect(calls).toBeEmpty()
  const changed = historyRoom(history, "desktop:local", [people[0], { ...people[1], companionCreatedAt: 42 }])
  await changed.room.initialized
  expect(changed.room.state.lines).toBeEmpty()
  expect(calls.map(call => call.action)).toEqual(["page"])
})

test("desktop panel prepends older messages at the reading anchor and defers room-scoped photos", async () => {
  const lines = historyLines(65)
  const imageID = crypto.randomUUID()
  lines[0].images = [imageID]
  const calls: History[] = []
  const { room, client } = historyRoom(input => {
    calls.push(input)
    if (input.action === "image") return {
      lines: [], revision: 3,
      url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    }
    return input.before ? { revision: 3, lines: lines.slice(0, 1) }
      : { revision: 3, settings: JSON.stringify({ models }), before: 2, lines: lines.slice(1) }
  })
  const root = document.body.appendChild(document.createElement("div"))
  const dispose = render(() => GroupChatPanel({ client, room, notice: () => {} }), root)
  try {
    await room.initialized
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
    const feed = root.querySelector<HTMLElement>(".group-feed")!
    expect(feed.querySelectorAll("article")).toHaveLength(64)
    const first = feed.querySelector("article")!
    room.position = { id: first.dataset.groupId!, offset: 4 }
    using rect = spyOn(first, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 70, 200, 32))
    feed.querySelector<HTMLButtonElement>(".group-earlier")!.click()
    await Bun.sleep(0)
    expect(feed.querySelectorAll("article")).toHaveLength(65)
    expect(feed.scrollTop).toBe(66)
    expect(calls.map(call => call.action)).toEqual(["page", "page"])
    expect(calls[1].before).toBe(2)
    const blob = await room.picture(imageID, new AbortController().signal)
    expect(blob?.type).toBe("image/png")
    expect(calls[2]).toMatchObject({ action: "image", imageID, profiles: { speaker: 1, peer: 2 } })
    expect(feed.querySelector(".group-earlier")).toBeNull()
  } finally {
    dispose()
    root.remove()
  }
})

test("late history after a change of identity or room disposal cannot update the room or checkpoint", async () => {
  for (const invalidate of ["identity", "dispose"]) {
    const result = Promise.withResolvers<unknown>()
    const { room, dispose } = historyRoom(() => result.promise)
    if (invalidate === "identity") identityChanged()
    else dispose()
    result.resolve({ revision: 1, lines: historyLines(1), settings: JSON.stringify({ models }) })
    await room.initialized
    expect(room.state.lines).toBeEmpty()
    expect(localStorage.getItem(historyKey + ":history")).toBeNull()
    dispose()
  }
})
