import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("completed turn shows real Bun, Playwright and WebQA results, opens a failure line, and prepares a targeted rerun", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 900 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  const makeTool = (id: string, tool: string, command: string | undefined, output: string, exit?: number) => ({
    type: "tool" as const, id, messageID: assistant!.info.id, sessionID: fixture.sourceID, tool, callID: id,
    state: { status: "completed" as const, input: command ? { command } : {}, output, metadata: { exit }, title: command ?? "Browser verification",
      time: { start: 1700000001001, end: 1700000001005 } },
  })
  const rows = [
    user!,
    { ...assistant!, info: { ...assistant!.info, time: { created: 1700000001000, completed: 1700000002000 } },
      parts: [
        makeTool("prt_bun", "bash", "bun test src/format.test.ts", "bun test v1.3.3\n\n 8 pass\n 0 fail", 0),
        makeTool("prt_playwright", "bash", "bun x playwright test --project chromium",
          "  1) [chromium] › e2e/workspace.spec.ts:420:5 › workspace picker opens ───\n  1 failed\n  3 passed (2s)", 1),
        makeTool("prt_webqa", "webqa_webqa_interact", undefined, '[{"action":"waitFor","mode":"selector","ok":true}]'),
      ],
    },
  ]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  await page.route((url) => url.port === "4096" && url.pathname === "/file/content", (route) => {
    expect(new URL(route.request().url()).searchParams.get("path")).toBe("e2e/workspace.spec.ts")
    return route.fulfill({ json: { type: "text", content: Array.from({ length: 440 }, (_, i) => `// source line ${i + 1}`).join("\n") } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const panel = page.getByRole("region", { name: "本轮验证" })
  await expect(panel.locator('[data-runner="bun"]')).toHaveAttribute("data-result", "passed")
  await expect(panel.locator('[data-runner="playwright"]')).toHaveAttribute("data-result", "failed")
  await expect(panel.locator('[data-runner="webqa"]')).toHaveAttribute("data-result", "passed")
  await expect(panel).toContainText("8 通过")
  await expect(panel).toContainText("workspace picker opens")
  await panel.locator('[data-runner="playwright"]').getByRole("button", { name: "工具输出" }).click()
  await expect(page.locator('[data-part-id="prt_playwright"] [data-slot="tool-output"]')).toContainText("1 failed")
  await panel.getByRole("button", { name: "e2e/workspace.spec.ts:420" }).click()
  const preview = page.locator('[data-component="workspace-file-preview"]')
  await expect(preview.locator('[data-source-line="420"][data-source-target="true"]')).toBeInViewport()
  await expect(preview.locator('[data-source-line="420"]')).toContainText("source line 420")
  await page.screenshot({ path: info.outputPath("RedSpace-本轮验证.png"), animations: "disabled" })
  await page.locator('[data-action="close-side-pane"]').click()
  const editor = page.locator('textarea[data-slot="draft"]')
  await editor.fill("保留我写的草稿")
  await expect(panel.getByRole("button", { name: "准备重跑" })).toBeDisabled()
  await expect(editor).toHaveValue("保留我写的草稿")
  await editor.fill("")
  await panel.getByRole("button", { name: "准备重跑" }).click()
  await expect(editor).toHaveValue('!bun x playwright test --project chromium "e2e/workspace[.]spec[.]ts:420"')
})
