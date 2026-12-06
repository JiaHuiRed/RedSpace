import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("the V2 shell claims a reminder after reconnect and opens its management page", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  let polls = 0
  const due = { id: "rem_test", text: "Check the renderer", delivered_at: Date.now() }
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  await page.route((url) => url.port === port && url.pathname === "/global/reminder/announce", async (route) => {
    polls++
    if (polls === 1) return route.fulfill({ status: 503, json: {} })
    return route.fulfill({ json: polls === 2 ? [due] : [] })
  })
  await page.route((url) => url.port === port && url.pathname === "/global/reminder", (route) =>
    route.fulfill({ json: { reminders: [], history: [due] } }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  const reminder = page.locator('[data-slot="reminder-notice"]')
  await expect(reminder).toHaveCount(1)
  await expect(reminder).toContainText(due.text)
  await reminder.getByRole("button", { name: "Reminders" }).click()
  const panel = page.locator('[data-component="settings-reminders"]')
  await expect(panel).toBeVisible()
  await expect(panel).toContainText(due.text)
})
