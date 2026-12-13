import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("assistant Markdown tables share column widths across the header and body", async ({ page }, info) => {
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  const text = [
    "| 子代理 | 轻量 | 更强 | 未指定（默认轻量） |",
    "| --- | --- | --- | --- |",
    "| explore | 1 | 2 | 8 |",
    "| execute | 1 | 3 | 0 |",
    "",
    "| 角色 | 轻量 | 更强 |",
    "| --- | --- | --- |",
    "| explore | 搜索引用、梳理调用链、收集资料 | 架构分析、复杂根因排查、深度代码审查 |",
    "| execute | 明确方案的局部修改、机械重构、补测试 | 复杂逻辑实现、并发问题修复、跨模块重构 |",
  ].join("\n")
  const row = {
    info: assistant!.info,
    parts: [{ id: "prt_tables", messageID: assistant!.info.id, sessionID: fixture.sourceID, type: "text", text }],
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [user, row] }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const prose = page.locator('[data-markdown][data-part-id="prt_tables"]')
  const tables = prose.locator("table")
  await expect(tables).toHaveCount(2)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 1050 })
    await page.emulateMedia({ colorScheme: width === 390 ? "dark" : "light", reducedMotion: "reduce" })
    const collapse = page.locator('[data-action="collapse-capsules"]')
    if (width === 390 && await collapse.isVisible()) await collapse.click()
    await expect(tables.last()).toBeVisible()
    for (const table of await tables.all()) {
      const [header, ...rows] = await table.evaluate((el: HTMLTableElement) =>
        Array.from(el.rows, (row) => Array.from(row.cells, (cell) => [cell.offsetLeft, cell.offsetWidth])),
      )
      expect(rows).toEqual([header, header])
    }
    expect(await prose.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
    await prose.screenshot({ path: info.outputPath(`tables-${width}.png`), animations: "disabled" })
  }
})

test("finished Markdown, tool JSON and numbered reads use syntax colors while logs stay plain", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  const row = { ...assistant!, info: { ...assistant!.info, time: { created: 100, completed: 200 } } }
  const partBase = { messageID: row.info.id, sessionID: fixture.sourceID }
  const tool = (name: string, input: object, output: string) => ({
    ...partBase, id: `prt_syntax_${name}`, type: "tool", tool: name, callID: `call_syntax_${name}`,
    state: { status: "completed", title: name, input, output, metadata: {}, time: { start: 110, end: 150 } },
  })
  const source = ['<path>src/example.ts</path>', '<type>file</type>', '<content>', '1: export const answer = 42', '2: const label = "demo"', '</content>'].join("\n")
  const log = 'plain logs [done] <tag>'
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [
    user,
    { ...row, parts: [
      { ...partBase, id: "prt_syntax_markdown", type: "text", text: "```ts\nexport const choice = 'green'\n```" },
      tool("read", { filePath: "src/example.ts", limit: 10 }, source),
      tool("bash", { command: 'printf "%s" "demo"', timeout: 1000 }, log),
      tool("sample_json", {}, '{ "enabled": true, "limit": 4 }'),
    ] },
  ] }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator('.shiki code span[style]').first()).toBeVisible({ timeout: 20_000 })
  await page.locator('[data-action="toggle-tool-group"]').click()
  const fold = (name: string) => page.locator(`[data-part-id="prt_syntax_${name}"][data-slot="tool"]`)
  await expect(fold("read").locator("[data-syntax-token]")).toHaveCount(0)
  for (const name of ["read", "bash", "sample_json"]) await fold(name).locator("button.session-reader-toggle").click()
  const readOutput = fold("read").locator('[data-slot="tool-output"]')
  await expect(readOutput.locator("[data-syntax-token]").filter({ hasText: "answer" }).first()).toBeVisible({ timeout: 20_000 })
  expect(await readOutput.textContent()).toBe(source)
  await expect(fold("read").locator("pre:not([data-slot]) [data-syntax-token]").first()).toBeVisible({ timeout: 20_000 })
  await expect(fold("bash").locator("pre:not([data-slot]) [data-syntax-token]").first()).toBeVisible({ timeout: 20_000 })
  const bashOutput = fold("bash").locator('[data-slot="tool-output"]')
  await expect(bashOutput).toHaveText(log)
  await expect(bashOutput.locator("[data-syntax-token]")).toHaveCount(0)
  await expect(fold("sample_json").locator('[data-slot="tool-output"] [data-syntax-token]').first()).toBeVisible({ timeout: 20_000 })
  await page.screenshot({ path: info.outputPath("RedSpace-tool-syntax.png"), animations: "disabled" })
})
