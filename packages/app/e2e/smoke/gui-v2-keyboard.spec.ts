import { expect, test, type Page } from "@playwright/test"
import { apiPath, json, mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const draft = 'main textarea[data-slot="draft"]'
const source = fixture.sessions[0]!
const companion = { id: "friend", name: "秋秋", directory: "D:/test/companions/friend" }
const projects = Array.from({ length: 8 }, (_, i) => ({
  ...fixture.project, id: "proj_" + i, worktree: "D:/Test/Proj" + i, name: "Project " + i,
}))

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1640, height: 950 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(apiPath("/companion"), (r) => json(r, [companion]))
  await page.route(apiPath("/project"), (r) => json(r, [fixture.project, ...projects]))
})

async function open(page: Page) {
  await page.goto("/v2.html#code/" + fixture.project.id + "/" + fixture.sourceID)
  const field = page.locator(draft)
  await field.fill("保留")
  return field
}

test("one queued message leaves the next message in steer mode", async ({ page }) => {
  const sent: unknown[] = []
  await page.route(apiPath("/session/status"), (r) => json(r, { [source.id]: { type: "busy" } }))
  await page.route(apiPath("/session/" + source.id + "/prompt_async"), (r) => {
    sent.push(r.request().postDataJSON())
    return json(r, true)
  })
  await page.route(apiPath("/permission"), (r) => json(r, [
    { id: "per_read", sessionID: source.id, permission: "read", patterns: ["main.ts"], always: [], metadata: {} },
  ]))
  await page.route(apiPath("/find/file"), (r) => json(r, []))
  const field = await open(page)
  const approval = page.locator("[data-action=permission-once]").first()
  await expect(approval).toBeVisible()
  const toggle = page.locator("[data-action=toggle-sidebar]")
  if (await toggle.getAttribute("aria-expanded") === "true") await toggle.click()
  await field.fill("给 @秋秋")
  await expect(page.locator("[data-slot=composer-completion-empty]")).toContainText("没有匹配")
  await page.locator("[data-action=rail-workspaces]").hover()
  await expect(page.locator(".gui-v2-project-flyout")).toBeVisible()
  await expect(field).toBeFocused()
  const timing = page.locator('[data-action="send-timing"]')
  await expect(timing).toHaveValue("steer")
  await field.press("Control+Shift+e")
  await expect.poll(() => sent.length).toBe(1)
  expect(sent[0]).toMatchObject({ delivery: "queue" })
  await expect(approval).toBeVisible()
  await field.fill("next")
  await expect(timing).toHaveValue("steer")
})

test("command navigation and template insertion do not send or overwrite a draft", async ({ page }) => {
  await page.route(apiPath("/command"), (r) => json(r, [
    { name: "review-test", template: "Review $ARGUMENTS", description: "检查今天的提交", source: "command" },
  ]))
  const field = await open(page)
  const choose = async (query: string) => {
    await page.keyboard.press("Control+Shift+p")
    const input = page.locator("[data-slot=command-query]")
    await expect(input).toBeFocused()
    await input.fill(query)
    await expect(page.locator("#v2-command-list button")).toHaveCount(1)
    await input.press("Enter")
  }
  await choose("排队")
  await expect(field).toHaveValue("保留")
  await choose("正文")
  await expect(page.locator("[data-slot=session-search-input]")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(field).toBeFocused()
  await choose("今天的提交")
  await expect(field).toHaveValue("/review-test 保留")
  await expect(field).toBeFocused()
  expect(await field.evaluate((el: HTMLTextAreaElement) => el.selectionStart)).toBe("/review-test ".length)
})

test("model presets and mode selection return to the same text selection", async ({ page }) => {
  const variants = { low: {}, high: {}, xhigh: {}, max: {} }
  await page.route(apiPath("/config/providers"), (r) => json(r, {
    providers: [{ id: "local", name: "Local", models: { alpha: { id: "alpha", variants }, beta: { id: "beta", variants } } }],
  }))
  await page.route(apiPath("/agent"), (r) => json(r, [{ name: "build", mode: "primary" }, { name: "plan", mode: "primary" }]))
  const field = await open(page)
  await field.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(0, 1))
  for (const model of ["alpha", "beta"]) {
    await page.keyboard.press("Control+'")
    const input = page.locator(".mep-search input")
    await expect(input).toBeFocused()
    await input.fill(model)
    await input.press("Enter")
    await page.locator("[data-slot=effort-slider-v2-thumb]").press("End")
    await page.locator("[data-action=pin-model]").click()
    await page.keyboard.press("Escape")
    await expect(field).toBeFocused()
    expect(await field.evaluate((el: HTMLTextAreaElement) => [el.selectionStart, el.selectionEnd])).toEqual([0, 1])
  }
  await page.locator("[data-action=swap-model]").click()
  await expect(page.locator("[data-action=choose-model]")).toContainText("alpha")
  await field.press("Control+.")
  await expect(page.locator("[data-agent-id=build]")).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await page.keyboard.press("Enter")
  await expect(page.locator("[data-action=choose-agent]")).toContainText("plan")
  await expect(field).toBeFocused()
  await expect(field).toHaveValue("保留")
})

test("session and project jumps restore the previous reader and draft", async ({ page }) => {
  const field = await open(page)
  const title = page.locator("main h1")
  await page.keyboard.press("Alt+ArrowDown")
  await expect(title).toHaveText(fixture.sessions[1]!.title)
  await expect(page.locator("main [data-component=session-reader]")).toHaveAttribute("data-state", "ready")
  const detail = apiPath("/session/" + source.id)
  const response = Promise.withResolvers<void>()
  await page.route(detail, async (route) => {
    await response.promise
    await route.fallback()
  }, { times: 1 })
  try {
    const request = page.waitForRequest((req) => detail(new URL(req.url())))
    await page.keyboard.press("Alt+ArrowUp")
    await request
    await expect(title).toHaveText(source.title)
    await page.keyboard.press("Control+Alt+n")
    await expect(field).toBeFocused()
    await expect(page).toHaveURL(new RegExp("#code/" + fixture.project.id + "$"))
  } finally {
    response.resolve()
  }
  await page.keyboard.press("Control+Alt+ArrowDown")
  await expect(page).toHaveURL(/#code\/proj_0/)
  await page.keyboard.press("Control+Alt+ArrowUp")
  await expect(title).toHaveText(source.title)
  await expect(field).toHaveValue("保留")
})

test("file search previews the highlighted path without attaching either result", async ({ page }) => {
  await page.route(apiPath("/find/file"), (r) => json(r, ["src/lib/test.ts", "src/nested/test.ts", "../outside.ts"]))
  await page.route(apiPath("/file/content"), (r) => json(r, { type: "text", content: "if (ready) return true" }))
  const field = await open(page)
  await field.press("Control+Alt+p")
  const search = page.locator("[data-slot=quick-file]")
  await expect(search).toBeFocused()
  await search.fill("test.ts")
  await expect(page.locator("[data-action=quick-file-open]")).toHaveCount(2)
  await search.press("ArrowDown")
  await search.press("Enter")
  await expect(page.locator("[data-slot=file-view]")).toHaveAttribute("data-clipboard-file", "src/nested/test.ts")
  await expect(field).toHaveValue("保留")
})

test("F2 cancels cleanly and pinned workspaces stay reachable with the rail collapsed", async ({ page }) => {
  await open(page)
  const title = page.locator("main h1")
  await title.press("F2")
  const input = page.locator("[data-slot=session-rename-input]")
  await expect(input).toBeFocused()
  expect(await input.evaluate((el: HTMLInputElement) => el.selectionEnd! - el.selectionStart!)).toBe(source.title.length)
  await input.fill("changed")
  await input.press("Escape")
  await expect(title).toHaveText(source.title)
  const toggle = page.locator("[data-action=toggle-sidebar]")
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click()
  await page.locator(".gui-v2-rail-projects-more").click()
  await page.locator('[data-rail-owner="proj_6"]').click({ button: "right" })
  await page.locator("[data-action=pin-project]").click()
  await toggle.click()
  await page.locator("[data-action=rail-workspaces]").hover()
  const first = page.locator(".gui-v2-project-flyout a").first()
  await expect(first).toContainText("Project 6")
  await first.click()
  await expect(page).toHaveURL(/#code\/proj_6$/)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
})

test("Escape closes the last open tool without rejecting the request behind the draft", async ({ page }) => {
  const replies: unknown[] = []
  await page.route(apiPath("/permission"), (r) => json(r, [{
    id: "per_esc", sessionID: source.id, permission: "edit", patterns: ["file"], always: [], metadata: {},
  }]))
  await page.route(apiPath("/permission/per_esc/reply"), (r) => {
    replies.push(r.request().postDataJSON())
    return json(r, true)
  })
  const field = await open(page)
  const card = page.locator('[data-request-id="per_esc"]')
  await expect(card).toBeVisible()
  const toggle = page.locator("[data-action=toggle-sidebar]")
  if (await toggle.getAttribute("aria-expanded") === "true") await toggle.click()
  await field.focus()
  await page.locator("[data-action=rail-workspaces]").hover()
  await expect(page.locator(".gui-v2-project-flyout")).toBeVisible()
  await page.keyboard.press("Control+Enter")
  await expect(page.locator(".gui-v2-project-flyout")).toBeHidden()
  await expect(card).toBeVisible()
  const more = page.locator("main [data-action=reply-more]").last()
  await more.locator("..").hover()
  await more.click()
  await expect(more).toHaveAttribute("aria-expanded", "true")
  await page.keyboard.press("Escape")
  await expect(more).toHaveAttribute("aria-expanded", "false")
  for (const [key, slot] of [["Control+Shift+k", "session-search-input"], ["Control+Alt+p", "quick-file"]] as const) {
    await field.press(key)
    const input = page.locator(`[data-slot=${slot}]`).first()
    await input.fill("index")
    await field.click()
    await page.keyboard.press("Escape")
    await expect(input).toBeHidden()
    await expect(card).toBeVisible()
    await expect(field).toBeFocused()
  }
  expect(replies).toEqual([])
  await page.keyboard.press("Escape")
  await expect.poll(() => replies).toEqual([{ reply: "reject" }])
})

test("round trip to the main composer sends only to the temporary discussion", async ({ page }) => {
  await page.setViewportSize({ width: 2400, height: 1120 })
  const requests: string[] = []
  await page.route(/\/session\/[^/]+\/(side-chat|prompt_async)/, (route) => {
    requests.push(new URL(route.request().url()).pathname)
    return route.fulfill({ contentType: "text/event-stream", body: "" })
  })
  const main = await open(page)
  await page.locator("[data-action=daily-toggle]").click()
  const daily = page.locator("#dock-daily textarea[data-slot=draft]")
  await daily.fill("给秋秋")
  await page.locator("[data-action=dock-split]").click()
  const temporary = page.locator("[data-slot=side-chat-input]")
  await page.locator("[data-slot=side-chat-model]").click()
  await page.locator('#dock-temporary [data-model-id="claude-opus-4-6"]').click()
  await temporary.fill("只在这里讨论")
  await expect(page.locator("[data-action=side-chat-send]")).toBeEnabled()
  await page.keyboard.press("Control+Alt+m")
  await expect(main).toBeFocused()
  await page.keyboard.press("Control+Alt+m")
  await expect(temporary).toBeFocused()
  await page.keyboard.press("Enter")
  await expect.poll(() => requests).toEqual([`/session/${source.id}/side-chat`])
  await expect(daily).toHaveValue("给秋秋")
  await expect(main).toHaveValue("保留")
})

test("navigation leaves native inputs, empty search, temporary discussions and completions in place", async ({ page }) => {
  await page.route(apiPath("/session/status"), (r) => json(r, { [source.id]: { type: "busy" } }))
  const main = await open(page)
  const stay = async (selector: string, key = "Alt+ArrowDown") => {
    const editor = page.locator(selector).first()
    await editor.focus()
    await page.keyboard.press(key)
    await page.keyboard.press("Escape")
    await expect(page.locator("main h1")).toHaveText(source.title)
  }
  await stay("[data-action=send-timing]")
  await main.press("Control+Shift+k")
  await stay("[data-slot=session-search-input]")
  await main.press("Control+Alt+p")
  await stay("[data-slot=quick-file]", "Control+Alt+n")
  await main.fill("/")
  await expect(page.locator("[data-slot=composer-completion]")).toBeVisible()
  await stay(draft, "Control+Alt+n")
  await page.locator("[data-action=daily-toggle]").click()
  await page.locator("[data-action=dock-temporary]").click()
  const temp = page.locator("[data-slot=side-chat-input]")
  await temp.fill("keep")
  await temp.press("Alt+ArrowDown")
  await expect(temp).toBeFocused()
  await expect(main).toHaveValue("/")
  await expect(page.locator("main h1")).toHaveText(source.title)
})

test("releasing an unrelated modifier does not accept a recent-session preview", async ({ page }) => {
  const field = await open(page)
  await field.press("Alt+ArrowDown")
  await expect(page.locator("main h1")).toHaveText(fixture.sessions[1]!.title)
  await page.keyboard.down("Control")
  await page.keyboard.down("Alt")
  await page.keyboard.press("j")
  const preview = page.locator(".gui-v2-recent-preview")
  await expect(preview).toBeVisible()
  await page.keyboard.press("Shift")
  await expect(preview).toBeVisible()
  await page.keyboard.up("Alt")
  await page.keyboard.up("Control")
  await expect(page.locator("main h1")).toHaveText(source.title)
  await page.keyboard.down("Control")
  await page.keyboard.down("Alt")
  await page.keyboard.press("j")
  await expect(preview).toBeVisible()
  await page.keyboard.press("Escape")
  await page.keyboard.up("Alt")
  await page.keyboard.up("Control")
  await expect(preview).toBeHidden()
  await expect(page.locator("main h1")).toHaveText(source.title)
})

test("changing send or resetting approval protects the effective fallback in both binding orders", async ({ page }) => {
  await open(page)
  await page.locator("[data-action=open-settings]").click()
  const dialog = page.locator("dialog.gui-v2-settings")
  await dialog.locator("[data-section=keys]").first().click()
  const row = (name: string) => dialog.locator(`[data-keybind="v2.${name}"]`)
  const send = row("prompt.send").locator("select")
  const music = row("musicToggle").locator("[data-action=shortcut-record]")
  const once = row("approve").locator("[data-action=shortcut-record]")
  const fallback = "Control+Alt+Enter"
  await music.click()
  await music.press(fallback)
  await expect(send.locator('option[value="mod+enter"]')).toBeDisabled()
  await expect(row("prompt.send")).toContainText("音乐播放或暂停")
  await expect(send).toHaveValue("enter")
  await expect(once).toHaveText("Ctrl+Enter")
  await row("prompt.send").locator("[data-action=resolve-approve-conflict]").click()
  await expect(music).toBeFocused()
  await once.click()
  await once.press("Alt+7")
  await send.selectOption("mod+enter")
  await row("approve").locator("[data-action=shortcut-reset]").click()
  await expect(row("approve").getByRole("alert")).toContainText("音乐播放或暂停")
  await expect(once).toHaveText("Alt+7")
  await row("musicToggle").locator("[data-action=shortcut-reset]").click()
  await row("approve").locator("[data-action=shortcut-reset]").click()
  await expect(once).toHaveText("Ctrl+Alt+Enter")
  await music.click()
  await music.press(fallback)
  await expect(row("musicToggle").getByRole("alert")).toContainText("允许一次")
  await expect(row("musicToggle").getByRole("alert")).toBeInViewport({ ratio: 1 })
})

test("pinning previews the displaced project and passive hover does not trap keyboard commands", async ({ page }) => {
  const field = await open(page)
  const toggle = page.locator("[data-action=toggle-sidebar]")
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click()
  await page.locator(".gui-v2-rail-projects-more").click()
  const pin = page.locator("[data-action=pin-project]")
  for (let i = 1; i <= 5; i++) {
    await page.locator(`[data-rail-owner=proj_${i}]`).click({ button: "right" })
    if (i === 5) {
      await expect(pin).toContainText("取消固定「Project 1」")
      await expect(pin).toBeInViewport({ ratio: 1 })
      await page.keyboard.press("Control+Shift+p")
      await expect(page.locator("[data-slot=command-query]")).toBeHidden()
    }
    await pin.click()
  }
  await expect(page.locator("[data-rail-owner=proj_1]")).not.toContainText("★")
  await expect(page.locator("[data-rail-owner=proj_5]")).toContainText("★")
  await toggle.click()
  await field.focus()
  await page.locator("[data-action=rail-workspaces]").hover()
  await expect(page.locator(".gui-v2-project-flyout")).toBeVisible()
  await expect(field).toBeFocused()
  await page.keyboard.press("Control+Shift+p")
  await expect(page.locator("[data-slot=command-query]")).toBeFocused()
  await expect(page.locator(".gui-v2-project-flyout")).toBeHidden()
})

test("title shortcuts and commands locate requests without authorizing, unavailable targets stay out", async ({ page }) => {
  const replies: unknown[] = []
  await page.route(apiPath("/permission"), (r) => json(r, replies.length ? [] : [{
    id: "per_locate", sessionID: source.id, permission: "edit", patterns: ["a"], always: [], metadata: {},
  }]))
  await page.route(apiPath("/permission/per_locate/reply"), (r) => {
    replies.push(r.request().postDataJSON())
    return json(r, true)
  })
  const field = await open(page)
  const card = page.locator("[data-request-id=per_locate]")
  const title = page.locator("main h1")
  await expect(card).toBeVisible()
  await title.press("Control+Enter")
  await title.press("Control+Shift+y")
  await expect(card).toBeFocused()
  await title.press("Control+Shift+p")
  const input = page.locator("[data-slot=command-query]")
  await input.fill("授权与提问")
  await input.press("Enter")
  await expect(card).toBeFocused()
  expect(replies).toEqual([])
  await page.keyboard.press("Escape")
  await expect(card).toHaveCount(0)
  await field.press("Control+Shift+p")
  for (const query of ["授权与提问", "接管屏幕"]) {
    await input.fill(query)
    await expect(page.locator("#v2-command-list button")).toHaveCount(0)
    await expect(page.locator("#v2-command-list")).toContainText("没有匹配")
  }
  await input.fill("删除会话")
  await input.press("Enter")
  await expect(page.locator("main [data-action=session-menu]").first()).toBeFocused()
  await expect(page.locator("[data-action=session-delete]")).toHaveCount(0)
  expect(replies).toEqual([{ reply: "reject" }])
})
