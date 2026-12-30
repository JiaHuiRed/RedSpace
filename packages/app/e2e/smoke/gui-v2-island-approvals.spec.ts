import { expect, test, type Page } from "@playwright/test"
import { openV2RailTool } from "../utils/v2-rail"
import { apiPath, mockRedCodeServer } from "../utils/mock-server"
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
  await page.route(apiPath("/project"), (route) => {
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
  await alertTab.press("ArrowDown")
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
  await alertTab.press("ArrowDown")
  await expect(panel.getByRole("link")).toHaveCount(1)
  await reply("approval_background", fixture.sessions[0]!)
  await expect(panel).toHaveCount(0)
})

test("a permission and a question in one project share a destination, never a reply", async ({ page }) => {
  const { ask, emit, session, other } = await setup(page)
  const writes: string[] = []
  page.on("request", (r) => {
    if (r.method() === "POST" && /\/(permission|question)\//.test(r.url())) writes.push(r.url())
  })
  await ask("per_joint")
  await emit(session.directory, "question.asked", {
    sessionID: session.id, id: "que_joint", questions: [{ header: "Pick", question: "Which?", options: [] }],
  })
  const pending = page.locator('[data-island-tab="approvals"]')
  await expect(pending.locator("b")).toHaveText("2")
  const row = page.locator(".workbench-island-row [data-waiting]")
  await expect(row).toHaveCount(1)
  await expect(row).toContainText("Atlas")
  await expect(row).toContainText("助手有问题")
  await expect(row).toContainText("授权请求")
  await pending.click()
  await expect(page).toHaveURL(new RegExp("#code/" + other.id + "/" + session.id + "$"))
  await expect(page.locator("main h1")).toHaveText(session.title)
  expect(writes).toEqual([])
})

test("the island folds a transient alert and keeps its actions reachable at 320px", async ({ page }) => {
  await page.clock.install()
  const { ask, reply } = await setup(page)
  const island = page.locator(".workbench-island")
  const draft = page.locator('textarea[data-slot="draft"]')
  const panel = island.locator(".workbench-island-popover")
  const badge = island.locator('[data-island-tab="approvals"]')
  await draft.fill("继续编辑")
  await page.mouse.move(15, 400)
  await ask("auto_fold")
  await expect(panel).toBeVisible()
  await page.clock.fastForward(1600)
  await ask("second_request")
  await expect(badge.locator("b")).toHaveText("2")
  // The first deadline must not cut the second request short.
  await page.clock.fastForward(1450)
  await expect(panel).toBeVisible()
  await page.clock.fastForward(1500)
  await expect(panel).toHaveCount(0)
  await reply("second_request")
  await expect(badge.locator("b")).toHaveText("1")
  await expect(draft).toBeFocused()
  await page.setViewportSize({ width: 320, height: 740 })
  const actions = island.locator(".workbench-island-bar button")
  await expect(actions).toHaveCount(7)
  await expect.poll(() => actions.evaluateAll((buttons) => buttons.every((button) => {
    const rect = button.getBoundingClientRect()
    return rect.left >= 0 && rect.right <= innerWidth &&
      button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  }))).toBe(true)
  await badge.press("ArrowDown")
  await expect(panel.getByRole("link")).toBeVisible()
  await reply("auto_fold")
  await expect(badge).toHaveCount(0)
})

test("island companions and priority notices leave the music editor and caption intact", async ({ page }) => {
  const { ask, reply, emit, session } = await setup(page)
  const island = page.locator(".workbench-island")
  const draft = page.locator('textarea[data-slot="draft"]')
  await island.locator('[data-action="music-toggle-mode"]').click()
  const address = island.locator('.music-panel input[type="url"]')
  await address.fill("https://media.example/unfinished")
  const pat = island.locator('[data-action="island-pat"]')
  await pat.click()
  await expect(pat).toHaveAttribute("data-speaker", "chi")
  await expect(pat).toHaveAttribute("data-speaker", "bean")
  await expect(address).toBeFocused()
  await expect(address).toHaveValue("https://media.example/unfinished")
  await page.keyboard.press("Escape")
  await page.mouse.move(15, 400)
  await draft.focus()
  const caption = island.locator('[data-slot="music-caption"]')
  await expect(caption).toBeVisible()
  const original = await caption.elementHandle()
  await emit(session.directory, "session.idle", { sessionID: session.id })
  await expect(island).toHaveAttribute("data-notice", "complete")
  await expect(island.locator(".island-notice")).toContainText(session.title)
  await ask("music_priority")
  await expect(island).toHaveAttribute("data-notice", "approval")
  await expect(island.locator(".workbench-island-popover")).toHaveCount(0)
  await expect(island).not.toHaveAttribute("data-notice", /.+/, { timeout: 5500 })
  await expect(island.locator('[data-island-tab="approvals"] b')).toHaveText("1")
  await expect(caption).toBeVisible()
  expect(await original?.evaluate((node) => node.isConnected)).toBe(true)
  await expect(draft).toBeFocused()
  await reply("music_priority")
})

test("a completion remains clickable under the cursor and leads to its original workspace", async ({ page }) => {
  const { emit, session, other } = await setup(page)
  await expect(page.locator('main textarea[data-slot="draft"]')).toBeVisible()
  await emit(session.directory, "session.idle", { sessionID: session.id })
  const notice = page.locator('[data-action="open-completion"]')
  await notice.hover()
  await expect(notice).toContainText(session.title)
  await notice.click()
  await expect(page).toHaveURL(new RegExp(`#code/${other.id}/${session.id}$`))
  await expect(page.locator("main h1")).toHaveText(session.title)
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

test("a notification from another conversation cannot authorize the draft behind it", async ({ page }) => {
  const { ask } = await setup(page)
  const replies: string[] = []
  await page.route(/\/permission\/.*\/reply/, (route) => {
    replies.push(new URL(route.request().url()).pathname)
    return route.fulfill({ json: true })
  })
  const field = page.locator('main textarea[data-slot="draft"]')
  await field.fill("keep")
  await ask("per_here", fixture.sessions[0]!)
  await expect(page.locator('[data-request-id="per_here"]')).toBeVisible()
  await ask("per_other")
  await expect(page.locator('[data-island-tab=approvals]')).toHaveAttribute("aria-expanded", "true")
  await page.keyboard.press("Control+Enter")
  await page.keyboard.press("Control+Shift+y")
  await expect(page.locator('[data-request-id="per_here"]')).toBeFocused()
  expect(replies).toEqual([])
  await page.keyboard.press("Control+Enter")
  await expect.poll(() => replies).toEqual(["/permission/per_here/reply"])
})
