import { expect, test, type Page } from "@playwright/test"
import { openV2RailTool } from "../utils/v2-rail"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

async function setup(page: Page, desktop = false) {
  await page.setViewportSize({ width: 1440, height: 800 })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const fetchOriginal = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetchOriginal(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitApprovalTestEvent: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  const other = { ...fixture.project, id: "proj_atlas", name: "Atlas", worktree: "D:/Examples/Atlas" }
  const session = { ...fixture.sessions[1]!, projectID: other.id, directory: other.worktree, title: "检查 Atlas 的文档" }
  await mockRedCodeServer(page, { ...fixture, sessions: [fixture.sessions[0]!, session], pageMessages })
  let reads = 0
  await page.route((url) => url.port === "4096" && url.pathname === "/project", (route) => {
    reads++
    // In the desktop case another window opens Atlas after this window's first catalog read.
    return route.fulfill({ json: desktop && reads === 1 ? [fixture.project] : [fixture.project, other] })
  })
  if (desktop) {
    await page.route("**/verify-v2-host.html", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
      }),
    )
  }
  const active = `#code/${fixture.project.id}/${fixture.sourceID}`
  await page.goto((desktop ? "/verify-v2-host.html" : "/v2.html") + active)
  await page.waitForFunction(() => Object.hasOwn(window, "emitApprovalTestEvent"))
  const emit = async (directory: string, type: string, properties: unknown) =>
    page.evaluate(({ directory, type, properties }) => {
      const target = window as unknown as { emitApprovalTestEvent: (event: unknown) => void }
      target.emitApprovalTestEvent({ directory, payload: { type, properties } })
    }, { directory, type, properties })
  const ask = (id: string, row = session) =>
    emit(row.directory, "permission.asked", { id, sessionID: row.id, permission: "edit", patterns: ["docs/*"], metadata: {}, always: [] })
  const reply = (id: string, row = session) =>
    emit(row.directory, "permission.replied", { requestID: id, sessionID: row.id, reply: "once" })

  return { ask, reply, emit, active, session, other, reads: () => reads }
}

test("a fresh cross-workspace approval opens the island without moving editor focus", async ({ page }, info) => {
  const { ask, reply, emit, active, session, other } = await setup(page)
  // Keep two workspace conversations open while an approval arrives.
  await page.evaluate((hash) => { location.hash = hash }, `#code/${other.id}/${session.id}`)
  await expect(page.locator("main h1")).toHaveText(session.title)
  await page.evaluate((hash) => { location.hash = hash }, active)
  await expect(page).toHaveURL(new RegExp(`${active}$`))
  await expect(page.locator("main h1")).toHaveText(fixture.sessions[0]!.title)
  await expect(page.locator(".gui-v2-session-tabs [data-fan-tab][aria-current=page]")).toBeVisible()
  const draft = page.locator('textarea[data-slot="draft"]')
  const alertTab = page.locator('[data-island-tab="approvals"]')
  const panel = page.getByRole("region", { name: "待授权", exact: true })
  await draft.fill("手上的草稿不丢。")
  await expect(draft).toBeFocused()
  await ask("approval_other")
  const approvalLink = panel.getByRole("link", { name: /检查 Atlas/ })
  await expect(approvalLink).toBeVisible()
  await expect.poll(() => approvalLink.evaluate((link) => {
    const r = link.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!hit && link.contains(hit)
  })).toBe(true)
  await expect(alertTab).toHaveAttribute("aria-expanded", "true")
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("手上的草稿不丢。")
  if (process.env.REDCODE_E2E_CAPTURE_APPROVALS === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-灵动岛待授权.png"), animations: "disabled" })
  }

  await page.keyboard.press("Escape")
  await expect(panel).toHaveCount(0)
  await ask("approval_other") // a replay must not reopen a dismissed panel
  await ask("approval_same", fixture.sessions[0]!)
  await reply("approval_same", fixture.sessions[0]!)
  await expect(alertTab).toHaveAttribute("aria-expanded", "false")
  await alertTab.click()
  await expect(panel.getByRole("link")).toHaveCount(1)
  await panel.getByRole("link").click()
  await expect(page).toHaveURL(new RegExp(`#code/${other.id}/${session.id}$`))
  await expect(panel).toHaveCount(0)
  await expect(alertTab).toHaveCount(0)
  // The active session hides its own badge. Switching away reveals it without a second alert.
  await page.evaluate((hash) => { location.hash = hash }, active)
  await expect(alertTab).toHaveAttribute("aria-expanded", "false")
  await expect(draft).toHaveValue("手上的草稿不丢。")
  await reply("approval_other")
  await expect(alertTab).toHaveCount(0)

  // A reconnect restores missed approvals as badges. An offline reply retires them.
  let permissions = [{ directory: session.directory, id: "per_missed", sessionID: session.id }]
  await page.route((url) => url.pathname === "/global/session-activity", (route) =>
    route.fulfill({ json: { permissions, questions: [], statuses: [] } }),
  )
  await draft.focus()
  await emit("global", "server.connected", {})
  await expect(alertTab).toHaveAttribute("aria-expanded", "false")
  await expect(alertTab.locator("b")).toHaveText("1")
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("手上的草稿不丢。")
  await ask("per_missed")
  await alertTab.click()
  await expect(panel.getByRole("link")).toHaveCount(1)
  await expect(approvalLink).toBeVisible()
  await page.keyboard.press("Escape")
  permissions = []
  await emit("global", "server.connected", {})
  await expect(alertTab).toHaveCount(0)

  await page.evaluate((hash) => { location.hash = hash }, `#code/${other.id}/${session.id}`)
  await expect(page.locator("main h1")).toHaveText(session.title)
  // An incoming approval must not unmount an editor in the music panel.
  await openV2RailTool(page, "music")
  const address = page.locator('.music-panel input[type="url"]')
  await address.fill("https://media.example/unfinished")
  await ask("approval_music", fixture.sessions[0]!)
  await expect(alertTab).toHaveAttribute("aria-expanded", "false")
  await expect(address).toBeFocused()
  await expect(address).toHaveValue("https://media.example/unfinished")
  await reply("approval_music", fixture.sessions[0]!)
  await page.keyboard.press("Escape")
  // Background requests remain discoverable without opening the in-app panel.
  await page.evaluate(() => Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false }))
  await ask("approval_background", fixture.sessions[0]!)
  await expect(alertTab).toHaveAttribute("aria-expanded", "false")
  await alertTab.click()
  await expect(panel.getByRole("link")).toHaveCount(1)
  await reply("approval_background", fixture.sessions[0]!)
  await expect(panel).toHaveCount(0)
})

test("a background notification opens a new project and returning to a known one keeps the draft", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, "hasFocus", { configurable: true, value: () => false })
    Object.assign(window, {
      notifyTask: async (_title: string, _text: string, open: () => void) => {
        Object.assign(window, { clickNotification: open })
        return true
      },
    })
  })
  const { ask, session, reads } = await setup(page, true)
  const draft = page.locator('textarea[data-slot="draft"]')
  await draft.fill("手上的草稿不丢。")
  const open = async (id: string, row: typeof session) => {
    await ask(id, row)
    await page.waitForFunction(() => Object.hasOwn(window, "clickNotification"))
    await page.evaluate(() => {
      const host = window as Window & { clickNotification?: () => void }
      host.clickNotification?.()
      delete host.clickNotification
    })
    await expect(page.locator("main h1")).toHaveText(row.title)
  }
  await open("approval_new", session)
  expect(reads()).toBe(2)
  await open("approval_known", fixture.sessions[0]!)
  await expect(draft).toHaveValue("手上的草稿不丢。")
  expect(reads()).toBe(2)
})
