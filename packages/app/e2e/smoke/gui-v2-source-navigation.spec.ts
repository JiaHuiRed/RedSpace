import { expect, test, type Locator } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

async function clickWord(row: Locator, word: string, button: "left" | "right" = "right") {
  const code = row.locator("code")
  const position = await code.evaluate((el, word) => {
    const index = el.textContent!.indexOf(word) + 2
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
    let count = 0
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent!.length
      if (count + length > index) {
        const range = document.createRange()
        range.setStart(node, index - count)
        range.setEnd(node, index - count + 1)
        const glyph = range.getBoundingClientRect()
        const box = el.getBoundingClientRect()
        return { x: glyph.left - box.left + glyph.width / 2, y: glyph.top - box.top + glyph.height / 2 }
      }
      count += length
    }
    throw new Error(word)
  }, word)
  await code.click({ button, position, modifiers: button === "left" ? ["Control"] : undefined })
}

test("code navigation jumps inside RedSpace and finds references from current source", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const use = 'const café = formatLabel("镜湖")'
  const declaration = 'export function formatLabel(name: string) { return name.trim() }'
  const hits = [
    { path: "labels.ts", line: 405, column: 17 },
    { path: "app.ts", line: 1, column: 14 },
    { path: "world.ts", line: 42, column: 9 },
  ]
  const calls: Array<{ operation: string; path: string; line: number; column: number; lineText: string }> = []
  const api = (path: string) => (url: URL) => url.port === "4096" && url.pathname === path
  await page.route(api("/file"), (route) => route.fulfill({
    json: [{ name: "app.ts", path: "app.ts", type: "file", ignored: false }],
  }))
  await page.route(api("/file/content"), (route) => {
    const file = new URL(route.request().url()).searchParams.get("path")
    const content = file === "app.ts" ? use : "// declarations\n".repeat(404) + declaration
    return route.fulfill({ json: { type: "text", content } })
  })
  await page.route(api("/lsp/navigation"), (route) => {
    expect(route.request().method()).toBe("POST")
    expect(new URL(route.request().url()).searchParams.get("directory")).toBe(fixture.directory)
    const lookup = route.request().postDataJSON()
    calls.push(lookup)
    return route.fulfill({ json: {
      status: "ok", limited: false, locations: lookup.operation === "definition" ? hits.slice(0, 1) : hits,
    } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await page.locator('[data-action="rail-project"]').click()
  await page.locator('[data-action="project-panel-file"][data-path="app.ts"]').click()
  const file = page.locator('[data-slot="file-view"]')
  const row = file.locator('[data-source-line="1"]')
  await expect(row.locator('[data-syntax-token]').filter({ hasText: "formatLabel" }).first()).toBeVisible()
  await clickWord(row, "formatLabel", "left")
  expect(calls[0]).toEqual({ operation: "definition", path: "app.ts", line: 1, column: 14, lineText: use })
  const preview = page.locator('[data-component="workspace-file-preview"]')
  const shown = preview.locator('[data-source-line="405"][data-source-target="true"]')
  await expect(shown).toBeInViewport()
  await clickWord(shown, "formatLabel")
  const results = preview.locator('[data-slot="source-navigation"]')
  await results.getByRole("button", { name: "查找引用" }).click()
  await expect(results.getByRole("button", { name: "world.ts:42:9" })).toBeVisible()
  await page.screenshot({ path: info.outputPath("RedSpace-代码导航.png"), animations: "disabled" })
  await results.getByRole("button", { name: "app.ts:1:14" }).click()
  await expect(preview.locator('[data-source-line="1"][data-source-target="true"]')).toHaveText(use)
  await page.getByRole("button", { name: "返回跳转前" }).click()
  await expect(shown).toBeInViewport()
})

test("snapshot diff never queries LSP, and Back restores the original review source, file and line", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const use = 'const title = formatLabel("镜湖")'
  const originalImport = 'import { formatLabel } from "./old-labels"'
  const currentImport = 'import { formatLabel } from "./new-labels"'
  let actualLine = use
  const api = (path: string) => (url: URL) => url.port === "4096" && url.pathname === path
  const requests: Array<{ path: string; operation: string }> = []
  await page.route(api("/vcs"), (route) => route.fulfill({ json: { branch: "feature/review", default_branch: "main" } }))
  await page.route(api("/vcs/diff"), (route) => route.fulfill({ json: [
    { file: "app.ts", patch: "@@ -1,2 +1,2 @@\n " + originalImport + "\n-const old = removedLabel()\n+" + use, additions: 1, deletions: 1 },
    { file: "other.ts", patch: "@@ -1 +1 @@\n-const old = 0\n+const newValue = 1", additions: 1, deletions: 1 },
  ] }))
  await page.route(api("/file/content"), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path")
    return route.fulfill({ json: { type: "text", content: path === "app.ts"
      ? currentImport + "\n" + actualLine
      : 'export function formatLabel(name: string) { return name.trim() }' } })
  })
  await page.route(api("/lsp/navigation"), (route) => {
    requests.push(route.request().postDataJSON())
    return route.fulfill({ json: { status: "ok", limited: false, locations: [{ path: "new-labels.ts", line: 1, column: 17 }] } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const capsule = page.locator('[data-component="reader-capsules"]')
  await expect(capsule).toBeVisible()
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) await capsule.locator('[data-action="open-capsules"]').click()
  await capsule.locator('[data-tab="review"]').click()
  await capsule.locator('[data-change-scope="branch"]').click()
  const select = (name: string) => capsule.locator(`[data-action="project-panel-change"][data-path="${name}"]`)
  await select("app.ts").click()
  const diff = capsule.locator('[data-slot="diff"]')
  await clickWord(diff.locator('[data-kind="del"]'), "removedLabel", "left")
  expect(requests).toHaveLength(0)
  await expect(page.locator('[data-component="workspace-file-preview"]')).toHaveCount(0)

  const added = diff.locator('[data-kind="add"]')
  await clickWord(added, "formatLabel")
  await expect(diff).toContainText("old-labels")
  const choices = capsule.locator('[data-slot="review-source-navigation"]')
  await expect(choices.getByRole("button", { name: "跳到定义" })).toHaveCount(0)
  await expect(choices.getByRole("button", { name: "查找引用" })).toHaveCount(0)
  await choices.getByRole("button", { name: "打开当前源码" }).click()

  const preview = page.locator('[data-component="workspace-file-preview"]')
  const line = preview.locator('[data-source-line="2"][data-source-target="true"]')
  await expect(line).toHaveText(use)
  await expect(preview).toContainText("new-labels")
  expect(requests).toHaveLength(0)
  await expect(capsule.locator('[data-slot="capsules-panel"]')).not.toBeVisible()
  await page.screenshot({ path: info.outputPath("RedSpace-从差异打开当前源码.png"), animations: "disabled" })
  await clickWord(line, "formatLabel", "left")
  await expect(preview.locator('[data-slot="file-head"]')).toHaveText("new-labels.ts")
  expect(requests.map(({ path, operation }) => [path, operation])).toEqual([["app.ts", "definition"]])
  await page.getByRole("button", { name: "返回跳转前" }).click()
  await expect(line).toBeInViewport()
  await page.getByRole("button", { name: "返回原差异" }).click()
  await expect(preview).toHaveCount(0)
  await expect(capsule.locator('input[value="branch"]')).toBeChecked()
  await expect(diff.locator('[data-kind="add"][data-review-target="true"]')).toContainText(use)
  await expect(diff.locator('[data-side="additions"][data-line="2"]')).toBeFocused()
  await page.screenshot({ path: info.outputPath("RedSpace-返回原差异.png"), animations: "disabled" })

  actualLine = "const replaced = 0"
  await clickWord(added, "formatLabel", "left")
  await expect(preview).toContainText("该差异行已变动，未定位到旧行号。")
  await expect(preview.locator('[data-source-target="true"]')).toHaveCount(0)
  expect(requests).toHaveLength(1)
})
