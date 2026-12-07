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
  const reads: URLSearchParams[] = []
  await page.route(
    (url) => url.pathname === "/session" && url.searchParams.get("mode") === "code",
    async (route) => {
      const query = new URL(route.request().url()).searchParams
      reads.push(query)
      const limit = Number(query.get("limit"))
      const sorted = [...sessions].reverse()
      const cursor = query.get("cursor")
      const start = cursor ? sorted.findIndex((row) => cursor === `${row.time.updated}:${row.id}`) + 1 : 0
      const rows = sorted.slice(start, start + limit)
      const last = rows.at(-1)
      await route.fulfill({ json: rows, headers: {
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "x-next-cursor",
        ...(last && start + rows.length < sorted.length ? { "x-next-cursor": `${last.time.updated}:${last.id}` } : {}),
      } })
    },
  )
  await page.goto("/v2.html#code")

  const home = page.locator(".workbench-home")
  const usage = home.locator(".workbench-home-usage-panel")
  await expect(home.locator('textarea[data-slot="draft"]')).toBeEditable()
  await expect(usage.locator(".workbench-home-usage-tiles")).toBeVisible()
  const idle = page.locator('[data-island-tab="idle"]')
  await expect(idle).toContainText("20+")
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
  await expect(list.locator(".workbench-island-row")).toHaveCount(20)
  const more = list.locator('[data-action="island-load-more"]')
  await expect(more).toBeVisible()
  const panelBox = (await list.boundingBox())!
  const heroBox = (await home.locator(".workbench-home-hero").boundingBox())!
  expect(panelBox.y + panelBox.height).toBeLessThan(heroBox.y)
  const scroll = list.locator(".workbench-island-list")
  await scroll.evaluate((el) => { el.scrollTop = el.scrollHeight })
  await expect(more).toBeInViewport()
  expect(reads.length).toBeGreaterThan(0)
  expect(reads.every((query) => query.get("limit") === "20" && !query.has("cursor"))).toBe(true)
  expect((await usage.boundingBox())!.height).toBeCloseTo(fullHeight, 0)
  if (process.env.REDCODE_E2E_CAPTURE_HOME === "1") {
    await scroll.evaluate((el) => { el.scrollTop = 0 })
    await page.screenshot({ path: info.outputPath("home-island.png"), animations: "disabled" })
  }

  await more.click()
  await expect(list.locator(".workbench-island-row")).toHaveCount(40)
  await expect(idle).toContainText("40+")
  expect(reads.filter((query) => query.has("cursor"))).toHaveLength(1)
  expect(reads.find((query) => query.has("cursor"))?.get("limit")).toBe("20")
  expect((await list.boundingBox())!.height).toBeCloseTo(panelBox.height, 0)

  await page.keyboard.press("Escape")
  await page.setViewportSize({ width: 2048, height: 760 })
  expect((await usage.boundingBox())!.height).toBeCloseTo(fullHeight, 0)
})
