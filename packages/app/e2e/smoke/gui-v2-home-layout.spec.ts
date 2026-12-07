import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("the Code home keeps a compact usage card and puts session history only in the island", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.setViewportSize({ width: 2048, height: 1122 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const sessions = Array.from({ length: 63 }, (_, index) => ({
    ...fixture.sessions[0]!,
    id: `ses_home_layout_${index}`,
    title: `示例会话 ${index + 1}`,
    time: { created: 1700000000000, updated: 1700000000000 + index },
  }))
  await mockRedCodeServer(page, { ...fixture, sessions, pageMessages })
  await page.goto("/v2.html#code")

  const home = page.locator(".workbench-home")
  const usage = home.locator(".workbench-home-usage-panel")
  await expect(home.locator('textarea[data-slot="draft"]')).toBeEditable()
  await expect(usage.locator(".workbench-home-usage-tiles")).toBeVisible()
  const idle = page.locator('[data-island-tab="idle"]')
  await expect(idle).toContainText("63")
  await expect(home.locator('[data-component="workbench-home-board"]')).toHaveCount(0)
  const fullHeight = (await usage.boundingBox())!.height
  expect(fullHeight).toBeGreaterThan(280)
  expect(fullHeight).toBeLessThan(490)
  if (process.env.REDCODE_E2E_CAPTURE_HOME === "1") {
    await page.screenshot({ path: info.outputPath("home-after.png"), animations: "disabled" })
  }

  await idle.click()
  const list = page.locator(".workbench-island-popover")
  await expect(list.getByRole("link", { name: /示例会话 63/ })).toBeVisible()
  expect((await usage.boundingBox())!.height).toBeCloseTo(fullHeight, 0)
  if (process.env.REDCODE_E2E_CAPTURE_HOME === "1") {
    await page.screenshot({ path: info.outputPath("home-island.png"), animations: "disabled" })
  }

  await page.keyboard.press("Escape")
  await page.setViewportSize({ width: 2048, height: 760 })
  expect((await usage.boundingBox())!.height).toBeCloseTo(fullHeight, 0)
})
