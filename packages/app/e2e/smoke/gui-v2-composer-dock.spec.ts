import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("the toolbar stays above the composer when resizing and opening a task", async ({ page, context }) => {
  await page.setViewportSize({ width: 1280, height: 820 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  const sessionID = fixture.sourceID
  const child = { ...fixture.sessions[0]!, id: "ses_dock_child", title: "核对预览", parentID: sessionID }
  const foreign = { ...child, id: "ses_other_child", parentID: "ses_unrelated" }
  const [request, response] = fixture.messages[sessionID]!.slice(-2)
  const messages = [
    { ...request!, parts: [{ ...request!.parts[0]!, text: "把输入区简化一下，后台照旧在右侧看。" }] },
    { ...response!, info: { ...response!.info, tokens: { input: 92000, output: 260, reasoning: 0, cache: { read: 0, write: 0 }, context: 92000 } },
      parts: [{ ...response!.parts[0]!, text: "用量环和后台入口都在输入框上方。子代理会在右侧打开，不切走主会话。" }] },
  ]
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: (id, limit, before) => id === sessionID ? { items: messages } : pageMessages(id, limit, before),
    sessions: [...fixture.sessions, child, foreign],
  })
  const api = (path: string) => (url: URL) => url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  await page.route(api(`/session/${sessionID}/children`), (r) => r.fulfill({ json: [child] }))
  await page.route(api("/background"), (r) => r.fulfill({ json: [
    { id: "job_other", type: "task", title: "不相关的后台任务", status: "running", startedAt: 1, sessionID: foreign.id, parentSessionID: foreign.parentID },
    { id: "job_child", type: "task", title: "核对预览", status: "running", startedAt: 2, sessionID: child.id, parentSessionID: sessionID,
      model: { providerID: "deep", modelID: "terra" }, modelFallback: "quota_exhausted" },
    { id: "job_complete", type: "task", title: "读取界面结构", status: "completed", startedAt: 1, completedAt: 2, parentSessionID: sessionID },
  ] }))
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await expect(page.locator(".workbench-home-context")).toBeVisible()
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  const main = page.locator("main")
  const editor = main.locator('textarea[data-slot="draft"]').first()
  await editor.fill("主会话草稿留在原位。")
  const avatar = main.locator('[data-action="edit-user-profile"]').first()
  await expect(avatar).toHaveCSS("width", "36px")
  await expect(avatar).toHaveCSS("height", "36px")
  const original = await editor.elementHandle()
  const actions = main.locator(".session-reader-compose-actions")
  const dock = main.locator('[data-slot="composer-accessories"]')
  const skills = dock.locator('[data-action="prompt-skills"]')
  const sideChat = dock.locator('[data-action="side-chat"]')
  const contextRing = dock.locator('[data-action="open-context-usage"]')
  const background = dock.locator('[data-action="open-session-background"]')
  const controls = actions.locator('[data-action="choose-model"], [data-action="choose-agent"], [data-action="send-message"]')
  await expect(controls).toHaveCount(3)
  await expect(actions.locator('[data-action="choose-soul"], [data-action="open-context-usage"], [data-action="open-session-background"], [data-slot="busy-delivery"]')).toHaveCount(0)
  const composer = main.locator(".session-reader-composer")
  const diagnostics = page.locator('[data-slot="gui-v2-debug-bar"]')
  if (await diagnostics.count()) {
    const trigger = diagnostics.locator("summary")
    const metrics = diagnostics.locator(".gui-v2-debug-bar-grid")
    await expect(metrics).toBeHidden()
    await trigger.click()
    await expect(metrics).toBeVisible()
    await page.keyboard.press("Escape")
    await expect(metrics).toBeHidden()
    await expect(trigger).toBeFocused()
  }
  async function checkToolbar() {
    // ResizeObserver aligns the composer after a viewport resize.
    await expect.poll(() => composer.evaluate((el) => {
      const editor = el.getBoundingClientRect()
      const transcript = el.closest("main")!.querySelector(".session-reader-stream")!.getBoundingClientRect()
      return Math.max(Math.abs(editor.left - transcript.left), Math.abs(editor.right - transcript.right))
    })).toBeLessThan(1)
    const position = (await composer.boundingBox())!
    const first = (await skills.boundingBox())!
    expect(first.x).toBeCloseTo(position.x, 0)
    expect(first.y + first.height).toBeLessThanOrEqual(position.y)
    let right = first.x
    for (const button of [skills, contextRing, sideChat, background]) {
      await expect(button).toBeInViewport()
      const box = (await button.boundingBox())!
      expect([box.width, box.height]).toEqual([36, 36])
      expect(box.y).toBeCloseTo(first.y, 0)
      expect(box.x).toBeGreaterThanOrEqual(right)
      expect(box.x - right).toBeLessThan(12)
      right = box.x + box.width
    }
    expect(right).toBeLessThanOrEqual(position.x + position.width)
  }
  for (const width of [2048, 1280, 390, 340]) {
    await page.setViewportSize({ width, height: 820 })
    await checkToolbar()
    const positions = await Promise.all((await controls.all()).map((item) => item.boundingBox()))
    expect(Math.max(...positions.map((p) => p!.y)) - Math.min(...positions.map((p) => p!.y))).toBeLessThan(5)
    expect(Math.max(...positions.map((p) => p!.x + p!.width))).toBeLessThanOrEqual(width)
  }
  await skills.click()
  await expect(main.locator('[data-action="prompt-skills-search"]')).toBeFocused()
  const deck = (await main.locator(".gui-v2-skill-deck-panel").boundingBox())!
  expect(deck.x).toBeGreaterThanOrEqual(0)
  expect(deck.x + deck.width).toBeLessThanOrEqual(340)
  await page.keyboard.press("Escape")
  await expect(skills).toBeFocused()
  await contextRing.click()
  await expect(main.locator(".reader-context-popover[role=dialog]")).toBeVisible()
  const usage = (await main.locator(".reader-context-popover[role=dialog]").boundingBox())!
  expect(usage.x + usage.width).toBeLessThanOrEqual(340)
  await page.keyboard.press("Escape")
  await page.setViewportSize({ width: 2048, height: 820 })
  await background.click()
  const panel = main.locator(".reader-background-panel")
  await expect(panel).toContainText("核对预览")
  await expect(panel).toContainText("读取界面结构")
  await expect(panel.locator('[data-slot="background-job-model"]')).toHaveText("deep/terra · 额度耗尽后切换")
  await expect(panel).not.toContainText("不相关的后台任务")
  await expect(background).toHaveAccessibleName("本会话任务 · 运行中: 1")

  await panel.getByRole("button", { name: "查看子代理" }).click()
  const side = page.locator(".gui-v2-side")
  await expect(side.getByText("核对预览", { exact: true })).toBeVisible()
  await expect(side.locator("textarea")).toBeVisible()
  await checkToolbar()
  await expect(editor).toHaveValue("主会话草稿留在原位。")
  expect(await original!.evaluate((node) => node === document.querySelector("main .session-reader-composer textarea"))).toBe(true)
  expect(new URL(page.url()).hash).toBe(`#code/${fixture.project.id}/${sessionID}`)
  expect(context.pages()).toHaveLength(1)
})
