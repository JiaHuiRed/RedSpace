import { expect, test } from "bun:test"
import { codeSoulRoster } from "./code-soul-roster"

test("The Code Soul picker keeps the first entry for each non-empty ID", () => {
  const souls = [
    { id: "other", name: "other", displayName: "空闲工程师" },
    { id: "new", name: "Editor", displayName: "  " },
    { id: "chat-only", name: "chat", displayName: "Chat" },
    { id: "", name: "empty", displayName: "Empty" },
    { id: "other", name: "duplicate", displayName: "Duplicate" },
  ]
  // The roster no longer consults companion profiles: every ID the server lists is a
  // Code Soul, including one whose ID is also used by a Chat companion.
  expect(codeSoulRoster(souls)).toEqual([souls[0], souls[1], souls[2]])
})
