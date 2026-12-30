import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test.describe("quota reset times", () => {
  test.use({ timezoneId: "Asia/Shanghai" })
  test("the capsule shows local dates even for a short window crossing midnight", async ({ page }, info) => {
    await page.setViewportSize({ width: 1486, height: 900 })
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
    await page.addInitScript(() => {
      localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    })
    const { providerID, modelID } = fixture.provider.default
    const sessions = fixture.sessions.map((s) => ({ ...s, model: { providerID, id: modelID } }))
    await mockRedCodeServer(page, { ...fixture, sessions, pageMessages })
    await page.route((url) => url.pathname === "/provider/quota", (route) =>
      route.fulfill({
        json: [{
          providerID: "opencode-go",
          planType: "OpenCode Go",
          capturedAt: Date.UTC(2026, 11, 16, 15),
          primary: { usedPercent: 98, windowMinutes: 300 },
        }, {
          providerID,
          planType: "Test plan",
          capturedAt: Date.UTC(2026, 11, 16, 15),
          primary: { usedPercent: 4, windowMinutes: 300, resetAt: Date.UTC(2026, 11, 16, 16, 5) / 1000 },
          secondary: { usedPercent: 76, windowMinutes: 10080, resetAt: Date.UTC(2026, 11, 20, 10, 30) / 1000 },
          monthly: { usedPercent: 40, windowMinutes: 0, resetAt: Date.UTC(2026, 11, 31, 16) / 1000 },
        }],
      }),
    )
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
    const panel = page.locator('[data-slot="capsules-panel"]')
    await expect(panel.locator('[data-slot="quota-peak"]')).toHaveText("76%")
    await panel.locator("summary").filter({ hasText: "套餐额度" }).click()
    const periods = ["5 小时额度", "7 天额度", "月额度"]
    await expect(panel.locator(".reader-quota-window span:first-child")).toHaveText(periods)
    await expect(panel.locator(".reader-quota-window time")).toHaveText([
      "12月17日 00:05 重置", "12月20日 18:30 重置", "1月1日 00:00 重置",
    ])
    if (process.env.REDCODE_E2E_CAPTURE_CONTEXT === "1")
      await panel.screenshot({ path: info.outputPath("quota.png"), animations: "disabled" })
    await page.locator('[data-action="choose-model"]').hover()
    await expect(page.locator(".gui-v2-model-quota-hint .gui-v2-model-quota-row span")).toHaveText(periods)
    await page.locator('[data-action="choose-model"]').click()
    await expect(page.locator(".gui-v2-mep-popover .gui-v2-model-quota-row span")).toHaveText(periods)
  })
})

test("the context capsule copies the exact session ID and loads the actual context breakdown only on demand", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let reads = 0
  await page.route((url) => url.pathname === `/session/${fixture.sourceID}/context-inspect`, (route) => {
    reads += 1
    return route.fulfill({ json: {
      providerID: "redcode", modelID: "claude-opus-4-6", time: 1700000000000, total: 60_000,
      system: { tokens: 3_500, confidence: "medium", segments: [{ label: "AGENTS.md", tokens: 1_250 }] },
      tools: { count: 40, tokens: 8_500, confidence: "low", top: [{ label: "webqa", tokens: 1_800 }] },
      messages: { count: 24, tokens: 48_000, confidence: "medium", byRole: [{ label: "assistant", tokens: 31_800 }] },
    } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const capsule = page.locator('[data-component="reader-capsules"]')
  const panel = capsule.locator('[data-slot="capsules-panel"]')
  const contextPane = capsule.locator('[data-slot="context-panel"]')
  const sessionInfo = contextPane.locator('details[data-slot="context-session-info"]')
  const sessionSummary = sessionInfo.locator("summary")
  const session = sessionInfo.locator('[data-slot="context-session-id"]')
  await expect(sessionSummary).toHaveText("会话信息")
  await expect(sessionInfo).not.toHaveAttribute("open", "")
  await expect(session.locator("code")).toBeHidden()
  await expect(contextPane.getByRole("button", { name: "复制工作目录" })).toHaveCount(0)
  await expect(contextPane.locator('[data-slot="context-model"], [data-slot="context-window"]')).toHaveCount(0)
  await expect(contextPane.locator('[data-slot="cumulative-total"]')).toBeVisible()
  const summary = contextPane.locator("summary").filter({ hasText: "上下文构成" })
  expect(reads).toBe(0)
  await summary.click()
  await expect(contextPane.locator('[data-context-group="system"]')).toContainText("AGENTS.md")
  await expect(contextPane.locator('[data-context-group="tools"]')).toContainText("8,500 · 14%")
  await expect(contextPane.locator('[data-context-group="messages"]')).toContainText("48,000 · 80%")
  expect(reads).toBe(1)
  if (process.env.REDCODE_E2E_CAPTURE_CONTEXT === "1") {
    await panel.screenshot({ path: info.outputPath("capsule-breakdown-light.png"), animations: "disabled" })
  }
  await summary.click()
  await expect(contextPane.locator("[data-context-group]")).toHaveCount(0)
  await summary.click()
  await expect(contextPane.locator("[data-context-group]")).toHaveCount(3)
  expect(reads).toBe(1)
  await summary.click()

  await sessionSummary.press("Enter")
  await expect(session.locator("code")).toBeVisible()
  await expect(session.locator("code")).toHaveText(fixture.sourceID)
  await expect(sessionInfo.locator(".reader-insight-detail-line > span:first-child")).toHaveText([
    "会话 ID", "创建时间", "最近活跃时间",
  ])
  const headers = contextPane.locator(":scope > details > summary, :scope > .reader-insight-row")
  await expect(headers).toHaveCount(7)
  await page.mouse.move(0, 0)
  const styles = await headers.evaluateAll((nodes) => nodes.map((node) => {
    const css = getComputedStyle(node)
    return [css.backgroundColor, css.borderWidth, css.cursor === "pointer", node.tagName === "SUMMARY"]
  }))
  for (const [fill, width, clickable, expandable] of styles) {
    expect(fill).toBe("rgba(0, 0, 0, 0)")
    expect(width).toBe("0px")
    expect(clickable).toBe(expandable)
  }
  await expect(sessionSummary).toHaveCSS("outline-style", "solid")
  const total = contextPane.locator('[data-slot="cumulative-total"]')
  const right = () => total.evaluate((node) => node.getBoundingClientRect().right)
  const before = await right()
  await sessionSummary.press("Enter")
  expect(await right()).toBeCloseTo(before, 1)
  await sessionSummary.press("Enter")
  await sessionSummary.hover()
  await expect(sessionSummary).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  const timestamps = fixture.sessions.find(({ id }) => id === fixture.sourceID)!.time
  await expect(sessionInfo.locator('[data-slot="context-session-created"] time')).toHaveAttribute("datetime", new Date(timestamps.created).toISOString())
  const latest = fixture.messages[fixture.sourceID]!.at(-1)!.info.time as { completed: number }
  await expect(sessionInfo.locator('[data-slot="context-session-active"] time')).toHaveAttribute("datetime", new Date(latest.completed).toISOString())
  await session.getByRole("button", { name: "复制会话 ID" }).press("Enter")
  await expect(session.getByRole("status")).toHaveText("已复制")
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fixture.sourceID)

  await page.setViewportSize({ width: 1100, height: 670 })
  const entry = capsule.locator('[data-action="open-capsules"]')
  await expect(entry).toBeVisible()
  await entry.click()
  if (await sessionInfo.getAttribute("open") === null) await sessionSummary.click()
  await expect(session.getByRole("button")).toBeInViewport({ ratio: 1 })
  await expect(sessionInfo.locator('[data-slot="context-session-active"] time')).toBeInViewport({ ratio: 1 })
  if (process.env.REDCODE_E2E_CAPTURE_CONTEXT === "1") {
    await panel.screenshot({ path: info.outputPath("capsule-session-info.png"), animations: "disabled" })
  }
  const scroll = capsule.getByRole("tabpanel")
  expect(await scroll.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
})
