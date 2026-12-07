import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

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
  const tool = (id: string, name: string, path: string, error?: string) => ({
    ...meta, type: "tool", id, tool: name, callID: id,
    state: error
      ? { status: "error", input: { filePath: path }, error, time: { start: 1, end: 2 } }
      : { status: "completed", input: { filePath: path }, output: `${path}: OK`, title: path, metadata: {}, time: { start: 1, end: 2 } },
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
      tool("prt_g_06_verify", "read", "tests/ui.spec.ts"),
      tool("prt_g_07_verify", "read", "tests/search.spec.ts"),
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
  const values = await bubble.evaluate((node) => {
    const swatch = document.createElement("span")
    swatch.style.backgroundColor = "var(--v2-background-bg-base)"
    swatch.style.borderColor = "var(--v2-border-border-base)"
    node.append(swatch)
    const actual = getComputedStyle(node)
    const expected = getComputedStyle(swatch)
    const match = [actual.backgroundColor, actual.borderTopColor].join("/") ===
      [expected.backgroundColor, expected.borderTopColor].join("/")
    swatch.remove()
    return match
  })
  expect(values).toBe(true)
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
  const stats = main.locator('[data-slot="turn-stats"]')
  await expect(stats).toHaveCSS("font-size", "12px")
  await expect(stats).toHaveCSS("font-variant-numeric", "tabular-nums")
  await expect(stats.locator(".reader-turn-stats-model")).toHaveText("claude-opus-4-6")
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
  await main.locator('[data-action="collapse-capsules"]').click()
  await main.locator('[data-action="open-capsules"]').click()
  await main.locator('[data-tab="context"]').click()
  await page.keyboard.press("ArrowRight")
  await page.keyboard.press("ArrowRight")
  await expect(plan).toBeFocused()
  await expect(main.locator('[data-slot="plan-panel"]')).toContainText("合并右侧计划入口")
})
