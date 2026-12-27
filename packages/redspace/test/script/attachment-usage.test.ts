import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import { attachmentUsage } from "../../script/attachment-usage"

test("counts exact repeats within a session, role and trust boundary without exposing originals", () => {
  using db = new Database(":memory:")
  db.run("CREATE TABLE part(id INTEGER PRIMARY KEY, session_id TEXT, data TEXT)")
  const add = db.query("INSERT INTO part(session_id, data) VALUES(?,?)")
  const image = { type: "file", mime: "image/png", url: "data:image/png;base64,YWJj" }
  for (const session of ["one", "one", "private"]) add.run(session, JSON.stringify(image))
  add.run("one", JSON.stringify({ ...image, metadata: { trust: "untrusted" } }))
  add.run("one", JSON.stringify({ ...image, url: "https://private.invalid" }))
  add.run("one", JSON.stringify({ type: "tool", state: { attachments: [image, image] } }))
  add.run("one", "{")
  db.run("PRAGMA query_only = 1")
  expect(attachmentUsage(db)).toEqual({
    sessionsWithImages: 2, sessionsWithRepeats: 1, images: 6, bytes: 18,
    repeatImages: 2, repeatBytes: 6, externalImages: 1, malformed: 1,
  })
})
