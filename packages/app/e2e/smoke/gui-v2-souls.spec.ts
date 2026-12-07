// 设置里的「我的智能伙伴」：卡片渲染、头像上传、主区域打开目录。
import { expect, test, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body ?? null),
  })
}

const soul = `# 知微
银白长发、浅色龙角，喜欢鸡腿的小龙娘。
`

test("companion settings open local paths and share saved avatars with Chat", async ({ page }, testInfo) => {
  await page.addInitScript(() => {
    const target = window as unknown as { api?: { openPath?: (path: string) => Promise<void> }; __opened?: string }
    target.__opened = ""
    target.api = {
      openPath: async (path: string) => {
        target.__opened = path
      },
    }
  })

  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion",
    (route) =>
      json(route, [
        {
          id: "comp_a",
          name: "知微",
          soulID: "zhiwei",
          directory: "C:/RedCode/companions/comp_a",
          createdAt: 1,
          files: 3,
          warnings: [],
          timezone: "Asia/Shanghai",
        },
      ]),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion/comp_a",
    (route) =>
      json(route, {
        profile: { id: "comp_a", name: "知微", soulID: "zhiwei", directory: "C:/RedCode/companions/comp_a" },
        user: "",
        companionName: "知微",
        userName: "哥哥",
        avatar: "",
        paths: {
          directory: "C:/RedCode/companions/comp_a",
          user: "C:/RedCode/companions/comp_a/USER.md",
          identity: "C:/RedCode/companions/comp_a/IDENTITY.md",
          memory: "C:/RedCode/companions/comp_a/MEMORY.md",
          soul: "C:/RedCode/companions/comp_a/SOUL.md",
        },
      }),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/file/content",
    (route) => json(route, { type: "text", content: soul }),
  )

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await page.screenshot({ path: testInfo.outputPath("rail-glass.png") })
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="souls"]').click()

  const card = page.locator('[data-slot="companion-grid"] [data-companion="comp_a"]')
  await expect(card).toBeVisible()
  await expect(card.locator(".gui-v2-companion-card-name")).toHaveText("知微")
  await expect(card.locator(".gui-v2-companion-card-intro")).toContainText("银白长发")

  // 主区域点击打开伙伴目录。
  await page.screenshot({ path: testInfo.outputPath("souls-cards.png") })
  await card.locator('[data-action="open-companion-folder"]').click()
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __opened?: string }).__opened ?? ""))
    .toBe("C:/RedCode/companions/comp_a")

  // 头像区自带文件选择入口，选中后走本地裁剪并写入设置。
  await expect(card.locator('[data-action="companion-avatar"]')).toBeVisible()
  await expect(card.locator('[data-slot="companion-avatar-input"]')).toHaveCount(1)

  // 点头像选一张图：页面里现画一张，走真实的 file input 变更，裁剪后写进本机设置。
  await page.evaluate(async () => {
    const input = document.querySelector('[data-slot="companion-avatar-input"]') as HTMLInputElement
    const canvas = document.createElement("canvas")
    canvas.width = 256
    canvas.height = 256
    const ctx = canvas.getContext("2d")
    if (!ctx) throw new Error("no canvas")
    ctx.fillStyle = "#e879a6"
    ctx.fillRect(0, 0, 256, 256)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    if (!blob) throw new Error("no blob")
    const file = new File([blob], "avatar.png", { type: "image/png" })
    const transfer = new DataTransfer()
    transfer.items.add(file)
    input.files = transfer.files
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await expect(card.locator(".gui-v2-companion-card-avatar img")).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath("souls-cards.png") })
  const original = await card.locator(".gui-v2-companion-card-avatar img").getAttribute("src")

  // 文件页：按伙伴分组列出人设/身份/用户档案/记忆，点开交给系统编辑器。
  await page.locator('[data-section="files"]').click()
  await expect(page.locator('[data-slot="settings-files"]')).toBeVisible()
  await expect(page.locator('[data-file="soul"]')).toBeVisible()
  await expect(page.locator('[data-file="memory"]')).toBeVisible()
  await page.locator('[data-file="soul"] [data-action="open-file-soul"]').click()
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { __opened?: string }).__opened ?? ""))
    .toBe("C:/RedCode/companions/comp_a/SOUL.md")
  await page.screenshot({ path: testInfo.outputPath("files-page.png") })

  await page.keyboard.press("Escape")
  await page.goto("/v2.html#chat")
  const menu = page.locator('[data-slot="companion-menu"]')
  await menu.locator('[data-action="companion-menu"]').click()
  await menu.locator('[data-slot="companion-avatar-input"]').evaluate(async (field) => {
    const input = field as HTMLInputElement
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 256
    const ctx = canvas.getContext("2d")!
    ctx.fillStyle = "#1452cd"
    ctx.fillRect(0, 0, 256, 256)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    const files = new DataTransfer()
    files.items.add(new File([blob!], "new-avatar.png", { type: "image/png" }))
    input.files = files.files
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await expect(menu.locator('[data-action="companion-avatar"]')).toHaveCount(0)
  await page.reload()
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="souls"]').click()
  const saved = card.locator(".gui-v2-companion-card-avatar img")
  await expect(saved).toBeVisible()
  await expect(saved).not.toHaveAttribute("src", original!)
})

test("Code partners reuse the avatar card and keep Chat-only Souls out", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 790 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    Object.assign(window, { api: { openPath: async (path: string) => { Object.assign(window, { __opened: path }) } } })
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  const api = (path: string) => (url: URL) => url.port === PORT && url.pathname === path
  const zhiwei = { id: "zhiwei", name: "Zhiwei", displayName: "知微", commitPrefix: "Zhiwei", description: "做界面，也爱挑布局里的小毛病。" }
  const partners = [
    zhiwei,
    { id: "yuqi", name: "Yuqi", displayName: "宋雨琦", commitPrefix: "YuQi", description: "打磨实现和测试。" },
    { id: "wonyoung", name: "Wonyoung", displayName: "张元英", commitPrefix: "Wonyoung", description: "把变更和风险核对清楚。" },
    { id: "karina", name: "Karina", displayName: "柳智敏", commitPrefix: "Karina", description: "擅长整理复杂的工作流。" },
  ]
  await page.route(api("/soul"), (route) => json(route, [
    ...partners,
    { id: "chat-only", name: "Chat", displayName: "聊天伙伴", commitPrefix: "Chat" },
  ]))
  await page.route(api("/companion"), (route) => json(route, [{ id: "comp_chat", soulID: "chat-only", directory: "C:/Chat", name: "聊天伙伴" }]))
  let detailsRead = 0
  await page.route(api("/soul/zhiwei"), (route) => {
    detailsRead++
    return json(route, { ...zhiwei, path: "C:/RedCode/souls/Zhiwei.md" })
  })

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  const settings = page.locator(".gui-v2-settings")
  const openPartners = async () => {
    await page.locator('[data-action="open-settings"]').click()
    await settings.locator('[data-section="partners"]').click()
  }
  await openPartners()
  const grid = settings.locator('[data-slot="code-partner-grid"]')
  const card = grid.locator('[data-code-soul="zhiwei"]')
  await expect(settings.locator('[data-section="souls"]')).toHaveText("伙伴")
  await expect(settings.locator('[data-section="partners"]')).toHaveText("搭档")
  await expect(grid.locator(".gui-v2-companion-card")).toHaveCount(4)
  await expect(grid).not.toContainText("聊天伙伴")
  await expect(card).toContainText(zhiwei.description)
  await expect(card.locator('[data-action="open-companion-chat"]')).toHaveCount(0)
  expect(detailsRead).toBe(0)
  await card.locator('[data-action="open-companion-folder"]').click()
  await expect.poll(() => page.evaluate(() => Reflect.get(window, "__opened"))).toBe("C:/RedCode/souls/")
  expect(detailsRead).toBe(1)

  await card.locator('[data-slot="companion-avatar-input"]').evaluate(async (field) => {
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 256
    const ctx = canvas.getContext("2d")!
    const gradient = ctx.createLinearGradient(0, 0, 256, 256)
    gradient.addColorStop(0, "#dbe0ff")
    gradient.addColorStop(1, "#ae8fe8")
    ctx.fillStyle = gradient
    ctx.fillRect(0, 0, 256, 256)
    ctx.fillStyle = "#fff"
    ctx.font = "600 112px sans-serif"
    ctx.textAlign = "center"
    ctx.textBaseline = "middle"
    ctx.fillText("知", 128, 128)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    const transfer = new DataTransfer()
    transfer.items.add(new File([blob!], "zhiwei.png", { type: "image/png" }))
    const input = field as HTMLInputElement
    input.files = transfer.files
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
  const portrait = card.locator(".gui-v2-companion-card-avatar img")
  await expect(portrait).toBeVisible()
  const image = (await portrait.getAttribute("src"))!
  await page.mouse.move(10, 10)
  await page.screenshot({ path: info.outputPath("RedSpace-Code搭档.png"), animations: "disabled" })

  await page.keyboard.press("Escape")
  await page.goto("/v2.html#code")
  await page.locator('.workbench-home-context [data-action="choose-soul"]').click()
  const pickerPortrait = page.locator('[data-soul-id="zhiwei"] img')
  await expect(pickerPortrait).toHaveAttribute("src", image)
  await expect(page.locator('[data-soul-id="chat-only"]')).toHaveCount(0)
  await page.keyboard.press("Escape")

  await page.reload()
  await openPartners()
  await expect(portrait).toHaveAttribute("src", image)
  await card.locator('[data-action="companion-avatar-remove"]').click()
  await expect(portrait).toHaveCount(0)
})
