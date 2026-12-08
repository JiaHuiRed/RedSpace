import type { Page } from "@playwright/test"

/** 打开工作区设置。V1 退役后设置里没有「高级」回退段，只剩常规分组。 */
export async function openSettings(page: Page) {
  await page.locator('[data-action="open-settings"]').click()
  return page.locator(".gui-v2-settings")
}
