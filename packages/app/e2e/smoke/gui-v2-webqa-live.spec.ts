import { expect, test } from "@playwright/test"
import { createServer } from "node:http"
import { mkdir } from "node:fs/promises"
import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"
import { accept, current, read, withPreview } from "../../../redspace/src/session/webqa-preview"

const localPage = `<!doctype html><html><head><meta charset="utf-8"><style>
body{margin:0;background:#0c1830;color:#f0f6ff;font:28px system-ui}
header{padding:26px 56px;border-bottom:1px solid #284165;color:#94dcff;font-weight:bold}
main{max-width:1000px;margin:auto;padding:48px}h1{font-size:66px;margin:16px 0}
p{color:#a6bad5}small{color:#68e8c0;letter-spacing:.15em}
button,input{font:inherit;border-radius:12px;padding:15px 22px;border:1px solid #3d678f}
button{background:#78cffe;color:#091a2c;cursor:pointer}input{background:#0b1630;color:white}
form,article{border:1px solid #3c5c81;background:#132644;padding:30px;border-radius:18px;margin-top:22px}
article{height:320px}output{display:block;color:#6fefbd;padding-top:12px}
[hidden]{display:none}
</style></head><body>
<header>REDSPACE / LOCAL DEVELOPMENT</header>
<main><small>BRANCH · DEV</small><h1>Preview playground</h1>
<p>A local page with an editable preview name.</p>
<button id="open" onclick="document.querySelector('form').hidden = false">Open preview settings</button>
<form hidden onsubmit="event.preventDefault(); document.querySelector('output').textContent = 'Saved: ' + document.querySelector('input').value">
<label for="name">Preview name</label><br><input id="name" placeholder="Enter a name"> <button id="save">Save</button><output></output></form>
<article><h2>Activity</h2><p>Settings changes appear above.</p></article>
<article><h2>End of page</h2></article></main></body></html>`
const repo = new URL("../../../../", import.meta.url)
const require = createRequire(new URL("webqa-server/package.json", repo))

test("right pane follows a real WebQA page and can be reopened without interrupting it", async ({ page }) => {
  test.skip(!process.env.WEBQA_LIVE_E2E, "Requires the separate WebQA npm dependencies and Playwright Chromium.")
  test.setTimeout(45_000)
  const { Client } = require("@modelcontextprotocol/sdk/client/index.js")
  const { StdioClientTransport } = require("@modelcontextprotocol/sdk/client/stdio.js")
  const target = createServer((_, response) => {
    response.setHeader("Content-Type", "text/html; charset=utf-8")
    response.end(localPage)
  })
  await new Promise<void>((resolve, reject) => target.once("error", reject).listen(0, "127.0.0.1", resolve))
  const address = target.address()
  if (!address || typeof address === "string") throw new Error("Missing test address")
  const url = `http://127.0.0.1:${address.port}/`
  const transport = new StdioClientTransport({
    command: "node",
    args: [fileURLToPath(new URL("webqa-server/index.js", repo))],
    env: {
      ...process.env,
      ...(process.env.WEBQA_CHROMIUM_EXECUTABLE
        ? {
            WEBQA_CHROMIUM_EXECUTABLE: process.env.WEBQA_CHROMIUM_EXECUTABLE,
          }
        : {}),
    },
  })
  const mcp = new Client({ name: "webqa-live-smoke", version: "1" })
  const first = fixture.sessions[0]!
  const second = fixture.sessions[1]!
  const call = { directory: first.directory, sessionID: first.id, run: "live-smoke", call: "call_webqa" }
  await page.setViewportSize({ width: 1440, height: 840 })
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return original(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitLiveTest: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let requests = 0
  await page.route(/\/session\/[^/]+\/webqa-preview(?:\?|$)/, (route) => {
    const url = new URL(route.request().url())
    const id = url.pathname.split("/")[2]!
    requests++
    return route.fulfill({
      json: { snapshot: read(url.searchParams.get("directory") ?? "", id, Number(url.searchParams.get("after"))) ?? undefined },
    })
  })
  const recordDir = process.env.WEBQA_RECORD_DIR
  let recording = true
  let recorder: Promise<void> | undefined
  let work: Promise<unknown> | undefined
  try {
    await mcp.connect(transport)
    await page.goto(`/v2.html#code/${first.projectID}/${first.id}`)
    await expect(page.locator("main h1")).toHaveText(first.title)
    await expect.poll(() => requests).toBeGreaterThan(0)
    await page.waitForFunction(() => Object.hasOwn(window, "emitLiveTest"))
    const composer = page.locator('main [data-component="session-reader"] textarea')
    await composer.fill("I can keep typing here while WebQA runs.")
    if (recordDir) {
      await mkdir(recordDir, { recursive: true })
      recorder = (async () => {
        for (let i = 0; recording; i++) {
          const start = Date.now()
          await page.screenshot({ path: `${recordDir}/${String(i).padStart(4, "0")}.jpg`, quality: 78 })
          await new Promise((resolve) => setTimeout(resolve, Math.max(0, 170 - (Date.now() - start))))
        }
      })()
      await page.waitForTimeout(500)
    }
    await page.evaluate(({ directory, sessionID }) => {
      ;(window as unknown as { emitLiveTest: (event: unknown) => void }).emitLiveTest({
        directory,
        payload: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              id: "prt_webqa",
              sessionID,
              messageID: "msg_webqa_demo",
              tool: "webqa_webqa_interact",
              callID: "call_webqa",
              state: { status: "running", input: {}, time: { start: Date.now() } },
            },
          },
        },
      })
    }, call)
    work = withPreview(call, () => {
      const owner = current()!
      return mcp.callTool(
        {
          name: "webqa_interact",
          _meta: { "redspace/webqaPreview": true },
          arguments: {
            steps: [
              { action: "goto", url, waitUntil: "domcontentloaded" },
              { action: "wait", ms: 1700 },
              { action: "click", selector: "#open" },
              { action: "wait", ms: 1400 },
              { action: "fill", selector: "#name", value: "RedSpace live preview" },
              { action: "wait", ms: 1400 },
              { action: "click", selector: "#save" },
              { action: "wait", ms: 1700 },
              { action: "scroll", deltaY: 430 },
              { action: "wait", ms: 1300 },
              { action: "observe", selector: "main" },
            ],
          },
        },
        undefined,
        { onprogress: (value: { message?: string }) => accept(owner, value.message ?? "") },
      )
    })
    const pane = page.getByRole("complementary", { name: "Live browser" })
    const view = pane.getByRole("img", { name: "Live browser" })
    await expect(pane.getByText("WebQA working")).toBeVisible()
    await expect(view).toBeVisible()
    await expect(composer).toBeFocused()
    const openingFrame = await view.getAttribute("src")
    await expect(view).not.toHaveAttribute("src", openingFrame!)
    await expect(pane.getByText("WebQA working")).toBeVisible()
    await pane.getByRole("button", { name: "Close side pane" }).click()
    await expect(pane).toBeHidden()
    await page.locator('[data-action="rail-browser"]').click()
    await expect(pane.getByText("WebQA working")).toBeVisible()
    const result = await work
    expect(JSON.stringify(result)).toContain("Saved: RedSpace live preview")
    await expect(pane.getByText("Last view")).toBeVisible()
    const lastFrame = await view.getAttribute("src")
    expect(lastFrame).not.toBe(openingFrame)
    await page.waitForTimeout(recordDir ? 650 : 0)
    await pane.getByRole("button", { name: "Close side pane" }).click()
    await expect(pane).toBeHidden()
    await page.locator('[data-action="rail-browser"]').click()
    await expect(view).toHaveAttribute("src", lastFrame!)
    expect(read(first.directory, first.id)?.location).toBe(url)
    await pane.getByRole("button", { name: "Freeze and annotate" }).click()
    await expect(pane.locator('[data-component="visual-selection"] img')).toHaveAttribute("src", lastFrame!)
    await pane.getByRole("button", { name: "Back to live" }).click()
    await page.waitForTimeout(recordDir ? 750 : 0)
    recording = false
    await recorder
    await page.evaluate((hash) => {
      location.hash = hash
    }, `#code/${second.projectID}/${second.id}`)
    await expect(page.locator("main h1")).toHaveText(second.title)
    await expect(pane).toBeHidden()
    expect(read("another-workspace", first.id)).toBeNull()
  } finally {
    recording = false
    await recorder?.catch(() => undefined)
    await mcp.close()
    await work?.catch(() => undefined)
    await new Promise<void>((resolve) => target.close(() => resolve()))
  }
})
