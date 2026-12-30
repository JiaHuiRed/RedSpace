import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

for (const viewport of [{ width: 1366, height: 768 }, { width: 960, height: 620 }]) {
  test(`long questions keep Next and Submit visible at ${viewport.width}×${viewport.height}`, async ({ page }, info) => {
    await page.setViewportSize(viewport)
    await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
    await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    const api = (path: string) => (url: URL) =>
      url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
    const question = (header: string, question: string, prefix: string) => ({
      header, question, custom: true,
      options: Array.from({ length: 12 }, (_, i) => ({
        label: `${prefix} ${i + 1}`, description: "保留现有工程设置，先在当前工作区验证这一项，再继续下一步。",
      })),
    })
    const replies: unknown[] = []
    await page.route(api("/question"), (route) => route.fulfill({ json: replies.length ? [] : [{
      id: "que_layout", sessionID: fixture.sourceID, questions: [
        question("导出", "这轮预览希望用哪种格式？", "格式"),
        question("验收", "下一步按哪个用例验收？", "用例"),
      ],
    }] }))
    await page.route(api("/question/que_layout/reply"), (route) => {
      replies.push(route.request().postDataJSON())
      return route.fulfill({ json: true })
    })
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
    const controls = page.locator('[data-component="session-controls"]')
    const card = controls.locator('[data-slot="question"]')
    const body = card.locator('[data-slot="question-body"]')
    const next = card.locator('[data-action="question-next"]')
    const reply = card.locator('[data-action="question-reply"]')
    const input = page.locator('textarea[data-slot="draft"]')
    await expect(card).toBeVisible()
    if (viewport.width === 1366) await captureVisual(page, info, "RedSpace-长提问.png")
    await expect(next).toBeInViewport({ ratio: 1 })
    await expect(input).toBeInViewport({ ratio: 1 })
    await input.fill("保留这一份会话草稿")
    await expect.poll(() => body.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(160)

    const transcript = page.locator('[data-component="session-reader"] [data-slot="viewport"]')
    const latest = page.locator('[data-component="session-reader"] [data-slot="latest"]')
    await expect.poll(() => transcript.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(700)
    await transcript.evaluate((el) => { el.scrollTop -= 600 })
    await expect(latest).toBeEnabled()

    await input.press("Control+Shift+y")
    await page.keyboard.press("End")
    await expect(card.getByRole("radio", { name: /^格式 12/ })).toBeFocused()
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
    expect(await controls.evaluate((el) => el.scrollTop)).toBe(0)
    await expect(next).toBeInViewport({ ratio: 1 })
    await page.keyboard.press("Space")
    await expect(card).toContainText("下一步按哪个用例验收？")
    await expect.poll(() => body.evaluate((el) => el.scrollTop)).toBe(0)
    await expect(reply).toBeInViewport({ ratio: 1 })
    await expect(latest).toBeEnabled()
    await expect(reply).toBeDisabled()
    await card.getByRole("radio", { name: /^用例 1 / }).click()
    await expect(reply).toBeEnabled()
    await expect(reply).toBeInViewport({ ratio: 1 })
    await page.keyboard.press("Control+Enter")
    await expect(card).toHaveCount(0)
    expect(replies).toEqual([{ answers: [["格式 12"], ["用例 1"]] }])
    await expect(latest).toBeDisabled()
    await expect.poll(() => transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
    await expect(input).toHaveValue("保留这一份会话草稿")
  })
}

test("one double click or held Enter answers only the current single-choice question", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const replies: unknown[] = []
  await page.route(/\/question(\?|$)/, (route) => route.fulfill({ json: [{
    id: "que_keys", sessionID: fixture.sourceID, questions: ["A", "B", "C"].map((header) => ({
      header, question: header + "?", custom: false,
      options: ["1", "2"].map((n) => ({ label: header + n, description: n })),
    })),
  }] }))
  await page.route(/\/question\/que_keys\/reply/, (route) => {
    replies.push(route.request().postDataJSON())
    return route.fulfill({ json: true })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const option = page.locator('[data-slot="question-option"]')
  await option.first().dblclick({ delay: 35 })
  await expect(option.first()).toContainText("B1")
  await expect(option.first()).toBeFocused()
  await page.keyboard.down("Enter")
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(option.first()).toContainText("C1")
  await expect(option.first()).toHaveAttribute("aria-checked", "false")
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  expect(replies).toEqual([])
  await page.keyboard.press("Control+Enter")
  await expect.poll(() => replies).toEqual([{ answers: [["A1"], ["B1"], ["C2"]] }])
})
