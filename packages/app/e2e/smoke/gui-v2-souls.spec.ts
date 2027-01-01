// 人设库与伙伴分开管理；工作区文件只列出本机的 RedSpace.md。
import { expect, test, type Page } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const api = (path: string) => (url: URL) => url.port === PORT && url.pathname === path

async function setup(page: Page) {
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    Object.assign(window, { api: { openPath: async (path: string) => { Object.assign(window, { lastOpened: path }) } } })
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  return () => page.evaluate(() => Reflect.get(window, "lastOpened"))
}

test("Saved Souls and Chat companions with the same Soul ID keep separate folders and avatars", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 790 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  const lastOpened = await setup(page)
  const zhiwei = { id: "zhiwei", name: "Zhiwei", displayName: "知微", commitPrefix: "Zhiwei", description: "做界面，也爱挑布局里的小毛病。" }
  const partners = [
    zhiwei,
    { id: "yuqi", name: "Yuqi", displayName: "宋雨琦", commitPrefix: "YuQi", description: "打磨实现和测试。" },
    { id: "wonyoung", name: "Wonyoung", displayName: "张元英", commitPrefix: "Wonyoung", description: "把变更和风险核对清楚。" },
    { id: "karina", name: "Karina", displayName: "柳智敏", commitPrefix: "Karina", description: "擅长整理复杂的工作流。" },
  ]
  const profile = { id: "comp_chat", soulID: zhiwei.id, directory: "C:/Chat/workspace", name: "聊天伙伴" }
  const paths = { directory: profile.directory, soul: "C:/Chat/souls/zhiwei.md", memory: "C:/Chat/workspace/MEMORY.md" }
  await page.route(api("/companion"), (route) => json(route, [profile]))
  await page.route(api("/companion/comp_chat"), (route) => json(route, { profile, paths }))
  await page.route(api("/file/content"), (route) => {
    const params = new URL(route.request().url()).searchParams
    if (params.get("path") !== "zhiwei.md" || params.get("directory") !== "C:/Chat/souls/") return route.fallback()
    return json(route, { type: "text", content: "# 知微\n喜欢鸡腿的小龙娘。" })
  })
  await page.route(api("/soul"), (route) => json(route, partners))
  let detailsRead = 0
  await page.route(api("/soul/zhiwei"), (route) => {
    detailsRead++
    return json(route, { ...zhiwei, path: "C:/RedCode/souls/Zhiwei.md" })
  })

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  const settings = page.locator(".gui-v2-settings")
  const openSettings = page.locator('[data-action="open-settings"]')
  const companions = settings.locator('[data-section="souls"]')
  const library = settings.locator('[data-section="partners"]')
  await openSettings.click()
  await expect(companions).toHaveText("伙伴")
  await expect(library).toHaveText("人设库")

  // 先让伙伴认领旧头像键，再改 Code 头像，避免把首次迁移当成串用。
  await companions.click()
  const chat = settings.locator('[data-slot="companion-grid"] [data-companion="comp_chat"]')
  const intro = chat.locator(".gui-v2-companion-card-intro")
  await expect(chat.locator(".gui-v2-companion-card-name")).toHaveText(profile.name)
  await expect(intro).toHaveText("喜欢鸡腿的小龙娘。")
  await chat.locator('[data-action="open-companion-folder"]').click()
  await expect.poll(lastOpened).toBe("C:/Chat/souls/")

  await library.click()
  const grid = settings.locator('[data-slot="code-partner-grid"]')
  const card = grid.locator('[data-code-soul="zhiwei"]')
  await expect(grid.locator("[data-code-soul]")).toHaveCount(partners.length)
  await expect(grid).not.toContainText(profile.name)
  await expect(card).toContainText(zhiwei.description)
  expect(detailsRead).toBe(0)
  await card.locator('[data-action="open-companion-folder"]').click()
  await expect.poll(lastOpened).toBe("C:/RedCode/souls/")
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
  await captureVisual(page, info, "RedSpace-人设库.png")

  await companions.click()
  await expect(intro).toHaveText("喜欢鸡腿的小龙娘。")
  await expect(chat.locator('[data-action="companion-avatar"]')).toHaveAttribute("data-empty", "")
  await settings.locator('[data-section="files"]').click()
  await expect(settings.locator('[data-file="memory"]')).toContainText(paths.memory)
  await settings.locator('[data-file="soul"] [data-action="open-file-soul"]').click()
  await expect.poll(lastOpened).toBe(paths.soul)

  await page.reload()
  await openSettings.click()
  await library.click()
  await expect(portrait).toHaveAttribute("src", image)
  await card.locator('[data-action="companion-avatar-remove"]').click()
  await expect(portrait).toHaveCount(0)
})

test("Files lists and opens only local workspace RedSpace.md without reading it, even when companions fail", async ({ page }, info) => {
  const lastOpened = await setup(page)
  const listings: string[] = []
  const bodies: string[] = []
  await page.route(api("/file"), (route) => {
    const path = new URL(route.request().url()).searchParams.get("path")
    if (!path?.startsWith(".redcode")) return route.fallback()
    listings.push(path)
    if (path !== ".redcode") return json(route, [])
    return json(route, [
      { name: ".partner", type: "file" },
      { name: "RedSpace.md", type: "file" },
      { name: "souls", type: "directory" },
    ])
  })
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.pathname === "/file/content") bodies.push(url.search)
  })
  await page.route("**/v2-partner.html*", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  const panel = page.locator('[data-slot="settings-files"]')
  const files = panel.locator('[data-file^="project-"]')
  const brief = files.locator('[data-action="open-file-project-brief"]')
  const open = async (local: boolean) => {
    await page.goto(`/v2-partner.html${local ? "?local-media" : ""}#code/${fixture.project.id}`)
    await page.locator('[data-action="open-settings"]').click()
    await page.locator('[data-section="files"]').click()
    await expect(panel).toBeVisible()
  }
  await open(true)
  await expect(files).toHaveCount(1)
  await expect(brief).toBeVisible()
  await captureVisual(page, info, "project-notes.png")

  await page.route(api("/companion"), (route) =>
    route.fulfill({ status: 503, contentType: "application/json", body: "{}" }),
  )
  await page.locator('[data-section="general"]').click()
  await page.locator('[data-section="files"]').click()
  const failure = panel.getByText("加载伙伴失败。", { exact: true })
  await expect(failure).toBeVisible()
  await expect(files).toHaveCount(1)
  await page.setViewportSize({ width: 520, height: 640 })
  await brief.click()
  await expect.poll(lastOpened).toBe(`${fixture.directory}/.redcode/RedSpace.md`)
  await captureVisual(page, info, "project-notes-narrow.png")

  await open(false)
  await expect(failure).toBeVisible()
  await expect(panel.getByText("工作区笔记", { exact: true })).toHaveCount(0)
  await expect(files).toHaveCount(0)
  expect(listings).toEqual([".redcode", ".redcode"])
  expect(bodies).toEqual([])
})
