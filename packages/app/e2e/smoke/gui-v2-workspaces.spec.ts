import { expect, test, type Page, type Route } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const projects = Array.from({ length: 36 }, (_, i) => ({
  ...fixture.project,
  id: `project_${i}`,
  name: i === 35 ? "Night Studio" : `Studio ${i + 1}`,
  worktree: `D:\\work\\checkout-${i}`,
}))

test("daily chat, workspace drafts and companion management share the same home", async ({ page }, info) => {
  const companions = [
    { id: "qiuqiu", name: "秋秋", directory: "C:/RedCode/companions/qiuqiu" },
    { id: "summer", name: "小满", directory: "C:/RedCode/companions/summer" },
  ]
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.clock.setFixedTime(new Date(2026, 11, 7, 9, 0))
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("settings.v3", JSON.stringify({ userProfile: { displayName: "Red" } }))
    const sky = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><defs><linearGradient id="sky" x2="1" y2="1"><stop stop-color="#282b59"/><stop offset=".6" stop-color="#686da1"/><stop offset="1" stop-color="#212038"/></linearGradient></defs><path fill="url(#sky)" d="M0 0h800v500H0z"/><circle cx="670" cy="130" r="86" fill="#f2ded8" opacity=".4"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(sky),
    }))
  })
  await mockRedCodeServer(page, { ...fixture, sessions: [], pageMessages })
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({ json: projects }))
  await page.route((url) => url.pathname === "/companion", (route) => route.fulfill({ json: companions }))
  const errors: Error[] = []
  page.on("pageerror", (error) => errors.push(error))
  await page.goto("/v2.html#home")
  const home = page.locator("main[data-home][data-wallpaper] .workbench-home")
  const draft = home.locator("textarea[data-slot=draft]")
  const partner = home.locator('[data-action="choose-companion"]')
  const project = home.locator("[data-home-project]")
  const rail = page.locator("#gui-v2-rail")
  await expect(draft).toHaveAttribute("placeholder", /秋秋/)
  await expect(home.locator(".daily-greeting")).toHaveText("早上好，Red")
  await expect(home.locator(".session-reader-composer [data-home-project]")).toHaveCount(0)
  await expect(rail.locator("[data-mode]")).toHaveCount(0)
  await expect(rail.locator("[data-rail-owner]")).toHaveCount(7)
  await expect(home.locator('[data-action="seed-session-starter"]')).toHaveCount(0)
  await captureVisual(page, info, "daily.png")
  const before = await draft.boundingBox()
  await draft.fill("留给秋秋的草稿")
  await project.click()
  await expect(page.locator('[data-slot="workspace-search"]')).toBeFocused()
  await captureVisual(page, info, "choose.png")
  await page.locator('[data-home-project-id="project_1"]').click()
  await expect(project).toContainText("Studio 2")
  await expect(draft).toHaveValue("")
  await expect(draft).toHaveAttribute("placeholder", "输入消息…")
  await expect(home.locator(".daily-greeting")).not.toContainText("Red")
  await expect(home.locator("[data-home-tree]")).toContainText("main")
  await expect(home.locator('[data-action="seed-session-starter"]')).toHaveCount(0)
  await expect(rail.locator('[data-rail-owner="project_1"]')).toHaveAttribute("aria-current", "location")
  await expect(home.locator('[data-action="home-usage-expand"]')).toBeVisible()
  await captureVisual(page, info, "project.png")
  expect(Math.abs((await draft.boundingBox())!.y - before!.y)).toBeLessThan(12)
  await home.locator('[data-action="home-usage-expand"]').click()
  await expect(home.locator('[data-usage-tab="models"]')).toBeVisible()
  await captureVisual(page, info, "usage.png")
  await home.locator('[data-action="home-usage-collapse"]').click()
  await home.locator('[data-action="home-images-toggle"]').click()
  await expect(home.locator(".workbench-home-images-message")).toBeVisible()
  await home.locator('[data-action="home-images-toggle"]').click()
  await draft.fill("项目独立草稿")
  const attachments = home.locator('[data-slot="attachment"]')
  await home.locator('[data-slot="attachment-picker"]').setInputFiles({
    name: "project.txt", mimeType: "text/plain", buffer: Buffer.from("for the workspace only"),
  })
  await expect(attachments).toContainText("project.txt")
  await rail.locator('[data-action="rail-manage-companions"]').click()
  const cottage = page.getByRole("dialog", { name: "伙伴小屋" })
  await expect(cottage).toBeVisible()
  await captureVisual(page, info, "cottage.png")
  await page.keyboard.press("Escape")
  await expect(cottage).toHaveCount(0)
  await expect(rail.locator('[data-action="rail-manage-companions"]')).toBeFocused()
  await expect(draft).toHaveValue("项目独立草稿")
  await partner.click()
  await expect(draft).toHaveValue("留给秋秋的草稿")
  await expect(home.locator(".daily-greeting")).toHaveText("早上好，Red")
  await expect(attachments).toHaveCount(0)
  await partner.click()
  await captureVisual(page, info, "people.png")
  await home.locator('[data-home-companion-id="summer"]').click()
  await expect(draft).toHaveAttribute("placeholder", /小满/)
  await expect(draft).toHaveValue("")
  await rail.locator('[data-rail-owner="project_1"]').click()
  await expect(draft).toHaveValue("项目独立草稿")
  await expect(attachments).toContainText("project.txt")
  await page.setViewportSize({ width: 390, height: 730 })
  await captureVisual(page, info, "narrow.png")
  await project.click()
  await expect(home.locator('[data-slot="workspace-search"]')).toBeInViewport()
  await captureVisual(page, info, "narrow-picker.png")
  await page.keyboard.press("Escape")
  await expect(project).toBeFocused()
  expect(errors).toEqual([])
})

async function groupWorkspace(page: Page) {
  const companions = [
    { id: "summer", name: "小满", directory: "C:/RedCode/companions/summer", createdAt: 101 },
    { id: "qiuqiu", name: "秋秋", directory: "C:/RedCode/companions/qiuqiu", createdAt: 102 },
  ]
  await page.setViewportSize({ width: 1680, height: 900 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500"><rect width="800" height="500" fill="#353056"/></svg>'),
    }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({ json: [fixture.project, projects[0]] }))
  await page.route((url) => url.pathname === "/companion", (route) => route.fulfill({ json: companions }))
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
}

test("side chat keeps separate private drafts and a single group room across switches", async ({ page }, info) => {
  await groupWorkspace(page)
  const toggle = page.locator('[data-action="daily-toggle"]')
  await toggle.click()
  const side = page.locator("#daily-dock")
  const draft = side.locator("textarea[data-slot=draft]")
  const summer = side.locator('[data-dock-companion-id="summer"]')
  const qiuqiu = side.locator('[data-dock-companion-id="qiuqiu"]')
  await draft.fill("给秋秋")
  await expect(summer).toBeVisible()
  await expect(qiuqiu).toHaveAttribute("aria-pressed", "true")
  await expect(side.locator('[data-action="dock-group"]')).toBeVisible()
  await expect(side.locator('[data-action="dock-temporary"]')).toHaveCount(0)
  await side.locator('[data-action="dock-split"]').click()
  const group = side.locator('[data-slot="group-chat"] textarea')
  await group.fill("群聊草稿")
  for (const editor of [draft, group]) {
    await editor.focus()
    await page.keyboard.press("Control+Alt+m")
    await expect(page.locator("main textarea[data-slot=draft]")).toBeFocused()
    await page.keyboard.press("Control+Alt+m")
    await expect(editor).toBeFocused()
  }
  await page.keyboard.press("Control+Shift+k")
  await expect(side.locator('.group-menu input')).toBeFocused()
  await page.keyboard.press("Escape")
  await summer.click()
  await expect(draft).toHaveValue("")
  await draft.fill("给小满")
  await expect(group).toHaveValue("群聊草稿")
  await expect(side).toHaveAttribute("data-split", "true")
  await captureVisual(page, info, "split.png")
  await qiuqiu.click()
  await expect(draft).toHaveValue("给秋秋")
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(side).not.toHaveAttribute("data-split", "true")
  await summer.click()
  await expect(draft).toHaveValue("给小满")
  await captureVisual(page, info, "narrow.png")
  await page.setViewportSize({ width: 1640, height: 950 })
  await expect(side).toHaveAttribute("data-split", "true")
  await expect(group).toHaveValue("群聊草稿")
  await side.locator('[data-action="dock-close"]').click()
  await toggle.click()
  await expect(side).toHaveAttribute("data-split", "true")
  await side.locator('[data-action="dock-split"]').click()
  await page.setViewportSize({ width: 920, height: 740 })
  await page.setViewportSize({ width: 1640, height: 950 })
  await expect(side).not.toHaveAttribute("data-split", "true")
  await side.locator('[data-action="dock-close"]').click()
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('[data-action="toggle-sidebar"]').click()
  await page.locator('[data-rail-owner="project_0"]').click()
  await expect(page).toHaveURL(/#code\/project_0$/)
  await toggle.click()
  await expect(summer).toHaveAttribute("aria-pressed", "true")
  await expect(draft).toHaveValue("给小满")
  await side.locator('a[href="#home"]').click()
  await expect(page.locator("main .workbench-home textarea[data-slot=draft]")).toHaveValue("给小满")
})

test("group chat sends a screenshot without a caption and keeps the image after reload", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  const history: string[] = []
  await page.route((url) => url.pathname === "/experimental/group-history", route => {
    history.push(route.request().method())
    return route.fulfill({ status: 404 })
  })
  await groupWorkspace(page)
  const requests: { images?: string[]; history: { speaker: string }[] }[] = []
  await page.route((url) => url.pathname === "/experimental/group-chat", (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    requests.push(route.request().postDataJSON())
    if (requests.length === 1) return route.fulfill({ json: { text: "", next: "end", error: "vision" } })
    return route.fulfill({ json: { text: "图片看到啦", next: "end" } })
  })
  async function open() {
    await page.locator('[data-action="daily-toggle"]').click()
    await page.locator('[data-action="dock-group"]').click()
  }
  await open()
  const chat = page.locator('[data-slot="group-chat"]')
  const input = chat.locator("textarea")
  const preview = chat.locator('[data-slot="group-images"] img')
  await chat.locator('[data-action="group-settings"]').click()
  const png = await chat.locator(".group-empty").screenshot()
  const chooser = page.waitForEvent("filechooser")
  await chat.locator('[data-action="group-attach-image"]').click()
  await (await chooser).setFiles({ name: "portrait.png", mimeType: "image/png", buffer: png })
  await chat.locator('[data-action="group-remove-image"]').click()
  await expect(preview).toHaveCount(0)
  await page.evaluate(async data => {
    const blob = await (await fetch(data)).blob()
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })])
  }, "data:image/png;base64," + png.toString("base64"))
  await input.press("Control+v")
  await expect(preview).toBeVisible()
  const send = chat.locator('[data-action="group-send"]')
  await expect(send).toBeEnabled()
  await captureVisual(chat, info, "group-images-pending.png")
  await page.reload()
  await open()
  await expect(preview).toHaveJSProperty("naturalWidth", png.readUInt32BE(16))
  await expect(send).toBeEnabled()
  await input.press("Enter")
  await expect(chat.getByText(/模型不支持看图/)).toBeVisible()
  await chat.getByRole("button", { name: "重试", exact: true }).click()
  await expect(chat.getByText("图片看到啦")).toBeVisible()
  expect(requests).toHaveLength(2)
  expect(requests[0].images).toEqual([expect.stringMatching(/^data:image\/png;base64,iVBOR/)])
  expect(requests[1].images).toEqual(requests[0].images)
  expect(requests[0].history.at(-1)?.speaker).toBe("human")
  await expect(preview).toHaveCount(0)
  const bubble = chat.locator(".group-bubble img")
  await captureVisual(chat, info, "group-images.png")
  await bubble.click()
  const dialog = page.locator("dialog.gui-v2-image-dialog")
  await expect(dialog.locator("img")).toBeVisible()
  await captureVisual(dialog, info, "group-images-original.png")
  await dialog.locator('[data-action="close-image"]').click()
  await page.reload()
  await open()
  await expect(bubble).toHaveJSProperty("naturalWidth", png.readUInt32BE(16))
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(bubble).toBeVisible()
  await captureVisual(chat, info, "group-images-narrow.png")
  await input.fill("只发这句")
  await input.press("Enter")
  await expect.poll(() => requests.length).toBe(3)
  expect(requests[2].images).toBeUndefined()
  expect(JSON.stringify(requests[2])).not.toContain("data:image/")
  expect(history).toEqual([])
})

test("desktop group keeps a missing photo recoverable while later text syncs", async ({ page }, info) => {
  await groupWorkspace(page)
  const key = 'RedSpace.gui-v2.group.v1:["desktop:local",["qiuqiu","C:/RedCode/companions/qiuqiu",102],["summer","C:/RedCode/companions/summer",101]]:outbox:'
  const photo = { id: "photo", from: -1, time: 1, text: "拍下的第一天", images: [crypto.randomUUID()] }
  const text = { id: "text", from: -1, time: 2, text: "这一句也要保存" }
  await page.evaluate(({ key, photo, text }) => {
    for (const [order, line] of [photo, text].entries())
      localStorage.setItem(key + line.id, JSON.stringify({ order, line }))
  }, { key, photo, text })
  const saved: typeof text[] = []
  const originals: string[] = []
  await page.route("**/verify-v2-host.html?*", route => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  await page.route(url => url.pathname === "/experimental/group-history", route => {
    const input = route.request().postDataJSON()
    if (input.action === "append") {
      saved.push(...input.lines)
      originals.push(...input.photos.map((item: { id: string }) => item.id))
    }
    return route.fulfill({ json: {
      lines: input.action === "page" ? saved : [], revision: 1,
      settings: JSON.stringify({ models: ["a", "b"].map(modelID => ({ providerID: "test", modelID })) }),
    } })
  })
  await page.goto(`/verify-v2-host.html?local-media=1#code/${fixture.project.id}/${fixture.sourceID}`)
  const chat = page.locator('[data-slot="group-chat"]')
  const restore = chat.getByRole("button", { name: "补回原图" })
  async function open() {
    await page.locator('[data-action="daily-toggle"]').click()
    await page.locator('[data-action="dock-group"]').click()
    await expect(restore).toBeVisible()
    await expect(chat).toContainText(photo.text)
    await expect(chat).toContainText(text.text)
  }
  await open()
  expect(saved).toEqual([text])
  await page.reload()
  await open()
  await captureVisual(chat, info, "missing-photo.png")
  const png = await chat.locator(".group-bubble").first().screenshot()
  const chooser = page.waitForEvent("filechooser")
  await restore.click()
  await (await chooser).setFiles({ name: "original.png", mimeType: "image/png", buffer: png })
  await expect(chat.locator(".group-bubble img")).toBeVisible()
  await expect(chat.locator(".group-status")).not.toContainText("缺图")
  expect(saved).toEqual([text, photo])
  expect(originals).toEqual(photo.images)
  expect(await page.evaluate(key => localStorage.getItem(key + "photo"), key)).toBeNull()
})

test("side chat offers a choice before opening a conversation without a default companion", async ({ page }, info) => {
  const companions = Array.from({ length: 18 }, (_, index) => ({
    id: `friend-${index}`, name: `My daily companion ${index}`, directory: `D:/friends/${index}`,
  }))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/companion", (route) => route.fulfill({ json: companions }))
  await page.goto("/v2.html#code")
  await page.locator('[data-action="daily-toggle"]').click()
  const side = page.locator("#daily-dock")
  await expect(side.locator("[data-dock-companion-id]")).toHaveCount(companions.length)
  await expect(side.locator(".daily-conversation")).toHaveCount(0)
  await expect(page.locator("main .workbench-home")).toBeVisible()
  await captureVisual(page, info, "choose.png")
  const pending = Promise.withResolvers<Route>()
  await page.route((url) => url.pathname === "/experimental/session" && url.searchParams.get("companionID") === "friend-0",
    (route) => pending.resolve(route))
  await side.locator('[data-dock-companion-id="friend-0"]').click()
  const late = await pending.promise
  await side.locator('[data-dock-companion-id="friend-17"]').click()
  await expect(side.locator(".daily-conversation")).toHaveAttribute("aria-label", companions[17]!.name)
  await late.fulfill({ json: [] })
  await side.locator('[data-action="dock-close"]').click()
  await page.locator('[data-action="daily-toggle"]').click()
  await expect(side.locator('[data-dock-companion-id="friend-17"]')).toBeInViewport()
  await expect(side.locator(".daily-conversation")).toHaveAttribute("aria-label", companions[17]!.name)
})

test("today's chat stays available beside the project and when returning home", async ({ page }, info) => {
  const companion = { id: "qiuqiu", name: "秋秋", directory: "C:/RedCode/companions/qiuqiu" }
  const today = {
    ...fixture.sessions[0]!, mode: "chat", companionID: companion.id, directory: companion.directory,
    time: { created: Date.now(), updated: Date.now() },
  }
  await page.setViewportSize({ width: 1560, height: 900 })
  await mockRedCodeServer(page, { ...fixture, sessions: [today, fixture.sessions[1]!], pageMessages })
  await page.route((url) => url.pathname === "/companion", (route) => route.fulfill({ json: [companion] }))
  await page.goto("/v2.html")
  await expect(page).toHaveURL(/#chat\/qiuqiu\/new$/)
  await expect(page.locator("main .daily-greeting")).toBeVisible()
  await page.locator('[data-action="rail-home"]').click()
  const home = page.locator("main .workbench-home")
  const draft = home.locator("textarea[data-slot=draft]")
  await expect(home.locator(".session-reader-row").last()).toBeVisible()
  await expect(home.locator(".daily-greeting")).toHaveCount(0)
  await draft.fill("unfinished conversation")
  await home.locator("[data-home-project]").click()
  await expect(home.locator("[data-home-project-id]")).toBeInViewport({ ratio: 1 })
  await captureVisual(page, info, "from-today.png")
  await home.locator("[data-home-project-id]").click()
  await expect(draft).toHaveValue("")
  await draft.fill("only for the workspace")
  await page.locator('[data-action="daily-toggle"]').click()
  const side = page.locator("#daily-dock")
  await expect(side.locator("textarea[data-slot=draft]")).toHaveValue("unfinished conversation")
  await expect(side.locator(".session-reader-row").last()).toBeVisible()
  await expect(draft).toHaveValue("only for the workspace")
  await captureVisual(page, info, "side-by-side.png")
  await side.locator('a[href="#home"]').click()
  await expect(draft).toHaveValue("unfinished conversation")
  await expect(home.locator(".session-reader-row").last()).toBeVisible()
  await expect(side).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(draft).toBeInViewport({ ratio: 1 })
  await captureVisual(page, info, "today-narrow.png")
})

test("all workspaces are reachable by scrolling the home picker, not just by programmatic focus", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: projects }),
  )
  await page.goto("/v2.html#code")
  // 首页只显示当前投递项目；全部工作区在展开的项目选择器里。
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toContainText("Studio 1")
  await trigger.click()
  const options = page.locator("[data-home-project-id]")
  await expect(options).toHaveCount(5)
  const more = page.locator(".workbench-project-picker-more")
  await expect(more).toHaveAttribute("aria-expanded", "false")
  await more.click()
  await expect(more).toHaveAttribute("aria-expanded", "true")
  await expect(options).toHaveCount(projects.length)
  await expect(page.locator(`[data-home-project-id="${projects[35]!.id}"]`)).toContainText("Night Studio")
  await captureVisual(page, info, "directory.png")

  const list = page.locator(".workbench-home-menu .workbench-home-options")
  await expect
    .poll(() => list.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true)
  await expect(list).toHaveCSS("scrollbar-width", "auto")
  expect(await list.evaluate((el) => getComputedStyle(el, "::-webkit-scrollbar-button").display)).toBe("none")
  await list.hover()
  await page.mouse.wheel(0, 8000)
  await expect
    .poll(() =>
      options.last().evaluate((option) => {
        const r = option.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return !!hit && option.contains(hit)
      }),
    )
    .toBe(true)
  await more.click()
  await expect(options).toHaveCount(5)
})

test("workspace search finds a display name or checkout path and switches the home target in place", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: projects }),
  )
  let creates = 0
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/session") creates++
  })
  await page.goto("/v2.html#code")
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toContainText("Studio 1")
  await trigger.click()
  const search = page.locator('[data-slot="workspace-search"]')
  const results = page.locator("[data-home-project-id]")
  await search.fill("not-a-workspace")
  await expect(results).toHaveCount(0)
  await expect(page.locator('[data-state="no-matches"]')).toBeVisible()
  await search.fill("NIGHT studio")
  await expect(results).toHaveCount(1)
  await expect(results.first()).toContainText("Night Studio")
  // 组词的确认和取消应交给输入法，包括结束组词后单独出现的 229。
  for (const key of ["Escape", "Enter"]) {
    for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
      await search.dispatchEvent("keydown", { key, ...ime })
      await expect(search).toBeFocused()
      await expect(trigger).toContainText("Studio 1")
    }
  }
  await search.press("Escape")
  await expect(trigger).toBeFocused()
  await trigger.click()
  await search.fill("work/checkout-35")
  await expect(results).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await search.press("Enter")
  // 搜索回车是就地换投递项目，不打开工作区，也不创建会话。
  await expect(trigger).toContainText("Night Studio")
  await expect(page).toHaveURL(/\/v2\.html#code$/)
  expect(creates).toBe(0)

  // 全量搜索选中的项目立即进入最近五个，无需再搜索。
  await trigger.click()
  await expect(results).toHaveCount(5)
  await expect(results.first()).toHaveAttribute("data-home-project-id", projects[35]!.id)
  // 浏览器没有本地桌面桥，不显示一个看似能打开磁盘的箭头。
  await expect(page.locator('[data-action="open-project-directory"]')).toHaveCount(0)
  await expect(page).toHaveURL(/\/v2\.html#code$/)
  expect(creates).toBe(0)
})

test("the draft and its controls fit both desktop and narrow windows without scrolling the editor away", async ({
  page,
}, info) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const api = (path: string) => (url: URL) => url.pathname === path
  const project = { ...fixture.project, name: "Aurora Studio", worktree: fixture.directory }
  await page.route(api("/project"), (r) => r.fulfill({ json: [project, ...projects] }))
  await page.route(api("/companion"), (r) => r.fulfill({ json: [{ id: "maple", name: "枫", directory: "D:/maple" }] }))
  await page.setViewportSize({ width: 1440, height: 850 })
  await page.goto("/v2.html#code")
  // 首页直接就是当前项目的草稿；全部项目在项目选择器里。
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toContainText("Aurora Studio")
  await trigger.click()
  await expect(page.locator("[data-home-project-id]")).toHaveCount(5)
  await page.keyboard.press("Escape")
  await expect(page.locator("[data-home-project-id]")).toHaveCount(0)
  const editor = page.locator('textarea[data-slot="draft"]')
  const send = page.locator('[data-action="send-message"]')
  const partner = page.locator('[data-action="choose-companion"]')
  await expect(editor).toBeVisible()
  await editor.fill("梳理这个工程的入口，先给我看思路。")
  await expect(send).toBeEnabled()
  await page.evaluate(() => {
    document.documentElement.dataset.colorScheme = "dark"
  })
  await captureVisual(page, info, "workspaces-dark.png")
  for (const [width, height, scheme] of [
    [1440, 850, "dark"],
    [390, 730, "light"],
  ] as const) {
    await page.setViewportSize({ width, height })
    await page.evaluate((value) => {
      document.documentElement.dataset.colorScheme = value
    }, scheme)
    for (const control of [
      editor,
      partner,
      trigger,
      page.locator("[data-home-tree]"),
      page.locator('[data-action="choose-agent"]'),
      page.locator('[data-action="choose-model"]'),
      send,
    ]) {
      await expect(control).toBeInViewport({ ratio: 0.95 })
    }
    const composer = (await page.locator(".session-reader-composer").boundingBox())!
    const quick = page.locator('[data-action="prompt-skills"]')
    await expect(quick).toHaveText("快捷操作")
    const tools = (await quick.boundingBox())!
    const project = (await trigger.boundingBox())!
    const branch = (await page.locator("[data-home-tree]").boundingBox())!
    const images = (await page.locator('[data-action="home-images-toggle"]').boundingBox())!
    expect(tools.y + tools.height).toBeLessThanOrEqual(composer.y)
    expect(project.y).toBeGreaterThan(composer.y + composer.height)
    expect(project.x).toBeCloseTo(composer.x, 0)
    expect(branch.y).toBeCloseTo(project.y, 0)
    expect(branch.x).toBeGreaterThan(project.x + project.width)
    expect(images.y).toBeGreaterThan(project.y + project.height)
    await expect(send).toHaveText("发送")
    await trigger.click()
    await expect(page.locator('[data-slot="workspace-search"]')).toBeInViewport({ ratio: 0.95 })
    await captureVisual(page, info, `draft-${scheme}-${width}.png`)
    await page.keyboard.press("Escape")
    await expect(editor).toHaveValue("梳理这个工程的入口，先给我看思路。")
  }
})

test("the home fits short windows and shows clear project and worktree controls", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html#code")
  const home = page.locator(".workbench-home")
  const main = page.locator('main[data-home][data-workspace="code"]')
  const editor = home.locator('textarea[data-slot="draft"]')
  const hero = home.locator(".daily-greeting")
  const usage = home.locator(".workbench-home-usage-panel")
  const project = home.locator("[data-home-project]")
  const tree = home.locator("[data-home-tree]")
  await expect(editor).toBeVisible()
  await expect(editor).toHaveCSS("font-size", "15px")
  await expect(project).toHaveCSS("border-top-style", "solid")
  await expect(tree).toHaveCSS("border-top-style", "solid")
  await expect(usage).not.toHaveAttribute("aria-busy", "true")
  await tree.focus()
  await tree.press("Enter")
  await expect(tree).toHaveAttribute("aria-expanded", "true")
  await expect(home.locator("[data-home-worktree][aria-pressed=true]")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(tree).toHaveAttribute("aria-expanded", "false")
  await expect(tree).toBeFocused()

  if (process.env.REDCODE_E2E_CAPTURE_HOME_C === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-home-C.png"), animations: "disabled" })
  }

  await editor.fill("这条草稿不因为窗口变矮而丢失。")
  const tall = await hero.boundingBox()
  await page.setViewportSize({ width: 1280, height: 480 })
  await main.evaluate((element) => { element.scrollTop = 0 })
  const short = await hero.boundingBox()
  expect(short!.y).toBeLessThan(tall!.y)
  expect(short!.y).toBeGreaterThanOrEqual((await main.boundingBox())!.y)
  await expect(hero).toBeInViewport()
  await tree.scrollIntoViewIfNeeded()
  await expect(tree).toBeInViewport()
  await expect(editor).toHaveValue("这条草稿不因为窗口变矮而丢失。")

  await page.setViewportSize({ width: 390, height: 740 })
  await main.evaluate((element) => { element.scrollTop = 0 })
  await expect(editor).toBeInViewport({ ratio: 0.95 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await usage.boundingBox())!.y).toBeLessThan((await editor.boundingBox())!.y)
  if (process.env.REDCODE_E2E_CAPTURE_HOME_C === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-home-C-narrow.png"), animations: "disabled" })
  }
})

test("the Code home uses an evening greeting and keeps it while the view stays mounted", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.clock.setFixedTime(new Date(2026, 11, 7, 18, 0))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html#code")
  const title = page.locator(".daily-greeting")
  await expect(title).toHaveText(/^(晚上好|睡前记得|夜幕降临|忙了一天)/)
  const phrase = await title.innerText()
  await page.locator("textarea[data-slot=draft]").fill("继续刚才的工作")
  await page.clock.setFixedTime(new Date(2026, 11, 7, 23, 0))
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(title).toHaveText(phrase)
  await page.reload()
  await expect(title).toHaveText(/^(夜深|这个点|这么晚|深夜|还在调试|夜猫子|凌晨)/)
})

test("the sidebar keeps the five most recently opened projects after collapsing and reloading", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 })
  const list = projects.slice(0, 7)
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({ json: list }))
  await page.goto("/v2.html")
  const rail = page.locator("#gui-v2-rail")
  const toggle = rail.locator('[data-action="toggle-sidebar"]')
  const rows = rail.locator("[data-rail-owner]")
  const more = rail.locator(".gui-v2-rail-projects-more")
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await expect(rows).toHaveCount(5)
  await expect(rows.first()).toHaveAttribute("data-rail-owner", list[0]!.id)
  await more.click()
  await expect(rows).toHaveCount(7)
  await rows.filter({ hasText: "Studio 7" }).click()
  await expect(page).toHaveURL(/#code\/project_6$/)
  await expect(rows).toHaveCount(5)
  await expect(rows.first()).toHaveAttribute("data-rail-owner", list[6]!.id)
  await expect(rows.first()).toHaveAttribute("aria-current", "location")
  await more.click()
  await rows.filter({ hasText: "Studio 6" }).click()
  await expect(rows).toHaveCount(5)
  await expect(rows.nth(0)).toHaveAttribute("data-rail-owner", list[5]!.id)
  await expect(rows.nth(1)).toHaveAttribute("data-rail-owner", list[6]!.id)
  await toggle.click()
  await toggle.click()
  await expect(rows.nth(1)).toHaveAttribute("data-rail-owner", list[6]!.id)
  await rail.locator('[data-action="rail-home"]').click()
  await expect(page).toHaveURL(/#home$/)
  await page.reload()
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  await expect(rows).toHaveCount(5)
  await expect(rows.nth(0)).toHaveAttribute("data-rail-owner", list[5]!.id)
  await expect(rows.nth(1)).toHaveAttribute("data-rail-owner", list[6]!.id)

  const trigger = page.locator("[data-home-project]")
  await trigger.click()
  const pickerRows = page.locator("[data-home-project-id]")
  await expect(pickerRows).toHaveCount(5)
  await expect(pickerRows.nth(0)).toHaveAttribute("data-home-project-id", list[5]!.id)
  await expect(pickerRows.nth(1)).toHaveAttribute("data-home-project-id", list[6]!.id)
  await page.locator(".workbench-project-picker-more").click()
  await pickerRows.filter({ hasText: "Studio 5" }).click()
  await expect(rows.first()).toHaveAttribute("data-rail-owner", list[4]!.id)
  await expect(trigger).toContainText("Studio 5")
})

test("workspace hover uses the themed tooltip and keeps the picker usable", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: projects.slice(0, 4) }),
  )
  await page.goto("/v2.html#code")
  const workspace = page.locator("[data-home-project]")
  const tree = page.locator("[data-home-tree]")
  const tooltip = page.locator('[data-component="v2-tooltip"]')
  await expect(workspace).toContainText("Studio 1")
  await expect(page.locator("[data-home-project][title], [data-home-tree][title]")).toHaveCount(0)

  await workspace.hover()
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText(projects[0]!.worktree)
  await expect(tooltip).toHaveCSS("pointer-events", "none")
  await tree.hover()
  await expect(tooltip).toHaveText(projects[0]!.worktree)
  await page.keyboard.press("Escape")
  await expect(tooltip).toHaveCount(0)

  await workspace.click()
  const other = page.locator(`[data-home-project-id="${projects[1]!.id}"]`)
  await expect(page.locator(".workbench-home-menu [title]")).toHaveCount(0)
  await other.hover()
  await expect(tooltip).toHaveText(projects[1]!.worktree)
  await page.evaluate(() => { document.documentElement.dataset.colorScheme = "dark" })
  await captureVisual(page, info, "workspace-tooltip.png")
  await other.click()
  await expect(workspace).toContainText("Studio 2")
  await expect(tooltip).toHaveCount(0)

  await workspace.press("Tab")
  await expect(tree).toBeFocused()
  await expect(tooltip).toHaveText(projects[1]!.worktree)
  const description = await tooltip.getAttribute("id")
  expect(description).toBeTruthy()
  await expect(tree).toHaveAttribute("aria-describedby", description!)
  await page.keyboard.press("Escape")
  await expect(tooltip).toHaveCount(0)
  await expect(tree).not.toHaveAttribute("aria-describedby", description!)
})
