import { expect, test } from "bun:test"
import { assign, strip } from "../../../../src/cli/cmd/tui/component/prompt/part"

const file = { type: "file", mime: "image/png", filename: "tiny.png", url: "data:image/png;base64,abc" } as const
const ids = { id: "prt_old", sessionID: "ses_old", messageID: "msg_old" }

test("strip removes persisted ids from reused file parts", () => {
  expect(strip({ ...file, ...ids })).toEqual(file)
})

test("assign replaces the stale part id and keeps the attachment", () => {
  const next = assign({ ...file, ...ids })
  expect(next.id).not.toBe(ids.id)
  expect(next.id.startsWith("prt_")).toBe(true)
  expect(next).toMatchObject(file)
})
