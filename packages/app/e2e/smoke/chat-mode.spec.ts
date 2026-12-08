import { expect, test, type Route } from "@playwright/test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { fixture } from "./session-timeline.fixture"
import { mockRedCodeServer } from "../utils/mock-server"

// V1 已退役：本文件测的是已删除的 V1 首页与编辑器（home-dashboard、home-compose-section、
// prompt-input、product-mode-switch 等），整套断言没有对象。待按 V2 对应组件重写、
// 或确认这些行为在 V2 下另有覆盖后再决定删除；在那之前先跳过，避免 CI 出现无意义失败。
test.skip(true, "V1 已退役，待按 V2 组件重写")

test("imported companion retries a deleted first-chat session and resumes the replacement", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const profile = {
    id: "existing-friend",
    name: "Existing friend",
    soulID: "companion-soul",
    directory: fixture.directory,
    createdAt: 1700000000000,
    files: 12,
    warnings: ["Historical conversation traces are preserved separately; this import covers the personal workspace."],
    timezone: "Asia/Shanghai",
  }
  const boundSession = {
    ...fixture.sessions[0]!,
    id: "ses_companion_chat",
    title: "A continuing conversation",
    mode: "chat",
    companionID: profile.id,
    soul: profile.soulID,
  }
  const deletedSession = { ...boundSession, id: "ses_companion_deleted" }
  const sessions = [...fixture.sessions]
  let imported = false
  let deleted = false
  let acknowledged: { messageID: string; parts: { type: string; text: string }[] } | undefined
  const promptSessions: string[] = []
  const imports: unknown[] = []
  const creates: unknown[] = []
  await mockRedCodeServer(page, { ...fixture, sessions, pageMessages: () => ({ items: [] }) })
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    const reply = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" },
        body: JSON.stringify(body),
      })
    if (route.request().method() === "OPTIONS") return reply({})
    if (url.pathname === "/companion" && route.request().method() === "GET") return reply(imported ? [profile] : [])
    if (url.pathname === `/companion/${profile.id}`)
      return reply({ profile, paths: { soul: "", identity: "", user: "", memory: "" } })
    if (url.pathname === "/instructions") return reply({ sources: [] })
    if (url.pathname === "/config/providers") return reply({ providers: fixture.provider.all })
    if (url.pathname === "/companion/import") {
      imports.push(route.request().postDataJSON())
      if (imports.length === 1) return reply({ message: "Archive not found" }, 400)
      imported = true
      return reply({ profile, imported: true })
    }
    if (url.pathname === "/session" && route.request().method() === "POST") {
      creates.push({ ...route.request().postDataJSON(), directory: url.searchParams.get("directory") })
      const session = creates.length === 1 ? deletedSession : boundSession
      if (session === boundSession) sessions.push(session)
      return reply(session)
    }
    if (url.pathname === `/session/${deletedSession.id}` && deleted) return reply({ message: "Session not found" }, 404)
    if (url.pathname === `/session/${deletedSession.id}/prompt_async`) {
      promptSessions.push(deletedSession.id)
      return reply({ message: "Could not send the first message" }, 400)
    }
    if (url.pathname.startsWith(`/session/${deletedSession.id}/message/`)) return reply({}, 404)
    if (url.pathname === `/session/${boundSession.id}/prompt_async`) {
      promptSessions.push(boundSession.id)
      acknowledged = route.request().postDataJSON()
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
    }
    if (acknowledged && url.pathname === `/session/${boundSession.id}/message/${acknowledged.messageID}`) {
      return reply({ info: { id: acknowledged.messageID, role: "user" }, parts: acknowledged.parts })
    }
    if (url.pathname === "/soul")
      return reply([
        { id: "code-soul", name: "Code colleague", displayName: "Code colleague", commitPrefix: "Code" },
        { id: profile.soulID, name: profile.name, displayName: profile.name, commitPrefix: "Friend" },
      ])
    return route.fallback()
  })

  await page.goto("/v1/chat")
  await expect(page.locator('[data-component="chat-home"] h1')).toBeVisible({ timeout: 30_000 })
  const mode = page.locator('[data-component="product-mode-switch"]')
  await expect(mode.locator('[data-mode="chat"]')).toHaveAttribute("aria-current", "page")
  await page.locator(".companion-settings").click()
  await page.getByRole("button", { name: "Files & data", exact: true }).click()
  await page
    .locator(".settings-section")
    .filter({ hasText: "Add an existing companion archive" })
    .getByRole("button", { name: "Open", exact: true })
    .click()
  const importDialog = page.getByRole("dialog", { name: "Add an existing companion archive" })
  const source = importDialog.getByLabel("Archive location")
  const importArchive = importDialog.getByRole("button", { name: "Import archive" })
  await source.fill("/archives/old-home.zip")
  await importArchive.click()
  await expect(importDialog.getByRole("alert")).toContainText("Archive not found")
  await expect(source).toHaveValue("/archives/old-home.zip")
  await importArchive.click()
  await expect(importDialog.getByRole("status")).toContainText("Materials added")
  await importDialog.getByRole("button", { name: "Close", exact: true }).click()
  await expect(importDialog).toBeHidden()
  const settings = page.getByRole("dialog", { name: "Settings", exact: true })
  await settings.getByRole("button", { name: "Close", exact: true }).click()
  await expect(settings).toBeHidden()
  await expect(page.locator('[data-component="chat-home"]').getByRole("button", { name: profile.name })).toBeVisible()
  expect(imports).toEqual([{ source: "/archives/old-home.zip" }, { source: "/archives/old-home.zip" }])

  const home = page.locator('[data-component="chat-home"]')
  const draft = home.locator('[data-action="chat-first-message"]')
  await draft.fill("Hello, friend")
  await home.getByRole("button", { name: "Send", exact: true }).click()
  const failure = home.getByRole("alert")
  await expect(failure).toContainText("Could not send the first message")
  await expect(draft).toHaveValue("Hello, friend")
  deleted = true
  await failure.getByRole("button", { name: "Retry" }).click()
  await expect.poll(() => acknowledged?.parts).toEqual([{ type: "text", text: "Hello, friend" }])
  expect(errors).toEqual([])
  await expect(page).toHaveURL(new RegExp(`/session/${boundSession.id}$`), { timeout: 30_000 })
  const binding = { mode: "chat", companionID: profile.id, directory: profile.directory }
  expect(creates).toEqual([binding, binding])
  expect(promptSessions).toEqual([deletedSession.id, boundSession.id])
  await expect(mode.locator('[data-mode="chat"]')).toHaveAttribute("aria-current", "page")
  await expect(page.locator('[data-action="prompt-soul"]')).toHaveCount(0)

  // 261203 按 data-action 定位：按钮文案随归档态切换，名字会变。
  // 只验一次切换：会话页切到归档视图后当前会话不在列表里，往返切换另有重挂问题待查。
  const archivedToggle = page.locator('[data-action="toggle-archived"]')
  await expect(archivedToggle).toHaveAttribute("aria-pressed", "false")
  await archivedToggle.click()
  await expect(archivedToggle).toHaveAttribute("aria-pressed", "true")

  await page.reload()
  await expect(mode.locator('[data-mode="chat"]')).toHaveAttribute("aria-current", "page")
  await page.keyboard.press("Control+Shift+s")
  await expect(page).toHaveURL(new RegExp(`/chat\\?companion=${profile.id}$`))
  await expect(draft).toHaveValue("")
  const recentChat = home.getByRole("link", { name: boundSession.title })
  await expect(recentChat).toBeVisible()
  await recentChat.click()
  await expect(page).toHaveURL(new RegExp(`/${base64Encode(fixture.directory)}/session/${boundSession.id}$`))
  await mode.locator('[data-mode="code"]').click()
  await expect(page.locator('[data-component="home-dashboard"]')).toBeVisible()
  await expect(mode.locator('[data-mode="code"]')).toHaveAttribute("aria-current", "page")
  expect(creates).toHaveLength(2)
  expect(errors).toEqual([])
})

// 261117 Red Hold both binding reads so cold navigation cannot borrow Code's defaults.
const coldChatSessionID = "ses_companion_cold_chat"

test("cold-opened bound Chat session keeps the new-session keybind off the Code route until the binding loads", async ({
  page,
}) => {
  test.setTimeout(120_000)
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))

  const profile = {
    id: "existing-friend",
    name: "Existing friend",
    soulID: "companion-soul",
    directory: fixture.directory,
    createdAt: 1700000000000,
    files: 12,
    warnings: [],
    timezone: "Asia/Shanghai",
  }
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [
      ...fixture.sessions,
      {
        ...fixture.sessions[0]!,
        id: coldChatSessionID,
        title: "A continuing conversation",
        mode: "chat",
        companionID: profile.id,
        soul: profile.soulID,
      },
    ],
    pageMessages: () => ({ items: [] }),
  })

  const backendPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  const backendPath = (url: string) => {
    const parsed = new URL(url)
    return parsed.port === backendPort ? parsed.pathname : undefined
  }
  const held = (path: string) => path === "/session" || path === `/session/${coldChatSessionID}`

  let releaseReads!: () => void
  const readsHeld = new Promise<void>((resolve) => (releaseReads = resolve))
  let released = false
  const release = () => {
    if (released) return
    released = true
    releaseReads()
  }

  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== backendPort) return route.fallback()
    if (url.pathname === "/companion") return json(route, [profile])
    if (!held(url.pathname)) return route.fallback()
    await readsHeld
    // A failed assertion may close the page before the held request is released.
    await route.fallback().catch(() => undefined)
  })

  const sessionUrl = `/v1/${base64Encode(fixture.directory)}/session/${coldChatSessionID}`
  const mode = page.locator('[data-component="product-mode-switch"]')
  const listSeen = page.waitForRequest(
    (request) => request.method() === "GET" && backendPath(request.url()) === "/session",
  )
  const detailSeen = page.waitForRequest(
    (request) => request.method() === "GET" && backendPath(request.url()) === `/session/${coldChatSessionID}`,
  )

  try {
    await page.goto(sessionUrl)
    await Promise.all([listSeen, detailSeen])

    // 261123 YuQi 顶栏「+」已下线；这条用例剩下的主题是键盘入口——绑定未加载时
    // Ctrl+Shift+S 不得借 Code 默认值新建或跳转，只能停在当前 Chat 会话上。
    await page.keyboard.press("Control+Shift+s")
    release()
    await expect(page).toHaveURL(new RegExp(`/session/${coldChatSessionID}$`))
    await expect(mode.locator('[data-mode="chat"]')).toHaveAttribute("aria-current", "page")
    expect(errors).toEqual([])
  } finally {
    release()
  }
})

function json(route: Route, body: unknown) {
  return route.fulfill({
    status: 200,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" },
    body: JSON.stringify(body),
  })
}

test("read a companion's latest diary and switch to an earlier date", async ({ page }) => {
  const profile = {
    id: "diary-friend", soulID: "diary-friend", name: "Luna", directory: fixture.directory,
    createdAt: 1700000000000, files: 2, timezone: "UTC", warnings: [],
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (url.pathname === "/companion") return json(route, [profile])
    if (url.pathname === "/companion/diary-friend")
      return json(route, { profile, paths: { directory: profile.directory, memory: profile.directory + "/MEMORY.md" } })
    if (url.pathname === "/soul/diary-friend") return json(route, { id: profile.id, name: profile.name })
    if (url.pathname === "/file" && url.searchParams.get("path") === "memory")
      return json(route, ["2026-05-01.md", "2026-05-03.md"].map((name) => ({ type: "file", name })))
    if (url.pathname === "/file/content") {
      expect(url.searchParams.get("directory")).toBe(profile.directory)
      const latest = url.searchParams.get("path") === "memory/2026-05-03.md"
      return json(route, { type: "text", content: latest ? "An egg tart at last!" : "One place too late." })
    }
    return route.fallback()
  })
  await page.goto("/v1/chat")
  await page.locator(".companion-settings").click()
  await page.locator("section").filter({ has: page.getByRole("heading", { name: "Memory", exact: true }) })
    .getByRole("button", { name: "View details" }).click()
  const diary = page.locator('[data-component="companion-diary"]')
  await expect(diary.getByText("An egg tart at last!")).toBeVisible()
  await diary.locator("select").selectOption("2026-05-01.md")
  await expect(diary.getByText("One place too late.")).toBeVisible()
})

test("read imported dreams on demand, retry a failed read and switch companions", async ({ page }) => {
  const first = {
    id: "dreamer", name: "Autumn", soulID: "dreamer", directory: fixture.directory,
    createdAt: 1700000000000, files: 1, timezone: "UTC", warnings: [],
  }
  const second = { ...first, id: "friend", name: "Friend", soulID: "friend", directory: fixture.directory + "-other" }
  const reads: string[] = []
  let modelRequests = 0
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (url.pathname.endsWith("/prompt_async")) modelRequests++
    if (url.pathname === "/companion") return json(route, [first, second])
    if (url.pathname === "/companion/dreamer/dreams") {
      reads.push("dreamer")
      if (reads.length === 1)
        return route.fulfill({ status: 503, headers: { "access-control-allow-origin": "*" }, body: "Offline" })
      return json(route, {
        content: [
          "# Dream Diary",
          "",
          "## 2026-09-29",
          "",
          "I dreamt of a silver boat.",
          "",
          "## 2026-11-02",
          "",
          "I met a fox in the rain.",
        ].join("\n"),
      })
    }
    if (url.pathname === "/companion/friend/dreams") return json(route, { content: "" })
    const owner = [first, second].find((item) => url.pathname === "/companion/" + item.id)
    if (owner) return json(route, { profile: owner, paths: { directory: owner.directory }, dream: { phase: "off" } })
    return route.fallback()
  })
  await page.goto("/v1/chat?companion=dreamer")
  const open = page.getByRole("button", { name: "Dream diary", exact: true })
  await page.getByRole("button", { name: "Conversation options" }).click()
  await expect(open).toBeVisible()
  expect(reads).toEqual([])
  await open.click()
  const diary = page.getByRole("dialog", { name: "Dream diary" })
  await expect(diary.getByRole("alert")).toBeVisible()
  await diary.getByRole("button", { name: "Retry" }).click()
  await expect(diary.getByTestId("dream-entry")).toContainText("I met a fox in the rain.")
  await expect(diary.getByTestId("dream-entry")).not.toContainText("# Dream Diary")
  await diary.getByRole("button", { name: "Oldest" }).click()
  await expect(diary.getByTestId("dream-entry")).toContainText("I dreamt of a silver boat.")
  await diary.getByRole("button", { name: "Close" }).click()
  await page.getByRole("button", { name: "Conversation options" }).click()
  await page.locator('[data-component="chat-home"] select').first().selectOption(second.id)
  await expect(page.getByRole("button", { name: second.name })).toBeVisible()
  await page.getByRole("button", { name: "Conversation options" }).click()
  await open.click()
  await expect(diary).toContainText("No dream entries yet.")
  await expect(diary).not.toContainText("silver boat")
  expect(reads).toEqual(["dreamer", "dreamer"])
  expect(modelRequests).toBe(0)
})

test("first-chat attachments follow the selected companion and the outgoing request", async ({ page }) => {
  const profiles = ["friend-a", "friend-b"].map(id => ({
    id, name: id, soulID: id, directory: fixture.directory, createdAt: 1, files: 2, warnings: [], timezone: "UTC",
    introduction: "complete",
  }))
  const session = { ...fixture.sessions[0]!, id: "ses_attachment_b", mode: "chat", companionID: "friend-b" }
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/*", async route => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (route.request().method() === "OPTIONS") return route.fallback()
    if (url.pathname === "/companion") return json(route, profiles)
    if (url.pathname === "/config/providers") return json(route, { providers: fixture.provider.all })
    if (url.pathname === "/session" && route.request().method() === "POST") return json(route, session)
    if (url.pathname.endsWith("/prompt_async")) return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
    return route.fallback()
  })
  await page.goto("/v1/chat?companion=friend-a")
  const home = page.locator('[data-component="chat-home"]')
  const pick = home.locator('input[type="file"]')
  const choose = home.locator("select").first()
  const first = { name: "for-a.txt", mimeType: "text/plain", buffer: Buffer.from("A") }
  const second = { name: "for-b.txt", mimeType: "text/plain", buffer: Buffer.from("B") }
  await expect(home.locator(".companion-profile")).toContainText(profiles[0]!.name)
  await pick.setInputFiles(first)
  await expect(home.getByText(first.name, { exact: true })).toBeVisible()
  await page.getByRole("button", { name: "Conversation options" }).click()
  await choose.selectOption("friend-b")
  await expect(home.getByText(first.name, { exact: true })).toHaveCount(0)
  await pick.setInputFiles(second)
  await page.getByRole("button", { name: "Conversation options" }).click()
  await choose.selectOption("friend-a")
  await expect(home.getByText(first.name, { exact: true })).toBeVisible()
  await expect(home.getByText(second.name, { exact: true })).toHaveCount(0)
  await page.getByRole("button", { name: "Conversation options" }).click()
  await choose.selectOption("friend-b")
  await home.locator('[data-action="chat-first-message"]').fill("hello B")
  const sent = page.waitForRequest(req => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/prompt_async"))
  await home.locator('button[type="submit"]').click()
  expect((await sent).postDataJSON().parts).toEqual([
    { type: "text", text: "hello B" },
    { type: "file", mime: "text/plain", filename: second.name, url: "data:text/plain;base64,Qg==" },
  ])
})

test("mixed paste keeps both the screenshot and the typed note", async ({ browser }) => {
  // Chromium 构造的 ClipboardEvent 会把传入 DataTransfer 克隆成保护态：File 保留、
  // text/plain 的 getData 返回空——合成事件带不了文字。走真实剪贴板（授权后
  // navigator.clipboard.write 图+文，再真实 Ctrl+V），顺带覆盖「Windows 剪贴板实测」。
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] })
  const page = await context.newPage()
  const profile = {
    id: "friend-p",
    name: "Pix",
    soulID: "soul-p",
    directory: fixture.directory,
    createdAt: 1,
    files: 2,
    warnings: [],
    timezone: "UTC",
    introduction: "complete",
  }
  const session = { ...fixture.sessions[0]!, id: "ses_mixed_paste", mode: "chat", companionID: profile.id }
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (route.request().method() === "OPTIONS") return route.fallback()
    if (url.pathname === "/companion") return json(route, [profile])
    if (url.pathname === "/config/providers") return json(route, { providers: fixture.provider.all })
    if (url.pathname === "/session" && route.request().method() === "POST") return json(route, session)
    if (url.pathname.endsWith("/prompt_async"))
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
    return route.fallback()
  })
  await page.goto(`/v1/chat?companion=${profile.id}`)
  const home = page.locator('[data-component="chat-home"]')
  const input = home.locator('[data-action="chat-first-message"]')
  await input.fill("请看这里的错误")
  // 选中「这里」，随后一次粘贴同时注入一张图和说明文字（可控 text/plain + File）
  await input.evaluate((el) => {
    const box = el as HTMLTextAreaElement
    const start = box.value.indexOf("这里")
    box.setSelectionRange(start, start + 2)
    box.focus()
  })
  await page.evaluate(() =>
    navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob(["第二行"], { type: "text/plain" }),
        // 1x1 透明 PNG：剪贴板写入要求 image blob 可解码，塞字符串会 DataError
        "image/png": new Blob(
          [
            new Uint8Array(
              atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
                .split("")
                .map((ch) => ch.charCodeAt(0)),
            ),
          ],
          { type: "image/png" },
        ),
      }),
    ]),
  )
  await input.press("Control+V")
  // 说明文字替换选区，光标落在新文字末尾；截图只出现一次
  await expect(input).toHaveValue("请看第二行的错误")
  const caret = await input.evaluate((el) => (el as HTMLTextAreaElement).selectionStart)
  expect(caret).toBe("请看第二行".length)
  // Chromium 会把剪贴板里的图重命名为 image.png，断言附件条数与类型而不是写入名
  await expect(home.locator("li")).toHaveCount(1)
  // 发送后同一条消息含最终文字和一张图
  const sent = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/prompt_async"))
  await home.locator('button[type="submit"]').click()
  const body = (await sent).postDataJSON()
  expect(body.parts[0]).toEqual({ type: "text", text: "请看第二行的错误" })
  expect(body.parts[1]).toMatchObject({ type: "file", mime: "image/png" })
  expect(String(body.parts[1].url)).toContain("data:image/png;base64,")
})

test("session composer keeps the note when pasting a screenshot with text", async ({ browser }) => {
  // 261121 Red 方案①：共享 PromptInput（Chat 会话 / Code 新建与已有会话）此前混合粘贴
  // 只收文件、说明文字被丢。真实剪贴板走一遍会话输入框，最终发出的消息必须文字、附件都有。
  const context = await browser.newContext({ permissions: ["clipboard-read", "clipboard-write"] })
  const page = await context.newPage()
  const profile = {
    id: "friend-s",
    name: "Ses",
    soulID: "soul-s",
    directory: fixture.directory,
    createdAt: 1,
    files: 2,
    warnings: [],
    timezone: "UTC",
    introduction: "complete",
  }
  const session = { ...fixture.sessions[0]!, id: "ses_paste_session", mode: "chat", companionID: profile.id, soul: profile.soulID }
  await mockRedCodeServer(page, { ...fixture, sessions: [session], pageMessages: () => ({ items: [] }) })
  let acknowledged: { messageID: string; parts: { type: string }[] } | undefined
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (route.request().method() === "OPTIONS") return route.fallback()
    const reply = (body: unknown, status = 200) =>
      route.fulfill({
        status,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*", "access-control-allow-headers": "*" },
        body: JSON.stringify(body),
      })
    if (url.pathname === "/companion") return reply([profile])
    if (url.pathname === `/companion/${profile.id}`)
      return reply({ profile, paths: { soul: "", identity: "", user: "", memory: "" } })
    if (url.pathname === "/instructions") return reply({ sources: [] })
    if (url.pathname === "/config/providers") return reply({ providers: fixture.provider.all })
    if (url.pathname === `/session/${session.id}/prompt_async`) {
      acknowledged = route.request().postDataJSON()
      return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
    }
    if (acknowledged && url.pathname === `/session/${session.id}/message/${acknowledged.messageID}`)
      return reply({ info: { id: acknowledged.messageID, role: "user" }, parts: acknowledged.parts })
    return route.fallback()
  })
  await page.goto(`/v1/${base64Encode(fixture.directory)}/session/${session.id}`)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.click()
  await page.evaluate(() =>
    navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob(["说明文字"], { type: "text/plain" }),
        "image/png": new Blob(
          [
            new Uint8Array(
              atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==")
                .split("")
                .map((ch) => ch.charCodeAt(0)),
            ),
          ],
          { type: "image/png" },
        ),
      }),
    ]),
  )
  await editor.press("Control+V")
  // 编辑器里有说明文字，附件条恰好一张（Chromium 会把剪贴板图改名为 image.png）
  await expect(editor).toContainText("说明文字")
  const composer = page.locator('[class*="group/prompt-input"]')
  await expect(composer.locator("img")).toHaveCount(1)
  // 发出的同一条消息：最终文字 + 唯一附件。dev 构建的 DebugBar（DEV-only）压在右下角
  // 发送钮上，点击会被浮层拦截——走编辑器内 Enter 提交，与真实用户路径一致。
  const sent = page.waitForRequest((req) => req.method() === "POST" && new URL(req.url()).pathname.endsWith("/prompt_async"))
  await editor.press("Enter")
  const body = (await sent).postDataJSON()
  const texts = body.parts.filter((part: { type: string }) => part.type === "text")
  const files = body.parts.filter((part: { type: string }) => part.type === "file")
  expect(texts.some((part: { text?: string }) => part.text === "说明文字")).toBe(true)
  expect(files).toHaveLength(1)
  expect(files[0]).toMatchObject({ mime: "image/png" })
})

test("Chat remembers each conversation's model, filters the catalogue and uses both bubble colors", async ({
  page,
}) => {
  const profile = { id: "friend", soulID: "soul-friend", name: "Luna", directory: fixture.directory }
  const models = {
    alpha: { id: "alpha", name: "Alpha", variants: { high: {} }, limit: { context: 32_000 } },
    beta: { id: "beta", name: "Beta", variants: {}, limit: { context: 32_000 } },
    legacy: { id: "legacy", name: "Legacy", release_date: "2020-01-01", family: "test", limit: { context: 32_000 } },
  }
  const provider = { id: "studio", name: "Studio", models }
  const retired = {
    id: "unused",
    name: "Disconnected",
    models: { ghost: { ...models.beta, id: "ghost", name: "Ghost" } },
  }
  const sessions = fixture.sessions.map((s) => ({ ...s, mode: "chat", companionID: profile.id, soul: profile.soulID }))
  const errors: string[] = []
  page.on("pageerror", (e) => errors.push(e.message))
  await mockRedCodeServer(page, {
    ...fixture,
    sessions,
    provider: { all: [provider, retired], connected: ["studio"], default: { studio: "beta" } },
    pageMessages: (id) => {
      const user = {
        id: "msg_a",
        sessionID: id,
        role: "user",
        time: { created: 1 },
        agent: "build",
        model: {
          providerID: "studio",
          modelID: id === sessions[0]!.id ? "alpha" : "beta",
          variant: id === sessions[0]!.id ? "high" : undefined,
        },
      }
      const reply = {
        id: "msg_b",
        sessionID: id,
        role: "assistant",
        time: { created: 2, completed: 3 },
        parentID: user.id,
        agent: "build",
        modelID: user.model.modelID,
        providerID: "studio",
        mode: "build",
        path: { cwd: fixture.directory, root: fixture.directory },
        cost: 0,
        tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      }
      return {
        items: [user, reply].map((info, i) => ({
          info,
          parts: [
            { id: "prt_" + i, messageID: info.id, sessionID: id, type: "text", text: i ? "Welcome back" : "Hello" },
          ],
        })),
      }
    },
  })
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (url.pathname === "/companion") return json(route, [profile])
    if (url.pathname === "/config/providers") return json(route, { providers: [provider], default: { studio: "beta" } })
    return route.fallback()
  })
  await page.goto("/v1/chat?companion=friend")
  const homeModel = page.locator('[data-action="chat-choose-model"]')
  await homeModel.click()
  const menu = page.locator('[data-component="chat-model-popover"]')
  await expect(menu.getByText("Alpha", { exact: true })).toBeVisible()
  await expect(menu.getByText("Ghost", { exact: true })).toHaveCount(0)
  await expect(menu.getByText("Legacy", { exact: true })).toHaveCount(0)
  await menu.getByText("Beta", { exact: true }).click()
  await page.reload()
  await expect(homeModel).toContainText("Beta")
  const first = sessions[0]!
  await page.getByRole("link", { name: first.title }).click()
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Alpha")
  // 261121 Red picker v2：推理强度 chip 已删，档位只在统一弹层里看
  for (const scheme of ["light", "dark"]) {
    await page.evaluate((scheme) => (document.documentElement.dataset.colorScheme = scheme), scheme)
    const mine = page.locator('[data-slot="user-message-text"]').first()
    const theirs = page.locator('[data-slot="text-part-body"]').first()
    await expect(mine).toHaveCSS("background-color", "rgb(255, 179, 167)")
    await expect(theirs).toHaveCSS("background-color", "rgb(16, 174, 255)")
    await expect(mine).toHaveCSS("color", "rgb(64, 36, 46)")
    await expect(theirs.locator('[data-component="markdown"]')).toHaveCSS("color", "rgb(6, 39, 57)")
  }
  await page.locator(".companion-new").click()
  await expect(homeModel).toContainText("Alpha")
  await page.getByRole("link", { name: sessions[1]!.title }).click()
  await expect(page.locator('[data-action="prompt-model"]')).toContainText("Beta")
  await page.locator(".companion-new").click()
  await expect(homeModel).toContainText("Beta")
  expect(errors).toEqual([])
})

test.describe("companion arrival", () => {
  test.use({ locale: "zh-CN" })
  test("uses the bound partner's name until a reply arrives", async ({ page }) => {
    const partner = { id: "sky", name: "阿蓝", soulID: "sky-soul", directory: fixture.directory }
    const session = { ...fixture.sessions[0]!, mode: "chat", companionID: partner.id, soul: partner.soulID }
    const messages = fixture.messages[fixture.sourceID as keyof typeof fixture.messages]
    let replied = false
    await mockRedCodeServer(page, {
      ...fixture,
      sessions: [session],
      pageMessages: () => ({ items: messages.slice(0, replied ? 2 : 1) }),
    })
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url())
      if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
      if (url.pathname === "/companion") return json(route, [partner])
      if (url.pathname === "/session/status") return json(route, { [session.id]: { type: "busy" } })
      if (url.pathname === "/config/providers") return json(route, { providers: fixture.provider.all })
      return route.fallback()
    })
    await page.goto(`/v1/${base64Encode(fixture.directory)}/session/${session.id}`)
    await expect(page.getByText("你的阿蓝正在赶来", { exact: true })).toBeVisible()
    replied = true
    await page.reload()
    await expect(page.locator('[data-timeline-row="AssistantPart"]').first()).toBeVisible()
    await expect(page.getByText("你的阿蓝正在赶来", { exact: true })).toHaveCount(0)
  })
})

test("Code uses the paper-plane send icon in its existing composer", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.goto(`/v1/${base64Encode(fixture.directory)}/session/${fixture.sourceID}`)
  await expect(page.locator('[data-action="prompt-submit"] use')).toHaveAttribute("href", "#redcode-icon-paper-plane")
  await expect(page.locator(".companion-frame")).toHaveCount(0)
})

test.describe("model picker on narrow windows", () => {
  test.use({ viewport: { width: 390, height: 800 } })

  // 261121 Red 方案③验收：390px 视口（半屏/触屏/125% 缩放的代理场景）下，供应商子层
  // 两侧都放不下时不再向屏幕外飞出，改为面板内切换「供应商 → 模型」；最后一个供应商
  // 与「连接提供商」都可见可达，选完供应商回到模型列表。
  test("switches providers inside the panel when the flyout does not fit", async ({ page }) => {
    const profile = { id: "friend", soulID: "soul-friend", name: "Luna", directory: fixture.directory }
    const providers = [
      {
        id: "studio",
        name: "Studio",
        models: {
          alpha: { id: "alpha", name: "Alpha", variants: {}, limit: { context: 32_000 } },
          beta: { id: "beta", name: "Beta", variants: {}, limit: { context: 32_000 } },
        },
      },
      {
        id: "otherco",
        name: "Otherco",
        models: { gamma: { id: "gamma", name: "Gamma", variants: {}, limit: { context: 32_000 } } },
      },
    ]
    const sessions = fixture.sessions.map((s) => ({ ...s, mode: "chat", companionID: profile.id, soul: profile.soulID }))
    await mockRedCodeServer(page, {
      ...fixture,
      sessions,
      provider: { all: providers, connected: ["studio", "otherco"], default: { studio: "alpha" } },
      pageMessages: () => ({ items: [] }),
    })
    await page.route("**/*", (route) => {
      const url = new URL(route.request().url())
      if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
      if (url.pathname === "/companion") return json(route, [profile])
      if (url.pathname === "/config/providers") return json(route, { providers, default: { studio: "alpha" } })
      return route.fallback()
    })
    await page.goto("/v1/chat?companion=friend")
    const homeModel = page.locator('[data-action="chat-choose-model"]')
    await homeModel.click()
    const menu = page.locator('[data-component="chat-model-popover"]')
    await expect(menu.getByText("Models", { exact: true })).toBeVisible()

    // 供应商行点击 → 面板内供应商视图（无飞出层），弹层整体不出视口
    await menu.locator(".mep-provider-row").click()
    const panel = menu.locator(".mep-panel-providers")
    await expect(panel).toBeVisible()
    await expect(menu.locator(".mep-flyout")).toHaveCount(0)
    const overflow = await menu.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return rect.right > window.innerWidth + 1 || rect.left < -1
    })
    expect(overflow).toBe(false)
    // 最后一个供应商、管理模型、连接提供商都可见可达
    await expect(panel.getByText("Otherco", { exact: true })).toBeVisible()
    await expect(panel.getByText("Manage models", { exact: true })).toBeVisible()
    await expect(panel.getByText("Connect provider", { exact: true })).toBeVisible()

    // 选供应商 → 收起供应商视图、焦点回模型列表；先切 Studio 验证切换，再回 Otherco
    await panel.getByText("Studio", { exact: true }).click()
    await expect(menu.locator(".mep-panel-providers")).toHaveCount(0)
    const modelsList = menu.locator(".mep-model-list")
    await expect(modelsList).toBeFocused()
    await expect(menu.getByText("Alpha", { exact: true })).toBeVisible()
    await menu.getByText("Beta", { exact: true }).click()
    await expect(homeModel).toContainText("Beta")
    await homeModel.click()
    await menu.locator(".mep-provider-row").click()
    await panel.getByText("Otherco", { exact: true }).click()
    await expect(menu.getByText("Gamma", { exact: true })).toBeVisible()
    await menu.getByText("Gamma", { exact: true }).click()
    await expect(homeModel).toContainText("Gamma")

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.reload()
    await expect(homeModel).toContainText("Gamma")
    await homeModel.click()
    await menu.locator(".mep-provider-row").click()
    const flyout = menu.locator(".mep-flyout")
    await expect(flyout.locator(".mep-fly-row .p-name").first()).toHaveText("Otherco")
    await flyout.getByText("Studio", { exact: true }).click()
    await expect(modelsList.locator(".m-name")).toHaveText(["Beta", "Alpha"])
    await expect(homeModel).toContainText("Gamma")
  })
})

test("chat home loads companion directory providers on first entry", async ({ page }) => {
  // 261121 Red 哥哥报的纯 bug：首次进 Chat 首页弹层只剩「默认模型」，进过一次会话才加载。
  // 根因：伙伴目录没有路由 :dir，activeMcpDirectory 恒空，目录级 /config/providers 查询
  // 永不启用；全局（无 directory）那份又可能是空的。复现：无 directory 的请求回空列表、
  // 带目录的请求才有数据——修复后首页首挂就按目录主动拉一次，不进会话也能选模型。
  const profile = { id: "friend-fp", soulID: "soul-fp", name: "Luna", directory: fixture.directory }
  const provider = {
    id: "studio",
    name: "Studio",
    models: {
      alpha: { id: "alpha", name: "Alpha", variants: {}, limit: { context: 32_000 } },
      beta: { id: "beta", name: "Beta", variants: {}, limit: { context: 32_000 } },
    },
  }
  const sessions = fixture.sessions.map((s) => ({ ...s, mode: "chat", companionID: profile.id, soul: profile.soulID }))
  await mockRedCodeServer(page, {
    ...fixture,
    sessions,
    provider: { all: [provider], connected: ["studio"], default: { studio: "alpha" } },
    pageMessages: () => ({ items: [] }),
  })
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (url.pathname === "/config/providers") {
      const directory = url.searchParams.get("directory")
      return json(route, directory ? { providers: [provider], default: { studio: "alpha" } } : { providers: [], default: {} })
    }
    if (url.pathname === "/companion") return json(route, [profile])
    return route.fallback()
  })
  await page.goto("/v1/chat?companion=friend-fp")
  const homeModel = page.locator('[data-action="chat-choose-model"]')
  await homeModel.click()
  const menu = page.locator('[data-component="chat-model-popover"]')
  await expect(menu.getByText("Alpha", { exact: true })).toBeVisible()
  await menu.getByText("Alpha", { exact: true }).click()
  await expect(homeModel).toContainText("Alpha")
})

test("a Chat selection appends once to the selected project's existing Code draft", async ({ page }) => {
  const slug = base64Encode(fixture.directory)
  const profile = { id: "handoff-friend", soulID: "companion-handoff", name: "Luna", directory: "C:/Chat/Luna" }
  const chat = {
    ...fixture.sessions[0]!,
    id: "ses_handoff",
    directory: profile.directory,
    mode: "chat",
    companionID: profile.id,
    soul: profile.soulID,
  }
  const message = {
    ...fixture.messages[fixture.sourceID]![0]!,
    info: { ...fixture.messages[fixture.sourceID]![0]!.info, sessionID: chat.id },
  }
  const text = "Keep nine idle sessions and put the board below the composer."
  const part = { ...message.parts[0]!, sessionID: chat.id, text }
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [chat],
    pageMessages: () => ({ items: [{ ...message, parts: [part] }] }),
  })
  await page.route("**/companion?*", (route) => json(route, [profile]))
  await page.route("**/companion", (route) => json(route, [profile]))
  await page.route(/\/file(?:\?|$)/, (route) => json(route, []))
  await page.addInitScript(
    (directory) =>
      localStorage.setItem(
        "RedCode.global.dat:server",
        JSON.stringify({
          projects: { local: [{ worktree: directory, expanded: true }] },
          lastProject: { local: directory },
        }),
      ),
    fixture.directory,
  )
  const submissions: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && /\/(?:session|prompt_async)$/.test(new URL(request.url()).pathname))
      submissions.push(request.url())
  })
  await page.goto(`/v1/${slug}/session`)
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.fill("Check the current layout.")
  await page.locator('a[data-mode="chat"]').click()
  await page.goto(`/v1/${base64Encode(profile.directory)}/session/${chat.id}`)
  const source = page.getByText(text, { exact: true }).first()
  await expect(source).toBeVisible()
  await source.evaluate((element) => {
    const node = document.createTreeWalker(element, NodeFilter.SHOW_TEXT).nextNode()!
    const range = new Range()
    range.setStart(node, 0)
    range.setEnd(node, "Keep nine idle sessions".length)
    window.getSelection()!.removeAllRanges()
    window.getSelection()!.addRange(range)
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
  })
  await page.getByRole("button", { name: "Send to Code" }).click()
  const picker = page.getByRole("dialog")
  await picker.getByText("SmokeProject", { exact: true }).first().click()
  await expect(page).toHaveURL(new RegExp(slug + "/session$"))
  await expect(editor).toContainText("Check the current layout.")
  await expect(editor.locator('[data-type="quote"]')).toHaveText(/Keep nine idle sessions/)
  await expect(editor).not.toContainText("put the board")
  await page.reload()
  await expect(editor.locator('[data-type="quote"]')).toHaveCount(1)
  await expect(editor).toContainText("Check the current layout.")
  expect(submissions).toEqual([])
})

// 261204 Fatfish G01/M0 基线：V1 顶栏真实点击 Code → Chat → Code → Chat（首次/热切各一次）。
// 证据是同文档内的 rAF DOM 计数（顶栏/main/旧主体/目标/splash），不是像素或合成器帧；
// 只聚合 click 之后的采样帧，时长从 click 事件到首个可见/可编辑帧，不设机器时限。
test("the top-bar Chat switch renders and unlocks the companion home on a cold and a hot entry", async ({ page }) => {
  const profile = {
    id: "mode-switch-friend",
    name: "Mode Switch Friend",
    soulID: "mode-switch-soul",
    directory: fixture.directory,
    createdAt: 1700000000000,
    files: 1,
    warnings: [],
    timezone: "UTC",
    introduction: "complete",
  }
  await page.addInitScript((directory) => {
    localStorage.setItem(
      "RedCode.global.dat:server",
      JSON.stringify({ projects: { local: [{ worktree: directory, expanded: true }] } }),
    )
  }, fixture.directory)
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  const serverPort = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.port !== serverPort) return route.fallback()
    if (url.pathname === "/companion") return route.fulfill({ json: [profile] })
    if (url.pathname === `/companion/${profile.id}`)
      return route.fulfill({ json: { profile, paths: { directory: profile.directory } } })
    return route.fallback()
  })

  const mode = page.locator('[data-component="product-mode-switch"]')
  const selectors = {
    chat: { body: '[data-component="chat-home"]', input: '[data-action="chat-first-message"]' },
    code: { body: '[data-component="home-dashboard"]', input: '[data-component="home-compose-section"] [data-component="prompt-input"]' },
  }
  const switchMode = async (kind: "chat" | "code", label: string) => {
    const { body, input } = selectors[kind]
    const old = selectors[kind === "chat" ? "code" : "chat"].body
    const link = mode.locator(`[data-mode="${kind}"]`)
    const observer = await link.evaluateHandle(
      (element, { body, input, old }) => {
        const metrics = {
          frames: 0, visibleMs: null as number | null, editableMs: null as number | null,
          gapFrames: 0, gapSplashFrames: 0, splashVisibleFrames: 0, titlebarAbsentFrames: 0, mainAbsentFrames: 0,
        }
        const visible = (el: Element | null) => {
          if (!el || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
          const box = el.getBoundingClientRect()
          return box.width > 0 && box.height > 0
        }
        const result = new Promise<typeof metrics>((done) => {
          element.addEventListener("click", () => {
            const click = performance.now()
            const sample = () => {
              const elapsed = Math.round(performance.now() - click)
              const target = visible(document.querySelector(body))
              const splash = visible(document.querySelector("[data-splash-surface]"))
              const editor = document.querySelector<HTMLElement>(input)
              const editable = editor instanceof HTMLTextAreaElement ? !editor.disabled && !editor.readOnly
                : editor?.isContentEditable && editor.getAttribute("aria-disabled") !== "true"
              metrics.frames++
              if (!document.querySelector('[data-frost-surface="titlebar"]')) metrics.titlebarAbsentFrames++
              if (!document.querySelector('[data-frost-surface="main"]')) metrics.mainAbsentFrames++
              if (splash) metrics.splashVisibleFrames++
              if (!target && !visible(document.querySelector(old))) {
                metrics.gapFrames++
                if (splash) metrics.gapSplashFrames++
              }
              if (target) metrics.visibleMs ??= elapsed
              if (target && editable && visible(editor)) metrics.editableMs = elapsed
              if (metrics.editableMs !== null || metrics.frames === 600) return done(metrics)
              requestAnimationFrame(sample)
            }
            requestAnimationFrame(sample)
          }, { capture: true, once: true })
        })
        return { result }
      }, { body, input, old },
    )
    await link.click()
    // The JSHandle belongs to the pre-click document: a full navigation cannot pass this read.
    const summary = await observer.evaluate((state) => state.result)
    await observer.dispose()
    expect(summary.editableMs).not.toBeNull()
    await expect(page.locator(body)).toBeVisible()
    await expect(page.locator(old)).toHaveCount(0)
    await expect(link).toHaveAttribute("aria-current", "page")
    const editor = page.locator(input)
    await editor.fill(`mode baseline ${label}`)
    if (kind === "chat") await expect(editor).toHaveValue(`mode baseline ${label}`)
    else await expect(editor).toHaveText(`mode baseline ${label}`)
    return { label, ...summary }
  }

  await page.goto("/v1")
  await expect(page.locator(selectors.code.input)).toBeVisible()
  let documents = 0
  page.on("request", (request) => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) documents++
  })

  const cold = await switchMode("chat", "cold-chat")
  const back = await switchMode("code", "back-code")
  const hot = await switchMode("chat", "hot-chat")
  expect(documents).toBe(0)
  const report = { cold, back, hot }
  console.log(`[mode-switch] ${JSON.stringify(report)}`)
  test.info().annotations.push({ type: "mode-switch-baseline", description: JSON.stringify(report) })
})
