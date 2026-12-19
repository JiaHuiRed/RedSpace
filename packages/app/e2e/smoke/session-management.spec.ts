import { expect, test } from "@playwright/test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"
import { openSettings } from "./gui-v2-settings.fixture"

const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

test("Chat renames, archives and restores conversations, and switches partner from an open conversation", async ({
  page,
}) => {
  const profiles = ["Luna", "Mei"].map((name) => ({
    id: name,
    name,
    directory: fixture.directory,
    soulID: name,
    createdAt: 1,
    files: 0,
    timezone: "UTC",
    warnings: [],
  }))
  const chat = {
    ...fixture.sessions[0]!,
    id: "ses_history_luna",
    title: "Initial name",
    mode: "chat",
    companionID: "Luna",
    soul: "Luna",
    time: { created: 1, updated: 2, archived: undefined as number | undefined },
  }
  const other = { ...chat, id: "ses_history_mei", title: "Other conversation", companionID: "Mei", soul: "Mei" }
  const sessions = [chat, other]
  const patches: unknown[] = []
  let failRename = true
  await mockRedCodeServer(page, { ...fixture, sessions, pageMessages: () => ({ items: [] }) })
  await page.route(
    (url) => url.port === port,
    async (route) => {
      const request = route.request()
      const { pathname, searchParams } = new URL(request.url())
      if (request.method() === "OPTIONS") return route.fallback()
      if (pathname === "/companion") return route.fulfill({ json: profiles })
      const detail = profiles.find((p) => pathname === "/companion/" + p.id)
      if (detail)
        return route.fulfill({
          json: { profile: detail, paths: { directory: detail.directory, memory: detail.directory + "/MEMORY.md" } },
        })
      const soul = profiles.find((p) => pathname === "/soul/" + p.soulID)
      if (soul) return route.fulfill({ json: { id: soul.soulID, name: soul.name } })
      if (pathname === "/experimental/session") {
        return route.fulfill({
          json: sessions.filter(
            (s) =>
              s.companionID === searchParams.get("companionID") &&
              (s.time.archived !== undefined) === (searchParams.get("archivedOnly") === "true"),
          ),
        })
      }
      if (pathname === "/session/" + chat.id && request.method() === "PATCH") {
        const patch = request.postDataJSON()
        patches.push(patch)
        if (patch.title && failRename) return route.fulfill({ status: 503, json: { message: "Write failed" } })
        if (patch.title) chat.title = patch.title
        if (patch.time) chat.time.archived = patch.time.archived
        if (patch.unarchive) chat.time.archived = undefined
        return route.fulfill({ json: chat })
      }
      return route.fallback()
    },
  )
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto("/v2.html#chat/Luna")
  const recent = page.locator(".gui-v2-companion-recents-cards")
  await recent.getByRole("link", { name: /Initial name/ }).click()
  await expect(page).toHaveURL(/#chat\/Luna\/ses_history_luna$/)
  const title = page.locator(".gui-v2-title")
  await expect(title).toHaveText("Initial name")

  const menu = page.locator('[data-slot="session-menu"]')
  const settings = await openSettings(page)
  await expect(settings).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(settings).toBeHidden()
  await expect(page).toHaveURL(/#chat\/Luna\/ses_history_luna$/)
  await menu.locator('[data-action="session-menu"]').click()
  await expect(menu.locator('[data-action="session-rename"]')).toBeVisible()
  await expect(menu.getByRole("menuitem", { name: /settings|设置/i })).toHaveCount(0)
  await menu.locator('[data-action="session-rename"]').click()
  const input = menu.locator('[data-slot="session-rename-input"]')
  const save = menu.locator('[data-action="session-rename-save"]')
  await input.fill("Deployment notes")
  await save.click()
  await expect(menu.locator('[data-slot="session-menu-error"]')).toBeVisible()
  await expect(title).toHaveText("Initial name")
  await expect(input).toHaveValue("Deployment notes")
  expect(patches).toEqual([{ title: "Deployment notes" }])
  failRename = false
  await save.click()
  await expect(title).toHaveText("Deployment notes")
  expect(patches).toEqual([{ title: "Deployment notes" }, { title: "Deployment notes" }])

  // The island owns archive actions in V2. Re-enter through the archived list to
  // exercise the read-only reader and the actual unarchive request.
  await page.locator('.gui-v2-crumbs a[href="#chat/Luna"]').click()
  await expect(recent.getByRole("link", { name: /Deployment notes/ })).toBeVisible()
  const island = page.locator(".workbench-island")
  const row = island.locator(`[data-session-id="${chat.id}"]`)
  await island.locator('[data-action="music-toggle-mode"][aria-pressed="true"]').click()
  await island.locator('[data-island-tab="idle"]').click()
  await row.locator('[data-action="island-archive"]').click()
  await expect(row).toHaveCount(0)
  expect(patches[2]).toEqual({ time: { archived: expect.any(Number) } })
  await island.locator('[data-island-tab="archived"]').click()
  await row.getByRole("link", { name: /Deployment notes/ }).click()
  await expect(page).toHaveURL(/#chat\/Luna\/ses_history_luna$/)
  const archived = page.locator('[data-slot="archived-session"]')
  await expect(archived).toBeVisible()
  const draft = page.locator('textarea[data-slot="draft"]')
  await expect(draft).toHaveCount(0)
  await archived.getByRole("button").click()
  await expect(archived).toHaveCount(0)
  await expect(draft).toBeVisible()
  expect(patches.slice(3)).toEqual([{ unarchive: true }])

  await page.locator('[data-action="toggle-sidebar"]').click()
  await page.locator('[data-rail-owner="Mei"]').click()
  await expect(page).toHaveURL(/#chat\/Mei$/)
  await expect(recent.getByRole("link", { name: /Other conversation/ })).toBeVisible()
  await expect(recent.getByRole("link", { name: /Deployment notes/ })).toHaveCount(0)
  await page.locator('[data-rail-owner="Luna"]').click()
  await recent.getByRole("link", { name: /Deployment notes/ }).click()
  await expect(title).toHaveText("Deployment notes")
  await expect(draft).toBeVisible()
  await expect(archived).toHaveCount(0)
})

test("Chat filters loaded titles across pages and scopes message search to the opened session", async ({ page }) => {
  const profile = { id: "Luna", name: "Luna", directory: fixture.directory, soulID: "Luna" }
  const first = { ...fixture.sessions[0]!, title: "Recent conversation", mode: "chat", companionID: profile.id }
  const older = { ...first, id: "ses_old", title: "Spring notebook" }
  const cursor = "1700000000000:ses_last"
  const pages: (string | null)[] = []
  const queries: [string, string | null][] = []
  const messageID = "msg_match"
  const partID = "prt_match"
  const text = "A walk under cherry blossoms by the river."
  const message = {
    info: {
      id: messageID, sessionID: older.id, role: "user", time: { created: 1 }, agent: "build",
      model: { providerID: "redcode", modelID: "claude-opus-4-6" },
    },
    parts: [{ id: partID, messageID, sessionID: older.id, type: "text", text }],
  }
  await mockRedCodeServer(page, {
    ...fixture, sessions: [first, older],
    pageMessages: (id) => ({ items: id === older.id ? [message] : [] }),
  })
  await page.route((url) => url.port === port, (route) => {
    const { pathname, searchParams } = new URL(route.request().url())
    if (pathname === "/companion") return route.fulfill({ json: [profile] })
    if (pathname === "/experimental/session" && searchParams.get("companionID") === profile.id) {
      const after = searchParams.get("cursor")
      if (searchParams.get("limit") === "10") pages.push(after)
      return after === cursor
        ? route.fulfill({ json: [older] })
        : route.fulfill({ json: [first], headers: { "x-next-cursor": cursor, "access-control-expose-headers": "x-next-cursor" } })
    }
    if (pathname.endsWith("/query")) {
      queries.push([pathname, searchParams.get("q")])
      const hit = { sessionID: older.id, messageID, partID, createdAt: 1, role: "user", text, offset: 0 }
      return route.fulfill({ json: { results: [hit], scannedParts: 1 } })
    }
    return route.fallback()
  })
  await page.goto("/v2.html#chat/Luna")
  const list = page.locator(".gui-v2-companion-recents-cards")
  await list.waitFor()
  await expect(list.getByRole("link", { name: /Recent conversation/ })).toBeVisible()
  const filter = page.locator('[data-slot="session-filter"]')
  await filter.fill("spring")
  await expect(page.locator('[data-slot="session-filter-count"]')).toHaveText("0 / 1")
  expect(pages).toEqual([null])
  await page.locator('[data-action="more-companion-sessions"]').click()
  await expect(page.locator('[data-slot="session-filter-count"]')).toHaveText("1 / 2")
  await expect(list.getByRole("link")).toHaveCount(1)
  expect(pages).toEqual([null, cursor])
  expect(queries).toEqual([])
  await list.getByRole("link", { name: /Spring notebook/ }).click()
  await expect(page).toHaveURL(/#chat\/Luna\/ses_old$/)
  await page.locator('[data-action="toggle-session-search"]').click()
  const search = page.locator('[data-slot="session-search-input"]')
  await search.fill("cherry blossoms")
  await search.press("Enter")
  await page.locator(`[data-action="locate-search-hit"][data-message-id="${messageID}"]`).click()
  const match = page.locator(`[data-slot="viewport"] [data-part-id="${partID}"]`)
  await expect(match).toHaveAttribute("data-search-target", "")
  await expect(match).toBeInViewport()
  expect(queries).toEqual([["/session/ses_old/query", "cherry blossoms"]])
  await page.locator('.gui-v2-crumbs a[href="#chat/Luna"]').click()
  await expect(filter).toHaveValue("spring")
  await expect(filter).toBeFocused()
  await expect(list.getByRole("link", { name: /Spring notebook/ })).toBeVisible()
  expect(pages).toEqual([null, cursor])
})

test("Chat history finds a conversation beyond the first page, including by message", async ({ page }) => {
  test.skip(true, "V2 Chat 列表只筛选已加载的标题，正文检索仅限打开的会话，尚无 V1 跨会话翻页搜索消息入口")
  const profile = { id: "Luna", name: "Luna", directory: fixture.directory, soulID: "Luna" }
  const first = { ...fixture.sessions[0]!, title: "Recent conversation", mode: "chat", companionID: profile.id }
  const older = { ...first, id: "ses_old", title: "Spring notebook" }
  const cursor = "1700000000000:ses_last"
  const requests: string[] = []
  await mockRedCodeServer(page, { ...fixture, sessions: [first, older], pageMessages: () => ({ items: [] }) })
  await page.route(
    (url) => url.port === port,
    (route) => {
      const { pathname, searchParams } = new URL(route.request().url())
      if (pathname === "/companion") return route.fulfill({ json: [profile] })
      if (pathname === "/experimental/session") {
        const after = searchParams.get("cursor")
        requests.push(after ?? "")
        return after === cursor
          ? route.fulfill({ json: [older] })
          : route.fulfill({
              json: [first],
              headers: { "x-next-cursor": cursor, "access-control-expose-headers": "x-next-cursor" },
            })
      }
      if (pathname.endsWith("/query"))
        return route.fulfill({
          json: { results: pathname.includes("/ses_old/") ? [{ messageID: "msg_match" }] : [] },
        })
      return route.fallback()
    },
  )
  await page.goto("/v1/chat?companion=Luna")
  const rail = page.locator(".companion-rail")
  await expect(rail.getByRole("link", { name: "Recent conversation" })).toBeVisible()
  await expect(rail.getByText("Spring notebook")).toHaveCount(0)
  await rail.getByRole("button", { name: "Search chats" }).click()
  await rail.getByRole("searchbox").fill("cherry blossoms")
  await rail.getByRole("searchbox").press("Enter")
  await expect(rail.getByRole("link", { name: "Spring notebook" })).toBeVisible()
  expect(requests).toContain(cursor)
  await page.keyboard.press("Escape")
  await rail.getByRole("button", { name: "Load more" }).click()
  await rail.getByRole("link", { name: "Spring notebook" }).click()
  await expect(page).toHaveURL(new RegExp(base64Encode(fixture.directory) + "/session/ses_old$"))
})
