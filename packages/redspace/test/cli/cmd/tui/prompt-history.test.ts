import { expect, test } from "bun:test"
import { isDuplicateEntry, type PromptInfo } from "../../../../src/cli/cmd/tui/component/prompt/history"

const entry: PromptInfo = { input: "describe this", parts: [] }

test("prompt history only deduplicates matching consecutive entries", () => {
  expect(isDuplicateEntry(undefined, entry)).toBe(false)
  expect(isDuplicateEntry(entry, { ...entry, parts: [] })).toBe(true)
  expect(isDuplicateEntry(entry, { ...entry, input: "something else" })).toBe(false)
  expect(isDuplicateEntry({ ...entry, mode: "normal" }, { ...entry, mode: "shell" })).toBe(false)
})

test("different attachments with the same filename keep separate entries", () => {
  const file = { type: "file", mime: "image/png", filename: "a.png", url: "data:image/png;base64,AAA" } as const
  const a = { ...entry, parts: [file] }
  const b = { ...entry, parts: [{ ...file, url: "data:image/png;base64,BBB" }] }
  expect(isDuplicateEntry(a, b)).toBe(false)
})
