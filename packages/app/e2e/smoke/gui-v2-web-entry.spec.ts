import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"
import { returnToV1FromSettings } from "./gui-v2-settings.fixture"

test.use({ trace: "off" })

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
const shell = '[data-component="gui-v2"]'
const encoded = (directory: string) => Buffer.from(directory).toString("base64url")

test("the Web root opens V2 and explicit V1 keeps its own links on reload", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/")
  await expect(page.locator(shell)).toBeVisible()
  await returnToV1FromSettings(page)
  await expect(page.locator('[data-component="home-dashboard"]')).toBeVisible({ timeout: 30_000 })
  await expect(page).toHaveURL(/\/v1\/?$/)
  await page.locator('header [data-mode="chat"]').click()
  await expect(page.locator('header [data-mode="chat"]')).toHaveAttribute("aria-current", "page")
  await expect(page).toHaveURL(/\/v1\/chat$/)

  await page.goto(`/v1/${encoded(fixture.directory)}/session/${fixture.sourceID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible({ timeout: 30_000 })
  await page.reload()
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible()
  await expect(page.locator(shell)).toHaveCount(0)
})

test("an old session URL resolves server ownership and consumes its token only once", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const directory = "E:\\开发\\工作树"
  const session = { ...fixture.sessions[0]!, directory, parentID: fixture.targetID, title: "Old worktree conversation" }
  const ticket = Buffer.from(`smoke:${crypto.randomUUID()}`).toString("base64")
  const requests: Array<{ directory: string | null; authorized: boolean }> = []
  await page.route(api(`/session/${session.id}`), async (route) => {
    requests.push({
      directory:
        route.request().headers()["x-redcode-directory"] ?? new URL(route.request().url()).searchParams.get("directory"),
      authorized: (await route.request().headerValue("authorization")) === `Basic ${ticket}`,
    })
    await route.fulfill({ json: session })
  })
  await page.goto(`/${encoded(directory)}/session/${session.id}?auth_token=${encodeURIComponent(ticket)}&keep=1`)
  await expect(page.getByRole("heading", { name: session.title })).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`/\\?keep=1#code/${fixture.project.id}/${session.id}$`))
  expect(requests[0]?.authorized).toBe(true)
  expect(decodeURIComponent(requests[0]!.directory ?? "")).toBe(directory)
  const beforeReload = requests.length
  await page.reload()
  await expect(page.getByRole("heading", { name: session.title })).toBeVisible()
  const reloaded = requests.slice(beforeReload)
  expect(reloaded.length).toBeGreaterThan(0)
  expect(reloaded.some((request) => request.authorized)).toBe(false)
})

test("old Chat URLs preserve a named companion and report an unavailable session in place", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const companion = { id: "legacy_companion", name: "Maple", directory: fixture.directory, soulID: "maple" }
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  const chat = {
    ...fixture.sessions[0]!,
    title: "Old Chat conversation",
    mode: "chat",
    companionID: companion.id,
  }
  await page.route(api(`/session/${chat.id}`), (route) => route.fulfill({ json: chat }))

  await page.goto(`/chat?companion=${companion.id}`)
  await expect(page).toHaveURL(new RegExp(`#chat/${companion.id}$`))
  await expect(page.locator('main[data-workspace="chat"]')).toBeVisible()
  await page.goto(`/${encoded(chat.directory)}/session/${chat.id}`)
  await expect(page).toHaveURL(new RegExp(`#chat/${companion.id}/${chat.id}$`))
  await expect(page.getByRole("heading", { name: chat.title })).toBeVisible()

  const missing = `/${encoded(chat.directory)}/session/ses_deleted`
  await page.route(api("/session/ses_deleted"), (route) => route.fulfill({ status: 404, json: {} }))
  await page.goto(missing)
  await expect(page.getByRole("alert")).toContainText("not available in this workspace")
  expect(new URL(page.url()).pathname).toBe(missing)
  await expect(page.locator("main textarea")).toHaveCount(0)
})

test("an old session link stays put through authentication and a refused read", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const session = fixture.sessions[0]!
  const username = "smoke-user"
  const password = crypto.randomUUID()
  const auth = `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`
  let allowed = false
  await page.route(api(`/session/${session.id}`), async (route) => {
    if ((await route.request().headerValue("authorization")) !== auth)
      return route.fulfill({ status: 401, body: "" })
    if (!allowed) return route.fulfill({ status: 403, json: {} })
    return route.fulfill({ json: session })
  })
  const oldPath = `/${encoded(session.directory)}/session/${session.id}`
  await page.goto(oldPath)
  await page.getByLabel("Username").fill(username)
  await page.getByLabel("Password").fill(password)
  await page.getByRole("button", { name: "Sign in" }).click()
  await expect(page.getByRole("alert")).toContainText("Could not open")
  expect(new URL(page.url()).pathname).toBe(oldPath)
  await expect(page.locator("main textarea")).toHaveCount(0)
  allowed = true
  await page.getByRole("button", { name: "Retry" }).click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${session.id}$`))
  await expect(page.getByRole("heading", { name: session.title })).toBeVisible()
})
