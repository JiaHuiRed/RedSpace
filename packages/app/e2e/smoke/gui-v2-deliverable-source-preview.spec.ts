import { expect, test } from "@playwright/test"
import { apiPath, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

// Only the local desktop is allowed to use the system file opener.
test.beforeEach(async ({ page }) => {
  await page.route("**/verify-v2-host.html**", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
})

async function firstVisibleSourceFrame(page: import("@playwright/test").Page) {
  await page.evaluate(() => {
    const result = window as Window & { firstSourceFrame?: { text: string; colored: boolean; pending: boolean } }
    delete result.firstSourceFrame
    const sample = () => {
      const row = document.querySelector('[data-component="workspace-file-preview"] [data-source-line] code')
      if (row instanceof HTMLElement && row.textContent?.trim() && row.getClientRects().length &&
          getComputedStyle(row).visibility === "visible") {
        result.firstSourceFrame = {
          text: row.textContent,
          colored: !!row.querySelector("[data-syntax-token]"),
          pending: !!row.closest('[aria-busy="true"]'),
        }
        return
      }
      requestAnimationFrame(sample)
    }
    requestAnimationFrame(sample)
  })
}

test("the current TSX deliverable opens as source in the right pane, not in another app", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 850 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const opened: string[] = []
    const state = Object.assign(window, { sourceTokenRequests: 0 })
    const post = Worker.prototype.postMessage
    Worker.prototype.postMessage = function (message, ...args) {
      if (Array.isArray(message?.chunks)) state.sourceTokenRequests++
      return Reflect.apply(post, this, [message, ...args])
    }
    Object.assign(window, { openedDeliverables: opened, api: { openPath: async (path: string) => opened.push(path) } })
  })
  const path = "src/workbench-panel.tsx"
  let source = 'export function WorkspacePanel() {\n  return <section className="summary">当前工作区</section>\n}'
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  const rows = [
    { ...user!, parts: [{ ...user!.parts[0]!, text: "给工作台加一个摘要组件。" }] },
    {
      ...assistant!,
      info: { ...assistant!.info, time: { created: 1700000001000, completed: 1700000002000 } },
      parts: [
        {
          id: "prt_written_source", messageID: assistant!.info.id, sessionID: fixture.sourceID,
          type: "tool", tool: "write", callID: "call_written_source",
          state: {
            status: "completed", input: { filePath: path }, output: "done", title: path,
            metadata: { filepath: path, exists: false }, time: { start: 1700000001100, end: 1700000001200 },
          },
        },
        {
          id: "prt_written_reply", messageID: assistant!.info.id, sessionID: fixture.sourceID,
          type: "text", text: "摘要组件已写入，可以直接查看源码。",
        },
      ],
    },
  ]
  const reads: URL[] = []
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  await page.route(apiPath("/file/content"), (route) => {
    reads.push(new URL(route.request().url()))
    return reads.length === 1
      ? route.fulfill({ status: 503, json: { message: "Unavailable" } })
      : route.fulfill({ json: { type: "text", content: source } })
  })
  await page.goto(`/verify-v2-host.html?local-media=1#code/${fixture.project.id}/${fixture.sourceID}`)
  const open = page.locator('[data-action="open-deliverable"]')
  await expect(open).toHaveAccessibleName("查看 " + path)
  expect(reads).toHaveLength(0)
  await open.click()
  const pane = page.locator('.gui-v2-side')
  const preview = pane.locator('[data-component="workspace-file-preview"]')
  await expect(preview.getByRole("alert")).toBeVisible()
  await firstVisibleSourceFrame(page)
  await preview.locator('[data-action="project-panel-retry-file"]').click()
  const code = preview.locator('[data-slot="file-text"]')
  await expect(code).toContainText('return <section className="summary">')
  await expect(code.locator("[data-syntax-token]").filter({ hasText: "return" }).first()).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => code.locator("[data-syntax-token]").evaluateAll((tokens) =>
    new Set(tokens.map((token) => getComputedStyle(token).color)).size,
  )).toBeGreaterThan(2)
  await expect(pane.locator("iframe")).toHaveCount(0)
  expect(reads.map((url) => [url.searchParams.get("directory"), url.searchParams.get("path")]))
    .toEqual([[fixture.directory, path], [fixture.directory, path]])
  expect(await page.evaluate(() => (window as unknown as { openedDeliverables: string[] }).openedDeliverables)).toEqual([])
  if (process.env.REDCODE_E2E_CAPTURE_SOURCE_PREVIEW === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-本轮产出源码预览.png"), animations: "disabled" })
  }
  const tokenRequests = () => page.evaluate(() => (window as unknown as { sourceTokenRequests: number }).sourceTokenRequests)
  // Text can paint before syntax. Never show the previous version while waiting for the worker.
  async function checkFrame() {
    const frame = () => page.evaluate(() => (window as Window & { firstSourceFrame?: {
      text: string; colored: boolean; pending: boolean
    } }).firstSourceFrame)
    await expect.poll(frame).toMatchObject({ text: source.split("\n")[0] })
    const first = (await frame())!
    expect(first.colored || first.pending).toBe(true)
    await expect(code.locator("[data-syntax-token]").first()).toBeVisible()
  }
  await checkFrame()
  await pane.locator('[data-action="close-side-pane"]').click()
  await expect(pane).toHaveCount(0)
  await expect(open).toBeFocused()

  const initialRequests = await tokenRequests()

  await firstVisibleSourceFrame(page)
  await open.click()
  await checkFrame()
  expect(await tokenRequests()).toBe(initialRequests)

  await pane.locator('[data-action="close-side-pane"]').click()
  source = source.replace("WorkspacePanel", "UpdatedPanel") + "\n// more code".repeat(120)
  await firstVisibleSourceFrame(page)
  await open.click()
  await checkFrame()
  await expect(code.locator('[data-syntax-token]').filter({ hasText: "UpdatedPanel" })).toBeVisible()
  expect(await tokenRequests()).toBeGreaterThan(initialRequests)
  const go = (target: string) => page.evaluate((hash) => { location.hash = hash }, `#code/${fixture.project.id}/${target}`)
  await code.evaluate((el) => { el.scrollTop = 450 })
  await expect.poll(() => code.evaluate((el) => el.scrollTop)).toBeGreaterThan(400)
  const before = reads.length
  await page.evaluate(() => { location.hash = "#home" })
  await expect(preview).toHaveCount(0)
  expect(reads).toHaveLength(before)
  source = source.replace("UpdatedPanel", "NewestPanel")
  await go(fixture.sourceID)
  await expect(code).toContainText("NewestPanel")
  await expect.poll(() => code.evaluate((el) => el.scrollTop)).toBeGreaterThan(400)
  expect(reads).toHaveLength(before + 1)
  await pane.locator('[data-action="close-side-pane"]').click()
  await go(fixture.targetID)
  await expect(page.locator("main h1")).toHaveText(fixture.sessions[1]!.title)
  await go(fixture.sourceID)
  await expect(open).toBeVisible()
  await expect(preview).toHaveCount(0)
  expect(reads).toHaveLength(before + 1)
})

test("TXT, Markdown and images from the assistant stay in RedSpace whether opened from prose or cards", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 850 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const opened: string[] = []
    Object.assign(window, { openedDeliverables: opened, api: { openPath: async (path: string) => opened.push(path) } })
  })
  const txt = ".redcode/temp/merge-msg-dev.txt"
  const md = "docs/preview.md"
  const document = [
    "# 本轮成果", "", "## 回归检查", "",
    "- 文件均可在右栏打开。", "",
    "| 检查项 | 结果 | 样例数 |",
    "| :--- | :--- | ---: |",
    "| H1/H2 层级 | 样式区分明确 | 2 |",
    "| 表格对齐 | 数字靠右 | 18 |",
    "| 长路径 | `docs/preview.md` | 3 |",
  ].join("\n")
  const png = "output/preview.png"
  const artifact = "output/project.zip"
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  const textResponse = "[查看提交说明](./" + txt + ") · [阅读文档](./" + md + ") · ![查看示意图](./" + png + ")"
  const rows = [
    { ...user!, parts: [{ ...user!.parts[0]!, text: "给我看本轮产出。" }] },
    {
      ...assistant!,
      info: { ...assistant!.info, time: { created: 1700000001000, completed: 1700000002000 } },
      parts: [...[txt, md, png, artifact].map((path, index) => ({
        id: "prt_file_" + index, messageID: assistant!.info.id, sessionID: fixture.sourceID,
        type: "tool" as const, tool: "write", callID: "call_file_" + index,
        state: {
          status: "completed" as const, input: { filePath: path }, output: "done", title: path,
          metadata: { filepath: path, exists: false }, time: { start: 1700000001100, end: 1700000001200 },
        },
      })), {
        id: "prt_paths", messageID: assistant!.info.id, sessionID: fixture.sourceID,
        type: "text" as const, text: textResponse,
      }],
    },
  ]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  const reads: string[] = []
  await page.route(apiPath("/file/content"), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path")!
    reads.push(path)
    const image = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M/wHwAF/gL+H9s/nwAAAABJRU5ErkJggg=="
    return route.fulfill({ json: path === png
      ? { type: "text", content: image, encoding: "base64", mimeType: "image/png" }
      : { type: "text", content: path === md ? document : "[Zhiwei] polish the RedSpace workbench\n\nKeep file previews in RedSpace." } })
  })
  await page.goto(`/verify-v2-host.html?local-media=1#code/${fixture.project.id}/${fixture.sourceID}`)
  const card = (name: string) => page.getByRole("button", { name, exact: true })
  const preview = page.locator('[data-component="workspace-file-preview"]')
  const close = async () => {
    await page.locator('[data-action="close-side-pane"]').click()
    await expect(preview).toHaveCount(0)
  }
  await expect(card("查看 " + txt)).toBeVisible()
  expect(reads).toEqual([])
  await card("查看 " + txt).click()
  await expect(preview.locator('[data-slot="file-text"]')).toContainText("[Zhiwei] polish")
  if (process.env.REDCODE_E2E_CAPTURE_SOURCE_PREVIEW === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-TXT.png"), animations: "disabled" })
  }
  await close()
  await page.getByRole("link", { name: "查看提交说明", exact: true }).click()
  await expect(preview.locator('[data-slot="file-text"]')).toContainText("[Zhiwei] polish")
  await close()
  await page.getByRole("link", { name: "阅读文档", exact: true }).click()
  const markdown = preview.locator('[data-slot="file-markdown"]')
  await expect(markdown.getByRole("heading", { name: "本轮成果" })).toBeVisible()
  await expect(markdown.getByRole("listitem")).toHaveText("文件均可在右栏打开。")
  const table = markdown.locator("table")
  await expect(table.locator("tbody tr")).toHaveCount(3)
  await expect(table.locator("thead th").last()).toHaveCSS("text-align", "right")
  await expect(table.locator("tbody td").first()).toHaveCSS("border-bottom-style", "solid")
  expect(await markdown.locator("h1").evaluate((h1) =>
    parseFloat(getComputedStyle(h1).fontSize) > parseFloat(getComputedStyle(h1.parentElement!.parentElement!.querySelector("h2")!).fontSize),
  )).toBe(true)
  if (process.env.REDCODE_E2E_CAPTURE_SOURCE_PREVIEW === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-Markdown.png"), animations: "disabled" })
  }
  await preview.getByRole("button", { name: "查看源码" }).click()
  await expect(preview.locator('[data-slot="file-text"]')).toContainText("# 本轮成果")
  await preview.getByRole("button", { name: "返回预览" }).click()
  await expect(markdown.locator("h1")).toHaveText("本轮成果")
  await close()
  await card("查看 " + md).click()
  await expect(markdown.getByRole("heading", { name: "本轮成果" })).toBeVisible()
  await close()
  for (const trigger of [page.getByRole("link", { name: "查看示意图" }), card("查看 " + png)]) {
    await trigger.click()
    const image = preview.getByRole("img", { name: png })
    await expect(image).toBeVisible()
    await expect.poll(() => image.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBeGreaterThan(0)
    await close()
  }
  expect(reads).toEqual([txt, txt, md, md, png, png])
  const opened = () => page.evaluate(() => (window as unknown as { openedDeliverables: string[] }).openedDeliverables)
  expect(await opened()).toEqual([])
  await card("打开 " + artifact).click()
  await expect.poll(opened).toEqual([`${fixture.directory}/${artifact}`.replaceAll("/", "\\")])
})
