// 工程终端：左栏入口、pty 创建与关闭、面板出现与收起。
import { expect, test, type Route } from "@playwright/test"
import { openV2RailTool } from "../utils/v2-rail"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const id = fixture.sourceID
const directory = fixture.directory
const worktree = directory + "/worktrees/terminal"
const session = { ...fixture.sessions.find((item) => item.id === id)!, directory: worktree }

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
  const other = { ...session, id: fixture.targetID, title: "Second session" }
  const calls: Call[] = []
  const received: string[] = []
  const lateCreate = Promise.withResolvers<void>()
  let requests = 0
  let wsURL: URL | undefined
  await page.routeWebSocket(
    (url) => url.pathname === "/pty/pty_live/connect",
    (socket) => {
      wsURL = new URL(socket.url())
      socket.onMessage((message) => {
        received.push(String(message))
        socket.send("echo: " + message)
      })
    },
  )
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory,
    project: { ...fixture.project, sandboxes: [worktree] },
    sessions: [session, other],
    pageMessages: () => ({ items: loaded }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}`,
    (route) => json(route, session),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${other.id}`,
    (route) => json(route, other),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/pty",
    async (route) => {
      calls.push({ method: route.request().method(), path: "/pty" })
      requests++
      expect(route.request().postDataJSON().cwd).toBe(worktree)
      if (requests === 2) await lateCreate.promise
      return json(route, { id: requests === 1 ? "pty_live" : "pty_late", title: "V2" })
    },
  )
  await page.route(
    (url) => url.port === PORT && /^\/pty\/[^/]+\/connect-token$/.test(url.pathname),
    (route) => json(route, { ticket: "terminal-test-ticket" }),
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

  await openV2RailTool(page, "terminal")
  const panel = page.locator('[data-slot="terminal"]')
  await expect(panel).toBeVisible()
  await expect(panel.locator('[data-slot="terminal-state"]')).toHaveAttribute("data-phase", "ready")
  expect(wsURL?.port).toBe(PORT)
  expect(wsURL?.searchParams.get("directory")).toBe(worktree)
  expect(wsURL?.searchParams.get("ticket")).toBe("terminal-test-ticket")
  await page.keyboard.press("a")
  await expect.poll(() => received.join("")).toContain("a")
  await page.evaluate((project) => (location.hash = project), `#code/${fixture.project.id}/${other.id}`)
  await expect(page.locator(".gui-v2-title")).toHaveText(other.title)
  await expect(panel.locator('[data-slot="terminal-state"]')).toHaveAttribute("data-phase", "ready")
  await page.evaluate(() => (location.hash = "#chat"))
  await expect(panel).toBeHidden()
  await page.evaluate((project) => (location.hash = project), `#code/${fixture.project.id}/${id}`)
  await expect(panel).toBeVisible()
  expect(requests).toBe(1)
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0)


  await panel.locator('[data-action="close-terminal"]').click()
  await expect(page.locator('[data-slot="terminal"]')).toHaveCount(0)
  // 关闭必须带上 directory，否则服务端按目录索引找不到这条 pty，shell 会残留。
  await expect
    .poll(() =>
      calls.some(
        (call) =>
          call.method === "DELETE" &&
          call.path.startsWith("/pty/pty_live") &&
          new URL(call.path, "http://localhost").searchParams.get("directory") === worktree,
      ),
    )
    .toBe(true)
  await openV2RailTool(page, "terminal")
  await expect.poll(() => requests).toBe(2)
  await panel.locator('[data-action="close-terminal"]').click()
  await expect(panel).toHaveCount(0)
  lateCreate.resolve()
  await expect
    .poll(() =>
      calls.some(
        (call) =>
          call.method === "DELETE" &&
          call.path.startsWith("/pty/pty_late") &&
          new URL(call.path, "http://localhost").searchParams.get("directory") === worktree,
      ),
    )
    .toBe(true)
})
