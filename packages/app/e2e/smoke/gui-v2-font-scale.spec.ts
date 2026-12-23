import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("the appearance font size rescales the V2 shell and survives a reload", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toBeVisible()
  const fontSize = () => trigger.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

  const base = await fontSize()
  await page.screenshot({ path: info.outputPath("home-14.png") })

  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="appearance"]').click()
  await page.locator('[data-action="settings-font-size"]').selectOption("20")
  await expect.poll(fontSize).toBeCloseTo(base * (20 / 14), 0)
  await page.keyboard.press("Escape")
  await expect(page.locator("[data-home-project]")).toBeVisible()
  expect(await fits()).toBe(true)
  await page.screenshot({ path: info.outputPath("home-20.png") })

  // 阅读页和设置浮层是放大后最容易挤坏的两处，各留一张图人工过目。
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sessions[0]!.id}`)
  await expect(page.locator('[data-component="session-reader"]')).toBeVisible()
  expect(await fits()).toBe(true)
  await page.screenshot({ path: info.outputPath("reader-20.png") })
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="appearance"]').click()
  await expect(page.locator('[data-action="settings-font-size"]')).toBeVisible()
  await page.screenshot({ path: info.outputPath("settings-20.png") })
  await page.keyboard.press("Escape")

  await page.goto("/v2.html")
  await page.reload()
  await expect(trigger).toBeVisible()
  await expect.poll(fontSize).toBeCloseTo(base * (20 / 14), 0)

  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="appearance"]').click()
  await page.locator('[data-action="settings-font-size"]').selectOption("14")
  await expect.poll(fontSize).toBeCloseTo(base, 0)
})

test("background tasks use scaled UI and secondary text sizes", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/pty", (route) => route.fulfill({ json: [] }))
  await page.route((url) => url.pathname === "/background", (route) => route.fulfill({ json: [
    { id: "job_scale", type: "task", title: "Check layout", status: "error", error: "Example", startedAt: 1, completedAt: 2 },
  ] }))
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await page.locator('[data-action="rail-background"]').click()
  const pane = page.locator(".global-background")
  await expect(pane.locator(".global-background-row")).toContainText("Check layout")
  for (const scale of [1, 1.25]) {
    await page.evaluate((value) => document.documentElement.style.setProperty("--gui-v2-font-scale", String(value)), scale)
    await expect(pane.locator("select")).toHaveCSS("font-size", `${13 * scale}px`)
    await expect(pane.locator(".global-background-head strong")).toHaveCSS("font-size", `${13 * scale}px`)
    for (const part of ["source", "kind", "status", "note"]) {
      await expect(pane.locator(`.global-background-${part}`)).toHaveCSS("font-size", `${12 * scale}px`)
    }
  }
})
