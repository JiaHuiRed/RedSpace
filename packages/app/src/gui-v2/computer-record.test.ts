import { expect, test } from "bun:test"
import { computerDetail } from "./computer-record"

test("short edit history distinguishes a declined Enter from an unsent edit and hides raw input", () => {
  const secret = "private message"
  const detail = computerDetail({
    id: "tool1",
    sessionID: "session",
    messageID: "message",
    callID: "call",
    tool: "computer_type",
    type: "tool",
    state: {
      status: "completed",
      input: { text: secret },
      output: secret,
      title: secret,
      time: { start: 0, end: 10 },
      metadata: {
        computer: {
          version: 1,
          action: "type",
          outcome: "cancelled",
          dispatch: "observed",
          reason: "denied",
          textLength: 15,
          point: { x: 500, y: 400 },
          steps: [
            { action: "click", outcome: "verified", dispatch: "observed" },
            { action: "type", outcome: "verified", dispatch: "observed", text: secret },
            { action: "key", outcome: "cancelled", dispatch: "not_sent", key: secret },
            { action: "click", outcome: "verified" },
          ],
        },
      },
    },
  })
  expect(detail?.title).toContain("Enter (Not sent)")
  expect(detail?.title.split(" → ")).toHaveLength(3)
  expect(detail?.title).toContain("15 characters hidden")
  expect(detail?.target).toEqual({ x: 500, y: 400 })
  expect(JSON.stringify(detail)).not.toContain(secret)
})
