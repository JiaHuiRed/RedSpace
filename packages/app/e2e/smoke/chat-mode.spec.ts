import { expect, test, type Page, type Route } from "@playwright/test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { fixture } from "./session-timeline.fixture"
import { mockRedCodeServer } from "../utils/mock-server"

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

const friend = { id: "friend-a", name: "Maple", soulID: "soul-a", directory: fixture.directory }
const other = { id: "friend-b", name: "Luna", soulID: "soul-b", directory: "C:/Chat/Luna" }

function chatSession(profile: typeof friend, id: string) {
  return {
    ...fixture.sessions[0]!,
    id,
    title: `Conversation with ${profile.name}`,
    mode: "chat",
    companionID: profile.id,
    directory: profile.directory,
    soul: profile.soulID,
  }
}

async function chatServer(page: Page, profiles: (typeof friend)[], sessions: ReturnType<typeof chatSession>[]) {
  await mockRedCodeServer(page, { ...fixture, sessions, pageMessages: () => ({ items: [] }) })
  await page.route(api("/companion"), (route) => route.fulfill({ json: profiles }))
  await page.route(api("/experimental/session"), (route) => {
    const owner = new URL(route.request().url()).searchParams.get("companionID")
    return route.fulfill({ json: sessions.filter((row) => row.companionID === owner) })
  })
}

// A 204 is not proof of delivery. V2 checks the stable message and part IDs before leaving /new.
async function acceptPrompt(page: Page, session: ReturnType<typeof chatSession>) {
  const prompts: { messageID: string; parts: { id: string; type: string; text?: string; url?: string }[] }[] = []
  await page.route(api(`/session/${session.id}/prompt_async`), (route) => {
    prompts.push(route.request().postDataJSON())
    return route.fulfill({ status: 204 })
  })
  const base = `/session/${session.id}/message/`
  await page.route(
    (url) => url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname.startsWith(base),
    (route) => {
      const messageID = new URL(route.request().url()).pathname.slice(base.length)
      const prompt = prompts.find((entry) => entry.messageID === messageID)
      if (!prompt) return route.fulfill({ status: 404, json: {} })
      return route.fulfill({
        json: {
          info: { id: messageID, sessionID: session.id, role: "user" },
          parts: prompt.parts.map((part) => ({ ...part, sessionID: session.id, messageID })),
        },
      })
    },
  )
  return prompts
}

test("existing companion retries a deleted first-chat session and resumes the replacement", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const replacement = chatSession(friend, "ses_companion_chat")
  const deleted = chatSession(friend, "ses_companion_deleted")
  const sessions: ReturnType<typeof chatSession>[] = []
  await chatServer(page, [friend], sessions)
  const prompts = await acceptPrompt(page, replacement)
  const creates: unknown[] = []
  const events: string[] = []
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const request = route.request()
    creates.push({ ...request.postDataJSON(), directory: new URL(request.url()).searchParams.get("directory") })
    const session = creates.length === 1 ? deleted : replacement
    events.push(`create:${session.id}`)
    if (session === replacement) sessions.push(session)
    return route.fulfill({ json: session })
  })
  await page.route(api(`/session/${deleted.id}/prompt_async`), (route) => {
    events.push("rejected")
    return route.fulfill({ status: 400, json: { message: "Could not send the first message" } })
  })
  await page.route(api(`/session/${deleted.id}`), (route) => {
    events.push("missing")
    return route.fulfill({ status: 404, json: { message: "Session not found" } })
  })
  await page.route(`**/session/${deleted.id}/message/**`, (route) => route.fulfill({ status: 404, json: {} }))

  await page.goto(`/v2.html#chat/${friend.id}`)
  await page.locator('[data-action="new-session"]').click()
  const draft = page.locator('textarea[data-slot="draft"]')
  const send = page.locator('[data-action="send-message"]')
  await draft.fill("Hello, friend")
  await send.click()
  await expect(page.locator('[data-slot="send-error"]')).toContainText("Could not send the first message")
  await expect(draft).toHaveValue("Hello, friend")
  await expect(page).toHaveURL(new RegExp(`#chat/${friend.id}/new$`))
  expect(events).toEqual([`create:${deleted.id}`, "rejected"])
  await send.click()
  await expect(page).toHaveURL(new RegExp(`#chat/${friend.id}/${replacement.id}$`))
  expect(events).toEqual([`create:${deleted.id}`, "rejected", "missing", `create:${replacement.id}`])
  const binding = { mode: "chat", companionID: friend.id, directory: friend.directory }
  expect(creates).toEqual([binding, binding])
  expect(prompts).toHaveLength(1)
  expect(prompts[0]?.parts).toEqual([expect.objectContaining({ type: "text", text: "Hello, friend" })])
  const reader = page.locator('main [data-component="session-reader"]:not([data-draft])')
  await expect(reader).toBeVisible()
  await expect(reader.locator('[data-action="choose-soul"]')).toHaveCount(0)
  // V2 has no Chat archive toggle. Reload the live session and re-enter it through its companion's recents.
  await page.reload()
  await expect(page.locator('nav [data-mode="chat"]')).toHaveAttribute("aria-current", "page")
  const back = page.locator("nav.gui-v2-crumbs").getByRole("link", { name: friend.name, exact: true })
  await back.click()
  await page.locator('[data-action="new-session"]').click()
  await expect(draft).toHaveValue("")
  await back.click()
  const recent = page.locator(`[data-session-id="${replacement.id}"] a`)
  await expect(recent).toContainText(replacement.title)
  await recent.click()
  await expect(page).toHaveURL(new RegExp(`#chat/${friend.id}/${replacement.id}$`))
  await page.locator('nav [data-mode="code"]').click()
  await expect(page.locator('[data-component="workbench-home"]')).toBeVisible()
  expect(creates).toHaveLength(2)
  expect(errors).toEqual([])
})

test("keyboard New on the rail never borrows Code while a cold Chat owner is loading", async ({ page }) => {
  const chat = chatSession(other, "ses_companion_cold_rail")
  await chatServer(page, [friend, other], [chat])
  const creates: string[] = []
  const codeRoutes: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && api("/session")(new URL(request.url()))) creates.push(request.url())
  })
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame() && frame.url().includes("#code")) codeRoutes.push(frame.url())
  })

  // Until the companion list resolves the hash alone cannot supply a draft directory.
  let release!: () => void
  const held = new Promise<void>((resolve) => (release = resolve))
  await page.route(api("/companion"), async (route) => {
    await held
    await route.fallback()
  })
  const reading = page.waitForRequest((request) => api("/companion")(new URL(request.url())))
  const start = page.locator('[data-action="rail-new"]')
  const current = new RegExp(`#chat/${other.id}/${chat.id}$`)
  try {
    await page.goto(`/v2.html#chat/${other.id}/${chat.id}`)
    await reading
    await start.press("Enter")
    await expect(page.locator('[data-action="toggle-sidebar"]')).toHaveAttribute("aria-expanded", "true")
    await expect(
      page.locator("#gui-v2-rail-details").getByRole("heading", { name: "Where would you like to start?" }),
    ).toBeVisible()
    await expect(page).toHaveURL(current)
    await expect(page.locator("main textarea")).toHaveCount(0)
  } finally {
    release()
  }

  await expect(page.locator('main [data-component="session-reader"]:not([data-draft])')).toBeVisible()
  await expect(page).toHaveURL(current)
  await expect(page.locator(`[data-rail-owner="${other.id}"]`)).toHaveAttribute("href", `#chat/${other.id}/new`)
  await start.press("Enter")
  await expect(page).toHaveURL(new RegExp(`#chat/${other.id}/new$`))
  await expect(page.locator('main [data-draft] textarea[data-slot="draft"]')).toBeEditable()
  await expect(page.locator('nav [data-mode="chat"]')).toHaveAttribute("aria-current", "page")
  expect(codeRoutes).toEqual([])
  expect(creates).toEqual([])
})

// 261117 Red Hold both binding reads so cold navigation cannot borrow Code's defaults.
const coldChatSessionID = "ses_companion_cold_chat"

test("cold-opened bound Chat session keeps the new-session keybind off the Code route until the binding loads", async ({
  page,
}) => {
  test.skip(true, "V2 新建会话走工作区按钮，workspace-shortcuts 没有 Ctrl+Shift+S 新建快捷键。")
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
  test.skip(true, "V2 没有按日期浏览 memory/*.md 的伙伴记忆面板，梦境日记使用另一份数据。")
  const profile = {
    id: "diary-friend",
    soulID: "diary-friend",
    name: "Luna",
    directory: fixture.directory,
    createdAt: 1700000000000,
    files: 2,
    timezone: "UTC",
    warnings: [],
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
      return json(
        route,
        ["2026-05-01.md", "2026-05-03.md"].map((name) => ({ type: "file", name })),
      )
    if (url.pathname === "/file/content") {
      expect(url.searchParams.get("directory")).toBe(profile.directory)
      const latest = url.searchParams.get("path") === "memory/2026-05-03.md"
      return json(route, { type: "text", content: latest ? "An egg tart at last!" : "One place too late." })
    }
    return route.fallback()
  })
  await page.goto("/v1/chat")
  await page.locator(".companion-settings").click()
  await page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Memory", exact: true }) })
    .getByRole("button", { name: "View details" })
    .click()
  const diary = page.locator('[data-component="companion-diary"]')
  await expect(diary.getByText("An egg tart at last!")).toBeVisible()
  await diary.locator("select").selectOption("2026-05-01.md")
  await expect(diary.getByText("One place too late.")).toBeVisible()
})

test("read imported dreams on demand, retry a failed read and switch companions", async ({ page }) => {
  const first = chatSession(friend, "ses_dreamer")
  const second = chatSession(other, "ses_other")
  const reads: string[] = []
  const submissions: string[] = []
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/prompt_async")) submissions.push(request.url())
  })
  await chatServer(page, [friend, other], [first, second])
  for (const profile of [friend, other]) {
    await page.route(api(`/companion/${profile.id}`), (route) =>
      route.fulfill({ json: { profile, paths: { directory: profile.directory }, dream: { phase: "off" } } }),
    )
    await page.route(api(`/companion/${profile.id}/dreams`), (route) => {
      reads.push(profile.id)
      if (reads.length === 1) return route.fulfill({ status: 503, body: "Offline" })
      const content =
        profile === friend
          ? "# Dream Diary\n\n## 2026-09-29\n\nI dreamt of a silver boat.\n\n## 2026-11-02\n\nI met a fox in the rain."
          : ""
      return route.fulfill({ json: { content } })
    })
  }

  await page.goto(`/v2.html#chat/${friend.id}/${first.id}`)
  const tools = page.locator('[data-action="chat-companion-tools"]')
  const open = page.locator('[data-action="dream-diary-open"]')
  await tools.click()
  await expect(open).toBeVisible()
  expect(reads).toEqual([])
  await open.click()
  const diary = page.locator('[data-slot="dream-diary"]')
  const entry = diary.locator('[data-slot="dream-diary-entry"]')
  await expect(diary.getByRole("alert")).toBeVisible()
  await diary.locator('[data-action="dream-diary-retry"]').click()
  await expect(entry).toContainText("I met a fox in the rain.")
  await expect(entry).not.toContainText("# Dream Diary")
  await diary.locator('[data-action="dream-diary-oldest"]').click()
  await expect(entry).toContainText("I dreamt of a silver boat.")
  await diary.locator('[data-action="dream-diary-close"]').click()
  await page.locator('nav.gui-v2-crumbs a[href="#chat"]').click()
  await page.locator(`[data-entry-id="${other.id}"] a`).click()
  await page.locator(`[data-session-id="${second.id}"] a`).click()
  await tools.click()
  expect(reads).toEqual([friend.id, friend.id])
  await open.click()
  await expect(diary).toContainText("No dream entries yet.")
  await expect(diary).not.toContainText("silver boat")
  expect(reads).toEqual([friend.id, friend.id, other.id])
  expect(submissions).toEqual([])
})

test("first-chat attachments follow the selected companion and the outgoing request", async ({ page }) => {
  // Even two companions sharing a directory must have separate /new drafts.
  const sibling = { ...other, directory: friend.directory }
  const session = chatSession(sibling, "ses_attachment_b")
  const sessions: ReturnType<typeof chatSession>[] = []
  await chatServer(page, [friend, sibling], sessions)
  const prompts = await acceptPrompt(page, session)
  const creates: unknown[] = []
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    creates.push(route.request().postDataJSON())
    sessions.push(session)
    return route.fulfill({ json: session })
  })

  async function open(profile: typeof friend) {
    await page.locator(`[data-entry-id="${profile.id}"] a`).click()
    await page.locator('[data-action="new-session"]').click()
    await expect(page).toHaveURL(new RegExp(`#chat/${profile.id}/new$`))
    await expect(page.locator('textarea[data-slot="draft"]')).toBeVisible()
  }
  const back = page.locator('nav.gui-v2-crumbs a[href="#chat"]')
  const picker = page.locator('[data-slot="attachment-picker"]')
  const files = page.locator('[data-slot="attachment"]')
  const first = { name: "for-a.txt", mimeType: "text/plain", buffer: Buffer.from("A") }
  const second = { name: "for-b.txt", mimeType: "text/plain", buffer: Buffer.from("B") }
  await page.goto("/v2.html#chat")
  await open(friend)
  await picker.setInputFiles(first)
  await expect(files).toContainText([first.name])
  await back.click()
  await open(sibling)
  await expect(files).toHaveCount(0)
  await picker.setInputFiles(second)
  await expect(files).toContainText([second.name])
  await back.click()
  await open(friend)
  await expect(files).toHaveCount(1)
  await expect(files).toContainText(first.name)
  await back.click()
  await open(sibling)
  await expect(files).toHaveCount(1)
  await expect(files).toContainText(second.name)
  expect(creates).toEqual([])
  await page.locator('textarea[data-slot="draft"]').fill("hello B")
  await page.locator('[data-action="send-message"]').click()
  await expect(page).toHaveURL(new RegExp(`#chat/${sibling.id}/${session.id}$`))
  expect(creates).toEqual([expect.objectContaining({ mode: "chat", companionID: sibling.id })])
  expect(prompts).toHaveLength(1)
  expect(prompts[0]?.parts).toEqual([
    expect.objectContaining({ type: "text", text: "hello B" }),
    expect.objectContaining({
      type: "file",
      mime: "text/plain",
      filename: second.name,
      url: "data:text/plain;base64,Qg==",
    }),
  ])
})

test.describe("Chat mixed clipboard", () => {
  test.use({ permissions: ["clipboard-read", "clipboard-write"] })

  // A synthetic ClipboardEvent loses text/plain in Chromium. Exercise the native paste path.
  async function paste(page: Page, text: string) {
    await page.evaluate(async (note) => {
      const image = document.createElement("canvas")
      image.width = image.height = 1
      const png = await new Promise<Blob>((resolve, reject) => {
        image.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("PNG encoding failed"))), "image/png")
      })
      await navigator.clipboard.write([
        new ClipboardItem({ "text/plain": new Blob([note], { type: "text/plain" }), "image/png": png }),
      ])
    }, text)
    await page.locator('textarea[data-slot="draft"]').press("Control+v")
    await expect(page.locator('[data-slot="attachment"]')).toHaveCount(1)
  }

  test("mixed paste keeps both the screenshot and the typed note", async ({ page }) => {
    const session = chatSession(friend, "ses_mixed_paste")
    const sessions: ReturnType<typeof chatSession>[] = []
    await chatServer(page, [friend], sessions)
    const prompts = await acceptPrompt(page, session)
    await page.route(api("/session"), (route) => {
      if (route.request().method() !== "POST") return route.fallback()
      sessions.push(session)
      return route.fulfill({ json: session })
    })
    await page.goto(`/v2.html#chat/${friend.id}/new`)
    const input = page.locator('textarea[data-slot="draft"]')
    await input.fill("请看这里的错误")
    await input.evaluate((field: HTMLTextAreaElement) => {
      const start = field.value.indexOf("这里")
      field.setSelectionRange(start, start + 2)
    })
    await paste(page, "第二行")
    await expect(input).toHaveValue("请看第二行的错误")
    expect(await input.evaluate((field: HTMLTextAreaElement) => field.selectionStart)).toBe("请看第二行".length)
    await page.locator('[data-action="send-message"]').click()
    await expect(page).toHaveURL(new RegExp(`#chat/${friend.id}/${session.id}$`))
    expect(prompts).toHaveLength(1)
    expect(prompts[0]?.parts).toEqual([
      expect.objectContaining({ type: "text", text: "请看第二行的错误" }),
      expect.objectContaining({
        type: "file",
        mime: "image/png",
        url: expect.stringMatching(/^data:image\/png;base64,.+/),
      }),
    ])
  })

  test("session composer keeps the note when pasting a screenshot with text", async ({ page }) => {
    const session = chatSession(friend, "ses_paste_session")
    await chatServer(page, [friend], [session])
    const prompts = await acceptPrompt(page, session)
    await page.goto(`/v2.html#chat/${friend.id}/${session.id}`)
    const input = page.locator('textarea[data-slot="draft"]')
    await input.click()
    await paste(page, "说明文字")
    await expect(input).toHaveValue("说明文字")
    await expect(page.locator('[data-action="send-message"]')).toBeEnabled()
    await input.press("Enter")
    await expect.poll(() => prompts.length).toBe(1)
    expect(prompts[0]?.parts).toEqual([
      expect.objectContaining({ type: "text", text: "说明文字" }),
      expect.objectContaining({
        type: "file",
        mime: "image/png",
        url: expect.stringMatching(/^data:image\/png;base64,.+/),
      }),
    ])
  })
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
  // V2 takes conversation identity from Session.model, and draft identity from the /new bucket.
  const sessions = fixture.sessions.map((session, index) => ({
    ...session,
    mode: "chat",
    companionID: profile.id,
    soul: profile.soulID,
    model: { providerID: "studio", id: index === 0 ? "alpha" : "beta", variant: index === 0 ? "high" : undefined },
  }))
  await page.addInitScript(() => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    localStorage.setItem(
      "RedCode.global.dat:model",
      JSON.stringify({
        user: [{ providerID: "studio", modelID: "legacy", visibility: "hide" }],
      }),
    )
  })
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
  await page.route(api("/companion"), (route) => route.fulfill({ json: [profile] }))
  await page.route(api("/config/providers"), (route) =>
    route.fulfill({ json: { providers: [provider], default: { studio: "beta" } } }),
  )
  await page.goto(`/v2.html#chat/${profile.id}/new`)
  const model = page.locator('[data-action="choose-model"]')
  const menu = page.locator('[data-component="model-effort-picker"]')
  await model.click()
  await expect(menu.locator('[data-model-id="alpha"]')).toBeVisible()
  await expect(menu.locator('[data-model-id="legacy"]')).toHaveCount(0)
  await menu.locator(".mep-provider-row").click()
  await expect(menu.locator('.mep-fly-row[data-provider-id="studio"]')).toBeVisible()
  await expect(menu.locator('.mep-fly-row[data-provider-id="unused"]')).toHaveCount(0)
  await menu.locator('.mep-fly-row[data-provider-id="studio"]').click()
  await menu.locator('[data-model-id="beta"]').click()
  await page.reload()
  await expect(model).toContainText("beta")

  const back = page.locator("nav.gui-v2-crumbs").getByRole("link", { name: profile.name, exact: true })
  const first = sessions[0]!
  await back.click()
  await page.locator(`[data-session-id="${first.id}"] a`).click()
  await expect(model).toContainText("alpha")
  await expect(model.locator(".gui-v2-model-variant")).toHaveText("high")
  const bubble = (role: string) =>
    page.locator(`main .session-reader-row[data-role="${role}"] > .session-reader-row-body`)
  await expect(bubble("assistant")).toContainText("Welcome back")
  await expect(bubble("user")).toContainText("Hello")
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    await expect(bubble("user")).toHaveCSS(
      "background-color",
      scheme === "light" ? "rgb(228, 242, 255)" : "rgb(36, 55, 80)",
    )
    await expect(bubble("assistant")).toHaveCSS(
      "background-color",
      scheme === "light" ? "rgb(255, 233, 243)" : "rgb(69, 43, 66)",
    )
  }
  await back.click()
  await page.locator(`[data-session-id="${sessions[1]!.id}"] a`).click()
  await expect(model).toContainText("beta")
  await expect(model.locator(".gui-v2-model-variant")).toHaveCount(0)
  await back.click()
  await page.locator(`[data-session-id="${first.id}"] a`).click()
  await expect(model).toContainText("alpha")
  await back.click()
  await page.locator('[data-action="new-session"]').click()
  await expect(model).toContainText("beta")
  expect(errors).toEqual([])
})

test.describe("companion arrival", () => {
  test.use({ locale: "zh-CN" })
  test("uses the bound partner's name until a reply arrives", async ({ page }) => {
    test.skip(true, "V2 阅读器没有等待首条回复时按伙伴名展示的「正在赶来」提示。")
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
  test.skip(true, "V2 的 send-message 是文字按钮，已取消 V1 的纸飞机图标。")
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
    const sessions = fixture.sessions.map((s) => ({
      ...s,
      mode: "chat",
      companionID: profile.id,
      soul: profile.soulID,
    }))
    await mockRedCodeServer(page, {
      ...fixture,
      sessions,
      provider: { all: providers, connected: ["studio", "otherco"], default: { studio: "alpha" } },
      pageMessages: () => ({ items: [] }),
    })
    await page.route(api("/companion"), (route) => route.fulfill({ json: [profile] }))
    await page.goto(`/v2.html#chat/${profile.id}/new`)
    const homeModel = page.locator('[data-action="choose-model"]')
    await homeModel.click()
    const menu = page.locator('[data-component="model-effort-picker"]')
    await expect(menu.locator(".mep-provider-row")).toBeVisible()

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
    // 窄窗列表只有四行高度，确认滚动后每个入口可点击且未被底栏遮挡。
    for (const name of ["Otherco", "Studio", "Manage models", "Connect provider"]) {
      const action = panel.getByRole("button", { name, exact: true })
      await action.click({ trial: true })
      await expect(action).toBeInViewport()
    }

    // 选供应商 → 收起供应商视图、焦点回模型列表；先切 Studio 验证切换，再回 Otherco
    await panel.getByText("Studio", { exact: true }).click()
    await expect(menu.locator(".mep-panel-providers")).toHaveCount(0)
    const modelsList = menu.locator(".mep-model-list")
    await expect(modelsList).toBeFocused()
    await expect(menu.getByText("Alpha", { exact: true })).toBeVisible()
    await menu.getByText("Beta", { exact: true }).click()
    await expect(homeModel).toContainText("beta")
    await homeModel.click()
    await menu.locator(".mep-provider-row").click()
    await panel.getByText("Otherco", { exact: true }).click()
    await expect(menu.getByText("Gamma", { exact: true })).toBeVisible()
    await menu.getByText("Gamma", { exact: true }).click()
    await expect(homeModel).toContainText("gamma")

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.reload()
    await expect(homeModel).toContainText("gamma")
    await homeModel.click()
    await menu.locator(".mep-provider-row").click()
    const flyout = menu.locator(".mep-flyout")
    await expect(flyout.locator(".mep-fly-row .p-name").first()).toHaveText("Otherco")
    await flyout.getByText("Studio", { exact: true }).click()
    await expect(modelsList.locator(".m-name")).toHaveText(["Beta", "Alpha"])
    await expect(homeModel).toContainText("gamma")
  })
})

test("the first Chat draft loads providers for its companion directory before any session exists", async ({ page }) => {
  const studio = {
    id: "studio",
    name: "Studio",
    models: {
      alpha: { id: "alpha", name: "Alpha", variants: {}, limit: { context: 32_000 } },
      beta: { id: "beta", name: "Beta", variants: {}, limit: { context: 32_000 } },
    },
  }
  const directories: (string | null)[] = []
  const creates: string[] = []
  await chatServer(page, [other], [])
  await page.route(api("/config/providers"), (route) => {
    const directory = new URL(route.request().url()).searchParams.get("directory")
    directories.push(directory)
    return route.fulfill({
      json:
        directory === other.directory
          ? { providers: [studio], default: { studio: "alpha" } }
          : { providers: [], default: {} },
    })
  })
  page.on("request", (request) => {
    if (request.method() === "POST" && api("/session")(new URL(request.url()))) creates.push(request.url())
  })
  await page.goto("/v2.html#chat")
  await page.locator(`[data-entry-id="${other.id}"] a`).click()
  await page.locator('[data-action="new-session"]').click()
  const model = page.locator('[data-action="choose-model"]')
  await model.click()
  const menu = page.locator('[data-component="model-effort-picker"]')
  await expect(menu.locator('[data-model-id="alpha"]')).toBeVisible()
  await menu.locator('[data-model-id="beta"]').click()
  await expect(model).toContainText("beta")
  expect(directories).toContain(other.directory)
  expect(creates).toEqual([])
})

test("a Chat selection appends once to the selected project's existing Code draft", async ({ page }) => {
  test.skip(true, "V2 没有从 Chat 选区追加引用到指定 Code 草稿的入口，侧聊引用只写当前会话。")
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

// V2 cold Chat opens the companion directory. Its editor appears after choosing a companion and New.
// A warm rail switch returns directly to that draft. Sample the shell across both paths in one document.
test("the workspace rail keeps Chat and Code editable across cold and hot switches", async ({ page }) => {
  await chatServer(page, [friend], [])
  const mode = page.locator("nav.gui-v2-rail-actions")
  const selectors = {
    chat: {
      body: 'main[data-workspace="chat"] :is(.gui-v2-companion-home, [data-component="session-reader"])',
      input: 'main[data-workspace="chat"] textarea[data-slot="draft"]',
    },
    code: {
      body: '[data-component="workbench-home"]',
      input: '[data-component="workbench-home"] textarea[data-slot="draft"]',
    },
  }
  const switchMode = async (kind: "chat" | "code", label: string) => {
    const { body, input } = selectors[kind]
    const old = selectors[kind === "chat" ? "code" : "chat"].body
    const link = mode.locator(`[data-mode="${kind}"]`)
    const observer = await link.evaluateHandle(
      (element, { body, input, old }) => {
        const metrics = {
          frames: 0,
          visibleMs: null as number | null,
          editableMs: null as number | null,
          gapFrames: 0,
          gapLoadingFrames: 0,
          loadingFrames: 0,
          titlebarAbsentFrames: 0,
          mainAbsentFrames: 0,
        }
        const visible = (el: Element | null) => {
          if (!el || !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false
          const box = el.getBoundingClientRect()
          return box.width > 0 && box.height > 0
        }
        const result = new Promise<typeof metrics>((done) => {
          element.addEventListener(
            "click",
            () => {
              const click = performance.now()
              const sample = () => {
                const elapsed = Math.round(performance.now() - click)
                const target = visible(document.querySelector(body))
                const loading = visible(document.querySelector('main .gui-v2-state[role="status"]'))
                const editor = document.querySelector<HTMLElement>(input)
                const editable =
                  editor instanceof HTMLTextAreaElement
                    ? !editor.disabled && !editor.readOnly
                    : editor?.isContentEditable && editor.getAttribute("aria-disabled") !== "true"
                metrics.frames++
                if (!document.querySelector(".gui-v2-header")) metrics.titlebarAbsentFrames++
                if (!document.querySelector("main[data-workspace]")) metrics.mainAbsentFrames++
                if (loading) metrics.loadingFrames++
                if (!target && !visible(document.querySelector(old))) {
                  metrics.gapFrames++
                  if (loading) metrics.gapLoadingFrames++
                }
                if (target) metrics.visibleMs ??= elapsed
                if (target && editable && visible(editor)) metrics.editableMs = elapsed
                if (metrics.editableMs !== null || metrics.frames === 600) return done(metrics)
                requestAnimationFrame(sample)
              }
              requestAnimationFrame(sample)
            },
            { capture: true, once: true },
          )
        })
        return { result }
      },
      { body, input, old },
    )
    await link.click()
    if (label === "cold-chat") {
      await page.locator(`[data-entry-id="${friend.id}"] a`).click()
      await page.locator('[data-action="new-session"]').click()
    }
    // The JSHandle belongs to the pre-click document: a full navigation cannot pass this read.
    const summary = await observer.evaluate((state) => state.result)
    await observer.dispose()
    expect(summary.editableMs).not.toBeNull()
    expect(summary.titlebarAbsentFrames).toBe(0)
    expect(summary.mainAbsentFrames).toBe(0)
    await expect(page.locator(body)).toBeVisible()
    await expect(page.locator(old)).toHaveCount(0)
    await expect(link).toHaveAttribute("aria-current", "page")
    const editor = page.locator(input)
    if (label === "hot-chat") await expect(editor).toHaveValue("mode baseline cold-chat")
    if (label === "back-code") await expect(editor).toHaveValue("original Code draft")
    await editor.fill(`mode baseline ${label}`)
    await expect(editor).toHaveValue(`mode baseline ${label}`)
    return { label, ...summary }
  }

  await page.goto("/v2.html")
  await page.locator(selectors.code.input).fill("original Code draft")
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
