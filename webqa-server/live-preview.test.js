import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { livePreview } from "./live-preview.js"

function setup() {
  const messages = []
  const controller = new AbortController()
  const preview = livePreview(
    {
      _meta: { progressToken: "test", "redspace/webqaPreview": true },
      signal: controller.signal,
      sendNotification: async ({ params }) => {
        messages.push(params.message)
      },
    },
    "http://localhost:5173",
  )
  const page = Object.assign(new EventEmitter(), {
    isClosed: () => false,
    url: () => "http://localhost:5173/check?token=secret#tab",
    mainFrame: () => page,
  })
  preview.show(page)
  return { preview, messages, page, controller }
}

test("the final preview follows the last action even if an earlier screenshot was in flight", async () => {
  const { preview, messages, page } = setup()
  let start
  const first = new Promise((resolve) => {
    start = resolve
  })
  let release
  const earlier = new Promise((resolve) => {
    release = resolve
  })
  let captured = 0
  page.screenshot = () => {
    if (++captured > 1) return Promise.resolve(Buffer.from("last"))
    start()
    return earlier
  }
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
      jpeg: Buffer.from("last").toString("base64"),
      location: "http://localhost:5173/check",
    })
  } finally {
    clearTimeout(guard)
    release(Buffer.from("earlier"))
    await preview.finish()
  }
})

test("the exact 240000-character budget keeps the original preview", async () => {
  const { preview, messages, page } = setup()
  const image = Buffer.alloc(180_000)
  page.screenshot = async () => image
  await preview.finish()
  assert.equal(JSON.parse(messages[1].slice("redspace:webqa:".length)).jpeg, image.toString("base64"))
  assert.equal(page.listenerCount("framenavigated"), 0)
})

function oversized(capture) {
  const fixture = setup()
  const { page } = fixture
  const calls = []
  const session = {
    async send(method, options) {
      calls.push({ method, options })
      if (method === "Page.getLayoutMetrics") {
        return { cssVisualViewport: { pageX: 12, pageY: 950, clientWidth: 1280, clientHeight: 800 } }
      }
      return { data: capture() }
    },
    async detach() {
      calls.push({ method: "detach" })
    },
  }
  page.screenshot = async () => Buffer.alloc(180_001)
  page.context = () => ({
    async newCDPSession(target) {
      assert.equal(target, page)
      return session
    },
  })
  return { ...fixture, calls }
}

test("oversized frames use the scrolled viewport of the same page and bounded retries", async () => {
  let attempts = 0
  const { preview, messages, calls } = oversized(() => (++attempts === 1 ? "x".repeat(240_004) : "/9j/small"))
  await preview.finish()
  assert.deepEqual(
    calls.map((c) => c.method),
    ["Page.getLayoutMetrics", "Page.captureScreenshot", "Page.captureScreenshot", "detach"],
  )
  assert.deepEqual(calls[1].options.clip, { x: 12, y: 950, width: 1280, height: 800, scale: 0.5 })
  assert.equal(calls[1].options.captureBeyondViewport, false)
  assert.equal(calls[2].options.clip.scale, 0.25)
  assert.deepEqual(JSON.parse(messages[1].slice("redspace:webqa:".length)), {
    jpeg: "/9j/small",
    location: "http://localhost:5173/check",
  })
})

test("a stalled attachment cannot hold the tool open or capture a frame later", { timeout: 2000 }, async () => {
  const { preview, messages, page } = setup()
  const { promise, resolve } = Promise.withResolvers()
  page.screenshot = async () => Buffer.alloc(180_001)
  page.context = () => ({ newCDPSession: () => promise })
  await preview.finish()
  let detached = false
  resolve({
    detach: () => {
      detached = true
    },
  })
  await promise
  assert.equal(detached, true)
  assert.deepEqual(messages, ["redspace:webqa:start"])
  assert.equal(page.listenerCount("framenavigated"), 0)
})

for (const [reason, invalidate] of [
  [
    "redirect",
    ({ page }) => {
      page.url = () => "https://example.com"
    },
  ],
  ["same-URL reload", ({ page }) => page.emit("framenavigated", page.mainFrame())],
  [
    "tab switch",
    ({ preview, page }) => {
      preview.show(new EventEmitter())
      preview.show(page)
    },
  ],
  ["cancellation", ({ controller }) => controller.abort()],
  [
    "closed page",
    ({ page }) => {
      page.isClosed = () => true
    },
  ],
  ["persistent overflow", () => "x".repeat(240_004)],
  [
    "capture error",
    () => {
      throw new Error("closed")
    },
  ],
]) {
  test(`oversized frames do not publish after ${reason}`, async () => {
    const fixture = oversized(() => {
      const result = invalidate(fixture)
      return typeof result === "string" ? result : "/9j/stale"
    })
    await fixture.preview.finish()
    assert.deepEqual(fixture.messages, ["redspace:webqa:start"])
    assert.equal(fixture.calls.at(-1).method, "detach")
    assert.equal(fixture.page.listenerCount("framenavigated"), 0)
  })
}

test("stable frames back off; a new action wakes capture and finish stops all polling", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const { preview, page, messages } = setup()
  let captures = 0
  let value = "same"
  page.screenshot = async () => {
    captures++
    return Buffer.from(value)
  }
  async function tick(ms) {
    t.mock.timers.tick(ms)
    await new Promise((resolve) => setImmediate(resolve))
  }
  for (let i = 0; i < 20; i++) await tick(300)
  assert.ok(captures < 12 && captures > 4)
  assert.equal(messages.length, 2)
  const count = captures
  value = "changed"
  preview.show(page)
  await tick(300)
  assert.equal(captures, count + 1)
  assert.equal(messages.length, 3)
  await preview.finish()
  await tick(1800)
  assert.equal(captures, count + 2)
  t.diagnostic("Static 6s: " + count + " captures vs 20 at fixed rate")
})
