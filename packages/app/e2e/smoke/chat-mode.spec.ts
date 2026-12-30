import { expect, test, type Page } from "@playwright/test"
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
  const binding = {
    mode: "chat", companionID: friend.id, directory: friend.directory,
    model: { providerID: fixture.provider.default.providerID, id: fixture.provider.default.modelID },
  }
  expect(creates).toEqual([binding, binding])
  expect(prompts).toHaveLength(1)
  expect(prompts[0]?.parts).toEqual([expect.objectContaining({ type: "text", text: "Hello, friend" })])
  const reader = page.locator('main [data-component="session-reader"]:not([data-draft])')
  await expect(reader).toBeVisible()
  await expect(reader.locator('[data-action="choose-soul"]')).toHaveCount(0)
  // V2 has no Chat archive toggle. Reload the live session and re-enter it through its companion's recents.
  await page.reload()
  await expect(page.locator('main[data-workspace="chat"]')).toBeVisible()
  const back = page.locator("nav.gui-v2-crumbs").getByRole("link", { name: friend.name, exact: true })
  await back.click()
  await page.locator('[data-action="new-session"]').click()
  await expect(draft).toHaveValue("")
  await back.click()
  const recent = page.locator(`[data-session-id="${replacement.id}"] a`)
  await expect(recent).toContainText(replacement.title)
  await recent.click()
  await expect(page).toHaveURL(new RegExp(`#chat/${friend.id}/${replacement.id}$`))
  const toggle = page.locator('[data-action="toggle-sidebar"]')
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click()
  await page.locator(`[data-rail-owner="${fixture.project.id}"]`).click()
  await expect(page.locator('main[data-workspace="code"]')).toBeVisible()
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
    await page.locator('[data-action="toggle-sidebar"]').press("Enter")
    await expect(page.locator('[data-action="toggle-sidebar"]')).toHaveAttribute("aria-expanded", "true")
    // New is unavailable until the Chat owner is known. The project shortcut must not borrow a Code owner.
    await expect(start).toHaveCount(0)
    await page.keyboard.press("Control+Alt+n")
    await expect(page).toHaveURL(current)
    await expect(page.locator("main textarea")).toHaveCount(0)
  } finally {
    release()
  }

  await expect(page.locator('main [data-component="session-reader"]:not([data-draft])')).toBeVisible()
  await expect(page).toHaveURL(current)
  await expect(page.locator(`[data-rail-owner="${other.id}"]`)).toHaveAttribute("href", `#home/${other.id}`)
  await start.press("Enter")
  await expect(page).toHaveURL(new RegExp(`#chat/${other.id}/new$`))
  await expect(page.locator('main [data-draft] textarea[data-slot="draft"]')).toBeEditable()
  await expect(page.locator(`[data-rail-owner="${other.id}"]`)).toHaveAttribute("aria-current", "location")
  expect(codeRoutes).toEqual([])
  expect(creates).toEqual([])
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
  await expect(tools).toBeVisible()
  expect(reads).toEqual([])
  await tools.click()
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
  await expect(tools).toBeVisible()
  expect(reads).toEqual([friend.id, friend.id])
  await tools.click()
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
  await expect(model).toContainText("Beta")

  const back = page.locator("nav.gui-v2-crumbs").getByRole("link", { name: profile.name, exact: true })
  const first = sessions[0]!
  await back.click()
  await page.locator(`[data-session-id="${first.id}"] a`).click()
  await expect(model).toContainText("Alpha")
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
  await expect(model).toContainText("Beta")
  await expect(model.locator(".gui-v2-model-variant")).toHaveCount(0)
  await back.click()
  await page.locator(`[data-session-id="${first.id}"] a`).click()
  await expect(model).toContainText("Alpha")
  await back.click()
  await page.locator('[data-action="new-session"]').click()
  await expect(model).toContainText("Beta")
  expect(errors).toEqual([])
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
  await expect(model).toContainText("Beta")
  expect(directories).toContain(other.directory)
  expect(creates).toEqual([])
})

// The shared home uses the selected companion or project as its draft owner.
// Sample cold and warm switches in one document; neither draft should cross the boundary.
test("the workspace rail keeps Chat and Code editable across cold and hot switches", async ({ page }) => {
  await chatServer(page, [friend], [])
  const rail = page.locator("#gui-v2-rail")
  const selectors = {
    chat: {
      owner: friend.id,
      body: 'main[data-workspace="chat"] [data-component="workbench-home"]',
      input: 'main[data-workspace="chat"] [data-component="workbench-home"] textarea[data-slot="draft"]',
    },
    code: {
      owner: fixture.project.id,
      body: 'main[data-workspace="code"] [data-component="workbench-home"]',
      input: 'main[data-workspace="code"] [data-component="workbench-home"] textarea[data-slot="draft"]',
    },
  }
  const switchMode = async (kind: "chat" | "code", label: string) => {
    const { body, input } = selectors[kind]
    const old = selectors[kind === "chat" ? "code" : "chat"].body
    const link = rail.locator(`[data-rail-owner="${selectors[kind].owner}"]`)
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
    // The JSHandle belongs to the pre-click document: a full navigation cannot pass this read.
    const summary = await observer.evaluate((state) => state.result)
    await observer.dispose()
    expect(summary.editableMs).not.toBeNull()
    expect(summary.titlebarAbsentFrames).toBe(0)
    expect(summary.mainAbsentFrames).toBe(0)
    await expect(page.locator(body)).toBeVisible()
    await expect(page.locator(old)).toHaveCount(0)
    await expect(link).toHaveAttribute("aria-current", "location")
    const editor = page.locator(input)
    if (label === "hot-chat") await expect(editor).toHaveValue("mode baseline cold-chat")
    if (label === "back-code") await expect(editor).toHaveValue("original Code draft")
    await editor.fill(`mode baseline ${label}`)
    await expect(editor).toHaveValue(`mode baseline ${label}`)
    return { label, ...summary }
  }

  await page.goto(`/v2.html#code/${fixture.project.id}`)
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
