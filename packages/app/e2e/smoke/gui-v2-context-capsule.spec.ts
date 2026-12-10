import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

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
  const session = contextPane.locator('[data-slot="context-session-id"]')
  await expect(session.locator("code")).toHaveText(fixture.sourceID)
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

  await session.getByRole("button", { name: "复制会话 ID" }).press("Enter")
  await expect(session.getByRole("status")).toHaveText("已复制")
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(fixture.sourceID)

  await page.setViewportSize({ width: 1100, height: 670 })
  const entry = capsule.locator('[data-action="open-capsules"]')
  if (await entry.isVisible()) await entry.click()
  await expect(session.getByRole("button")).toBeInViewport()
  const scroll = capsule.getByRole("tabpanel")
  expect(await scroll.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
})
