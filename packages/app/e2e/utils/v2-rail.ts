import { expect, type Page } from "@playwright/test"

export async function openV2RailTool(page: Page, tool: "terminal" | "browser" | "music") {
  const toggle = page.locator('[data-action="toggle-sidebar"]')
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await page.locator(`#gui-v2-rail-tools-title ~ [data-action="rail-${tool}"]`).click()
}
