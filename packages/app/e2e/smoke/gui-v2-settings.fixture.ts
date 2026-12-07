import type { Page } from "@playwright/test"

export async function openAdvancedSettings(page: Page) {
  await page.locator('[data-action="open-settings"]').click()
  const settings = page.locator(".gui-v2-settings")
  await settings.locator('[data-section="advanced"]').click()
  return settings
}

export async function returnToV1FromSettings(page: Page) {
  const settings = await openAdvancedSettings(page)
  await settings.locator('[data-action="return-v1"]').click()
}
