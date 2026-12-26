import { expect, test } from "bun:test"
import type { Message, Part } from "@redcode-ai/sdk/v2/client"
import { createStore, produce } from "solid-js/store"
import { applyOptimisticAdd, applyOptimisticRemove, mergeOptimisticPage } from "../directory-sync"
import { applyDirectoryEvent } from "./event-reducer"
import type { State } from "./types"

const message = { id: "m", sessionID: "s", role: "assistant", time: { created: 1 } } as Message
const ids = { sessionID: "s", messageID: "m" }

function setup(parts?: Part[]) {
  const initial: Pick<State, "message" | "part"> = parts
    ? { message: { s: [message] }, part: { m: parts } }
    : { message: {}, part: {} }
  const [store, setStore] = createStore(initial as State)
  const send = (type: string, properties: object) =>
    applyDirectoryEvent({ event: { type, properties }, store, setStore, directory: "/", push() {}, loadLsp() {} })
  return { store, setStore, send }
}

test("a late reasoning part sorts ahead of text without losing text deltas or removals", () => {
  const text: Part = { ...ids, id: "a", type: "text", text: "A" }
  const reasoning: Part = { ...ids, id: "z", type: "reasoning", text: "Z", time: { start: 1 } }
  const page = mergeOptimisticPage(
    { session: [message], part: [{ id: "m", part: [text, reasoning] }], complete: true },
    [{ message, parts: [{ ...reasoning, id: "b" }] }],
  )
  const { store, send } = setup(page.part[0]!.part)
  const order = () => store.part.m.map((item) => item.id)
  expect(order()).toEqual(["b", "z", "a"])
  const original = store.part.m[2]
  send("message.part.updated", { part: { ...reasoning, id: "y" } })
  send("message.part.updated", { part: { ...text, text: "new" } })
  send("message.part.delta", { ...ids, partID: "a", field: "text", delta: "!" })
  expect(order()).toEqual(["b", "y", "z", "a"])
  expect(store.part.m.at(-1)).toBe(original)
  expect(original).toMatchObject({ text: "new!" })
  send("message.part.removed", { ...ids, partID: "a" })
  expect(order()).toEqual(["b", "y", "z"])
})

test("optimistic tools accept pending input only until the server starts running them", () => {
  const { store, setStore, send } = setup()
  const tool: Part = {
    ...ids,
    id: "tool",
    type: "tool",
    tool: "write",
    callID: "call",
    state: { status: "pending", input: {}, raw: "a" },
  }
  setStore(produce((draft) => applyOptimisticAdd(draft, { sessionID: "s", message, parts: [tool] })))
  const delta = { ...ids, partID: tool.id, field: "raw", delta: "b" }
  send("message.part.delta", delta)
  const part = store.part.m[0]
  expect(part).toMatchObject({ state: { raw: "ab" } })
  send("message.part.updated", { part: { ...tool, state: { status: "running", input: {}, time: { start: 1 } } } })
  send("message.part.delta", delta)
  expect(store.part.m[0]).toBe(part)
  expect(part).toMatchObject({ state: { status: "running" } })
  expect(part).not.toHaveProperty("state.raw")
  setStore(produce((draft) => applyOptimisticRemove(draft, ids)))
  expect(store.part.m).toBeUndefined()
  expect(store.message.s).toHaveLength(0)
})
