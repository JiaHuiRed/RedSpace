// 伙伴管理：目录页新建伙伴、条目内改名。
import { expect, test, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"

type Call = { method: string; path: string; body?: unknown }

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body ?? null),
  })
}

const companions = [
  { id: "comp_a", name: "Aster", directory: "C:/RedCode/companions/comp_a" },
  { id: "comp_b", name: "Beryl", directory: "C:/RedCode/companions/comp_b" },
]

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
  await expect(page.locator(".gui-v2-crumbs [aria-current=page]")).toHaveText("New")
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
  await row.locator('[data-action="companion-menu"]').click()
  await expect.poll(() => profileReads).toBeGreaterThan(0)
  const input = row.locator('[data-slot="companion-rename-input"]')
  await input.fill("Aster Prime")
  await row.locator('[data-action="companion-rename-save"]').click()
  await expect.poll(() => calls.length).toBe(1)
  expect(calls[0]!.method).toBe("PATCH")
  expect((calls[0]!.body as { name?: string }).name).toBe("Aster Prime")
  await expect(row.locator(".gui-v2-item-title")).toHaveText("Aster Prime")
})
