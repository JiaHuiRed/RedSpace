// 伙伴管理：在小屋弹窗新建伙伴、条目内改名。
import { expect, test, type Page } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { TOKEN_BABY_VERSION } from "@redcode-ai/ui/token-baby"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

type Call = { method: string; path: string; body?: unknown }

const companions = [
  { id: "comp_a", name: "Aster", directory: "C:/RedCode/companions/comp_a" },
  { id: "comp_b", name: "Beryl", directory: "C:/RedCode/companions/comp_b" },
]

async function setupBaby(page: Page) {
  await mockRedCodeServer(page, { ...fixture, sessions: [], pageMessages: () => ({ items: [] }) })
  await page.route((url) => url.port === PORT && url.pathname === "/companion", (route) => json(route, companions))
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.route("**/src/v2.tsx*", (route) => route.fulfill({
    contentType: "text/javascript", body: 'import "/e2e/fixture/token-baby.mjs"',
  }))
}

test("Token Baby opens a stamped letter, reviews a task and moves keepsakes", async ({ page }, info) => {
  await setupBaby(page)
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "light" })
  await page.goto("/v2.html#chat")
  const box = page.locator(".cottage-postbox")
  await expect(box).toHaveAttribute("data-unread", "true")
  await box.click()
  const post = page.getByRole("dialog", { name: "赤豆邮局" })
  await post.getByText("拆开来信").click()
  await expect(box).toHaveAttribute("data-unread", "false")
  await expect(post.locator(".post-paper")).toBeVisible()
  await post.getByText("82.35%").click()
  await expect(post.locator(".bean-review")).toContainText("82.35%")
  await captureVisual(page, info, "letter.png")
  await post.getByText("布置", { exact: true }).click()
  const bell = post.locator(".post-place").filter({ hasText: "回车键门铃" })
  await bell.click()
  await expect(page.locator('[data-keepsake="bell"]')).toHaveCount(0)
  await bell.click()
  await page.keyboard.press("Escape")
  await expect(post).toHaveCount(0)
  await page.locator(".cottage-time button").first().click()
  await page.locator('[data-keepsake="bell"]').click()
  await expect(page.locator(".yard-reply")).toBeVisible()
  await page.locator(".yard-peek").evaluate((image: HTMLImageElement) => image.decode())
  await captureVisual(page, info, "garden.png")
  await page.locator(".cottage-time button").last().click()
  await page.locator('[data-keepsake="pinwheel"]').click()
  await expect(page.locator(".yard-reply")).toContainText("73.3 TPS")
  await page.setViewportSize({ width: 390, height: 800 })
  await box.click()
  await expect(post.locator(".bean-receipt")).toContainText("472,800")
  await expect(post.locator(".bean-receipt")).toContainText("81%")
  await captureVisual(page, info, "mobile.png")
  await page.keyboard.press("Escape")
  await page.locator('[data-action="companion-home-close"]').click()
  await page.locator(".pet-layer-body").press("r")
  await expect(page.locator(".pet-layer-bubble")).toContainText("工具完成 3 次")
  await page.locator('[data-action="open-settings"]').click()
  await expect(page.locator(".bean-entry small")).toBeVisible()
  await page.locator(".bean-entry").click()
  await page.locator(".bean-pills").getByText("纪念日").click()
  await page.locator('[data-scene="home"]').click()
  const next = page.getByRole("button", { name: "下一拍" })
  while (await next.isEnabled()) await next.click()
  await expect(page.locator(".bean-homecoming")).toBeVisible()
})

test("Token Baby opens directly in either rail and shares the book with settings", async ({ page }, info) => {
  await setupBaby(page)
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" })
  await page.goto("/v2.html#code")
  const button = page.locator('[data-action="rail-baby"]')
  const book = page.getByRole("dialog", { name: "赤豆的小本子" })
  const toggle = page.locator('[data-action="toggle-sidebar"]')
  const version = `Token Baby v${TOKEN_BABY_VERSION}`
  if ((await toggle.getAttribute("aria-expanded")) === "true") await toggle.click()
  await expect(button).toHaveAccessibleName("赤豆的小本子")
  await page.setViewportSize({ width: 900, height: 480 })
  await expect(page.locator('[data-action="open-settings"]')).toBeInViewport({ ratio: 1 })
  await expect(button).toBeInViewport({ ratio: 1 })
  await page.setViewportSize({ width: 1280, height: 800 })
  await button.hover()
  await expect(page.getByRole("tooltip")).toContainText("羁绊")
  await expect(page.getByRole("tooltip")).toContainText("有信等你拆")
  await expect(book).toHaveCount(0)
  await captureVisual(page, info, "rail-hover.png")
  await button.click()
  await expect(page.locator("dialog.gui-v2-settings")).toHaveCount(0)
  await expect(book.locator(".bean-book-heading")).toContainText(version)
  await expect(book.locator(".bean-receipt")).toContainText("472,800")
  await expect(page.locator(".gui-v2-header")).toHaveCSS("-webkit-app-region", "no-drag")
  await captureVisual(page, info, "rail-book.png")
  await book.locator(".bean-post-entry").click()
  const mail = page.getByRole("dialog", { name: "赤豆邮局" })
  await mail.getByText("拆开来信").click()
  await page.keyboard.press("Escape")
  await expect(mail).toHaveCount(0)
  await expect(book).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(book).toHaveCount(0)
  await expect(button).toBeFocused()
  await expect(page.locator(".gui-v2-header")).toHaveCSS("-webkit-app-region", "drag")
  await expect(button.locator(".gui-v2-rail-bean")).toHaveAttribute("data-unread", "false")
  await page.locator('[data-action="open-settings"]').click()
  await expect(page.locator(".bean-entry")).toContainText(version)
  await page.locator('[data-action="settings-desktop-pet"]').uncheck()
  await page.locator(".bean-entry").click()
  await expect(page.locator(".bean-post-entry")).toHaveAttribute("data-unread", "false")
  await page.keyboard.press("Escape")
  await page.locator('[data-action="rail-home"]').click()
  await toggle.click()
  await expect(button.locator(".gui-v2-rail-label")).toBeVisible()
  await button.focus()
  await expect(page.getByRole("tooltip")).toContainText("羁绊")
  await captureVisual(page, info, "rail-expanded.png")
  await button.press("Enter")
  await expect(book.locator(".bean-receipt")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(book).toHaveCount(0)
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await page.setViewportSize({ width: 390, height: 740 })
  await toggle.click()
  await button.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(book).toBeVisible()
  expect(await book.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await captureVisual(page, info, "rail-narrow.png")
  await book.getByRole("button", { name: "关闭小本子" }).click()
  await expect(book).toHaveCount(0)
})

test("creating a companion posts once and opens it", async ({ page }) => {
  const calls: Call[] = []
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion",
    async (route) => {
      if (route.request().method() === "GET") return json(route, [])
      calls.push({ method: "POST", path: "/companion", body: route.request().postDataJSON() })
      return json(route, { profile: { id: "comp_new", name: "New", directory: "C:/RedCode/companions/comp_new" } })
    },
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion/comp_new",
    (route) =>
      json(route, {
        profile: { id: "comp_new", name: "New", directory: "C:/RedCode/companions/comp_new" },
        user: { name: "You" },
      }),
  )

  await page.goto("/v2.html#chat")
  const create = page.locator('[data-action="companion-create"]')
  await expect(create).toBeVisible()
  await create.click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.method).toBe("POST")
  expect((calls[0]!.body as { requestID?: string }).requestID).toBeTruthy()
  await expect.poll(() => page.url()).toContain("comp_new")
  await expect(page.locator("dialog.gui-v2-companion-home")).toHaveCount(0)
  await expect(page.locator('[data-action="choose-companion"]')).toContainText("New")
})

test("renaming a companion patches once and updates the row", async ({ page }) => {
  const calls: Call[] = []
  let profileReads = 0
  const profile = companions[0]!
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion",
    (route) => json(route, companions),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion/comp_a",
    async (route) => {
      const method = route.request().method()
      if (method === "GET") {
        profileReads++
        return json(route, { profile, user: { name: "You", notes: "" } })
      }
      calls.push({ method, path: "/companion/comp_a", body: route.request().postDataJSON() })
      return json(route, { profile: { ...profile, name: "Aster Prime" } })
    },
  )

  await page.goto("/v2.html#chat")
  const row = page.locator('li[data-entry-id="comp_a"]')
  await expect(row).toContainText("Aster")
  const trigger = row.locator('[data-action="companion-menu"]')
  const other = page.locator('li[data-entry-id="comp_b"] [data-action="companion-menu"]')
  await trigger.click()
  await other.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await expect(page.locator(".gui-v2-companion-edit")).toHaveCount(1)
  await page.locator("dialog.gui-v2-companion-home h1").click()
  await expect(other).toHaveAttribute("aria-expanded", "false")
  await trigger.click()
  await row.locator('[data-slot="companion-user-input"]').press("Escape")
  await expect(trigger).toBeFocused()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await trigger.click()
  await expect.poll(() => profileReads).toBeGreaterThan(0)
  const input = row.locator('[data-slot="companion-rename-input"]')
  await input.fill("Aster Prime")
  await row.locator('[data-action="companion-rename-save"]').click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.method).toBe("PATCH")
  expect((calls[0]!.body as { name?: string }).name).toBe("Aster Prime")
  await expect(row.locator(".gui-v2-item-title")).toHaveText("Aster Prime")
})

test("the row menu saves notes with the preferred name, pauses and finishes onboarding, and removes a local avatar", async ({
  page,
}) => {
  const calls: Call[] = []
  const preferred =
    "<!-- redspace:preferred-name -->\nPreferred name: 小敏\n<!-- /redspace:preferred-name -->"
  const profile = {
    id: "comp_a",
    name: "Aster",
    soulID: "aster-soul",
    directory: "C:/RedCode/companions/comp_a",
    createdAt: 1,
    files: 2,
    warnings: [] as string[],
    timezone: "UTC",
    needsSetup: false,
  }
  const state = { user: `${preferred}\n\n旧备注`, introduction: "active" }
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory: fixture.directory,
    project: fixture.project,
    sessions: [],
    pageMessages: () => ({ items: [] }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion",
    (route) => json(route, [profile]),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion/comp_a",
    async (route) => {
      if (route.request().method() !== "GET") {
        const body = route.request().postDataJSON() as { introduction?: string; user?: string }
        calls.push({ method: route.request().method(), path: "/companion/comp_a", body })
        if (body.introduction) state.introduction = body.introduction
        if (typeof body.user === "string") state.user = body.user
      }
      return json(route, {
        profile: { ...profile, introduction: state.introduction },
        user: state.user,
        companionName: "",
        userName: "",
        avatar: "",
        paths: { directory: profile.directory, user: "", identity: "", memory: "", soul: "" },
      })
    },
  )

  await page.goto("/v2.html#chat")
  const row = page.locator('li[data-entry-id="comp_a"]')
  await expect(row).toContainText("Aster")
  const trigger = row.locator('[data-action="companion-menu"]')
  // 保存成功或换头像后菜单会自己收起；引导按钮则让菜单留着。
  const openMenu = async () => {
    if (!(await row.isVisible())) await page.locator('[data-action="rail-manage-companions"]').click()
    if ((await trigger.getAttribute("aria-expanded")) !== "true") await trigger.click()
    await expect(row.locator('[data-slot="companion-user-notes"]')).toBeVisible()
  }
  const openPartnerCard = async () => {
    await page.locator('[data-action="companion-home-close"]').click()
    await page.locator('[data-action="open-settings"]').click()
    await page.locator('[data-section="souls"]').click()
    return page.locator('[data-slot="companion-grid"] [data-companion="comp_a"]')
  }

  // 备注走整份 USER.md：称呼块原样保留，也不随备注一起提交 userName。
  await openMenu()
  const notes = row.locator('[data-slot="companion-user-notes"]')
  const save = row.locator('[data-action="companion-user-save"]')
  await expect(notes).toHaveValue("旧备注")
  await expect(save).toBeDisabled()
  await notes.fill("新的备注")
  await save.click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.method).toBe("PATCH")
  expect(calls[0]!.body).toEqual({ user: `${preferred}\n\n新的备注` })
  await expect(trigger).toHaveAttribute("aria-expanded", "false")

  // 菜单打开后 USER.md 在别处被改过：保存前重读对不上，拦下且不发请求。
  await openMenu()
  state.user = `${preferred}\n\n别处改过了`
  await notes.fill("我的备注")
  await save.click()
  await expect(row.locator('[data-slot="companion-menu-error"]')).toBeVisible()
  expect(calls).toHaveLength(1)

  // 引导：进行中可暂停；暂停后仍可完成；完成后整段消失。
  const pause = row.locator('[data-action="companion-introduction-pause"]')
  await expect(pause).toBeVisible()
  await pause.click()
  await expect.poll(() => calls.length).toBe(2)
  expect(calls[1]!.body).toEqual({ introduction: "paused" })
  await expect(pause).toHaveCount(0)
  await row.locator('[data-action="companion-introduction-complete"]').click()
  await expect.poll(() => calls.length).toBe(3)
  expect(calls[2]!.body).toEqual({ introduction: "complete" })
  await expect(row.locator('[data-slot="companion-introduction"]')).toHaveCount(0)

  // 本机没有头像时菜单里没有「移除」；选一张后才有。
  const remove = row.locator('[data-action="companion-avatar-remove"]')
  await expect(remove).toHaveCount(0)
  await row.locator('[data-slot="companion-avatar-input"]').evaluate(async (field) => {
    const input = field as HTMLInputElement
    const canvas = document.createElement("canvas")
    canvas.width = canvas.height = 256
    const ctx = canvas.getContext("2d")!
    ctx.fillStyle = "#1452cd"
    ctx.fillRect(0, 0, 256, 256)
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    const files = new DataTransfer()
    files.items.add(new File([blob!], "avatar.png", { type: "image/png" }))
    input.files = files.files
    input.dispatchEvent(new Event("change", { bubbles: true }))
  })
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  let card = await openPartnerCard()
  await expect(card.locator(".gui-v2-companion-card-avatar img")).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.locator(".gui-v2-settings")).toBeHidden()

  // 移除写的是设置页读的同一份本机头像：卡片回到首字母，入口跟着消失。
  await openMenu()
  await expect(remove).toBeVisible()
  await remove.click()
  await expect(trigger).toHaveAttribute("aria-expanded", "false")
  await openMenu()
  await expect(remove).toHaveCount(0)
  card = await openPartnerCard()
  await expect(card.locator(".gui-v2-companion-card-avatar img")).toHaveCount(0)
  await expect(card.locator('[data-action="companion-avatar-remove"]')).toHaveCount(0)
  expect(calls).toHaveLength(3)
})

test("the cottage lights occupied rooms and uses V2 card tooltips", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const base = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 800"><defs><linearGradient id="a" x2="1" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#22223d"/><stop offset="1" stop-color="#52586f"/></linearGradient></defs><path d="M0 0h1280v800H0z" fill="url(#a)"/><circle cx="1055" cy="220" r="120" fill="#d0b8a1" opacity=".62"/><path d="M0 647q198-91 401-18t393 5q287-140 486-19v185H0z" fill="#233243"/><path d="M0 704q272-63 455 1t395-15q245-45 430 24v86H0z" fill="#283b48"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(base),
    }))
  })
  const residents = [
    { ...companions[0]!, name: "秋秋", soulID: "qiuqiu" },
    { ...companions[1]!, name: "大肥鱼", soulID: "fatfish" },
  ]
  await mockRedCodeServer(page, { ...fixture, sessions: [], pageMessages: () => ({ items: [] }) })
  let count = 2
  await page.route((url) => url.port === PORT && url.pathname === "/companion", (route) => json(route, residents.slice(0, count)))

  await page.goto("/v2.html#chat")
  const house = page.getByRole("dialog", { name: "伙伴小屋" })
  const card = house.locator('[data-entry-id="comp_a"] > a')
  const other = house.locator('[data-entry-id="comp_b"] > a')
  await expect(page.locator("main[data-wallpaper]")).toBeVisible()
  await expect(house.locator("h1")).toHaveText("伙伴小屋")
  await expect(house.locator(".gui-v2-house-window[data-lit]")).toHaveCount(2)
  await house.getByRole("button", { name: "白天" }).click()
  const guests = house.getByRole("button", { name: /赤和赤豆/ })
  await guests.press("Enter")
  await expect(house.getByRole("status")).toContainText("小孩子不许喝咖啡")
  await house.getByRole("button", { name: "夜晚" }).click()
  await expect(house.locator('[data-pose="sleep"]')).toBeVisible()
  await expect(house.getByRole("status")).toHaveCount(0)
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  await house.getByRole("button", { name: "白天" }).click()
  await expect(house.locator('[data-pose="cup"]')).toBeVisible()
  await expect(house.locator('[data-action="companion-create"]')).toHaveCount(0)
  for (const [link, name] of [[card, "秋秋"], [other, "大肥鱼"]] as const) {
    expect(await link.getAttribute("title")).toBeNull()
    await link.hover()
    await expect(page.getByRole("tooltip")).toHaveText(`打开会话 · ${name}`)
  }
  await captureVisual(page, info, "RedSpace-双人小屋.png")
  await page.mouse.move(0, 0)
  await expect(page.getByRole("tooltip")).toHaveCount(0)

  count = 1
  await page.reload()
  await expect(house.locator(".gui-v2-house-window[data-lit]")).toHaveCount(1)
  const vacancy = house.locator('[data-slot="companion-vacancy"]')
  await expect(vacancy).toContainText("空着的一间")
  await expect(vacancy.locator('[data-action="companion-create"]')).toBeVisible()
  await captureVisual(page, info, "RedSpace-单人小屋.png")

  await page.setViewportSize({ width: 390, height: 790 })
  expect(await house.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await card.click()
  await expect(page).toHaveURL(/#chat\/comp_a$/)
  count = 0
  await page.goto("/v2.html#chat")
  await page.reload()
  await expect(house.locator(".gui-v2-house-window")).toHaveCount(2)
  await expect(house.locator(".gui-v2-house-window[data-lit]")).toHaveCount(0)
  await expect(house.locator('[data-action="companion-create"]')).toBeVisible()
})
