import { expect, test, type Locator } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

async function followsSurface(element: Locator) {
  await expect(element).toBeVisible()
  expect(await element.evaluate((node) => {
    const sample = document.createElement("span")
    sample.style.background = "var(--v2-background-bg-layer-01)"
    node.append(sample)
    const color = getComputedStyle(sample).backgroundColor
    sample.remove()
    return color !== "rgba(0, 0, 0, 0)" && getComputedStyle(node).backgroundColor === color
  })).toBe(true)
}

test("the new workbench puts the composer ahead of usage and preserves the user's expansion", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const draft = page.locator('textarea[data-slot="draft"]')
  const panel = page.locator(".workbench-home-usage-panel")
  const compact = panel.locator(".workbench-home-usage-compact")
  await expect(draft).toBeVisible()
  await expect(panel).toHaveAttribute("data-collapsed", "")
  expect((await draft.boundingBox())!.y).toBeLessThan((await compact.boundingBox())!.y)
  await draft.fill("先保留这条草稿。")
  await compact.click()
  await expect(panel.locator('[data-usage-tab="overview"]')).toBeVisible()
  await expect(draft).toHaveValue("先保留这条草稿。")
  await page.reload()
  await expect(panel.locator('[data-usage-tab="overview"]')).toBeVisible()
})

test("dark theme reaches the island, completion and session actions", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/command", (route) =>
    route.fulfill({ json: [{ name: "review", description: "Review the patch", template: "Review the patch" }] }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  await followsSurface(page.locator(".workbench-island-bar"))
  await page.locator('[data-action="session-menu"]').click()
  await followsSurface(page.locator(".gui-v2-session-menu-panel"))
  await page.keyboard.press("Escape")
  await page.locator('textarea[data-slot="draft"]').fill("/rev")
  await followsSurface(page.locator(".composer-completion"))
})
