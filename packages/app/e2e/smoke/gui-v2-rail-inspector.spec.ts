import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("sidebar browser and flight buttons close their own pane, and switch when another pane is open", async ({ page }) => {
  await page.setViewportSize({ width: 1480, height: 900 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)

  const browser = page.locator('[data-action="rail-browser"]')
  const flight = page.locator('[data-action="rail-flight"]')
  const rail = page.locator('[data-action="toggle-sidebar"]')
  const side = page.locator(".gui-v2-side")
  const layout = page.locator(".gui-v2-split")
  for (const expanded of [false, true]) {
    if (expanded) await rail.click()
    for (const [button, kind] of [[browser, "html"], [flight, "flight"]] as const) {
      await expect(button).toHaveAttribute("aria-pressed", "false")
      await button.click()
      await expect(layout).toHaveAttribute("data-pane", kind)
      await expect(button).toHaveAttribute("aria-pressed", "true")
      await button.click()
      await expect(side).toHaveCount(0)
      await expect(button).toHaveAttribute("aria-pressed", "false")
      await expect(button).toBeFocused()
    }
  }
  await browser.click()
  await flight.click()
  await expect(layout).toHaveAttribute("data-pane", "flight")
  await expect(browser).toHaveAttribute("aria-pressed", "false")
  await expect(flight).toHaveAttribute("aria-pressed", "true")
  await side.locator('[data-action="close-side-pane"]').click()
  await expect(flight).toHaveAttribute("aria-pressed", "false")
  await expect(flight).toBeFocused()
})

test("the sidebar browser can hide and reopen WebQA while the run continues", async ({ page }) => {
  await page.setViewportSize({ width: 1480, height: 900 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let revision = 0
  await page.route(/\/session\/[^/]+\/webqa-preview(?:\?|$)/, (route) => route.fulfill({
    json: { snapshot: { run: "rail-toggle-run", revision: ++revision, active: true } },
  }))
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const browser = page.locator('[data-action="rail-browser"]')
  const live = page.getByRole("complementary", { name: "Live browser" })
  await expect(live).toBeVisible()
  await expect(browser).toHaveAttribute("aria-pressed", "true")
  await browser.click()
  await expect(live).toBeHidden()
  const closedRevision = revision
  await expect.poll(() => revision).toBeGreaterThan(closedRevision + 1)
  await expect(live).toBeHidden()
  await expect(browser).toHaveAttribute("aria-pressed", "false")
  await browser.click()
  await expect(live.getByText("WebQA working")).toBeVisible()
  await expect(browser).toHaveAttribute("aria-pressed", "true")
})
