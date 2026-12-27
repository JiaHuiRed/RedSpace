import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test"
import { apiPath, mockRedCodeServer } from "../utils/mock-server"
import { createRenderingBaseline, fixture, pageMessages } from "./session-timeline.fixture"

test.use({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 1,
  locale: "zh-CN", timezoneId: "Asia/Hong_Kong", colorScheme: "light" })

const sessionID = fixture.sourceID
const href = (id: string) => "#code/" + fixture.project.id + "/" + id
const editor = (page: Page) => page.locator('main textarea[data-slot="draft"]')

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
  })
})

async function start(page: Page, id = sessionID) {
  await page.goto("/v2.html" + href(id))
  await page.addStyleTag({ content: `
    body, button, input, textarea, pre, code, .session-reader-viewport * {
      font-family: "Noto Sans CJK SC", "Microsoft YaHei", sans-serif !important;
    }
    .workbench-island, [data-slot="turn-stats"], time { visibility: hidden !important; }
  ` })
  await expect(editor(page)).toBeVisible()
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
}

// The ordinary test never modifies a reference image. Comparison is explicitly
// enabled on machines with a reviewed baseline for this OS and font stack.
async function checkpoint(target: Locator, info: TestInfo, name: string) {
  const options = { animations: "disabled", caret: "hide", scale: "css" } as const
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL === "1") {
    await info.attach(name, { body: await target.screenshot(options), contentType: "image/png" })
  }
  if (process.env.REDCODE_E2E_COMPARE_VISUAL === "1") {
    await expect(target).toHaveScreenshot(name + ".png", { ...options, maxDiffPixels: 0 })
  }
}

test("trail restores the long reader and its draft", async ({ page }, info) => {
  const baseline = createRenderingBaseline("manyTurns")
  await mockRedCodeServer(page, baseline)
  await start(page, baseline.sample.sessionID)
  const viewport = page.locator("main .session-reader-viewport")
  await expect(viewport.getByText(baseline.sample.expected.tailText, { exact: true })).toBeInViewport()
  await editor(page).fill("这份草稿只属于长会话")
  await viewport.evaluate((el) => { el.scrollTop -= 380 })
  const anchor = await viewport.evaluate((el) => {
    const top = el.getBoundingClientRect().top
    return Array.from(el.querySelectorAll<HTMLElement>("[data-row-id]")).find((row) =>
      row.getBoundingClientRect().top >= top)?.dataset.rowId
  })
  expect(anchor).toBeTruthy()
  await page.evaluate((hash) => { location.hash = hash }, href(sessionID))
  await expect(editor(page)).toHaveValue("")
  await page.locator('[data-action="session-back"]').click()
  await expect(editor(page)).toHaveValue("这份草稿只属于长会话")
  await expect(viewport.locator(`[data-row-id="${anchor}"]`)).toBeInViewport()
  await checkpoint(editor(page), info, "trail")
  await page.locator('[data-action="session-forward"]').click()
  await expect(editor(page)).toHaveValue("")
})

test("IME selection leaves Chinese text in the editor", async ({ page }, info) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let posts = 0
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname.includes("/prompt")) posts++
  })
  await start(page)
  const field = editor(page)
  await field.focus()
  await field.dispatchEvent("compositionstart", { data: "chong" })
  await page.keyboard.insertText("重")
  await field.press("Enter")
  await field.dispatchEvent("compositionend", { data: "重" })
  await page.keyboard.insertText("庆，下一站是成都。")
  await expect(field).toHaveValue("重庆，下一站是成都。")
  await checkpoint(field, info, "ime")
  expect(posts).toBe(0)
})

test("streaming a grouped tool turn preserves the draft and ordered tail", async ({ page }, info) => {
  const [prompt, response] = fixture.messages[sessionID]!
  const messageID = response!.info.id
  const parts = ["prt_check_a", "prt_check_b"].map((id) => ({
    id, sessionID, messageID, callID: id, type: "tool", tool: "read",
    state: { status: "completed", input: { filePath: id }, output: "content", title: id, metadata: {}, time: { start: 1, end: 3 } },
  }))
  const partID = "prt_check_text"
  const reply = { ...response!, parts: [...parts, { id: partID, type: "text", sessionID, messageID, text: "开始 " }] }
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetch(input, init)
      const body = new ReadableStream<Uint8Array>({ start(controller) {
        Object.assign(window, { readerDelta: (event: unknown) =>
          controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n")) })
      } })
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [prompt!, reply] }) })
  await start(page)
  const group = page.locator('main [data-action="toggle-tool-group"]').first()
  await group.click()
  await editor(page).fill("保留我的草稿")
  await page.waitForFunction(() => Object.hasOwn(window, "readerDelta"))
  await page.evaluate(({ directory, sessionID, messageID, partID }) => {
    const emit = (window as unknown as { readerDelta: (event: unknown) => void }).readerDelta
    for (const delta of ["甲", "乙", "丙", "结束"]) emit({
      directory, payload: { type: "message.part.delta", properties: { sessionID, messageID, partID, field: "text", delta } },
    })
  }, { directory: fixture.directory, sessionID, messageID, partID })
  await expect(page.locator("main .session-reader-viewport")).toContainText("甲乙丙结束")
  await expect(editor(page)).toHaveValue("保留我的草稿")
  const expanded = page.locator('main [data-slot="tool-group"]').first()
  await expect(expanded.locator('[data-slot="tool"]')).toHaveCount(2)
  await checkpoint(expanded, info, "tools")
})

test("narrow file preview stays in its pane", async ({ page }, info) => {
  await page.setViewportSize({ width: 720, height: 780 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(apiPath("/file"), route => route.fulfill({ json: [
    { name: "路径.ts", path: "路径.ts", type: "file", ignored: false },
  ] }))
  await page.route(apiPath("/file/content"), route => route.fulfill({ json: {
    type: "text", content: "export const city = '重庆'\n", path: "路径.ts",
  } }))
  await start(page)
  await page.locator('[data-action="rail-project"]').click()
  await page.locator('[data-action="project-panel-file"][data-path="路径.ts"]').click()
  const file = page.locator('[data-slot="file-view"]')
  await expect(file).toContainText("重庆")
  const sourceLine = file.locator('[data-source-line="1"] > code')
  await expect(sourceLine).toBeVisible()
  await expect(sourceLine.locator("[data-syntax-token]").first()).toBeVisible()
  await expect(sourceLine).toContainText("重庆")
  await expect(file).toBeInViewport()
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await checkpoint(file, info, "file")
})
