import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const redspace = { ...fixture.project, name: "RedSpace" }
const sprm = { ...fixture.project, id: "proj_smoke_sprm", worktree: "D:/Work/SuperRedMon", name: "SPRM" }
const a = { ...fixture.sessions[0]!, title: "Review the V2 conversation layout" }
const b = { ...fixture.sessions[1]!, title: "Polish the Bamboo Pavilion", projectID: sprm.id, directory: sprm.worktree }
const c = { ...a, id: "ses_smoke_third", title: "Compare the conversation draft", slug: "third" }
const to = (row: typeof a) => `#code/${row.projectID}/${row.id}`

const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

test("daily chat offers open work tabs and the rail resumes the last one read per project", async ({ page }, info) => {
  const companion = { id: "qiuqiu", name: "秋秋", directory: "C:/RedCode/companions/qiuqiu" }
  const today = {
    ...fixture.sessions[0]!, mode: "chat", companionID: companion.id, directory: companion.directory,
    time: { created: Date.now(), updated: Date.now() },
  }
  const first = { ...a, id: "ses_smoke_first" }
  await page.setViewportSize({ width: 2048, height: 1120 })
  await mockRedCodeServer(page, { ...fixture, project: redspace, sessions: [today, first, b, c], pageMessages })
  await page.route(api("/companion"), (route) => json(route, [companion]))
  await page.route(api("/project"), (route) => json(route, [redspace, sprm]))
  const rail = page.locator("#gui-v2-rail")
  const toggle = rail.locator('[data-action="toggle-sidebar"]')
  const chat = rail.locator('[data-rail-owner="qiuqiu"]')
  const project = rail.locator(`[data-rail-owner="${redspace.id}"]`)
  const draft = page.locator('main textarea[data-slot="draft"]')
  const front = page.locator("main [data-fan-tab]")
  await page.goto(`/v2.html${to(first)}`)
  await draft.fill("work draft")
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click()
  await chat.click()
  await page.locator(".daily-conversation textarea").fill("daily draft")
  await expect(project).toHaveAttribute("href", to(first))
  await expect(front).toHaveAttribute("href", to(first))
  await expect(front).not.toHaveAttribute("aria-current", "page")
  await captureVisual(page, info, "daily-work-card.png")
  await front.click()
  await expect(draft).toHaveValue("work draft")

  // Revisit the first tab, then leave from a different project.
  for (const row of [c, first, b]) {
    await page.evaluate((hash) => { location.hash = hash }, to(row))
    await expect(page.locator("main h1")).toHaveText(row.title)
    await expect(front).toHaveAttribute("aria-current", "page")
    await expect(front).toHaveAttribute("href", to(row))
  }
  await chat.click()
  await expect(draft).toHaveValue("daily draft")
  await expect(front).toHaveAttribute("href", to(b))
  await project.click()
  await expect(draft).toHaveValue("work draft")
  await rail.locator('[data-action="rail-new"]').click()
  await expect(page).toHaveURL(new RegExp(`#code/${redspace.id}$`))
  await expect(draft).toHaveValue("")
  await chat.click()
  await expect(front).toHaveAttribute("href", to(first))
  await page.locator("main .gui-v2-session-fan-close").click()
  await expect(project).toHaveAttribute("href", to(c))
  await expect(draft).toHaveValue("daily draft")
  await toggle.click()
  await page.setViewportSize({ width: 390, height: 740 })
  await page.locator("main .gui-v2-tab-shortcut:visible").click()
  await expect(page.locator("main h1")).toHaveText(b.title)
})

test("one active tab keeps its actions in the heading and gives the transcript the whole stage", async ({ page }) => {
  await page.setViewportSize({ width: 760, height: 660 })
  const long = { ...a, title: a.title.repeat(8) }
  await mockRedCodeServer(page, { ...fixture, project: redspace, sessions: [long, c], pageMessages })
  const title = page.locator(".gui-v2-title-row")
  const close = title.locator('[data-action="close-session-tab"]')
  const entry = title.locator('[data-action="open-capsules"]')
  const stage = page.locator(".session-reader-stage")
  const panel = stage.locator('[data-slot="capsules-panel"]')
  const draft = page.locator('main textarea[data-slot="draft"]')
  const checkHeading = async () => {
    await expect(close).toBeInViewport({ ratio: 1 })
    await expect(entry).toBeInViewport({ ratio: 1 })
    await expect(stage.locator(".gui-v2-session-tabs")).toHaveCount(0)
    await expect.poll(async () => {
      const button = await entry.boundingBox()
      const messages = await stage.locator(".session-reader-viewport").boundingBox()
      return !!button && !!messages && button.y + button.height <= messages.y
    }).toBe(true)
  }
  await page.goto(`/v2.html${to(long)}`)
  await checkHeading()
  // Chromium reports skipped resize notifications as window errors, without a JS exception.
  const resizeErrors = await page.evaluateHandle(() => {
    const errors: string[] = []
    window.addEventListener("error", (event) => {
      if (event.message?.startsWith("ResizeObserver loop")) errors.push(event.message)
    })
    return errors
  })
  const warnings: string[] = []
  page.on("console", (message) => {
    if (message.type() === "warning" && message.text().includes("computations created outside")) {
      warnings.push(message.text())
    }
  })
  await draft.fill("Keep this draft")
  await entry.press("Enter")
  const selected = stage.locator('[data-action="capsule-tab"][aria-selected="true"]')
  await expect(selected).toBeFocused()
  await selected.press("Escape")
  await expect(entry).toBeFocused()
  for (const width of [340, 2100, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    // Closing the narrow overlay leaves the desktop dock preference intact.
    if (width === 2100) {
      await expect(panel).toBeInViewport()
      await panel.locator('[data-action="collapse-capsules"]').click()
    }
    await checkHeading()
  }
  await entry.click()
  await expect(panel).toBeInViewport()
  const viewport = stage.locator(".session-reader-viewport")
  await viewport.evaluate((el) => { el.scrollTop -= 840 })
  await expect(page.locator('main [data-slot="latest"]')).toBeVisible()
  const top = await viewport.evaluate((el) => el.scrollTop)
  // Repeated round trips to the same width must not accumulate scroll rounding.
  for (let i = 0; i < 3; i++) {
    await page.locator('[data-action="rail-flight"]').click()
    await checkHeading()
    await expect(draft).toHaveValue("Keep this draft")
    await page.locator('[data-action="close-side-pane"]').click()
    await expect(panel).toBeInViewport()
  }
  await expect.poll(() => viewport.evaluate((el, start) => Math.abs(el.scrollTop - start), top)).toBeLessThanOrEqual(1)
  await expect.poll(() => stage.evaluate((el) => {
    const transcript = el.querySelector(".session-reader-stream")!.getBoundingClientRect()
    const composer = el.parentElement!.querySelector(".session-reader-composer")!.getBoundingClientRect()
    return Math.max(Math.abs(transcript.left - composer.left), Math.abs(transcript.right - composer.right))
  })).toBeLessThan(1)
  await page.evaluate((hash) => { location.hash = hash }, to(c))
  await expect(stage.locator("[data-fan-tab]")).toHaveAttribute("data-fan-tab", c.id)
  await expect(close).toHaveCount(0)
  await stage.locator(".gui-v2-session-fan-close").click()
  await expect(title.locator("h1")).toHaveText(long.title)
  // Restoring a reader at desktop width starts with the capsules docked.
  await expect(panel).toBeInViewport()
  await panel.locator('[data-action="collapse-capsules"]').click()
  await checkHeading()
  await expect(draft).toHaveValue("Keep this draft")
  await close.click()
  await expect.poll(() => page.evaluate(() => location.hash)).toBe(`#code/${redspace.id}`)
  expect([...(await resizeErrors.jsonValue()), ...warnings]).toEqual([])
})

test("the session capsule switches across workspaces, keeps drafts, and fits narrow windows", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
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
  await draft.fill("Draft for SPRM")
  const rightCapsule = page.locator('[data-component="reader-capsules"] button:visible').first()
  const hitTest = (el: HTMLElement) => {
    const r = el.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return !!hit && el.contains(hit)
  }
  await expect.poll(() => rightCapsule.evaluate(hitTest)).toBe(true)
  await page.evaluate(() => { document.documentElement.dataset.colorScheme = "dark" })
  await page.locator('[data-island-tab="idle"]').hover()
  const islandSearch = page.locator('[data-slot="island-search"]')
  await expect(islandSearch).toBeVisible()
  await expect.poll(() => islandSearch.evaluate(hitTest)).toBe(true)
  await captureVisual(page, info, "session-capsule-island-clear.png")

  await expect(tabs.getByRole("link", { name: `SPRM · ${b.title}` })).toHaveAttribute("aria-current", "page")
  expect(await tabs.locator(".gui-v2-session-tabs-toggle").count()).toBe(0)
  await expect.poll(() => rightCapsule.evaluate(hitTest)).toBe(true)
  await tabs.getByRole("link", { name: `RedSpace · ${a.title}` }).click()
  await expect(heading).toHaveText(a.title)
  await expect(draft).toHaveValue("Draft for RedSpace")
  await tabs.getByRole("link", { name: `SPRM · ${b.title}` }).click()
  await expect(draft).toHaveValue("Draft for SPRM")
  const rail = page.locator("#gui-v2-rail")
  const railToggle = rail.locator('[data-action="toggle-sidebar"]')
  if ((await railToggle.getAttribute("aria-expanded")) === "false") await railToggle.click()
  const wideCard = tabs.getByRole("region", { name: "Open conversations" })
  await expect.poll(async () => {
    const [card, sidebar, transcript, right] = await Promise.all([
      wideCard.boundingBox(), rail.boundingBox(), page.locator(".session-reader-viewport").boundingBox(),
      page.locator('[data-component="reader-capsules"]').boundingBox(),
    ])
    return !!card && !!sidebar && !!transcript && !!right && card.x >= sidebar.x + sidebar.width &&
      card.x + card.width <= transcript.x && Math.abs(card.y - right.y) < 2

  }).toBe(true)
  await expect.poll(() => rightCapsule.evaluate(hitTest)).toBe(true)
  await captureVisual(page, info, "session-capsule-portrait-1080p.png")

  await page.evaluate((hash) => {
    location.hash = hash
  }, to(c))
  await expect(heading).toHaveText(c.title)
  await page.setViewportSize({ width: 420, height: 760 })
  if (await railToggle.getAttribute("aria-expanded") === "true") await railToggle.click()
  const card = tabs.getByRole("region", { name: "Open conversations" })
  const selector = tabs.locator('[data-action="toggle-session-cards"]')
  await expect(selector).toBeInViewport({ ratio: 0.95 })
  const compact = (await selector.boundingBox())!
  const viewport = (await page.locator(".session-reader-viewport").boundingBox())!
  expect(compact.y + compact.height).toBeLessThanOrEqual(viewport.y)
  expect(compact.height).toBeLessThanOrEqual(36)
  await selector.click()
  await expect(card).toBeInViewport({ ratio: 0.95 })
  await expect(tabs.getByRole("link", { name: `RedSpace · ${c.title}` })).toHaveAttribute("aria-current", "page")
  await captureVisual(page, info, "session-capsule-compact.png")
  await tabs.getByRole("link", { name: `SPRM · ${b.title}` }).click()
  await expect(heading).toHaveText(b.title)
  await expect(draft).toHaveValue("Draft for SPRM")

  await page.reload()
  await expect(heading).toHaveText(b.title)
  await selector.click()
  await tabs.getByRole("button", { name: `Close tab: SPRM · ${b.title}` }).click()
  await expect(heading).toHaveText(c.title)
  await expect(tabs.getByRole("link", { name: `SPRM · ${b.title}` })).toHaveCount(0)

  await page.evaluate((hash) => {
    location.hash = hash
  }, to(b))
  await expect(draft).toHaveValue("Draft for SPRM")
  expect(destructive).toEqual([])
})

test("first send from a second project's home opens its conversation tab", async ({ page }, info) => {
  await page.setViewportSize({ width: 1320, height: 840 })
  const created = { ...b, id: "ses_new_in_sprm", title: "A new SPRM conversation" }
  const sessions = [a]
  let message: { info: { id: string; sessionID: string; role: string; time: { created: number } }; parts: unknown[] } | undefined
  const requests: string[] = []
  await mockRedCodeServer(page, {
    ...fixture,
    project: redspace,
    sessions,
    pageMessages: (id, limit, before) =>
      id === created.id ? { items: message ? [message] : [] } : pageMessages(id, limit, before),
  })
  await page.route(api("/project"), (route) => json(route, [redspace, sprm]))
  await page.route(api("/session"), (route) => {
    if (route.request().method() !== "POST") return route.fallback()
    requests.push("create")
    expect(new URL(route.request().url()).searchParams.get("directory")).toBe(sprm.worktree)
    sessions.push(created)
    return json(route, created)
  })
  await page.route(api(`/session/${created.id}/prompt_async`), async (route) => {
    requests.push("send")
    const { messageID, parts } = route.request().postDataJSON()
    message = {
      info: { id: messageID, sessionID: created.id, role: "user", time: { created: 1 } },
      parts: parts.map((part: object) => ({ ...part, sessionID: created.id, messageID })),
    }
    return route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } })
  })
  await page.route(
    (url) => url.pathname.startsWith(`/session/${created.id}/message/`),
    (route) => {
      if (route.request().method() === "GET" && message?.info.id === new URL(route.request().url()).pathname.split("/").at(-1)) {
        if (!requests.includes("receipt")) requests.push("receipt")
        return json(route, message)
      }
      return json(route, null, 404)
    },
  )

  await page.goto(`/v2.html${to(a)}`)
  await expect(page.locator("main h1")).toHaveText(a.title)
  const rail = page.locator("#gui-v2-rail")
  const toggle = rail.locator('[data-action="toggle-sidebar"]')
  if (await toggle.getAttribute("aria-expanded") === "false") await toggle.click()
  await rail.locator(`[data-rail-owner="${sprm.id}"]`).click()
  await expect(page).toHaveURL(new RegExp(`#code/${sprm.id}$`))
  const home = page.locator('[data-component="workbench-home"]')
  await expect(home.locator("[data-home-project]")).toContainText(sprm.name)
  await home.locator('textarea[data-slot="draft"]').fill("Check the Bamboo Pavilion lighting")
  await home.locator('[data-action="send-message"]').click()
  await expect.poll(() => requests).toEqual(["create", "send", "receipt"])
  await expect(page).toHaveURL(new RegExp(`${to(created)}$`))
  const tabs = page.getByRole("navigation", { name: "Open conversations" })
  await expect(tabs.getByRole("link", { name: `SPRM · ${created.title}` })).toHaveAttribute("aria-current", "page")
  await expect(page.locator("main h1")).toHaveText(created.title)
  await captureVisual(page, info, "workspace-first-send.png")
  await tabs.getByRole("link", { name: `RedSpace · ${a.title}` }).click()
  await expect(page.locator("main h1")).toHaveText(a.title)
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
  await expect(page.getByRole("menuitem", { name: "Rename" })).toBeFocused()
  await captureVisual(page, info, "session-tab-rename.png")
  await page.getByRole("menuitem", { name: "Rename" }).click()
  const input = page.getByRole("textbox", { name: "Rename" })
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
  await page.getByRole("menuitem", { name: "Rename" }).press("Enter")
  await input.fill("Discard this")
  await input.press("Escape")
  await expect(input).toHaveCount(0)
  await expect(active).toBeFocused()
  expect(updates).toHaveLength(1)

  await active.click({ button: "right" })
  await page.getByRole("menuitem", { name: "Rename" }).click()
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
