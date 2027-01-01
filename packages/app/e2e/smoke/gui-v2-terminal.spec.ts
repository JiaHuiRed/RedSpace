// 工程终端：左栏入口、pty 创建与关闭、面板出现与收起。
import { expect, test, type WebSocketRoute } from "@playwright/test"
import { openV2RailTool } from "../utils/v2-rail"
import { json, mockRedCodeServer } from "../utils/mock-server"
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

test("the terminal docks below the workbench, toggles from the rail, and Close ends its pty", async ({ page }, info) => {
  await page.setViewportSize({ width: 1480, height: 900 })
  const other = { ...session, id: fixture.targetID, title: "Second session" }
  const calls: Call[] = []
  const received: string[] = []
  let currentSocket: WebSocketRoute
  const lateCreate = Promise.withResolvers<void>()
  let requests = 0
  let wsURL: URL | undefined
  await page.routeWebSocket(
    (url) => url.pathname === "/pty/pty_live/connect",
    (socket) => {
      currentSocket = socket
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
      return json(route, { id: requests === 2 ? "pty_late" : "pty_live", title: "V2" })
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

  const railButton = page.locator('[data-action="rail-terminal"]')
  const rail = page.locator("#gui-v2-rail")
  const workspace = page.locator(".gui-v2-split")
  const composer = page.locator('[data-component="session-reader"] textarea')
  const naturalHeight = (await workspace.boundingBox())!.height
  const railHeight = (await rail.boundingBox())!.height
  await expect(railButton).toHaveAttribute("aria-pressed", "false")
  await openV2RailTool(page, "terminal")
  const panel = page.locator('[data-slot="terminal"]')
  await expect(panel).toBeVisible()
  await expect(panel.locator('[data-slot="terminal-state"]')).toHaveAttribute("data-phase", "ready")
  await expect(railButton).toHaveAttribute("aria-pressed", "true")
  const dock = (await panel.boundingBox())!
  const work = (await workspace.boundingBox())!
  const sidebar = (await rail.boundingBox())!
  const input = (await composer.boundingBox())!
  expect(dock.x).toBeCloseTo(sidebar.x + sidebar.width)
  expect(dock.x).toBeCloseTo(work.x)
  expect(dock.width).toBeCloseTo(work.width)
  expect(dock.y).toBeCloseTo(work.y + work.height)
  expect(work.height).toBeLessThan(naturalHeight - 100)
  expect(input.y + input.height).toBeLessThan(dock.y)
  expect(sidebar.height).toBeCloseTo(railHeight)
  expect(wsURL?.port).toBe(PORT)
  expect(wsURL?.searchParams.get("directory")).toBe(worktree)
  expect(wsURL?.searchParams.get("ticket")).toBe("terminal-test-ticket")
  await page.keyboard.press("a")
  await expect.poll(() => received.join("")).toContain("a")
  if (process.env.REDCODE_E2E_CAPTURE_TERMINAL === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-底部终端.png"), animations: "disabled" })
  }
  await railButton.click()
  await expect(panel).toBeHidden()
  await expect(railButton).toHaveAttribute("aria-pressed", "false")
  await expect.poll(async () => (await workspace.boundingBox())!.height).toBe(naturalHeight)
  await railButton.click()
  await expect(panel).toBeVisible()
  await expect(railButton).toHaveAttribute("aria-pressed", "true")
  await expect(panel.locator('[data-slot="terminal-state"]')).toHaveAttribute("data-phase", "ready")
  expect(requests).toBe(1)
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0)
  await page.evaluate((project) => (location.hash = project), `#code/${fixture.project.id}/${other.id}`)
  await expect(page.locator(".gui-v2-title")).toHaveText(other.title)
  await expect(panel.locator('[data-slot="terminal-state"]')).toHaveAttribute("data-phase", "ready")
  await rail.locator('[data-action="rail-home"]').click()
  await expect(page.locator('main[data-home][data-workspace="chat"]')).toBeVisible()
  await expect(panel).toBeVisible()
  await expect(panel.locator('[data-slot="terminal-state"]')).toHaveAttribute("data-phase", "ready")
  await page.evaluate((project) => (location.hash = project), `#code/${fixture.project.id}/${id}`)
  await expect(page.locator(".gui-v2-title")).toHaveText(session.title)
  await expect(panel).toBeVisible()
  expect(requests).toBe(1)
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0)

  await panel.locator('[data-action="hide-terminal"]').click()
  await expect(panel).toBeHidden()
  await railButton.click()
  await expect(panel).toBeVisible()
  expect(requests).toBe(1)
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0)
  await panel.locator('[data-action="close-terminal"]').click()
  await expect(panel.locator('[data-action="cancel-terminal-end"]')).toBeVisible()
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
  await expect(panel.locator('[data-action="cancel-terminal-end"]')).toBeVisible()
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

  const state = panel.locator('[data-slot="terminal-state"]')
  await openV2RailTool(page, "terminal")
  await expect(state).toHaveAttribute("data-phase", "ready")
  await currentSocket!.close({ code: 1000, reason: "pty exited" })
  await expect(state).toHaveAttribute("data-phase", "exited")
  await expect(panel.locator('[data-slot="terminal-screen"]')).toBeVisible()
  await expect(panel.locator('[data-slot="terminal-error"]')).toBeHidden()
  if (process.env.REDCODE_E2E_CAPTURE_TERMINAL === "1") {
    await panel.screenshot({ path: info.outputPath("RedSpace-终端已退出.png"), animations: "disabled" })
  }
  await panel.locator('[data-action="close-terminal"]').click()
  await expect(panel.locator('[data-action="cancel-terminal-end"]')).toBeVisible()
  await panel.locator('[data-action="close-terminal"]').click()
  await expect(panel).toHaveCount(0)

  // A normal WebSocket close on its own does not mean the shell exited.
  await openV2RailTool(page, "terminal")
  await expect(state).toHaveAttribute("data-phase", "ready")
  await currentSocket!.close({ code: 1000, reason: "server stopping" })
  await expect(state).toHaveAttribute("data-phase", "error")
  await expect(panel.locator('[data-slot="terminal-error"]')).toBeVisible()
})
