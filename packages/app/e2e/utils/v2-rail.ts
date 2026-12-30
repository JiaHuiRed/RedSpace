import { expect, type Page } from "@playwright/test"

export async function openV2RailTool(page: Page, tool: "terminal" | "browser" | "music") {
  const toggle = page.locator('[data-action="toggle-sidebar"]')
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  const tools = page.locator("details.gui-v2-rail-tools")
  if (!(await tools.evaluate((node) => (node as HTMLDetailsElement).open))) await tools.locator("summary").click()
  await tools.locator(`[data-action="rail-${tool}"]`).click()
}
