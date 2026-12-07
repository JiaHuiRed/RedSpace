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
  const scale = () => page.evaluate(() => document.documentElement.style.getPropertyValue("--gui-v2-font-scale"))
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)

  // 默认字号 14 对应系数 1：迁移前后外观不变。
  const base = await fontSize()
  expect(await scale()).toBe("1")
  await page.screenshot({ path: info.outputPath("home-14.png") })

  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="appearance"]').click()
  await page.locator('[data-action="settings-font-size"]').selectOption("20")
  await expect.poll(scale).toBe(String(20 / 14))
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

  // 字号存的是 V1 同一份外观设置，换页和刷新后还在。
  await page.reload()
  await expect(page.locator('[data-component="session-reader"]')).toBeVisible()
  expect(await scale()).toBe(String(20 / 14))
  await page.goto("/v2.html")
  await expect(trigger).toBeVisible()
  await expect.poll(fontSize).toBeCloseTo(base * (20 / 14), 0)

  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="appearance"]').click()
  await page.locator('[data-action="settings-font-size"]').selectOption("14")
  await expect.poll(scale).toBe("1")
  await expect.poll(fontSize).toBeCloseTo(base, 0)
})
