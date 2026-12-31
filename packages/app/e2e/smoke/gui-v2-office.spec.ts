import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("Office games run locally and a new story only sends its own pages to the text endpoint", async ({
  page,
}, info) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const prompts: string[] = []
  let finish!: () => void
  const third = new Promise<void>((resolve) => { finish = resolve })
  await page.route(
    (url) => url.pathname === "/experimental/generate",
    async (r) => {
      const body = r.request().postDataJSON()
      expect(Object.keys(body)).toEqual(["prompt"])
      prompts.push(body.prompt)
      if (prompts.length === 3) await third
      await r.fulfill({ json: { text: "江面起雾了。\n> 等船\n> 回去\n@ 纸船留在岸上" } })
    },
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sessions[0]!.id}`)
  await page.locator("article").first().waitFor()
  const writes: string[] = []
  const deskRequests: string[] = []
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname
    if (path === "/soul" || path === "/global/session-activity") deskRequests.push(path)
    if (r.method() === "POST" && /\/(session|memory|soul|companion)(\/|$)/.test(new URL(r.url()).pathname))
      writes.push(r.url())
  })
  const trigger = page.locator("[data-action=office]")
  const lounge = page.locator("dialog.studio")
  const book = lounge.locator("[data-play=book]")
  const back = lounge.getByRole("button", { name: "返回休息室" })
  await trigger.click()
  await expect(book).toBeVisible()
  await expect(lounge.getByLabel("关闭办公室")).toBeFocused()
  await expect(lounge.getByText(/工位|冰箱机位/)).toHaveCount(0)
  await captureVisual(lounge, info, "room.png")
  await lounge.getByRole("button", { name: "咖啡" }).click()
  await expect(lounge.getByRole("status")).toContainText("咖啡")
  await lounge.getByRole("button", { name: "鸡腿" }).click()
  await expect(lounge.getByRole("status")).toContainText("猫")
  await expect(lounge.locator("[data-treat=chicken]")).toBeVisible()
  await captureVisual(lounge, info, "treats.png")
  await lounge.locator("[data-play=game]").click()
  const board = lounge.getByRole("group", { name: "五子棋盘" })
  await expect(board.getByLabel("H8 空位")).toBeFocused()
  await page.keyboard.press("ArrowLeft")
  await page.keyboard.press("Enter")
  await expect(board.getByLabel("G8 黑子")).toBeVisible()
  await expect(board.locator('[data-stone="2"]')).toHaveCount(1)
  await captureVisual(lounge, info, "game.png")
  await lounge.getByText("悔棋", { exact: true }).click()
  await expect(board.locator('[data-stone="0"]')).toHaveCount(225)
  await back.click()
  await book.click()
  const choices = lounge.locator(".studio-choice")
  const local = lounge.getByLabel("自由输入")
  await expect(choices).toHaveCount(4)
  await local.fill("我想给你留个声音")
  await lounge.getByText("写入", { exact: true }).click()
  await expect(lounge.locator("article")).toContainText("我想给你留个声音")
  await expect(choices).toHaveCount(4)
  await lounge.getByText("退回一页").click()
  await expect(local).toHaveValue("我想给你留个声音")
  await lounge.getByText("把整段发过去").click()
  await lounge.locator(".studio-choice").first().click()
  await expect(lounge.locator("article")).toContainText("破案了")
  await expect(choices).toHaveCount(4)
  await captureVisual(lounge, info, "story.png")
  await local.fill("不送去模型的片尾词")
  expect(prompts).toEqual([])
  await lounge.getByText("自由开篇").click()
  const draft = lounge.getByLabel("故事内容")
  await expect(choices).toHaveCount(4)
  await expect(draft).toHaveValue("")
  await draft.fill("只在这本书里出现的码头")
  await lounge.getByText("开篇", { exact: true }).click()
  await expect(lounge.getByText("等船")).toBeVisible()
  await expect(choices).toHaveCount(4)
  expect(prompts[0]).not.toContain("不送去模型的片尾词")
  expect(prompts[0]).not.toContain("鸡腿")
  await choices.nth(3).click()
  await expect(lounge.getByText("第 2 页")).toBeVisible()
  await lounge.getByText("上一页", { exact: true }).click()
  await expect(lounge.getByText("第 1 页")).toBeVisible()
  await expect(draft).toHaveCount(0)
  await lounge.getByText("下一页", { exact: true }).click()
  expect(prompts).toHaveLength(2)
  expect(prompts[1]).toContain("纸船留在岸上")
  expect(prompts[1]).not.toContain(fixture.directory)
  expect(prompts[1]).not.toContain("江遥")
  await draft.fill("我把外套借给了摆渡人")
  await lounge.getByText("续写", { exact: true }).click()
  await expect.poll(() => prompts.length).toBe(3)
  await lounge.getByText("上一页", { exact: true }).click()
  await expect(lounge.getByText("停止", { exact: true })).toBeEnabled()
  await expect(choices).toHaveCount(0)
  await expect(lounge.getByText("清空故事")).toHaveCount(0)
  finish()
  await expect(lounge.getByText("新一页已写好")).toBeVisible()
  await expect(lounge.getByText("第 1 页")).toBeVisible()
  await lounge.getByText("回到最新").click()
  await expect(lounge.getByText("第 3 页")).toBeVisible()
  expect(prompts).toHaveLength(3)
  expect(prompts[2]).toContain("我把外套借给了摆渡人")
  await lounge.getByText("本地短篇", { exact: true }).click()
  await expect(local).toHaveValue("不送去模型的片尾词")
  await lounge.getByText("继续即兴").click()
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await trigger.click()
  await book.click()
  await expect(lounge.getByText("第 3 页")).toBeVisible()
  await lounge.getByText("清空故事").click()
  await lounge.getByText("确认清空").click()
  await draft.fill("翻开另一本书")
  await lounge.getByText("开篇", { exact: true }).click()
  await expect(lounge.getByText("等船")).toBeVisible()
  expect(prompts).toHaveLength(4)
  expect(prompts[3]).not.toContain("码头")
  expect(prompts[3]).not.toContain("纸船")
  expect(prompts[3]).not.toContain("摆渡人")
  expect(writes).toEqual([])
  const persisted = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]))
  expect(persisted).not.toContain("只在这本书里出现的码头")
  expect(persisted).not.toContain("不送去模型的片尾词")
  await back.click()
  expect(deskRequests).toEqual([])
  await expect(book).toBeVisible()
})

test("Closing the book stops a pending page without losing a local draft or delivering it to chat", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 390, height: 780 })
  await page.emulateMedia({ colorScheme: "light" })
  await page.addInitScript(() => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="lavender"/></svg>'
    localStorage.setItem(
      "RedCode.media.dat:settings.media.v1",
      JSON.stringify({
        chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
      }),
    )
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let release!: () => void
  const delayed = new Promise<void>((resolve) => {
    release = resolve
  })
  await page.route(
    (url) => url.pathname === "/experimental/generate",
    async (r) => {
      await delayed
      await r.fulfill({ json: { text: "Cancelled page" } })
    },
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sessions[0]!.id}`)
  await page.locator("article").first().waitFor()
  const trigger = page.locator("[data-action=office]")
  const lounge = page.locator("dialog.studio")
  const book = lounge.locator("[data-play=book]")
  await trigger.click()
  await expect(book).toBeVisible()
  await captureVisual(page, info, "room-narrow.png")
  await book.click()
  await lounge.getByText("自由开篇").click()
  const draft = lounge.getByLabel("故事内容")
  await draft.fill("不要写入主会话")
  await captureVisual(page, info, "story-narrow.png")
  expect(await lounge.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
  const route = (url: URL) => url.pathname === "/experimental/generate"
  const started = page.waitForRequest((request) => route(new URL(request.url())))
  const aborted = page.waitForEvent("requestfailed", (request) => route(new URL(request.url())))
  await lounge.getByText("开篇", { exact: true }).click()
  await started
  await lounge.getByLabel("关闭办公室").click()
  await aborted
  release()
  await trigger.click()
  await book.click()
  await expect(draft).toHaveValue("不要写入主会话")
  await expect(lounge.locator("article")).not.toContainText("Cancelled page")
  await expect(page.locator('main textarea[data-slot="draft"]').first()).not.toHaveValue("不要写入主会话")
})
