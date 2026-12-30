import { expect, test, type Page } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const api = (path: string) => (url: URL) => url.pathname === path
const toggle = (page: Page) => page.locator('[data-action="toggle-sidebar"]')
const shell = (page: Page) => page.locator('[data-component="gui-v2"]')

test("project links open the scoped workbench and its island without moving rail icons", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const reqs: URL[] = []
  await page.route(api("/experimental/session"), (route) => {
    reqs.push(new URL(route.request().url()))
    return route.fulfill({
      json: [
        ...fixture.sessions,
        { ...fixture.sessions[0], id: "ses_unknown", projectID: "not-in-catalog" },
        { ...fixture.sessions[0], id: "ses_other_mode", mode: "chat" },
      ],
    })
  })
  await page.goto("/v2.html")
  const rail = page.locator("#gui-v2-rail")
  const home = page.locator("[data-home-project]")
  await expect(home).toHaveText("Workspace")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "true")
  await toggle(page).press("Enter")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  const start = rail.locator('[data-action="rail-home"]')
  await expect(start).toHaveAttribute("aria-current", "page")
  await expect(start.locator(".gui-v2-rail-label")).toBeHidden()
  expect(reqs).toHaveLength(0)
  const x = (await start.locator("svg").boundingBox())!.x
  const closed = (await rail.boundingBox())!.width
  await toggle(page).press("Enter")
  await expect(rail.locator("[data-rail-session], [data-browse-owner]")).toHaveCount(0)
  expect(reqs).toHaveLength(0)
  expect((await rail.boundingBox())!.width).toBeGreaterThan(closed + 100)
  expect((await start.locator("svg").boundingBox())!.x).toBeCloseTo(x)
  await expect(start.locator(".gui-v2-rail-label")).toBeVisible()
  const owner = rail.locator(`[data-rail-owner="${fixture.project.id}"]`)
  await owner.click()
  await expect(owner).toHaveAttribute("aria-current", "location")
  await expect(home).toContainText("smoke-project")
  await expect(page.locator('main textarea[data-slot="draft"]')).toBeVisible()
  await expect(page.locator('[data-component="workbench-home"]')).toBeVisible()
  await captureVisual(page, info, "rail-expanded.png")
  await page.locator('[data-island-tab="idle"]').click()
  await page.locator(`.workbench-island [data-session-id="${fixture.sourceID}"] a`).click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${fixture.sourceID}$`))
  await expect(page.locator("main [data-component=session-reader]")).toHaveAttribute("data-state", "ready")
  await page.keyboard.press("Escape")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  await expect(rail.locator("[data-rail-session]")).toHaveCount(0)
  await rail.locator('[data-action="rail-new"]').click()
  await expect(home).toContainText("smoke-project")
  await start.click()
  await expect(start).toHaveAttribute("aria-current", "page")
  await expect(home).toHaveText("Workspace")
})

test("opening and closing the rail holds the editor selection, current reader and visible history row", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 740 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let subscriptions = 0
  // The default fixture closes SSE immediately, which makes a normal reconnect look like a reader remount.
  const held = Promise.withResolvers<void>()
  page.once("close", () => held.resolve())
  await page.route((url) => url.pathname === "/global/event" || url.pathname === "/event", async (route) => {
    subscriptions++
    await held.promise
    if (!page.isClosed()) await route.fallback()
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const viewport = page.locator('[data-slot="viewport"]')
  const editor = page.locator('textarea[data-slot="draft"]')
  await expect(viewport.locator("article").first()).toBeVisible()
  await editor.fill("未发的下一句，不要吃掉光标")
  const original = await editor.elementHandle()
  await editor.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(2, 5))
  await viewport.evaluate((el) => {
    el.scrollTop = Math.max(1, Math.floor((el.scrollHeight - el.clientHeight) * 0.45))
  })
  await expect(page.locator('[data-slot="latest"]')).toBeVisible()
  const skillBox = (await page.locator('[data-action="prompt-skills"]').boundingBox())!
  const latestBox = (await page.locator('[data-slot="latest"]').boundingBox())!
  const composer = (await page.locator("main .session-reader-composer").boundingBox())!
  expect(skillBox.x + skillBox.width).toBeLessThanOrEqual(latestBox.x)
  expect(Math.max(skillBox.y + skillBox.height, latestBox.y + latestBox.height)).toBeLessThanOrEqual(composer.y)
  expect(latestBox.y).toBeGreaterThanOrEqual((await viewport.boundingBox())!.y + (await viewport.boundingBox())!.height)
  const anchor = await viewport.evaluate((el) => {
    const base = el.getBoundingClientRect().top
    const row = [...el.querySelectorAll<HTMLElement>("article[data-row-id]")].find(
      (node) => node.getBoundingClientRect().bottom > base + 1,
    )!
    return { id: row.dataset.rowId!, offset: row.getBoundingClientRect().top - base }
  })
  await page.locator('[data-action="island-toggle"]').click()
  await expect(page.locator('[data-slot="island-search"]')).toBeVisible()
  await page.keyboard.press("Escape")
  await editor.focus()
  await editor.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(2, 5))
  await expect.poll(() => subscriptions).toBe(1)
  for (const expected of ["open", "closed"]) {
    await toggle(page).click()
    await expect(shell(page)).toHaveAttribute("data-sidebar", expected)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue("未发的下一句，不要吃掉光标")
    expect(await original!.evaluate((el) => el === document.querySelector('textarea[data-slot="draft"]'))).toBe(true)
    expect(
      await editor.evaluate((el) => [
        (el as HTMLTextAreaElement).selectionStart,
        (el as HTMLTextAreaElement).selectionEnd,
      ]),
    ).toEqual([2, 5])
    await expect
      .poll(() =>
        viewport.evaluate((el, a) => {
          const row = [...el.querySelectorAll<HTMLElement>("article[data-row-id]")].find(
            (node) => node.dataset.rowId === a.id,
          )!
          return Math.abs(row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.offset)
        }, anchor),
      )
      .toBeLessThanOrEqual(1)
  }
  expect(subscriptions).toBe(1)
  held.resolve()
})

test("narrow rail overlays the canvas, dismisses on Escape, and New opens a local draft", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let creates = 0
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/session") creates++
  })
  await page.goto("/v2.html")
  await expect(page.locator("[data-home-project]")).toHaveText("Workspace")
  const main = page.locator("main")
  const previous = await main.boundingBox()
  await toggle(page).click()
  await expect(page.locator(".gui-v2-rail-scrim")).toBeVisible()
  expect(await main.boundingBox()).toEqual(previous)
  await captureVisual(page, info, "rail-narrow.png")
  await page.keyboard.press("Escape")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  await page.locator('[data-action="rail-workspaces"]').click()
  await page.locator(`[data-rail-owner="${fixture.project.id}"]`).click()
  await expect(page.locator("[data-home-project]")).toContainText("smoke-project")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  await page.locator('[data-island-tab="idle"]').click()
  await page.locator(`.workbench-island [data-session-id="${fixture.sourceID}"] a`).click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${fixture.sourceID}$`))
  await page.locator('[data-action="rail-new"]').click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}$`))
  await expect(page.locator('textarea[data-slot="draft"]')).toBeVisible()
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  expect(creates).toBe(0)
})

test("an HTML artifact opens beside the live conversation and survives typing and resizing", async ({ page }, info) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const sessionID = fixture.sourceID
  const route = `#code/${fixture.project.id}/${sessionID}`
  const messageID = "msg_html"
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api(`/session/${sessionID}/message`), (r) => r.fulfill({ json: [{
    info: {
      id: messageID, sessionID, role: "assistant", parentID: "msg_start",
      modelID: "model", providerID: "local", time: { created: 2, completed: 3 },
      cost: 0, tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [{
      id: "prt_html", sessionID, messageID, type: "tool", tool: "write", callID: "call_html",
      state: { status: "completed", title: "preview.html", input: {}, output: "Written",
        metadata: { filepath: `${fixture.directory}/preview.html` }, time: { start: 2, end: 3 } },
    }],
  }] }))
  const reads: string[] = []
  await page.route(api("/file/content"), (r) => {
    reads.push(new URL(r.request().url()).searchParams.get("path")!)
    return r.fulfill({ json: { type: "text", content: '<button id="count">0</button><script>count.onclick=()=>count.textContent=Number(count.textContent)+1</script>' } })
  })
  await page.setViewportSize({ width: 1370, height: 850 })
  await page.goto(`/v2.html${route}`)
  const editor = page.locator('main textarea[data-slot="draft"]')
  await expect.poll(async () => errors[0] ?? (await editor.count() ? "ready" : "loading")).toBe("ready")
  await editor.fill("原来的草稿")
  const node = await editor.elementHandle()
  await page.locator('[data-action="open-html-preview"]').click()
  const frame = page.frameLocator('[data-slot="html-preview-frame"]')
  const count = frame.getByRole("button")
  await count.click()
  await expect(count).toHaveText("1")
  const side = page.locator(".gui-v2-side")
  const beside = (await side.boundingBox())!
  expect(beside.x).toBeGreaterThanOrEqual((await editor.boundingBox())!.x + (await editor.boundingBox())!.width)
  await editor.fill("预览还开着，继续写")
  await expect(count).toHaveText("1")
  const divider = side.getByRole("separator")
  await divider.press("ArrowLeft")
  await expect.poll(async () => (await side.boundingBox())!.width).toBeGreaterThan(beside.width + 10)
  await page.setViewportSize({ width: 390, height: 1040 })
  await expect(divider).toHaveAttribute("aria-orientation", "horizontal")
  await expect(editor).toBeVisible()
  await expect(count).toHaveText("1")
  expect((await side.boundingBox())!.y).toBeGreaterThanOrEqual((await editor.boundingBox())!.y)
  await captureVisual(page, info, "preview-stacked.png")
  await page.setViewportSize({ width: 390, height: 820 })
  const switchView = page.locator('[data-action="switch-split-view"]')
  await expect(divider).toBeHidden()
  await expect(editor).toBeHidden()
  await expect(count).toHaveText("1")
  await captureVisual(page, info, "preview-compact.png")
  await switchView.click()
  await expect(side).toBeHidden()
  await expect(editor).toHaveValue("预览还开着，继续写")
  await expect(editor).toBeVisible()
  await switchView.click()
  await expect(count).toBeVisible()
  await expect(count).toHaveText("1")
  await page.locator('[data-action="html-preview-close"]').click()
  await expect(side).toHaveCount(0)
  expect(new URL(page.url()).hash).toBe(route)
  await expect(editor).toHaveValue("预览还开着，继续写")
  expect(await node!.evaluate((n) => n === document.querySelector('main textarea[data-slot="draft"]'))).toBe(true)
  expect(reads).toEqual(["preview.html"])
  expect(errors).toEqual([])
})

test("opening a background task keeps the parent editor and sends guidance only to that task", async ({ page, context }) => {
  const parentID = fixture.sourceID
  const childID = "ses_side_child"
  const child = { ...fixture.sessions[0], id: childID, parentID, projectID: fixture.project.id, directory: fixture.directory, title: "Check draft" }
  const messageID = "msg_task"
  await mockRedCodeServer(page, { ...fixture, pageMessages, sessions: [...fixture.sessions, child] })
  await page.route(api(`/session/${parentID}/children`), (r) => r.fulfill({ json: [child] }))
  await page.route(api(`/session/${parentID}/message`), (r) => r.fulfill({ json: [{
    info: { id: messageID, sessionID: parentID, role: "assistant", time: { created: 3 }, tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } } },
    parts: [{
      id: "prt_task", sessionID: parentID, messageID, type: "tool", tool: "task", callID: "call",
      state: { status: "running", title: "Check draft", input: {}, metadata: { sessionId: childID }, time: { start: 3 } },
    }],
  }] }))
  await page.route(api("/background"), (r) => r.fulfill({ json: [{ type: "task", sessionID: childID, status: "running" }] }))
  const guidance: unknown[] = []
  await page.route(api(`/background/tasks/${childID}/steer`), (r) => {
    guidance.push(r.request().postDataJSON())
    return r.fulfill({ json: { messageID: "msg_receipt", state: "queued" } })
  })
  const prompts: string[] = []
  page.on("request", (r) => { if (new URL(r.url()).pathname.endsWith("/prompt_async")) prompts.push(r.url()) })
  const route = `#code/${fixture.project.id}/${parentID}`
  await page.goto(`/v2.html${route}`)
  const parent = page.locator('main textarea[data-slot="draft"]')
  await parent.fill("留在主对话")
  const node = await parent.elementHandle()
  const task = page.locator('[data-action="open-child-session"]')
  await task.click()
  const side = page.locator(".gui-v2-side")
  const guide = side.locator("textarea")
  await guide.fill("只发给子任务")
  await side.locator('[data-action="close-side-pane"]').click()
  await task.click()
  await expect(guide).toHaveValue("只发给子任务")
  await guide.press("Enter")
  await expect.poll(() => guidance.length).toBe(1)
  expect(guidance[0]).toMatchObject({ message: "只发给子任务" })
  await expect(side.locator(".child-session-receipt")).toHaveAttribute("data-state", "queued")
  await expect(parent).toHaveValue("留在主对话")
  expect(await node!.evaluate(n => n === document.querySelector('main textarea[data-slot="draft"]'))).toBe(true)
  expect(prompts).toEqual([])
  expect(new URL(page.url()).hash).toBe(route)
  expect(context.pages()).toHaveLength(1)
})

test("the collapsed rail keeps one keyboard-accessible tools group above settings", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  if (await toggle(page).getAttribute("aria-expanded") === "true") await toggle(page).click()
  const rail = page.locator("#gui-v2-rail")
  const tools = rail.locator(".gui-v2-rail-tools")
  const settings = rail.locator('[data-action="open-settings"]')
  const shortcuts = rail.getByRole("group", { name: "工具" })
  const actions = ["terminal", "browser", "music", "flight", "background"]
  await expect(rail.locator('[data-action="rail-project"]')).toBeInViewport()
  await expect(settings).toBeInViewport()
  // The frosted background must not add scrollable space below the controls.
  expect(await rail.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0)
  await expect(tools).toHaveCount(0)
  await expect(shortcuts.getByRole("button")).toHaveCount(actions.length)
  for (const action of actions) {
    await expect(shortcuts.locator(`[data-action="rail-${action}"]`)).toBeInViewport()
    await expect(rail.locator(`[data-action="rail-${action}"]`)).toHaveCount(1)
  }
  expect((await shortcuts.boundingBox())!.y).toBeLessThan((await settings.boundingBox())!.y)
  if (process.env.REDCODE_E2E_CAPTURE_RAIL_E === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-rail-E-closed.png"), animations: "disabled" })
  }

  await page.setViewportSize({ width: 390, height: 360 })
  // When the buttons themselves overflow, the last one must still be reachable.
  await rail.hover()
  await page.mouse.wheel(0, 400)
  await expect(settings).toBeInViewport({ ratio: 1 })
  for (const button of await shortcuts.getByRole("button").all()) await expect(button).toBeInViewport({ ratio: 1 })
  if (process.env.REDCODE_E2E_CAPTURE_RAIL_E === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-rail-E-short.png"), animations: "disabled" })
  }
  await rail.locator('[data-action="rail-workspaces"]').focus()
  await page.keyboard.press("Tab")
  await expect(shortcuts.getByRole("button", { name: "终端" })).toBeFocused()
  await page.keyboard.press("Tab")
  const preview = shortcuts.getByRole("button", { name: "网页预览" })
  await expect(preview).toBeFocused()
  await page.keyboard.press("Enter")
  await expect(page.locator('[data-component="html-preview-pane"]')).toBeVisible()
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  await page.locator('[data-action="html-preview-close"]').click()
  await expect(preview).toBeFocused()
  await page.setViewportSize({ width: 1280, height: 800 })

  await toggle(page).click()
  await expect(shortcuts).toHaveCount(0)
  const owner = rail.locator(`[data-rail-owner="${fixture.project.id}"]`)
  const create = owner.locator("..").locator('[data-action="project-new"]')
  await owner.hover()
  const labelWidth = (await owner.boundingBox())!.width
  await create.hover()
  expect(labelWidth / (labelWidth + (await create.boundingBox())!.width)).toBeCloseTo(0.7, 2)
  expect((await owner.boundingBox())!.width).toBe(labelWidth)
  await expect(tools).toHaveJSProperty("open", true)
  const summary = tools.locator("summary")
  await summary.click()
  await expect(tools).toHaveJSProperty("open", false)
  await toggle(page).click()
  await toggle(page).click()
  await expect(tools).toHaveJSProperty("open", false)
  await summary.press("Enter")
  await expect(tools).toHaveJSProperty("open", true)
  await expect(tools.getByRole("button")).toHaveCount(actions.length)
  await expect(tools.locator('[data-action="rail-flight"]')).toBeVisible()
  await expect(tools.getByRole("button", { name: "终端" })).toBeVisible()
  await expect(tools.getByRole("button", { name: "网页预览" })).toBeVisible()
  await expect(rail.locator('nav [data-action="rail-recent"]')).toHaveCount(1)
  await expect(rail.locator('[data-action="rail-providers"], [data-action="rail-scheme"]')).toHaveCount(0)
  if (process.env.REDCODE_E2E_CAPTURE_RAIL_E === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-rail-E-expanded.png"), animations: "disabled" })
  }

  const before = page.url()
  await page.locator('[data-island-tab="idle"]').click()
  await expect(page.locator('[data-slot="island-search"]')).toBeVisible()
  await page.keyboard.press("Escape")
  expect(page.url()).toBe(before)
  await settings.click()
  const modal = page.locator("dialog.gui-v2-settings")
  await modal.locator('[data-section="appearance"]').click()
  await expect(modal.locator(".gui-v2-scheme-strip")).toBeVisible()
  await modal.locator('[data-section="providers"]').click()
  await expect(modal.locator('[data-slot="settings-providers"]')).toBeVisible()
})

test("background reads and actions stay in the selected worktree without polling other projects", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 840 })
  const other = { ...fixture.project, id: "proj_side", worktree: "D:/Side", sandboxes: ["D:/Side-tree"] }
  const target = other.sandboxes[0]!
  const reads: string[] = []
  const cancelled: string[] = []
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/project"), (route) => route.fulfill({ json: [fixture.project, other] }))
  await page.route(api("/background"), (route) => {
    const dir = new URL(route.request().url()).searchParams.get("directory") ?? "Z:/Server"
    reads.push(dir)
    return route.fulfill({ json: [{ id: "same", title: dir, type: "task", startedAt: 1,
      status: cancelled.includes(dir) ? "cancelled" : "running" }] })
  })
  await page.route(api("/pty"), (route) => {
    reads.push(new URL(route.request().url()).searchParams.get("directory") ?? "Z:/Server")
    return route.fulfill({ json: [] })
  })
  await page.route(api("/background/same/cancel"), (route) => {
    cancelled.push(new URL(route.request().url()).searchParams.get("directory") ?? "Z:/Server")
    return route.fulfill({ json: { cancelled: ["same"] } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const editor = page.locator('main textarea[data-slot="draft"]')
  await editor.fill("留在原项目")
  if (await toggle(page).getAttribute("aria-expanded") !== "true") await toggle(page).click()
  await page.locator('.gui-v2-rail-tools [data-action="rail-background"]').click()
  const pane = page.locator(".global-background")
  await expect(pane.locator("strong")).toHaveText(fixture.directory)
  await expect(pane.locator("select")).toHaveValue(fixture.directory)
  await pane.locator("select").selectOption(target)
  await expect(pane.locator("strong")).toHaveText(target)
  await pane.locator('[data-action="background-stop-job"]').click()
  await expect(pane.locator('[data-status="cancelled"]')).toBeVisible()
  await pane.locator("select").selectOption(fixture.directory)
  await expect(pane.locator('[data-status="running"] strong')).toHaveText(fixture.directory)
  expect(cancelled).toEqual([target])
  expect([...new Set(reads)]).toEqual([fixture.directory, target])
  await expect(editor).toHaveValue("留在原项目")
})
