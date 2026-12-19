import { expect, test } from "bun:test"
import { fitToolResult } from "../../src/session/image-tokens"
import { beginObservation, delivered } from "../../src/session/webqa-preview"

const owner = { directory: "/project", sessionID: "a", run: "r", call: "c" }
const reply = (text: string) => ({ content: [{ type: "text", text }] })

test("WebQA scopes are anonymous, session-bound and renewed after output fitting drops text", () => {
  const first = beginObservation(owner)
  const result = reply("snapshot")
  first.received(result)
  delivered(result, "snapshot")
  expect(first.token).not.toContain(owner.directory)
  expect(beginObservation({ ...owner, sessionID: "b" }).token).not.toBe(first.token)
  const second = beginObservation({ ...owner, call: "next" })
  expect(second.token).toBe(first.token)
  const text = "button ".repeat(12_000)
  const large = reply(text)
  second.received(large)
  const fitted = fitToolResult({ text }, { providerID: "test" })
  expect(fitted.truncated).toBe(true)
  delivered(large, fitted.text)
  expect(beginObservation(owner).token).not.toBe(first.token)
})

test("an overlapping call cannot acknowledge a newer WebQA result", () => {
  const early = beginObservation(owner)
  const late = beginObservation(owner)
  const result = reply("older")
  early.received(result)
  delivered(result, "older")
  expect(late.token).not.toBe(early.token)
  expect(beginObservation(owner).token).not.toBe(late.token)
})
