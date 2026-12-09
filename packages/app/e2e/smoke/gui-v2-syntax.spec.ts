import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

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
