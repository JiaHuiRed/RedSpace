import { strict as assert } from "node:assert"
import { EventEmitter } from "node:events"
import { test } from "node:test"
import { failure, observe, resetObservation, trackPage } from "./observation.js"

test("a new reader starts clean, including a previous reader's in-flight requests and document errors", async () => {
  const page = Object.assign(new EventEmitter(), {
    mainFrame: () => page,
    url: () => "https://example.test/",
    locator: () => ({ ariaSnapshot: async () => '- button "Save" [ref=e1]' }),
    title: async () => "Test",
    isClosed: () => false,
  })
  trackPage(page)
  const request = () => ({ url: page.url, isNavigationRequest: () => true, failure: () => ({ errorText: "late" }) })
  const old = request()
  const late = request()
  page.emit("request", old)
  page.emit("request", late)
  page.emit("response", { status: () => 403, request: () => old, frame: page.mainFrame, url: page.url })
  page.emit("pageerror", new Error("first reader"))
  const initial = await observe(page, { diagnostics: true })
  assert.equal(initial.diagnostics.length, 2)
  assert.equal((await observe(page, { incremental: true })).diff, "")

  resetObservation(page)
  const fresh = await observe(page, { incremental: true, diagnostics: true })
  assert.equal(fresh.snapshot, initial.snapshot)
  assert.deepEqual(fresh.diagnostics, [])
  page.emit("framenavigated", page)
  page.emit("requestfailed", late)
  assert.deepEqual((await failure(page, { action: "waitFor" }, new Error("timeout"))).diagnostics, [])

  const next = request()
  page.emit("request", next)
  page.emit("requestfailed", next)
  assert.equal((await observe(page, { diagnostics: true })).diagnostics.length, 1)
})
