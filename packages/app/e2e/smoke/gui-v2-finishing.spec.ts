import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("the home emphasizes today's cost and starters compose without sending", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const today = new Date().toISOString().slice(0, 10)
  const [model] = Object.keys(fixture.provider.all[0]!.models)
  await page.route((url) => url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === "/session/usage", (route) =>
    route.fulfill({ json: {
      range: "all", sessions: 12, messages: 28, cost: 21.50,
      today, activeDays: 7, currentStreak: 3, longestStreak: 5,
      tokens: { input: 2600, output: 3600, reasoning: 150, cacheRead: 49000, cacheWrite: 50 },
      daily: [{ day: today, messages: 5, output: 1250, cost: 2.5 }],
      models: [{ providerID: "redcode", modelID: model, messages: 28, output: 3600, input: 2600, cost: 21.50 }],
      dailyByModel: [{ day: today, providerID: "redcode", modelID: model, output: 1250, cost: 2.5 }],
    } }),
  )
  let sends = 0
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/(session|prompt_async)$/.test(new URL(request.url()).pathname)) sends++
  })
  await page.goto("/v2.html")
  const home = page.locator(".workbench-home")
  await home.locator("[data-home-project]").click()
  await home.locator(`[data-home-project-id="${fixture.project.id}"]`).click()
  await home.locator('[data-action="home-usage-expand"]').click()
  const usage = home.locator(".workbench-home-usage-panel")
  await expect(usage.locator(".workbench-home-today-cost")).toContainText("今日花费")
  await expect(usage.locator('[data-slot="home-primary-cost"]')).toHaveCSS("font-size", "20px")
  await expect(usage.locator(".workbench-home-usage-rate strong")).toHaveCSS("font-size", "12px")
  await expect(usage.locator(".workbench-home-usage-cost strong")).toHaveCSS("font-size", "12px")
  await expect(home.locator('textarea[data-slot="draft"]')).toBeVisible()
  const capture = process.env.REDCODE_E2E_CAPTURE_H === "1"
  if (capture) await page.screenshot({ path: info.outputPath("RedSpace-H-今日花费.png"), animations: "disabled" })

  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const reader = page.locator('main [data-component="session-reader"]')
  await expect(reader.locator('.reader-turn-cost--primary strong')).toHaveCount(1)
  await expect(reader.locator('.reader-turn-cost--primary strong')).toHaveCSS("font-size", "12px")
  await page.locator('[data-action="open-capsules"]').click()
  await expect(page.locator('[data-component="reader-capsules"] [data-slot="cumulative-total"]')).toHaveCSS("font-size", "12px")

  await page.goto(`/v2.html#code/${fixture.project.id}/new`)
  const editor = reader.locator('textarea[data-slot="draft"]')
  const starters = reader.locator('[data-action="seed-session-starter"]')
  await reader.locator('[data-action="prompt-skills"]').click()
  await expect(starters).toHaveCount(3)
  if (capture) await page.screenshot({ path: info.outputPath("RedSpace-H-新会话起手式.png"), animations: "disabled" })
  await reader.getByRole("button", { name: "梳理改动" }).click()
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue(/未提交的改动/)
  await expect(starters).toHaveCount(0)
  expect(sends).toBe(0)
  await page.reload()
  await expect(editor).toHaveValue(/未提交的改动/)
})
