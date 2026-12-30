import { expect, test } from "@playwright/test"
import { apiPath, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("files fill the drawer while the review capsule stacks files above the diff", async ({ page }, info) => {
  await page.setViewportSize({ width: 1700, height: 940 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
  })
  const files = Array.from({ length: 18 }, (_, i) => {
    const name = i === 17 ? "workspace-notes.md" : `module-${String(i + 1).padStart(2, "0")}.ts`
    return { name, path: name, absolute: `${fixture.directory}/${name}`, type: "file", ignored: false }
  })
  await mockRedCodeServer(page, {
    ...fixture,
    project: { ...fixture.project, name: "RedSpace Demo" },
    pageMessages,
  })
  await page.route(apiPath("/file"), (route) => route.fulfill({ json: files }))
  await page.route(apiPath("/file/content"), (route) =>
    route.fulfill({ json: { type: "text", content: "# Workspace notes\nOnly the sidebar reads this file." } }),
  )
  await page.route(apiPath("/vcs/diff"), (route) =>
    route.fulfill({ json: [
      {
        file: "module-03.ts", status: "modified", additions: 2, deletions: 1,
        patch: "diff --git a/module-03.ts b/module-03.ts\n--- a/module-03.ts\n+++ b/module-03.ts\n@@ -1,2 +1,3 @@\n-export const title = 'Old'\n+export const title = 'Workspace'\n+export const icon = 'folder'\n export const enabled = true",
      },
      { file: "workspace-notes.md", status: "modified", additions: 1, deletions: 0, patch: "" },
    ] }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await page.locator('[data-action="rail-project"]').click()
  const drawer = page.locator('[data-component="project-panel"][data-tab="files"]')
  const tree = drawer.locator("nav")
  const capsule = page.locator('[data-component="reader-capsules"]')
  await expect(capsule).toBeVisible()
  const last = tree.getByRole("button", { name: "workspace-notes.md", exact: true })
  await expect(last).toBeInViewport()
  await expect(drawer.locator('[data-slot="file-view"], [data-slot="change-scope"]')).toHaveCount(0)
  expect(await tree.evaluate((node) => node.scrollHeight - node.clientHeight)).toBeLessThan(2)
  const shell = drawer.locator("..")
  expect((await shell.boundingBox())!.height - (await drawer.boundingBox())!.height).toBeLessThan(40)
  await last.click()
  await expect(drawer.locator('[data-slot="file-text"]')).toContainText("Workspace notes")
  await drawer.locator('[data-action="project-panel-close-file"]').click()
  await expect(last).toBeInViewport()

  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) {
    await capsule.locator('[data-action="open-capsules"]').click()
  }
  const before = (await capsule.boundingBox())!.height
  await capsule.locator('[data-tab="review"]').click()
  const review = capsule.locator('[data-component="project-panel"][data-tab="changes"]')
  await expect(review.locator('[data-action="project-panel-change"][data-path="module-03.ts"]')).toBeVisible()
  const first = review.locator('[data-action="project-panel-change"][data-path="module-03.ts"]')
  const second = review.locator('[data-action="project-panel-change"][data-path="workspace-notes.md"]')
  await first.press("ArrowDown")
  await expect(second).toBeFocused()
  await second.press("Enter")
  await expect(second).toHaveAttribute("aria-current", "true")
  const navigation = review.locator('[data-slot="file-navigation"] button')
  await expect(navigation.last()).toBeDisabled()
  await navigation.first().click()
  await expect(first).toHaveAttribute("aria-current", "true")
  await expect(navigation.first()).toBeDisabled()
  const diff = review.locator('[data-slot="diff"]')
  await expect(diff).toContainText("Workspace")
  for (const kind of ["add", "del"]) {
    await expect(diff.locator(`[data-kind="${kind}"] [data-syntax-token]`).filter({ hasText: "const" }).first()).toBeVisible({ timeout: 20_000 })
  }
  await expect(diff.locator('[data-kind="add"] code').first()).toHaveText("+export const title = 'Workspace'")
  const listBox = (await review.locator(".gui-v2-project-changelist").boundingBox())!
  const diffBox = (await review.locator(".gui-v2-project-diffpane").boundingBox())!
  expect(diffBox.y).toBeGreaterThanOrEqual(listBox.y + listBox.height - 1)
  expect((await capsule.boundingBox())!.height).toBeGreaterThan(before)
  await expect(drawer).toBeVisible()
  await expect(page.locator('[data-action="project-panel"], [data-action="review-changes"], [data-action^="project-panel-tab-"]')).toHaveCount(0)
  if (process.env.REDCODE_E2E_CAPTURE_REVIEW_SURFACES === "1") {
    await page.mouse.move(850, 400)
    await page.screenshot({ path: info.outputPath("RedSpace-文件抽屉与胶囊审查.png"), animations: "disabled" })
  }
  await capsule.locator('[data-tab="context"]').click()
  await expect(review).toHaveCount(0)
  await expect(last).toBeInViewport()
})
