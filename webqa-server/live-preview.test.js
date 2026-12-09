import { strict as assert } from "node:assert"
import { test } from "node:test"
import { livePreview } from "./live-preview.js"

test("the final preview follows the last action even if an earlier screenshot was in flight", async () => {
  const messages = []
  const preview = livePreview({
    _meta: { progressToken: "test", "redspace/webqaPreview": true },
    signal: new AbortController().signal,
    sendNotification: async ({ params }) => { messages.push(params.message) },
  }, "http://localhost:5173")
  let start
  const first = new Promise((resolve) => { start = resolve })
  let release
  const earlier = new Promise((resolve) => { release = resolve })
  let captured = 0
  preview.show({
    isClosed: () => false,
    url: () => "http://localhost:5173/check?token=secret#tab",
    screenshot() {
      if (++captured > 1) return Promise.resolve(Buffer.from("last"))
      start()
      return earlier
    },
  })
  // The implementation's capture timer is unref'd; keep the test alive until the first capture.
  const guard = setTimeout(() => start(), 1500)
  try {
    await first
    assert.equal(captured, 1)
    const finish = preview.finish()
    release(Buffer.from("earlier"))
    await finish
    assert.equal(captured, 2)
    assert.deepEqual(JSON.parse(messages.at(-1).slice("redspace:webqa:".length)), {
      jpeg: Buffer.from("last").toString("base64"), location: "http://localhost:5173/check",
    })
  } finally {
    clearTimeout(guard)
    release(Buffer.from("earlier"))
    await preview.finish()
  }
})
