import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("background launches and explicit stops are not counted as failed commands", async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const [request, response] = fixture.messages[fixture.sourceID]!
  const job = (id: string, title: string, metadata: Record<string, unknown>) => ({
    sessionID: fixture.sourceID, messageID: response!.info.id, id, callID: id, type: "tool", tool: "bash",
    state: {
      status: "completed", input: { background: true }, output: "Started in background", title, time: { start: 1, end: 2 },
      metadata: { backgroundJob: { dir: id, pid: 123 }, exit: null, ...metadata },
    },
  })
  const items = [request!, { ...response!, parts: [
    job("prt_job_1", "启动本地预览", {}),
    job("prt_job_2", "启动临时测试服务", { exit: 1, backgroundExit: "exit 1", backgroundStopped: true }),
    job("prt_job_3", "运行单元测试", { exit: 1, backgroundExit: "exit 1" }),
  ] }]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const group = page.locator('main [data-slot="tool-group"][data-grouped]')
  const toggle = group.locator('[data-action="toggle-tool-group"]')
  await expect(toggle).toHaveText(/3 个工具.*后台已启动 1.*已停止 1.*1 个失败/)
  await toggle.click()
  await expect(group.locator(".session-reader-status")).toHaveText(["后台已启动", "已停止", "失败"])
  await expect(group.locator('.session-reader-status[data-status="error"]')).toHaveCount(1)
  await captureVisual(group, info, "background-receipts.png")
  await group.locator('[data-part-id="prt_job_2"] .session-reader-toggle').click()
  await expect(group.locator('[data-part-id="prt_job_2"]')).toContainText("exit 1")
})

test("a busy turn has quiet tool groups, one plan panel and a separate stats strip", async ({ page }, info) => {
  await page.setViewportSize({ width: 1400, height: 850 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="850" viewBox="0 0 1400 850"><defs><linearGradient id="g" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#bacfea"/><stop offset="1" stop-color="#ead1ca"/></linearGradient></defs><path fill="url(#g)" d="M0 0h1400v850H0z"/><path fill="#a4b9d2" opacity=".35" d="M0 640q290-180 690 10t710-90v290H0z"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  const [request, response] = fixture.messages[fixture.sourceID]!
  const meta = { sessionID: fixture.sourceID, messageID: response!.info.id }
  const prose = (id: string, text: string) => ({ ...meta, type: "text", id, text })
  const tool = (id: string, name: string, path: string, error?: string, index?: number) => ({
    ...meta, type: "tool", id, tool: name, callID: id,
    state: error
      ? { status: "error", input: { filePath: path }, error, time: { start: 1, end: 2 } }
      : { status: "completed", input: { filePath: path }, output: `${path}: OK`, title: path, metadata: index === undefined ? {} : {
          redspaceBatch: { id: "verify", index, start: index * 400, end: index * 400 + 1000, spans: [[index * 400, index * 400 + 1000]] },
        }, time: { start: 1, end: 2 } },
  })
  const rows = [
    { ...request!, parts: [{ ...request!.parts[0]!, text: "把会话页做得清爽一点，工具过程先收起来，碰到失败还得一眼能看到。" }] },
    { ...response!, parts: [
      prose("prt_g_00_intro", "我先核对现有会话、计划和回滚，再把验证结果放回来。"),
      tool("prt_g_01_read", "read", "src/session-reader.tsx"),
      tool("prt_g_02_read", "read", "src/reader-insights.ts"),
      tool("prt_g_03_edit", "apply_patch", "src/session-content.tsx"),
      tool("prt_g_04_fail", "bash", "check", "预览构建超时，稍后重试。"),
      prose("prt_g_05_outro", "工具记录已折叠，失败仍会标出来；右侧的计划和上下文现在共用一个面板。"),
      tool("prt_g_06_verify", "read", "tests/ui.spec.ts", undefined, 0),
      tool("prt_g_07_verify", "read", "tests/search.spec.ts", undefined, 1),
    ] },
  ]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  await page.route((url) => url.pathname === `/session/${fixture.sourceID}/todo`, (route) =>
    route.fulfill({ headers: { "access-control-allow-origin": "*" }, json: [
      { content: "收拢连续工具记录", status: "completed", priority: "high" },
      { content: "合并右侧计划入口", status: "completed", priority: "medium" },
      { content: "确认回滚前保留输入框", status: "in_progress", priority: "medium" },
    ] }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const main = page.locator("main")
  await expect(main).toHaveAttribute("data-wallpaper", "")
  const bubble = main.locator('[data-role="user"] .session-reader-row-body')
  await expect(bubble).toBeVisible()
  await expect(bubble).toHaveCSS("background-color", "rgb(228, 242, 255)")
  await expect(bubble).toHaveCSS("border-top-color", "rgb(191, 220, 242)")
  await expect(main.locator('[data-role="assistant"] .session-reader-row-body')).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")

  const groups = main.locator('[data-slot="tool-group"][data-grouped]')
  await expect(groups).toHaveCount(2)
  const first = groups.first()
  const toggle = first.locator('[data-action="toggle-tool-group"]')
  await expect(toggle).toHaveText(/4 个工具.*读取 2 次.*改动 1 次.*1 个失败/)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(first.locator('[data-part-id="prt_g_04_fail"]')).toBeHidden()
  await expect(first.locator('[data-part-id="prt_g_01_read"] .session-reader-status')).toHaveCount(0)
  await expect(groups.last().locator('[data-action="toggle-tool-group"]')).toHaveText(/2 个工具.*读取 2 次/)
  await expect(first.locator('[data-slot="tool-group-saving"]')).toHaveCount(0)
  await expect(groups.last().locator('[data-slot="tool-group-elapsed"]')).toContainText("1.4s")
  await expect(groups.last().locator('[data-slot="tool-group-saving"]')).toContainText("600ms")
  await captureVisual(groups.last(), info, "timing.png")
  const stats = main.locator('[data-slot="turn-stats"]')
  await expect(stats).toHaveCSS("font-size", "12px")
  await expect(stats).toHaveCSS("font-variant-numeric", "tabular-nums")
  const model = stats.locator(".reader-turn-stats-model")
  await expect(model).toHaveText("Claude Opus 4.6 · max")
  await expect(model).toHaveAttribute("data-v2-tooltip", "redcode/claude-opus-4-6")
  await expect(stats.locator('[data-slot="turn-cost"]')).toContainText("0.01")
  await expect(stats.locator('[data-slot="turn-tools"]')).toHaveAttribute("data-count", "6")

  const plan = main.locator('[data-tab="plan"]')
  await expect(plan.locator('[data-slot="plan-tab-indicator"]')).toBeVisible()
  await plan.click()
  await expect(main.locator('[data-slot="capsules-panel"]')).toHaveCount(1)
  await expect(main.locator('[data-slot="plan-panel"]')).toContainText("合并右侧计划入口")
  await expect(main.locator('[data-slot="plan-capsule"]')).toHaveCount(0)
  const capture = process.env.REDCODE_E2E_CAPTURE_G === "1"
  if (capture) await main.screenshot({ path: info.outputPath("RedSpace-会话与计划.png"), animations: "disabled" })

  // From turn stats, opening a tool reveals its group, not the neighbouring group.
  await stats.locator("summary").click()
  for (const [id, icon] of [["01_read", "glasses"], ["03_edit", "code-lines"]]) {
    const row = stats.locator(`[data-action="open-turn-tool"][data-part-id="prt_g_${id}"]`)
    await expect(row.locator(`[data-tool-glyph="${icon}"] use`)).toHaveAttribute("href", `#redcode-icon-${icon}`)
  }
  await expect(stats.locator('[data-part-id="prt_g_04_fail"] [data-component="seal-icon"]')).toBeVisible()
  const iconsOnly = process.env.REDCODE_E2E_CAPTURE_TOOL_ICONS === "1"
  if (iconsOnly) await stats.screenshot({ path: info.outputPath("RedSpace-工具图标.png"), animations: "disabled" })
  await stats.locator('[data-action="open-turn-tool"][data-part-id="prt_g_02_read"]').click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await expect(first.locator('[data-part-id="prt_g_02_read"] [data-tool-glyph="glasses"]')).toBeVisible()
  await expect(first.locator('[data-part-id="prt_g_02_read"] [data-slot="tool-output"]')).toContainText("reader-insights.ts")
  await expect(first.locator('[data-part-id="prt_g_04_fail"] [data-tool-glyph="seal"]')).toBeVisible()
  await expect(first.locator('[data-part-id="prt_g_04_fail"] [data-slot="tool-output"]')).toContainText("构建超时")
  await expect(groups.last().locator('[data-action="toggle-tool-group"]')).toHaveAttribute("aria-expanded", "false")
  if (capture) {
    await toggle.click()
    const rewind = main.locator('[data-action="revert-message"]')
    await rewind.hover()
    await rewind.click()
    await expect(page.getByRole("alertdialog")).toBeVisible()
    await page.screenshot({ path: info.outputPath("RedSpace-回滚确认.png"), animations: "disabled" })
    await page.keyboard.press("Escape")
  }

  await page.setViewportSize({ width: 460, height: 820 })
  const entry = main.locator('[data-action="open-capsules"]')
  await expect(entry).toHaveAttribute("aria-expanded", "false")
  await entry.click()
  await main.locator('[data-action="collapse-capsules"]').click()
  await entry.click()
  await main.locator('[data-tab="context"]').click()
  await page.keyboard.press("ArrowRight")
  await page.keyboard.press("ArrowRight")
  await expect(plan).toBeFocused()
  await expect(main.locator('[data-slot="plan-panel"]')).toContainText("合并右侧计划入口")
})

test("Return to latest keeps the near-tail stats clear of the composer toolbar", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 780 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 780"><defs><linearGradient id="g"><stop stop-color="#26344e"/><stop offset="1" stop-color="#615063"/></linearGradient></defs><path fill="url(#g)" d="M0 0h1440v780H0z"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  const [request, response] = fixture.messages[fixture.sourceID]!
  const reply = [...Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 条：这里是可以滚动查看的会话记录。`), "最后一段：验证结果已经整理好了。"].join("\n\n")
  const rows = [request!, { ...response!, parts: [{ ...response!.parts[0]!, text: reply }] }]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const main = page.locator("main")
  const viewport = main.locator('[data-slot="viewport"]')
  const stats = viewport.locator('[data-component="reader-turn-stats"]')
  const latest = main.locator('[data-slot="latest"]')
  const draft = main.locator('textarea[data-slot="draft"]')
  await expect(main).toHaveAttribute("data-wallpaper", "")
  await expect(stats).toBeInViewport({ ratio: 1 })

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 780 })
    await page.emulateMedia({ colorScheme: width === 1440 ? "light" : "dark" })
    if (width === 390) {
      const collapse = main.locator('[data-action="collapse-capsules"]')
      if (await collapse.isVisible()) await collapse.click()
    }
    await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
    await draft.fill("这是还没发送的下一句。")
    const viewportEnd = (await viewport.boundingBox())!.y + (await viewport.boundingBox())!.height
    await viewport.evaluate((el) => { el.scrollTop -= 18 })
    await expect(latest).toBeVisible()
    const fill = await main.locator(".session-reader-composer").evaluate((node) => getComputedStyle(node).backgroundImage)
    expect(fill).toContain(width === 1440 ? "linear-gradient(145deg" : "linear-gradient(110deg")
    await expect(latest).toHaveCSS("background-image", fill)
    if (process.env.REDCODE_E2E_CAPTURE_TAIL === "1" && width === 1440) {
      await main.screenshot({ path: info.outputPath("RedSpace-会话末尾.png"), animations: "disabled" })
    }
    // The button must not steal viewport space or crop the final turn's metadata.
    await expect(stats).toBeInViewport({ ratio: 1 })
    const view = (await viewport.boundingBox())!
    expect(Math.abs(view.y + view.height - viewportEnd)).toBeLessThan(1)
    const button = (await latest.boundingBox())!
    expect(button.y).toBeGreaterThanOrEqual(view.y + view.height)
    expect(button.y + button.height).toBeLessThanOrEqual((await draft.boundingBox())!.y)
    // Return naturally, without clicking the pill. The last bit of wheel inertia may
    // stop inside the follow tolerance rather than exactly on the last pixel.
    await viewport.hover()
    await page.mouse.wheel(0, 14)
    await expect(latest).toBeHidden()
    await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
    await expect(stats).toBeInViewport({ ratio: 1 })
    if (process.env.REDCODE_E2E_CAPTURE_TAIL === "1" && width === 1440) {
      await main.screenshot({ path: info.outputPath("RedSpace-自然滚到底.png"), animations: "disabled" })
    }

    await viewport.evaluate((el) => { el.scrollTop -= 70 })
    await expect(latest).toBeVisible()
    await latest.click()
    await expect(latest).toBeHidden()
    await expect(stats).toBeInViewport({ ratio: 1 })
    await expect(draft).toHaveValue("这是还没发送的下一句。")
  }
})

test("collapsing reasoning at the tail keeps following the running reply", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 780 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  const [request, response] = fixture.messages[fixture.sourceID]!
  const sessionID = fixture.sourceID
  const messageID = response!.info.id
  const partID = "prt_follow_reply"
  const paragraphs = (label: string, count: number) =>
    Array.from({ length: count }, (_, i) => `${label} ${i + 1}`).join("\n\n")
  const lines = paragraphs("The reply can continue streaming after a fold closes.", 5)
  const rows = [
    { ...request!, parts: [{ ...request!.parts[0]!, text: paragraphs("Earlier request content.", 24) }] },
    { ...response!, parts: [
      { type: "reasoning", id: "prt_follow_reasoning", sessionID, messageID, text: paragraphs("Reasoning detail.", 6), time: { start: 1, end: 2 } },
      { type: "text", id: partID, sessionID, messageID, text: lines },
    ] },
  ]
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetchOriginal(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitReaderEvent: (event: unknown) => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)

  const viewport = page.locator('[data-slot="viewport"]')
  const latest = page.locator('[data-slot="latest"]')
  const reasoning = viewport.locator('[data-slot="reasoning"] .session-reader-toggle')
  const gap = () => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
  const top = () => viewport.evaluate((el) => el.scrollTop)
  const sendDelta = async (delta: string) => {
    await page.waitForFunction(() => Object.hasOwn(window, "emitReaderEvent"))
    await page.evaluate((event) => {
      const target = window as unknown as { emitReaderEvent: (event: unknown) => void }
      target.emitReaderEvent(event)
    }, {
      directory: fixture.directory,
      payload: { type: "message.part.delta", properties: { sessionID, messageID, partID, field: "text", delta } },
    })
  }

  await expect.poll(gap).toBeLessThan(2)
  await reasoning.evaluate((el) => (el as HTMLButtonElement).click())
  await expect(reasoning).toHaveAttribute("aria-expanded", "true")
  await expect.poll(gap).toBeLessThan(2)
  const expandedTop = await top()
  // Invoke the same button without Playwright scrolling its newly moved header into view.
  await reasoning.evaluate((el) => (el as HTMLButtonElement).click())
  await expect(reasoning).toHaveAttribute("aria-expanded", "false")
  await expect.poll(top).toBeLessThan(expandedTop - 40)

  await sendDelta("\n\n" + paragraphs("Live reply delta after the layout shrank.", 8))
  await expect(viewport.getByText("Live reply delta after the layout shrank. 8")).toBeInViewport()
  await expect.poll(gap).toBeLessThan(2)
  await expect(latest).toBeHidden()

  await viewport.hover()
  await page.mouse.wheel(0, -210)
  await expect(latest).toBeVisible()
  const readingTop = await top()
  await sendDelta("\n\n" + paragraphs("More live text while reading history.", 8))
  await expect(viewport.getByText("More live text while reading history. 8")).toHaveCount(1)
  await expect.poll(top).toBe(readingTop)
  await expect(latest).toBeVisible()

  await latest.click()
  await expect(latest).toBeHidden()
  await expect.poll(gap).toBeLessThan(2)
  await sendDelta("\n\n" + paragraphs("The live tail follows again after returning.", 8))
  await expect(viewport.getByText("The live tail follows again after returning. 8")).toBeInViewport()
  await expect.poll(gap).toBeLessThan(2)
  await expect(latest).toBeHidden()
})

test("capsule metrics disclose their detail and review opens inside the capsule", async ({ page }, info) => {
  const original = fixture.sessions.find((row) => row.id === fixture.sourceID)!
  const session = { ...original, summary: { files: 3, additions: 18, deletions: 4 } }
  await page.setViewportSize({ width: 1440, height: 860 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: fixture.sessions.map((row) => row.id === session.id ? session : row),
    pageMessages,
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const capsule = page.locator('[data-component="reader-capsules"]')
  const panel = capsule.locator('[data-slot="capsules-panel"]')
  const open = capsule.locator('[data-action="open-capsules"]')
  await expect(capsule).toBeVisible()
  if (!(await panel.isVisible())) await open.click()
  const summary = panel.locator("summary").filter({ has: page.locator('[data-slot="cumulative-total"]') })
  const metric = summary.locator("..")
  await expect(summary.locator(".reader-insight-chevron")).toBeVisible()
  await expect(metric).not.toHaveAttribute("open", "")
  const collapsedHeight = (await panel.boundingBox())!.height
  await captureVisual(panel, info, "capsule-collapsed.png")
  await summary.click()
  await expect.poll(async () => (await panel.boundingBox())!.height).toBeGreaterThan(collapsedHeight)
  await expect(metric).toHaveAttribute("open", "")
  await expect(metric.locator(".reader-insight-details")).toBeVisible()
  await captureVisual(panel, info, "capsule-metrics.png")
  await summary.press("Enter")
  await expect(metric).not.toHaveAttribute("open", "")
  await expect(metric.locator(".reader-insight-details")).toBeHidden()
  await summary.press("Escape")
  await expect(open).toBeFocused()
  await expect(panel).toBeHidden()
  await open.click()
  await capsule.locator('[data-tab="review"]').click()
  const review = capsule.locator('[data-slot="review-panel"]')
  await expect(review.locator('[data-component="project-panel"]')).toBeVisible()
  await expect(page.locator('main [data-component="project-panel"]')).toHaveCount(1)
  await expect(page.locator('main [data-component="project-panel"]:not([data-tab="changes"])')).toHaveCount(0)
  await expect(page.locator('[data-action="review-changes"], [data-action="project-panel"]')).toHaveCount(0)
  expect((await panel.boundingBox())!.height).toBeGreaterThan(collapsedHeight)
  await capsule.locator('[data-tab="context"]').click()
  await expect(review).toHaveCount(0)
  await capsule.locator('[data-tab="review"]').click()
  await expect(review).toBeVisible()
  await capsule.locator('[data-action="collapse-capsules"]').click()
  await expect(review).toHaveCount(0)
  await expect(open).toBeFocused()

  await page.setViewportSize({ width: 560, height: 750 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await open.click()
  await expect(panel.locator('[role="tab"]')).toHaveCount(5)
  const selected = panel.locator('[aria-selected="true"]')
  await selected.press("Home")
  await expect(panel.locator('[data-tab="review"]')).toBeFocused()
  await selected.press("ArrowRight")
  await expect(panel.locator('[data-tab="context"]')).toBeFocused()
  const bounds = (await panel.boundingBox())!
  expect(bounds.x).toBeGreaterThanOrEqual(0)
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(560)
  if (process.env.REDCODE_E2E_CAPTURE_CAPSULE === "1") {
    await panel.screenshot({ path: info.outputPath("RedSpace-胶囊窄幅浅色.png"), animations: "disabled" })
  }
  await selected.press("Escape")
  await expect(open).toBeFocused()
})
