// 会话级动作：重命名、分享、删除都按真实方法、路径和请求体断言。
import { expect, test, type Page } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const id = fixture.sourceID
const directory = fixture.directory
const session = fixture.sessions.find((item) => item.id === id)!

type Part = { type: string; text?: string }
type Row = { info: { id: string; role: "user" | "assistant"; time: { created: number } }; parts: Part[] }

const loaded = ((fixture.messages[id] ?? []).slice(0, 4) as unknown as Row[]).slice()

type Call = { method: string; path: string; body?: unknown }

async function open(page: Page, options: { calls: Call[]; fail?: "update" | "share" | "delete" }) {
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: loaded }),
  })
  let title = session.title
  let shared = false
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}`,
    async (route) => {
      const method = route.request().method()
      if (method === "PATCH") {
        const body = route.request().postDataJSON() as { title?: string }
        options.calls.push({ method, path: "update", body })
        if (options.fail === "update") return json(route, { error: { message: "nope" } }, 500)
        if (body.title) title = body.title
        return json(route, { ...session, title })
      }
      if (method === "DELETE") {
        options.calls.push({ method, path: "delete" })
        if (options.fail === "delete") return json(route, { error: { message: "nope" } }, 500)
        return json(route, true)
      }
      return json(route, { ...session, title, ...(shared ? { share: { url: "https://example.test/s/1" } } : {}) })
    },
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}/share`,
    async (route) => {
      const method = route.request().method()
      options.calls.push({ method, path: "share" })
      if (options.fail === "share") return json(route, { error: { message: "nope" } }, 500)
      shared = method === "POST"
      return json(route, { ...session, title, ...(shared ? { share: { url: "https://example.test/s/1" } } : {}) })
    },
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${id}`)
  const reader = page.locator('main [data-component="session-reader"]')
  await expect(reader.locator('[data-slot="row"]').first()).toBeVisible()
  return page.locator('[data-slot="session-menu"]')
}

test("renaming a session updates the title through the real patch", async ({ page }) => {
  const calls: Call[] = []
  const menu = await open(page, { calls })
  await menu.locator('[data-action="session-menu"]').click()
  await menu.locator('[data-action="session-rename"]').click()
  const input = menu.locator('[data-slot="session-rename-input"]')
  await input.fill("  Renamed by test  ")
  await menu.locator('[data-action="session-rename-save"]').click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toMatchObject({ method: "PATCH", path: "update", body: { title: "Renamed by test" } })
  await expect(page.locator(".gui-v2-title")).toHaveText("Renamed by test")
})

test("sharing shows the link and the menu offers to stop sharing", async ({ page }) => {
  const calls: Call[] = []
  const menu = await open(page, { calls })
  await menu.locator('[data-action="session-menu"]').click()
  await menu.locator('[data-action="session-share"]').click()
  await expect(menu.locator('[data-slot="share-confirm"]')).toBeVisible()
  expect(calls).toHaveLength(0)
  await page.keyboard.press("Escape")
  await expect(menu.locator('[data-action="session-menu"]')).toBeFocused()
  expect(calls).toHaveLength(0)
  await menu.locator('[data-action="session-menu"]').click()
  await menu.locator('[data-action="session-share"]').click()
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", {
    configurable: true, value: { writeText: async () => { throw new Error("denied") } },
  }))
  await menu.locator('[data-action="confirm-share"]').click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toMatchObject({ method: "POST", path: "share" })
  const link = menu.locator('[data-slot="session-share-link"]')
  await expect(link).toContainText(/Copy failed|复制失败/)
  await page.evaluate(() => Object.defineProperty(navigator, "clipboard", { value: { writeText: async () => {} } }))
  await menu.locator('[data-action="copy-share"]').click()
  await expect(link).toContainText(/Link copied|链接已复制/)
  expect(calls).toHaveLength(1)
  await expect(page.locator('[data-slot="session-share-link"]')).toContainText("https://example.test/s/1")
  await menu.locator('[data-action="session-share"]').click()
  await expect.poll(() => calls.map((call) => call.method)).toEqual(["POST", "DELETE"])
  await menu.locator('[data-action="session-menu"]').click()
  await menu.locator('[data-action="session-share"]').click()
  await menu.locator('[data-action="confirm-share"]').click()
  await expect.poll(() => calls.map((call) => call.method)).toEqual(["POST", "DELETE", "POST"])
})

test("clicking outside or tabbing away dismisses the session menu and resets delete confirmation", async ({ page }) => {
  const calls: Call[] = []
  const menu = await open(page, { calls })
  const trigger = menu.locator('[data-action="session-menu"]')
  const remove = menu.locator('[data-action="session-delete"]')
  await trigger.click()
  await remove.click()
  await expect(remove).toHaveAttribute("data-confirm", "")
  await page.keyboard.press("Escape")
  await expect(trigger).toBeFocused()
  await trigger.click()
  await expect(remove).not.toHaveAttribute("data-confirm", "")
  await remove.click()
  await page.locator(".gui-v2-title").click()
  await expect(menu.getByRole("menu")).toBeHidden()

  await trigger.click()
  await expect(remove).toBeVisible()
  await expect(remove).not.toHaveAttribute("data-confirm", "")
  await page.keyboard.press("Shift+Tab")
  await expect(menu.getByRole("menu")).toBeHidden()
  expect(calls).toHaveLength(0)
})

test("deleting takes two clicks and returns to the session list", async ({ page }) => {
  const calls: Call[] = []
  const menu = await open(page, { calls })
  await menu.locator('[data-action="session-menu"]').click()
  const remove = menu.locator('[data-action="session-delete"]')
  await remove.click()
  await expect(remove).toHaveAttribute("data-confirm", "")
  expect(calls).toHaveLength(0)
  await remove.click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]).toMatchObject({ method: "DELETE", path: "delete" })
  // 回到项目页，URL 里不再带这条会话。
  await expect.poll(() => page.url()).not.toContain(id)
})

test("a rejected rename keeps the old title and explains", async ({ page }) => {
  const calls: Call[] = []
  const menu = await open(page, { calls, fail: "update" })
  const before = await page.locator(".gui-v2-title").textContent()
  await menu.locator('[data-action="session-menu"]').click()
  await menu.locator('[data-action="session-rename"]').click()
  await menu.locator('[data-slot="session-rename-input"]').fill("Should fail")
  await menu.locator('[data-action="session-rename-save"]').click()
  await expect(page.locator('[data-slot="session-menu-error"]')).toBeVisible()
  await expect(page.locator(".gui-v2-title")).toHaveText(before ?? "")
})

test("holding Enter or double clicking delete never supplies the second confirmation", async ({ page }) => {
  const calls: Call[] = []
  const menu = await open(page, { calls })
  const remove = menu.locator("[data-action=session-delete]")
  await menu.locator("[data-action=session-menu]").click()
  await remove.dblclick()
  await expect(remove).toHaveAttribute("data-confirm", "")
  await page.keyboard.press("Shift+Tab")
  await expect(remove).not.toHaveAttribute("data-confirm", "")
  await remove.focus()
  await page.keyboard.down("Enter")
  await page.keyboard.down("Enter")
  await page.keyboard.up("Enter")
  await expect(remove).toHaveAttribute("data-confirm", "")
  expect(calls).toEqual([])
  await page.keyboard.press("Enter")
  await expect.poll(() => calls.map((c) => c.method)).toEqual(["DELETE"])
})
