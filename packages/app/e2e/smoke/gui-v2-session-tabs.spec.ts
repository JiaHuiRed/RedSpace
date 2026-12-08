import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const redspace = { ...fixture.project, name: "RedSpace" }
const sprm = { ...fixture.project, id: "proj_smoke_sprm", worktree: "D:/Work/SuperRedMon", name: "SPRM" }
const a = { ...fixture.sessions[0]!, title: "Review the V2 conversation layout" }
const b = { ...fixture.sessions[1]!, title: "Polish the Bamboo Pavilion", projectID: sprm.id, directory: sprm.worktree }
const c = { ...a, id: "ses_smoke_third", title: "Compare the conversation draft", slug: "third" }
const to = (row: typeof a) => `#code/${row.projectID}/${row.id}`
const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

test("open conversations switch across workspaces, keep drafts, and fit narrow windows", async ({ page }, info) => {
  await page.setViewportSize({ width: 1320, height: 840 })
  await mockRedCodeServer(page, { ...fixture, project: redspace, sessions: [a, b, c], pageMessages })
  await page.route(api("/project"), (route) => route.fulfill({ json: [redspace, sprm] }))
  const destructive: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === "DELETE" || path.endsWith("/abort")) destructive.push(path)
  })

  const tabs = page.getByRole("navigation", { name: "Open conversations" })
  const heading = page.locator("main h1")
  const draft = page.locator('main [data-component="session-reader"] textarea')
  await page.goto(`/v2.html${to(a)}`)
  await expect(heading).toHaveText(a.title)
  await expect(tabs).toHaveCount(0)
  await draft.fill("Draft for RedSpace")

  await page.evaluate((hash) => {
    location.hash = hash
  }, to(b))
  await expect(heading).toHaveText(b.title)
  await expect(tabs.getByRole("link", { name: `SPRM · ${b.title}` })).toHaveAttribute("aria-current", "page")
  await draft.fill("Draft for SPRM")

  await tabs.getByRole("link", { name: `RedSpace · ${a.title}` }).click()
  await expect(heading).toHaveText(a.title)
  await expect(draft).toHaveValue("Draft for RedSpace")
  await tabs.getByRole("link", { name: `SPRM · ${b.title}` }).click()
  await expect(draft).toHaveValue("Draft for SPRM")
  await page.evaluate(() => {
    document.documentElement.dataset.colorScheme = "dark"
  })
  await page.screenshot({ path: info.outputPath("session-tabs.png") })

  await page.evaluate((hash) => {
    location.hash = hash
  }, to(c))
  await expect(heading).toHaveText(c.title)
  await expect(tabs.getByRole("link", { name: `RedSpace · ${c.title}` })).toBeVisible()

  await page.setViewportSize({ width: 420, height: 760 })
  await expect(tabs.getByRole("link", { name: `RedSpace · ${c.title}` })).toHaveAttribute("aria-current", "page")
  const more = tabs.getByRole("button", { name: /More/ })
  await expect(more).toBeVisible()
  await more.click()
  await tabs.getByRole("link", { name: `SPRM · ${b.title}` }).click()
  await expect(heading).toHaveText(b.title)
  await expect(draft).toHaveValue("Draft for SPRM")
  await expect(more).toHaveAttribute("aria-expanded", "false")

  await page.reload()
  await expect(heading).toHaveText(b.title)
  await expect(tabs).toBeVisible()
  await tabs.getByRole("button", { name: `Close tab: SPRM · ${b.title}` }).click()
  await expect(heading).toHaveText(c.title)
  await expect(tabs.getByRole("link", { name: `SPRM · ${b.title}` })).toHaveCount(0)

  await page.evaluate((hash) => {
    location.hash = hash
  }, to(b))
  await expect(draft).toHaveValue("Draft for SPRM")
  expect(destructive).toEqual([])
})

test("tab context menu renames the correct worktree without navigating", async ({ page }, info) => {
  await page.setViewportSize({ width: 1320, height: 840 })
  await mockRedCodeServer(page, { ...fixture, project: redspace, sessions: [a, b], pageMessages })
  await page.route(api("/project"), (route) => route.fulfill({ json: [redspace, sprm] }))
  const saved = new Map([[a.id, a], [b.id, b]])
  const updates: Array<{ id: string; directory: string | null; title: string }> = []
  for (const row of [a, b]) {
    await page.route(api(`/session/${row.id}`), (route) => {
      const request = route.request()
      if (request.method() === "PATCH") {
        const { title } = request.postDataJSON()
        updates.push({ id: row.id, directory: new URL(request.url()).searchParams.get("directory"), title })
        saved.set(row.id, { ...row, title })
      }
      return route.fulfill({ json: saved.get(row.id) })
    })
  }
  const goto = (row: typeof a) => page.evaluate((hash) => (location.hash = hash), to(row))
  const heading = page.locator("main h1")
  const tabs = page.getByRole("navigation", { name: "Open conversations" })
  const active = tabs.getByRole("link", { name: `SPRM · ${b.title}` })
  const other = tabs.getByRole("link", { name: `RedSpace · ${a.title}` })

  await page.goto(`/v2.html${to(a)}`)
  await expect(heading).toHaveText(a.title)
  await goto(b)
  await expect(heading).toHaveText(b.title)
  await page.evaluate(() => { document.documentElement.dataset.colorScheme = "dark" })
  await page.evaluate(() => {
    window.addEventListener("contextmenu", (event) => {
      document.body.dataset.tabContextPrevented = String(event.defaultPrevented)
    })
  })
  await other.click({ button: "right" })
  await expect(page.locator("body")).toHaveAttribute("data-tab-context-prevented", "true")
  await expect(tabs.getByRole("menuitem", { name: "Rename" })).toBeFocused()
  await page.screenshot({ path: info.outputPath("session-tab-rename.png") })
  await tabs.getByRole("menuitem", { name: "Rename" }).click()
  const input = tabs.getByRole("textbox", { name: "Rename" })
  await expect(input).toBeFocused()
  await expect(input).toHaveValue(a.title)
  await input.fill("  RedSpace UI checks  ")
  await input.press("Enter")
  const renamed = tabs.getByRole("link", { name: "RedSpace · RedSpace UI checks" })
  await expect(renamed).toBeVisible()
  await expect(heading).toHaveText(b.title)
  expect(updates).toEqual([{ id: a.id, directory: a.directory, title: "RedSpace UI checks" }])

  await active.focus()
  await active.press("Shift+F10")
  await tabs.getByRole("menuitem", { name: "Rename" }).press("Enter")
  await input.fill("Discard this")
  await input.press("Escape")
  await expect(input).toHaveCount(0)
  await expect(active).toBeFocused()
  expect(updates).toHaveLength(1)

  await active.click({ button: "right" })
  await tabs.getByRole("menuitem", { name: "Rename" }).click()
  await input.fill("Bamboo Pavilion final")
  await input.press("Enter")
  await expect(heading).toHaveText("Bamboo Pavilion final")
  await expect(tabs.getByRole("link", { name: "SPRM · Bamboo Pavilion final" })).toBeVisible()
  await renamed.click()
  await expect(heading).toHaveText("RedSpace UI checks")
  await page.reload()
  await expect(heading).toHaveText("RedSpace UI checks")
  expect(updates[1]).toEqual({ id: b.id, directory: b.directory, title: "Bamboo Pavilion final" })
})
