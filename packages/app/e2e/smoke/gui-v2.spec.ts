import { expect, test, type Page, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

// This suite exercises both URL and form credentials; don't retain their request headers in traces.
test.use({ trace: "off" })

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
const companion = { id: "companion_v2", name: "Maple", soulID: "maple", directory: fixture.directory }

const daily = (page: Page) => page.getByRole("main").getByRole("region", { name: companion.name, exact: true })

async function openProjectHome(page: Page, id: string = fixture.project.id) {
  // 首页选择器只就地切换草稿目标，不再导航；项目主页从展开后的侧栏项目链接进入。
  const toggle = page.locator('[data-action="toggle-sidebar"]')
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click()
  await page.locator(`[data-rail-owner="${id}"]`).click()
  await expect(page).toHaveURL(new RegExp(`#code/${id}$`))
  await expect(page.locator("[data-home-project]")).toHaveAttribute("aria-expanded", "false")
}

async function openHistory(page: Page) {
  await expect(page.locator('[data-component="workbench-home"]')).toBeVisible()
  const tab = page.locator('[data-island-tab="idle"]')
  await expect(tab.locator("b")).toHaveText(/\d/)
  await tab.click()
  await expect(page.locator('[data-slot="island-search"]')).toBeVisible()
}

test("workspace links only mount a reader for their recorded owner", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const [code, other] = fixture.sessions
  const chat = { ...other!, mode: "chat", companionID: companion.id }
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  await page.route(api("/session"), (route) => route.fulfill({ json: [code, chat] }))
  await page.route(api("/experimental/session"), (route) => route.fulfill({ json: [code, chat] }))
  await page.route(api(`/session/${chat.id}`), (route) => route.fulfill({ json: chat }))
  const messageReads: string[] = []
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname
    if (/\/(message|changes)$/.test(path)) messageReads.push(path)
  })

  await page.goto("/v2.html")
  await openProjectHome(page)
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${code!.id}"] a`)).toBeVisible()
  await expect(page.locator(`[data-session-id="${chat.id}"]`)).toHaveCount(0)
  await page.keyboard.press("Escape")
  await page.locator('[data-action="rail-manage-companions"]').click()
  await page.locator(`[data-entry-id="${companion.id}"] a`).click()
  await expect(page.locator(`[data-session-id="${chat.id}"] a`)).toBeVisible()
  await expect(page.locator(`[data-session-id="${code!.id}"]`)).toHaveCount(0)
  await page.goto(`/v2.html#code/${fixture.project.id}/${chat.id}`)
  await expect(page.getByRole("alert")).toContainText("not available in this workspace")
  expect(messageReads).toEqual([])
  await expect(page.locator("main textarea")).toHaveCount(0)
})

test("switching workspaces and refreshing reopen only the matching session draft", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  await page.goto("/v2.html")
  await openProjectHome(page)
  await openHistory(page)
  await page.locator(`[data-session-id="${fixture.sourceID}"] a`).click()
  const draft = page.locator('main [data-component="session-reader"]:not([data-draft]) textarea')
  const original = "先留一份草稿\nnext line"
  await draft.fill(original)
  await page.locator('[data-rail-owner="companion_v2"]').click()
  await expect(page.locator(".daily-conversation textarea")).toHaveValue("")
  await expect(draft).toHaveCount(0)
  await page.locator('[data-rail-owner="' + fixture.project.id + '"]').click()
  await expect(draft).toHaveValue(original)
  await page.reload()
  await expect(draft).toHaveValue(original)
  await page.locator("nav.gui-v2-crumbs").getByRole("link", { name: fixture.project.name, exact: true }).click()
  await openHistory(page)
  await page.locator(`[data-session-id="${fixture.targetID}"] a`).click()
  await expect(draft).toHaveValue("")
})

test("V2 keeps its shell during navigation and ignores a late first visit to Code", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let hold!: (route: Route) => void
  const late = new Promise<Route>((resolve) => (hold = resolve))
  let projectReads = 0
  await page.route(api("/project"), (route) => {
    if (++projectReads === 1) return hold(route)
    return route.fulfill({ json: [{ ...fixture.project, name: "Current project" }] })
  })
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))

  await page.goto("/v2.html#code")
  const shell = page.locator('[data-component="gui-v2"]')
  const home = shell.locator('[data-action="rail-home"]')
  const main = shell.getByRole("main")
  const project = main.locator("[data-home-project]").filter({ hasText: "Current project" })
  await expect(main).toHaveAttribute("data-workspace", "code")
  const original = await shell.elementHandle()
  const first = await late
  await home.click()
  await expect(main).toHaveAttribute("data-workspace", "chat")
  await expect(daily(page)).toBeVisible()
  await openProjectHome(page)
  await expect(project).toBeVisible()

  const oldResponse = first.request().response()
  await first.fulfill({ json: [{ ...fixture.project, name: "Obsolete project" }] })
  await (await oldResponse)?.finished() // aborting the obsolete read is also valid
  await page.evaluate(
    () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
  )
  await expect(main).toHaveAttribute("data-workspace", "code")
  await expect(project).toBeVisible()
  await expect(main).not.toContainText("Obsolete project")
  expect(await original!.evaluate((node) => node === document.querySelector('[data-component="gui-v2"]'))).toBe(true)

  await page.goBack()
  await expect(page).toHaveURL(/#home$/)
  await expect(daily(page)).toBeVisible()
  await page.reload()
  await expect(main).toHaveAttribute("data-workspace", "chat")
  await expect(daily(page)).toBeVisible()
  // V1 已退役：刷新后仍停在 V2，不再切到旧壳。
  await expect(shell).toBeVisible()
})

test("a failed workspace read can be retried without replacing the V2 shell", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/project"), (route) => route.fulfill({ json: [] }))
  let attempts = 0
  await page.route(api("/companion"), (route) =>
    ++attempts === 1 ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: [companion] }),
  )
  await page.goto("/v2.html#home")
  const shell = page.locator('[data-component="gui-v2"]')
  const original = await shell.elementHandle()
  const main = shell.getByRole("main")
  await expect(main).toHaveAttribute("data-workspace", "chat")
  const retry = main.locator('[data-action="retry"]')
  await expect(retry).toBeVisible()
  await retry.click()
  await expect(daily(page)).toBeVisible()
  expect(await original!.evaluate((node) => node === document.querySelector('[data-component="gui-v2"]'))).toBe(true)
  await expect(retry).toHaveCount(0)
  expect(attempts).toBe(2)
  await shell.locator('#gui-v2-rail a[href="#code"]').click()
  await expect(shell.locator('main[data-workspace="code"] [data-state="empty"]')).toBeVisible()
  await expect(retry).toHaveCount(0)
})

test("the one-time web credential is consumed without including it in the return navigation", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const ticket = Buffer.from(`smoke:${crypto.randomUUID()}`).toString("base64")
  let authorized = false
  await page.route(api("/companion"), async (route) => {
    authorized = (await route.request().headerValue("authorization")) === `Basic ${ticket}`
    return route.fulfill({ json: [companion] })
  })
  await page.goto(`/v2.html?auth_token=${encodeURIComponent(ticket)}#chat`)
  await expect(page.getByRole("main")).toContainText(companion.name)
  expect(authorized).toBe(true)
  expect(new URL(page.url()).searchParams.has("auth_token")).toBe(false)
  let replayed = false
  page.on("request", (request) => {
    if (request.isNavigationRequest() && new URL(request.url()).searchParams.has("auth_token")) replayed = true
  })
  await page.reload()
  await expect(page.locator('[data-component="gui-v2"]')).toBeVisible()
  expect(replayed).toBe(false)
})

test.describe("server sign-in", () => {
  test("a bodyless 401 asks for credentials, and a reload forgets them", async ({ page }) => {
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    const username = "smoke-user"
    const password = crypto.randomUUID()
    const token = Buffer.from(`${username}:${password}`).toString("base64")
    // 两份目录会并发读取。分接口核对凭据状态，失败日志不记录请求头。
    const denials: Record<"project" | "companion", string[]> = { project: [], companion: [] }
    const expectDenials = (...attempts: string[]) =>
      expect.poll(() => denials).toEqual({ project: attempts, companion: attempts })
    const guard = (catalog: keyof typeof denials, json: unknown) => async (route: Route) => {
      const auth = await route.request().headerValue("authorization")
      if (auth === `Basic ${token}`) return route.fulfill({ json })
      denials[catalog].push(auth ? "invalid" : "anonymous")
      return route.fulfill({ status: 401 })
    }
    await page.route(api("/project"), guard("project", [fixture.project]))
    await page.route(api("/companion"), guard("companion", [companion]))

    await page.goto("/v2.html#code")
    const form = page.locator('main [data-state="unauthorized"] form')
    const user = form.locator('[name="username"]')
    const pass = form.locator('[type="password"]')
    await expect(form).toBeVisible()
    await expect(page.locator('[data-action="retry"]')).toHaveCount(0)
    await expectDenials("anonymous")
    await user.fill(username)
    await pass.fill(crypto.randomUUID())
    await form.getByRole("button").click()
    await expect(form.getByRole("status")).toContainText("did not accept")
    await expect(user).toHaveValue(username)
    await expect(pass).toHaveValue("")
    await expectDenials("anonymous", "invalid")

    await pass.fill(password)
    await pass.press("Enter")
    const main = page.getByRole("main")
    await expect(main.locator("[data-home-project]").filter({ hasText: fixture.project.name })).toBeVisible()
    await page.locator('[data-action="rail-home"]').click()
    await expect(daily(page)).toBeVisible()
    await expectDenials("anonymous", "invalid")

    const leaked = await page.evaluate(
      (secrets) => {
        const state = [location.href, JSON.stringify(localStorage), JSON.stringify(sessionStorage)]
        return secrets.some((secret) => state.some((value) => value.includes(secret)))
      },
      [password, token],
    )
    expect(leaked).toBe(false)
    await page.reload()
    await expect(form).toBeVisible()
    await expectDenials("anonymous", "invalid", "anonymous")
  })
})

const createdAt = { created: 1700000010000, updated: 1700000010000 }

test("a project draft creates only on its first send and then joins the recent list", async ({ page }) => {
  const created = {
    id: "ses_v2_created_code",
    slug: "created-code",
    projectID: fixture.project.id,
    directory: fixture.directory,
    mode: "code",
    title: "Fresh session",
    version: "dev",
    time: createdAt,
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/agent"), (route) =>
    route.fulfill({
      json: [
        { name: "redmind", mode: "primary" },
        { name: "plan", displayName: "Plan", mode: "primary" },
      ],
    }),
  )
  let serverSessions = [...fixture.sessions]
  const creates: { body: unknown; directory: string | null }[] = []
  const prompts: { body: { parts?: Array<{ type?: string; text?: string }> }; directory: string | null }[] = []
  const listReads: URL[] = []
  await page.route(api("/session"), (route) => {
    const request = route.request()
    const url = new URL(request.url())
    if (request.method() === "GET") {
      listReads.push(url)
      return route.fulfill({ json: serverSessions })
    }
    creates.push({ body: request.postDataJSON(), directory: url.searchParams.get("directory") })
    serverSessions = [created, ...serverSessions]
    return route.fulfill({ json: created })
  })
  await page.route(api(`/session/${created.id}`), (route) => route.fulfill({ json: created }))
  await page.route(api(`/session/${created.id}/prompt_async`), (route) => {
    const url = new URL(route.request().url())
    prompts.push({ body: route.request().postDataJSON(), directory: url.searchParams.get("directory") })
    return route.fulfill({ status: 204 })
  })
  // 草稿的首发要等稳定 user part 读回才算确认；确认后才导航进新会话。
  let releaseReceipt!: () => void
  const receiptGate = new Promise<void>((resolve) => {
    releaseReceipt = resolve
  })
  await page.route(
    (url: URL) =>
      url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") &&
      new RegExp(`^/session/${created.id}/message/[^/]+$`).test(url.pathname),
    async (route) => {
      await receiptGate
      const messageID = new URL(route.request().url()).pathname.split("/").pop()!
      const parts = prompts[0]?.body.parts ?? []
      return route.fulfill({
        json: {
          info: { id: messageID, role: "user", sessionID: created.id },
          parts: parts.map((part) => ({ ...part, sessionID: created.id, messageID })),
        },
      })
    },
  )

  await page.goto("/v2.html")
  await openProjectHome(page)
  // Re-selecting the project draft must not create an empty conversation.
  await page.locator('[data-action="project-new"]').first().evaluate((element) => {
    if (!(element instanceof HTMLAnchorElement)) throw new Error("Expected a project draft link")
    element.click()
    element.click()
  })
  await expect(page).toHaveURL(new RegExp("#code/" + fixture.project.id + "$"))
  const draft = page.locator('textarea[data-slot="draft"]')
  await expect(draft).toBeVisible()
  expect(creates).toEqual([])
  expect(prompts).toEqual([])

  await page.locator('[data-action="choose-agent"]').click()
  await page.locator('[data-agent-id="plan"]').click()
  await expect(page.locator('[data-action="choose-agent"]')).toHaveText("Plan")
  const text = "first message\nsecond line"
  await draft.fill(text)
  await page.locator('[data-action="send-message"]').click()
  await expect.poll(() => prompts.length).toBe(1)
  expect(creates).toHaveLength(1)
  expect(creates[0]?.directory).toBe(fixture.directory)
  expect(creates[0]?.body).toMatchObject({ mode: "code" })
  expect(prompts[0]?.directory).toBe(fixture.directory)
  expect(prompts[0]?.body).toMatchObject({ agent: "plan" })
  expect(prompts[0]?.body.parts?.filter((part) => part.type === "text").map((part) => part.text)).toEqual([text])
  await draft.fill("keep typing")
  await draft.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(1, 3))
  releaseReceipt()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${created.id}$`))
  await expect(page.locator('[data-component="session-reader"]:not([data-draft]) textarea')).toBeVisible()
  await expect(page.locator('[data-slot="session-directory"]')).toHaveText(fixture.directory)
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("keep typing")
  await page.keyboard.type("X")
  await expect(draft).toHaveValue("kXp typing")

  await page.locator("nav.gui-v2-crumbs").getByRole("link", { name: fixture.project.name, exact: true }).click()
  await openHistory(page)
  const row = page.locator(`[data-session-id="${created.id}"] a`)
  await expect(row).toBeVisible()
  expect(listReads.some((url) => url.searchParams.get("scope") === "project")).toBe(true)
  await row.click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${created.id}$`))
  await page.locator('[data-action="rail-new"]').click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  // 上一条首发已确认；空白新稿沿用同一目录的执行模式。
  await expect(page.locator('[data-action="choose-agent"]')).toHaveAttribute("aria-label", /plan/i)
  await expect(draft).toHaveValue("")
})

test("a companion draft creates its Chat session in the companion workspace on first send", async ({ page }) => {
  const created = {
    id: "ses_v2_created_chat",
    slug: "created-chat",
    projectID: fixture.project.id,
    directory: companion.directory,
    mode: "chat",
    companionID: companion.id,
    title: "Fresh chat",
    version: "dev",
    time: createdAt,
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  // Chat 列表为空，新建入口必须和空态一起出现。
  let serverSessions: unknown[] = []
  const creates: { body: unknown; directory: string | null }[] = []
  const prompts: { body: { parts?: Array<{ type?: string; text?: string }> }; directory: string | null }[] = []
  const listReads: URL[] = []
  await page.route(api("/experimental/session"), (route) => {
    if (route.request().method() !== "GET") return route.fallback()
    const url = new URL(route.request().url())
    listReads.push(url)
    return route.fulfill({ json: serverSessions })
  })
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    const url = new URL(route.request().url())
    creates.push({ body: route.request().postDataJSON(), directory: url.searchParams.get("directory") })
    return route.fulfill({ json: created })
  })
  await page.route(api(`/session/${created.id}`), (route) => route.fulfill({ json: created }))
  await page.route(api(`/session/${created.id}/prompt_async`), (route) => {
    const url = new URL(route.request().url())
    prompts.push({ body: route.request().postDataJSON(), directory: url.searchParams.get("directory") })
    // withUserMessages 的服务端只会把已有 user part 的会话列入近期列表。
    serverSessions = [created]
    return route.fulfill({ status: 204 })
  })
  await page.route(
    (url: URL) =>
      url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") &&
      new RegExp(`^/session/${created.id}/message/[^/]+$`).test(url.pathname),
    (route) => {
      const messageID = new URL(route.request().url()).pathname.split("/").pop()!
      const parts = prompts[0]?.body.parts ?? []
      return route.fulfill({
        json: {
          info: { id: messageID, role: "user", sessionID: created.id },
          parts: parts.map((part) => ({ ...part, sessionID: created.id, messageID })),
        },
      })
    },
  )

  await page.goto("/v2.html#chat")
  await page.locator(`[data-entry-id="${companion.id}"] a`).click()
  const main = page.getByRole("main")
  await expect(main.getByText("No recent conversations here.")).toBeVisible()
  await main.locator('[data-action="new-session"]').click()
  await expect(page).toHaveURL(new RegExp(`#chat/${companion.id}/new$`))
  const draft = main.locator('textarea[data-slot="draft"]')
  await expect(draft).toBeVisible()
  expect(creates).toEqual([])

  const text = "hello chat"
  await draft.fill(text)
  await main.locator('[data-action="send-message"]').click()
  await expect.poll(() => prompts.length).toBe(1)
  expect(creates).toHaveLength(1)
  expect(creates[0]?.directory).toBe(companion.directory)
  expect(creates[0]?.body).toMatchObject({ mode: "chat", companionID: companion.id })
  expect(prompts[0]?.directory).toBe(companion.directory)
  expect(prompts[0]?.body.parts?.filter((part) => part.type === "text").map((part) => part.text)).toEqual([text])
  await expect(page).toHaveURL(new RegExp(`#chat/${companion.id}/${created.id}$`))
  await expect(main.locator('[data-slot="session-directory"]')).toHaveCount(0)

  await main.locator("nav.gui-v2-crumbs").getByRole("link", { name: companion.name, exact: true }).click()
  const row = main.locator(`[data-session-id="${created.id}"] a`)
  await expect(row).toBeVisible()
  expect(listReads.some((url) => url.searchParams.get("withUserMessages") === "true")).toBe(true)
  await row.click()
  await expect(page).toHaveURL(new RegExp(`#chat/${companion.id}/${created.id}$`))
})

test("a late create after its draft was left cannot steal the route or fabricate a list row", async ({ page }) => {
  const created = {
    id: "ses_v2_created_late",
    slug: "created-late",
    projectID: fixture.project.id,
    directory: fixture.directory,
    mode: "code",
    title: "Late session",
    version: "dev",
    time: createdAt,
  }
  let serverSessions = [...fixture.sessions]
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/session"), async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: serverSessions })
    await gate
    serverSessions = [created, ...serverSessions]
    return route.fulfill({ json: created })
  })
  await page.route(api(`/session/${created.id}`), (route) => route.fulfill({ json: created }))
  const prompts: Array<{ parts?: Array<{ type?: string; text?: string }> }> = []
  await page.route(api(`/session/${created.id}/prompt_async`), (route) => {
    prompts.push({ parts: route.request().postDataJSON()?.parts })
    return route.fulfill({ status: 204 })
  })
  await page.route(
    (url: URL) =>
      url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") &&
      new RegExp(`^/session/${created.id}/message/[^/]+$`).test(url.pathname),
    (route) => {
      const messageID = new URL(route.request().url()).pathname.split("/").pop()!
      const parts = prompts[0]?.parts ?? []
      return route.fulfill({
        json: {
          info: { id: messageID, role: "user", sessionID: created.id },
          parts: parts.map((part) => ({ ...part, sessionID: created.id, messageID })),
        },
      })
    },
  )

  await page.goto("/v2.html")
  await openProjectHome(page)
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await page.locator('textarea[data-slot="draft"]').fill("first")
  const posted = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/session",
  )
  await page.locator('[data-action="send-message"]').click()
  await posted
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${fixture.sourceID}"] a`)).toBeVisible()
  await page.locator(`[data-session-id="${fixture.sourceID}"] a`).click()
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await page.locator("nav.gui-v2-crumbs").getByRole("link", { name: fixture.project.name, exact: true }).click()
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${fixture.sourceID}"] a`)).toBeVisible()
  const answered = page.waitForResponse(
    (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/session",
  )
  release()
  await answered
  // 迟到的成功不导航、不挂回草稿，也不在本页伪造一行；下一次真实读取列表才按服务端结果收编。
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await expect(page.locator('main [data-component="workbench-home"]')).toBeVisible()
  await expect(page.locator(`[data-session-id="${created.id}"]`)).toHaveCount(0)
  await expect(page.locator('textarea[data-slot="draft"]')).toBeEnabled()
  await page.reload()
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${created.id}"] a`)).toBeVisible()
})

test("a revoked first send that fails with 401 cannot flip the list to sign-in", async ({ page }) => {
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/session"), async (route) => {
    if (route.request().method() === "GET") return route.fallback()
    await gate
    return route.fulfill({ status: 401 })
  })

  await page.goto("/v2.html")
  await openProjectHome(page)
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await page.locator('textarea[data-slot="draft"]').fill("first")
  const posted = page.waitForRequest(
    (request) => request.method() === "POST" && new URL(request.url()).pathname === "/session",
  )
  await page.locator('[data-action="send-message"]').click()
  await posted
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${fixture.sourceID}"] a`)).toBeVisible()
  await page.locator(`[data-session-id="${fixture.sourceID}"] a`).click()
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await page.locator("nav.gui-v2-crumbs").getByRole("link", { name: fixture.project.name, exact: true }).click()
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${fixture.sourceID}"] a`)).toBeVisible()
  const answered = page.waitForResponse(
    (response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/session",
  )
  release()
  await answered
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await expect(page.locator(`[data-session-id="${fixture.sourceID}"] a`)).toBeVisible()
  await expect(page.locator('main [name="username"]')).toHaveCount(0)
})

test("a rejected create keeps the project draft and never prompts a session", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let creates = 0
  let prompts = 0
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    creates++
    return route.fulfill({ status: 400, json: {} })
  })
  await page.route(
    (url: URL) => url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && /\/prompt_async$/.test(url.pathname),
    (route) => {
      prompts++
      return route.fulfill({ status: 204 })
    },
  )

  await page.goto("/v2.html")
  await openProjectHome(page)
  const draft = page.locator('textarea[data-slot="draft"]')
  const text = "keep this draft"
  await draft.fill(text)
  await page.locator('[data-action="send-message"]').click()
  await expect.poll(() => creates).toBe(1)
  await expect(page.locator('[data-slot="send-error"]')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await expect(draft).toHaveValue(text)
  expect(prompts).toBe(0)

  // Opening history must neither fabricate a session nor clear the draft.
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await openHistory(page)
  await expect(page.locator(".workbench-island [data-session-id]")).toHaveCount(fixture.sessions.length)
  await page.keyboard.press("Escape")
  await expect(draft).toHaveValue(text)
})

test("a new-session draft survives workspace switches and a reload without creating a session", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  let creates = 0
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    creates++
    return route.fulfill({ status: 503, json: {} })
  })

  await page.goto("/v2.html")
  await openProjectHome(page)
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  const draft = page.locator('textarea[data-slot="draft"]')
  const text = "owner-scoped draft\nnext line"
  await draft.fill(text)

  await page.reload()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await expect(draft).toHaveValue(text)
  expect(creates).toBe(0)

  await page.locator('[data-rail-owner="companion_v2"]').click()
  const daily = page.locator(".daily-conversation textarea")
  await expect(daily).toHaveValue("")
  await daily.fill("chat draft")
  await openProjectHome(page)
  await expect(draft).toHaveValue(text)
  expect(creates).toBe(0)
})

test("a rejected prompt after create reports the send error and keeps the draft", async ({ page }) => {
  const created = {
    id: "ses_v2_prompt_failed",
    slug: "prompt-failed",
    projectID: fixture.project.id,
    directory: fixture.directory,
    mode: "code",
    title: "Prompt failed",
    version: "dev",
    time: createdAt,
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let creates = 0
  let prompts = 0
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    creates++
    return route.fulfill({ json: created })
  })
  await page.route(api(`/session/${created.id}`), (route) => route.fulfill({ json: created }))
  await page.route(api(`/session/${created.id}/prompt_async`), (route) => {
    prompts++
    return route.fulfill({ status: 400, json: {} })
  })

  await page.goto("/v2.html")
  await openProjectHome(page)
  const text = "send me"
  await page.locator('textarea[data-slot="draft"]').fill(text)
  await page.locator('[data-action="send-message"]').click()
  await expect.poll(() => prompts).toBe(1)
  expect(creates).toBe(1)
  await expect(page.locator('[data-component="session-reader"]')).toBeVisible()
  await expect(page.locator('[data-slot="send-error"]')).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await expect(page.locator('textarea[data-slot="draft"]')).toHaveValue(text)
})

test("a non-Git global project lists old sessions but offers no broken new-session", async ({ page }) => {
  const globalProject = { id: "global", worktree: "/", name: "global", time: createdAt }
  const loose = {
    id: "ses_v2_loose",
    slug: "loose",
    projectID: "global",
    directory: "C:/RedCode/LooseNotes",
    title: "Loose notes",
    version: "dev",
    time: createdAt,
  }
  await mockRedCodeServer(page, { ...fixture, project: globalProject, sessions: [loose], pageMessages })

  // global 聚合多个目录，侧栏只提供工作区入口，不把根目录当成可新建的项目。
  await page.goto("/v2.html")
  await page.locator('#gui-v2-rail a[href="#code"]').click()
  await expect(page.locator('main[data-workspace="code"] [data-state="empty"]')).toBeVisible()
  await expect(page.locator('main textarea[data-slot="draft"]')).toHaveCount(0)
  await openHistory(page)
  await expect(page.locator(`[data-session-id="${loose.id}"] a`)).toBeVisible()
  const create = page.locator('[data-action="new-session"], [data-action="rail-new"], [data-action="project-new"]')
  await expect(create).toHaveCount(0)
  await page.locator(`[data-session-id="${loose.id}"] a`).click()
  // reader 显示会话真正保存的目录，而不是 global sentinel 的 "/"。
  await expect(page.locator('[data-slot="session-directory"]')).toHaveText(loose.directory)
})

test("re-entering an existing session uses the server row identity, not the stale list cache", async ({ page }) => {
  const identity = {
    id: "ses_v2_identity",
    slug: "identity",
    projectID: fixture.project.id,
    directory: fixture.directory,
    mode: "code",
    title: "Plan session",
    version: "dev",
    agent: "plan",
    model: { id: "claude-opus-4-6", providerID: "redcode", variant: "max" },
    time: createdAt,
  }
  // 列表缓存是上次打开时的旧身份；重进会话必须用 session.get 的服务端最新行。
  const stale = {
    ...identity,
    title: "Stale title",
    agent: "build",
    model: { id: "claude-opus-4-6", providerID: "redcode" },
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "GET") return route.fallback()
    return route.fulfill({ json: [stale, ...fixture.sessions] })
  })
  await page.route(api(`/session/${identity.id}`), (route) => route.fulfill({ json: identity }))
  // 发送本身由 reader 负责；这里只校验宿主传进去的是服务端最新身份。
  let posted: Record<string, unknown> | undefined
  await page.route(api(`/session/${identity.id}/prompt_async`), (route) => {
    posted = route.request().postDataJSON()
    return route.fulfill({ status: 400, json: {} })
  })

  await page.goto("/v2.html")
  await openProjectHome(page)
  await openHistory(page)
  await page.locator(`[data-session-id="${identity.id}"] a`).click()
  await expect(page.locator("main h1")).toHaveText(identity.title)
  await page.locator("main textarea").fill("keep the plan identity")
  await page.locator('[data-action="send-message"]').click()
  await expect(page.locator('[data-slot="send-error"]')).toBeVisible()
  expect(posted).toMatchObject({
    agent: "plan",
    model: { providerID: "redcode", modelID: "claude-opus-4-6" },
    variant: "max",
  })
})

test("reading a historical row stays anchored when content above it expands", async ({ page }) => {
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: (id, limit, before) => pageMessages(id, Math.min(10, limit), before),
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const viewport = page.locator('[data-slot="viewport"]')
  const rows = viewport.locator('[data-slot="row"]')
  const reading = rows.nth(4)
  await expect(reading).toBeAttached()
  await reading.evaluate((row) => {
    const viewport = row.closest<HTMLElement>('[data-slot="viewport"]')!
    viewport.scrollTop += row.getBoundingClientRect().top - viewport.getBoundingClientRect().top + 12
  })
  // The reader saves its anchor after scroll settles, then observes a later layout change.
  await page.waitForTimeout(220)
  const offset = () => reading.evaluate((row) =>
    row.getBoundingClientRect().top - row.closest('[data-slot="viewport"]')!.getBoundingClientRect().top,
  )
  const before = await offset()
  await rows.first().evaluate((row) => { (row as HTMLElement).style.paddingBottom = "220px" })
  await expect.poll(async () => Math.abs((await offset()) - before)).toBeLessThan(2)
})

test("inline review carries source ranges and the selected snapshot into the originating conversation", async ({
  page,
}, info) => {
  const warnings: string[] = []
  page.on("console", (message) => {
    if (message.text().includes("computations created outside")) warnings.push(message.text())
  })
  const session = fixture.sourceID
  const path = "main.ts"
  const url = `/v2.html#code/${fixture.project.id}/${session}`
  const file = { file: path, additions: 1, deletions: 1, status: "modified" }
  const source = "alpha\nbeta\ngamma"
  const snapshot = "@@ -12 +29 @@\n-historical value\n+snapshot value"
  const reads: Array<string | null> = []
  type InputPart = { id: string; type: string; text?: string; metadata?: { RedCodeComment?: { comment: string } } }
  let submitted: { messageID: string; parts: InputPart[] } | undefined
  const receipt = () => ({
    info: { ...pageMessages(session, 1).items[0]!.info, id: submitted!.messageID, role: "user", sessionID: session },
    parts: submitted!.parts.map((part) => ({ ...part, messageID: submitted!.messageID, sessionID: session })),
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/file"), (route) => route.fulfill({ json: [{ type: "file", name: path, path }] }))
  await page.route(api("/file/content"), (route) => route.fulfill({ json: { type: "text", content: source } }))
  await page.route(api("/find/file"), (route) => route.fulfill({ json: ["helper.ts"] }))
  await page.route(api("/vcs/diff"), (route) =>
    route.fulfill({ json: [{ ...file, patch: "@@ -1 +1 @@\n-old live\n+live value" }] }),
  )
  await page.route(api(`/session/${session}/diff`), (route) => {
    const params = new URL(route.request().url()).searchParams
    reads.push(params.get("file"))
    return route.fulfill({ json: [params.get("file") === path ? { ...file, patch: snapshot } : file] })
  })
  await page.route(api(`/session/${session}/prompt_async`), (route) => {
    submitted = route.request().postDataJSON()
    return route.fulfill({ status: 204 })
  })
  await page.route(
    (u) => u.pathname.startsWith(`/session/${session}/message/`),
    (route) =>
      submitted && new URL(route.request().url()).pathname.endsWith(submitted.messageID)
        ? route.fulfill({ json: receipt() })
        : route.fallback(),
  )
  await page.route(api(`/session/${session}/message`), (route) =>
    submitted ? route.fulfill({ json: [receipt()] }) : route.fallback(),
  )

  await page.goto(url)
  const panel = page.locator('[data-component="project-panel"][data-tab="files"]')
  const changes = page.locator('[data-component="project-panel"][data-tab="changes"]')
  const composer = page.locator(".session-reader-composer")
  await page.locator('[data-action="rail-project"]').click()
  await panel.locator('[data-action="project-panel-file"]').click()
  await panel.locator('[data-line="2"]').click()
  await panel.locator('[data-line="3"]').click({ modifiers: ["Shift"] })
  const editor = panel.locator('[data-slot="line-comment-textarea"]')
  await editor.fill("review the range @help")
  await panel.locator('[data-slot="line-comment-mention-item"]').click()
  await expect(editor).toHaveValue("review the range @helper.ts ")
  await panel.getByRole("button", { name: "Save", exact: true }).click()
  await expect(composer).toContainText("main.ts:2–3")
  const capsule = page.locator('[data-component="reader-capsules"]')
  await expect(capsule).toBeVisible()
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible())) await capsule.locator('[data-action="open-capsules"]').click()
  await capsule.locator('[data-tab="review"]').click()
  await expect(page.locator('[data-action="project-panel"], [data-action^="project-panel-tab-"]')).toHaveCount(0)
  await expect(panel.locator('[data-slot="change-scope"]')).toHaveCount(0)
  await expect(changes.locator('[data-slot="file-view"]')).toHaveCount(0)
  await changes.locator('[data-action="project-panel-change"]').click()
  await changes.getByRole("button", { name: "Comment on line 1 · After", exact: true }).click()
  await changes.locator('[data-slot="line-comment-textarea"]').fill("temporary note")
  await changes.getByRole("button", { name: "Save", exact: true }).click()
  await composer.locator("li").filter({ hasText: "temporary note" }).getByRole("button", { name: "Remove" }).click()
  await changes.locator('[data-slot="change-scope"]').locator('[data-change-scope="session"]').click()
  await changes.locator('[data-action="project-panel-change"]').click()
  await expect(changes).toContainText("historical value")
  await changes.locator('[data-side="deletions"][data-line="12"]').click()
  await changes.locator('[data-slot="line-comment-textarea"]').fill("why was this removed?")
  await changes.getByRole("button", { name: "Save", exact: true }).click()

  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.targetID}`)
  await expect(page.locator('[data-component="session-reader"]')).toBeVisible()
  await expect(composer.locator('[data-slot="review-comments"]')).toHaveCount(0)
  await page.goto(url)
  await page.reload()
  await expect(composer.locator("li")).toHaveCount(2)
  await composer.getByRole("button", { name: /main.ts:12/ }).click()
  await expect(changes.locator('[data-line="12"]')).toBeFocused()
  await changes.getByRole("button", { name: "Edit", exact: true }).click()
  await changes.locator('[data-slot="line-comment-textarea"]').fill("retain the historical value")
  if (process.env.REDCODE_E2E_CAPTURE_REVIEW === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-short-review.png"), animations: "disabled" })
  }
  await changes.getByRole("button", { name: "Save", exact: true }).click()
  await composer.locator('[data-action="send-message"]').click()
  await expect.poll(() => submitted?.parts.length).toBe(4)
  expect(submitted!.parts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "file", filename: "helper.ts" }),
      expect.objectContaining({ type: "file", url: expect.stringMatching(/main\.ts\?start=2&end=3$/) }),
      expect.objectContaining({
        type: "text",
        metadata: {
          RedCodeComment: expect.objectContaining({ comment: "review the range @helper.ts", origin: "file" }),
        },
      }),
      expect.objectContaining({
        type: "text",
        text: expect.stringContaining("historical value"),
        metadata: {
          RedCodeComment: expect.objectContaining({
            comment: "retain the historical value",
            preview: "historical value",
            revision: { source: "session", side: "deletions" },
          }),
        },
      }),
    ]),
  )
  await expect(composer.locator('[data-slot="unconfirmed"]')).toHaveCount(0)
  expect(reads).toContain(path)
  await page.reload()
  await expect(page.locator('[data-slot="sent-review-comment"]')).toHaveCount(2)
  await expect(page.locator('[data-slot="sent-review-comment"]').last()).toContainText("retain the historical value")
  expect(warnings).toEqual([])
})
