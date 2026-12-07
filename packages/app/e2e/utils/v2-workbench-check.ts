import { expect, type Page } from "@playwright/test"
import { openV2RailTool } from "./v2-rail"

// Called only after the desktop driver verifies its isolated sidecar, project and first read receipt.
export async function checkSessionWorkbench(page: Page) {
  const reader = page.locator('main [data-component="session-reader"]')
  const editor = reader.locator('textarea[data-slot="draft"]')
  const before = await editor.elementHandle()
  const route = page.url()
  await editor.fill("Fixture draft held across workbench panels")
  await editor.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(2, 7))

  const turn = reader.locator('details[data-slot="turn-stats"]').last()
  await expect(turn.locator('[data-slot="turn-tools"]')).toHaveAttribute("data-count", "1")
  await turn.locator("summary").click()
  await turn.locator('[data-action="open-turn-tool"]').click()
  await expect(reader.locator('[data-slot="tool"] .session-reader-toggle').first()).toHaveAttribute(
    "aria-expanded",
    "true",
  )

  await reader.locator('[data-action="open-context-usage"]').click()
  await expect(reader.locator('[data-slot="context-window-value"]')).toBeVisible()
  const compact = reader.locator('[data-action="compact-context"]')
  const available = (await compact.isVisible()) && (await compact.isEnabled())
  if (available) {
    await compact.click()
    await expect(reader.locator('[data-action="confirm-compact-context"]')).toBeVisible()
    await reader.locator('[data-action="cancel-compact-context"]').click()
  }
  await reader.locator('[data-action="close-context-usage"]').click()

  const capsules = reader.locator('[data-component="reader-capsules"]')
  if ((await capsules.getAttribute("data-open")) !== "true")
    await capsules.locator('[data-action="open-capsules"]').click()
  await capsules.locator('[data-tab="outline"]').click()
  await expect(capsules.locator('[data-action="jump-turn"]').first()).toBeVisible()
  await capsules.locator('[data-action="collapse-capsules"]').click()

  await reader.locator('[data-action="edit-user-profile"]').first().click()
  const settings = page.locator("dialog.gui-v2-settings")
  await expect(settings.locator('[data-section="general"]')).toHaveAttribute("aria-current", "page")
  const name = settings.locator('.gui-v2-settings-content input[type="text"]').first()
  await name.fill("Workbench fixture")
  await settings.locator(".gui-v2-settings-head button").click()
  await expect(reader.locator('article[data-role="user"] .session-reader-role').first()).toHaveText("Workbench fixture")

  await openV2RailTool(page, "browser")
  const pane = page.locator('[data-component="html-preview-pane"]')
  await pane.locator('input[type="file"]').setInputFiles({
    name: "workbench.html",
    mimeType: "text/html",
    buffer: Buffer.from("<button onclick=\"this.textContent='On'\">Off</button>"),
  })
  const button = pane.frameLocator("iframe").getByRole("button")
  await button.click()
  await expect(button).toHaveText("On")
  await expect(editor).toHaveValue("Fixture draft held across workbench panels")
  expect(
    await editor.evaluate((el) => [
      (el as HTMLTextAreaElement).selectionStart,
      (el as HTMLTextAreaElement).selectionEnd,
    ]),
  ).toEqual([2, 7])
  await editor.fill("Next line in the parent")
  await expect(button).toHaveText("On")
  await pane.locator('[data-action="html-preview-close"]').click()
  await expect(editor).toHaveValue("Next line in the parent")
  expect(await before!.evaluate((el) => el === document.querySelector('main textarea[data-slot="draft"]'))).toBe(true)
  expect(page.url()).toBe(route)
  await editor.fill("")
  return {
    turnTool: true,
    context: true,
    compactConfirmationCancelled: available,
    outline: true,
    profile: true,
    splitHTML: true,
    sameEditor: true,
  }
}
