import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("general page shows the release notes toggle", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  await page.locator('[data-action="open-settings"]').click()
  const toggle = page.locator('[data-action="settings-release-notes"]')
  await expect(toggle).toBeVisible()
  await expect(toggle).toBeChecked()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await page.reload()
  await page.locator('[data-action="open-settings"]').click()
  await expect(page.locator('[data-action="settings-release-notes"]')).not.toBeChecked()
  await page.locator('[data-action="settings-release-notes"]').click()
  await expect(page.locator('[data-action="settings-release-notes"]')).toBeChecked()
})
