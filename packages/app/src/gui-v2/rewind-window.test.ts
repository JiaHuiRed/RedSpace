import { expect, test } from "bun:test"
import type { SessionFeedRow } from "./session-feed"
import { rewindSuccessor } from "./rewind-window"

const row = (id: string): SessionFeedRow => ({
  info: {
    id,
    sessionID: "ses_test",
    role: "user",
    time: { created: 0 },
    agent: "build",
    model: { providerID: "fixture", modelID: "model" },
  },
  parts: [],
})
const allowed = () => true

test("partial history cannot move the boundary backward or restore an unseen suffix", () => {
  expect(rewindSuccessor([row("u1"), row("u2")], "u20", "u1", true, allowed)).toBeUndefined()
  const suffix = [row("u19"), row("u20"), row("u21")]
  expect(rewindSuccessor(suffix, "u20", "u19", false, allowed)).toBeUndefined()
  expect(rewindSuccessor(suffix, "u20", "u20", true, allowed)?.next?.info.id).toBe("u21")
  expect(rewindSuccessor(suffix, "u20", "u21", true, allowed)).toBeUndefined()
  expect(rewindSuccessor(suffix, "u20", "u21", false, allowed)).toEqual({ next: undefined })
})
