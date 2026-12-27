import { test, expect } from "bun:test"
import { createLiveWindow } from "@/session/live-window"
import type { Session } from "@/session/session"
import type { MessageV2 } from "@/session/message-v2"

const info = { id: "s", time: { updated: 100 }, directory: "/p" } as Session.Info
const delta = { sessionID: "s", messageID: "m", partID: "p", field: "text", delta: "🌱" }
const text = { sessionID: "s", messageID: "m", id: "p", type: "text", text: "", time: { start: 1 } } as MessageV2.TextPart

test("idle revision binds the instance, directory, branch and sequence", () => {
  const cache = createLiveWindow()
  const rev = cache.read(info, 1, true).revision
  expect(rev).toBeDefined()
  expect(cache.read(info, 1, true).revision).toBe(rev)
  expect(cache.read(info, 1, false).revision).toBeUndefined()
  expect(cache.read(info, 2, true).revision).not.toBe(rev)
  expect(cache.read({ ...info, directory: "/other" }, 1, true).revision).not.toBe(rev)
  expect(cache.read({ ...info, revert: { messageID: text.messageID } }, 1, true).revision).not.toBe(rev)
  expect(createLiveWindow().read(info, 1, true).revision).not.toBe(rev)
})

test("live offsets are bounded, scoped, superseded by corrections and released at completion", () => {
  const cache = createLiveWindow()
  cache.reset(text)
  const first = cache.append(delta)!
  expect(first.offset).toBe(0)
  expect(cache.append(delta)).toEqual({ ...first, offset: 2 })
  expect(cache.read(info, 3, false).tails[0]).toMatchObject({ version: first.version, offset: 4, value: "🌱🌱" })
  expect(cache.read({ ...info, id: "s2" } as Session.Info, 3, false).tails).toEqual([])
  cache.reset({ ...text, text: "abc" })
  const corrected = cache.append(delta)!
  expect(corrected.version).not.toBe(first.version)
  expect(corrected.offset).toBe(3)
  cache.reset({ ...text, time: { start: 1, end: 2 } })
  expect(cache.append(delta)).toBeUndefined()
  expect(cache.read(info, 3, false).tails).toEqual([])
  cache.reset(text)
  const large = cache.append({ ...delta, delta: "x".repeat(32769) })!
  expect(large.offset).toBe(0)
  expect(cache.append(delta)).toEqual({ ...large, offset: 32769 })
  expect(cache.read(info, 3, false).tails).toEqual([])
})

test("pending raw arguments never survive execution or include private typing", () => {
  const cache = createLiveWindow()
  const tool = { ...text, type: "tool", tool: "edit", callID: "call", state: { status: "pending", raw: "", input: {} } } as MessageV2.ToolPart
  cache.reset(tool)
  cache.append({ ...delta, field: "raw" })
  expect(cache.read(info, 1, false).tails[0]?.field).toBe("raw")
  cache.reset({ ...tool, tool: "computer_type" })
  expect(cache.append({ ...delta, field: "raw" })).toBeUndefined()
  expect(cache.read(info, 1, false).tails).toEqual([])
})
