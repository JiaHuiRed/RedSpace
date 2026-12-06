// 工程终端：左栏入口、pty 创建与关闭、面板出现与收起。
import { expect, test, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const id = fixture.sourceID
const directory = fixture.directory
const session = fixture.sessions.find((item) => item.id === id)!

type Part = { type: string; text?: string }
type Row = { info: { id: string; role: "user" | "assistant"; time: { created: number } }; parts: Part[] }
const loaded = ((fixture.messages[id] ?? []).slice(0, 4) as unknown as Row[]).slice()

type Call = { method: string; path: string }

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: "application/json",
    headers: { "access-control-allow-origin": "*" },
    body: JSON.stringify(body ?? null),
  })
}

test("the rail opens a terminal, creates one pty, and closing it ends that pty", async ({ page }) => {
  const calls: Call[] = []
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: loaded }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}`,
    (route) => json(route, session),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/pty",
    async (route) => {
      calls.push({ method: route.request().method(), path: "/pty" })
      return json(route, { id: "pty_smoke", title: "V2" })
    },
  )
  await page.route(
    (url) => url.port === PORT && /^\/pty\/[^/]+\/connect-token$/.test(url.pathname),
    (route) => json(route, { error: { message: "no tickets in tests" } }, 404),
  )
  await page.route(
    (url) => url.port === PORT && /^\/pty\/[^/]+$/.test(url.pathname),
    async (route) => {
      const target = new URL(route.request().url())
      calls.push({ method: route.request().method(), path: target.pathname + target.search })
      if (route.request().method() === "DELETE") return json(route, true)
      return json(route, { id: "pty_smoke" })
    },
  )

  await page.goto(`/v2.html#code/${fixture.project.id}/${id}`)
  await expect(page.locator('main [data-component="session-reader"] [data-slot="row"]').first()).toBeVisible()

  await page.locator('[data-action="rail-terminal"]').click()
  const panel = page.locator('[data-slot="terminal"]')
  await expect(panel).toBeVisible()
  await expect.poll(() => calls.some((call) => call.method === "POST" && call.path === "/pty")).toBe(true)

  await panel.locator('[data-action="close-terminal"]').click()
  await expect(page.locator('[data-slot="terminal"]')).toHaveCount(0)
  // 关闭必须带上 directory，否则服务端按目录索引找不到这条 pty，shell 会残留。
  await expect
    .poll(() =>
      calls.some(
        (call) =>
          call.method === "DELETE" && call.path.startsWith("/pty/pty_smoke") && call.path.includes("directory="),
      ),
    )
    .toBe(true)
})
