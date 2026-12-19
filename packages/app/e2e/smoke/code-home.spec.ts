import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { mockRedCodeServer } from "../utils/mock-server"
import { openSettings } from "./gui-v2-settings.fixture"
import { fixture } from "./session-timeline.fixture"

const home = "/v2.html#code"
const draft = 'textarea[data-slot="draft"]'
const api = (path: string) => (url: URL) =>
  url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path

const tasks = (count: number) => Array.from({ length: count }, (_, index) => ({
  ...fixture.sessions[0]!,
  id: `ses_home_card_${index}`,
  title: `Code task ${String(index).padStart(2, "0")}`,
  time: { created: 1700000000000 + index, updated: 1700000000000 + index },
}))

async function workspace(page: Page, sessions = fixture.sessions, sandboxes: string[] = []) {
  await mockRedCodeServer(page, {
    ...fixture,
    project: { ...fixture.project, sandboxes },
    sessions,
    pageMessages: () => ({ items: [] }),
  })
}

// 首发后阅读器会凭客户端生成的 messageID 读回回执，确认成功才交接新会话。
async function firstSend(page: Page, directory: string) {
  const session = { ...fixture.sessions[0]!, id: "ses_home_first", mode: "code", directory, title: "First from the workspace" }
  const created: { directory: string | null; body: unknown }[] = []
  const sent: { directory: string | null; body: { messageID: string; parts: Record<string, unknown>[] } }[] = []
  await page.route(api("/session"), (route) => {
    const request = route.request()
    if (request.method() !== "POST") return route.fallback()
    created.push({ directory: new URL(request.url()).searchParams.get("directory"), body: request.postDataJSON() })
    return route.fulfill({ json: session })
  })
  await page.route(api(`/session/${session.id}`), (route) => route.fulfill({ json: session }))
  await page.route(api(`/session/${session.id}/prompt_async`), (route) => {
    const request = route.request()
    sent.push({ directory: new URL(request.url()).searchParams.get("directory"), body: request.postDataJSON() })
    return route.fulfill({ status: 204 })
  })
  await page.route((url) => url.pathname.startsWith(`/session/${session.id}/message/`), (route) => {
    const body = sent[0]?.body
    if (!body || new URL(route.request().url()).pathname.split("/").pop() !== body.messageID) return route.fallback()
    return route.fulfill({
      json: {
        info: { id: body.messageID, role: "user", sessionID: session.id },
        parts: body.parts.map((part) => ({ ...part, sessionID: session.id, messageID: body.messageID })),
      },
    })
  })
  return async (text: string) => {
    const editor = page.locator(".workbench-home").locator(draft)
    await expect(editor).toHaveValue(text)
    expect(created).toHaveLength(0)
    expect(sent).toHaveLength(0)
    await editor.press("Enter")
    await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${session.id}$`))
    await expect(page.locator('[data-slot="session-directory"]')).toHaveText(directory)
    await expect(page.locator(draft)).toBeEditable()
    expect(created).toEqual([{ directory, body: expect.objectContaining({ mode: "code" }) }])
    expect(sent).toHaveLength(1)
    expect(sent[0]).toMatchObject({ directory, body: { model: fixture.provider.default, parts: [{ type: "text", text }] } })
  }
}

test("Code home keeps the draft while browsing idle history and sends only on Enter", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const sessions = tasks(21).reverse()
  await workspace(page, sessions)
  const send = await firstSend(page, fixture.directory)
  const cursor = `${sessions[19]!.time.updated}:${sessions[19]!.id}`
  await page.route(api("/session"), (route) => {
    const request = route.request()
    if (request.method() !== "GET") return route.fallback()
    const query = new URL(request.url()).searchParams
    if (query.get("archivedOnly") === "true") return route.fulfill({ json: [] })
    if (query.get("cursor") === cursor) return route.fulfill({ json: sessions.slice(20) })
    return route.fulfill({
      json: sessions.slice(0, Number(query.get("limit"))),
      headers: { "x-next-cursor": cursor, "access-control-expose-headers": "x-next-cursor" },
    })
  })
  await page.goto(home)
  const composer = page.locator(".workbench-home-compose")
  const usage = page.locator(".workbench-home-usage-panel")
  await expect(usage).toBeVisible()
  await expect(composer.locator('[data-action="choose-model"]')).toContainText(fixture.provider.default.modelID)
  const column = (await composer.boundingBox())!
  expect(column.x + column.width).toBeLessThanOrEqual((await usage.boundingBox())!.x)
  const text = "First from the workspace"
  await composer.locator(draft).fill(text)
  const idle = page.locator('[data-island-tab="idle"]')
  await expect(idle).toContainText("20+")
  await idle.click()
  const list = page.locator(".workbench-island-popover")
  const rows = list.locator(".workbench-island-row")
  await expect(rows).toHaveCount(20)
  await expect(rows.first()).toContainText("Code task 20")
  const search = list.locator('[data-slot="island-search"]')
  await search.fill("Code task 00")
  await list.locator('[data-action="island-load-more"][data-group="idle"]').click()
  await expect(rows).toHaveCount(1)
  await expect(rows.first()).toContainText("Code task 00")
  await search.fill("no-such-session")
  await expect(list.getByText("No matching sessions.", { exact: true })).toBeVisible()
  await expect(rows).toHaveCount(0)
  await search.clear()
  await expect(rows).toHaveCount(21)
  await search.press("Escape")
  await expect(list).toBeHidden()
  await expect(page).toHaveURL(home)
  await send(text)
})

test("saving a custom provider reports a configuration save, not a verified connection", async ({ page }) => {
  await workspace(page)
  await page.goto(home)
  const settings = await openSettings(page)
  await settings.locator('[data-section="providers"]').click()
  const section = settings.locator('[data-slot="settings-providers"]')
  await section.locator('[data-action="add-provider"]').click()
  const form = settings.locator(".gui-v2-settings-provider-form")
  await form.getByRole("textbox", { name: "Provider ID", exact: true }).fill("custom-smoke")
  await form.getByRole("textbox", { name: "Display name", exact: true }).fill("Smoke Provider")
  await form.getByRole("textbox", { name: "Base URL", exact: true }).fill("https://example.invalid/v1")
  await form.getByRole("textbox", { name: "ID", exact: true }).fill("smoke-model")
  await form.getByRole("textbox", { name: "Name", exact: true }).fill("Smoke Model")

  const saved = page.waitForRequest(
    (request) => request.method() === "PATCH" && new URL(request.url()).pathname === "/global/config",
  )
  await form.getByRole("button", { name: "Save", exact: true }).click()
  expect((await saved).postDataJSON()).toMatchObject({
    provider: {
      "custom-smoke": {
        name: "Smoke Provider",
        options: { baseURL: "https://example.invalid/v1" },
        models: { "smoke-model": { name: "Smoke Model" } },
      },
    },
  })
  await expect(section.locator('[data-tone="ok"][role="status"]')).toHaveText("Saved configuration for Smoke Provider")
  await expect(settings.getByText(/Smoke Provider connected/)).toHaveCount(0)
})

// 会话历史从首页固定列移到了会话岛，浮层、列表和操作按钮都应在窄窗口内可达。
for (const width of [1024, 900]) {
  test(`the Code history panel fits a ${width}px viewport without horizontal overflow`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    await workspace(page, tasks(6))
    await page.goto(home)
    const idle = page.locator('[data-island-tab="idle"]')
    await expect(idle).toContainText("6")
    await idle.click()
    const panel = page.locator(".workbench-island-popover")
    await expect(panel.locator(".workbench-island-row")).toHaveCount(6)
    await expect(panel.locator('[data-slot="island-search"]')).toBeInViewport({ ratio: 1 })
    const view = await panel.evaluate((el) => {
      const box = el.getBoundingClientRect()
      const root = document.documentElement
      return {
        client: root.clientWidth, scroll: root.scrollWidth, left: box.left, right: box.right,
        overflow: [el, ...el.querySelectorAll(".workbench-island-list, .workbench-island-row")]
          .map((row) => row.scrollWidth - row.clientWidth),
      }
    })
    expect(view.scroll).toBeLessThanOrEqual(view.client)
    expect(view.left).toBeGreaterThanOrEqual(0)
    expect(view.right).toBeLessThanOrEqual(view.client)
    expect(Math.max(...view.overflow)).toBeLessThanOrEqual(0)
  })
}

// V2 按实际投递目录保存草稿。切换目录时应恢复对应内容，并在首发后保留另一边的草稿。
for (const selectLinked of [false, true]) {
  test(`the worktree picker restores both drafts and sends only to ${selectLinked ? "the linked worktree" : "main"}`, async ({ page }) => {
    const linked = "C:/RedCode/SmokeLinkedWorktree"
    const target = selectLinked ? linked : fixture.directory
    await workspace(page, [{ ...fixture.sessions[0]!, directory: linked }], [linked])
    await page.route(api("/vcs"), (route) => {
      const directory = new URL(route.request().url()).searchParams.get("directory")
      return route.fulfill({ json: { branch: directory === linked ? "feature/smoke" : "main" } })
    })
    const send = await firstSend(page, target)
    await page.goto(home)
    const tree = page.locator("[data-home-tree]")
    const editor = page.locator(".workbench-home").locator(draft)
    async function choose(directory: string) {
      await tree.click()
      await page.locator(`[data-home-worktree="${directory}"]`).click()
      await expect(tree).toContainText(directory === linked ? "feature/smoke" : "main")
    }
    await expect(tree).toContainText("main")
    await editor.fill("Root draft")
    await choose(linked)
    await expect(editor).toHaveValue("")
    await editor.fill("Linked draft")
    await choose(fixture.directory)
    await expect(editor).toHaveValue("Root draft")
    if (selectLinked) await choose(linked)
    await page.reload()
    await expect(tree).toContainText(selectLinked ? "feature/smoke" : "main")
    await send(selectLinked ? "Linked draft" : "Root draft")
    await page.goto(home)
    await choose(selectLinked ? fixture.directory : linked)
    await expect(editor).toHaveValue(selectLinked ? "Root draft" : "Linked draft")
  })
}

test("the composer keeps a usable column when Code shares a narrow window", async ({ page }) => {
  await workspace(page)
  await page.setViewportSize({ width: 390, height: 800 })
  await page.goto(home)
  const host = page.locator(".workbench-home-compose .session-reader-composer")
  const editor = host.locator(draft)
  await expect(editor).toBeEditable()
  for (const width of [390, 900, 1024, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    const available = await host.evaluate((el) => Math.round(el.getBoundingClientRect().width))
    expect(available, "composer column in a " + width + "px window").toBeGreaterThanOrEqual(280)
    const text = `Draft in a ${width}px window`
    await editor.fill(text)
    await expect(editor).toHaveValue(text)
    await expect(editor).toBeInViewport({ ratio: 0.95 })
  }
})

test("Code archive retries an outage and keeps the title filter through cursor pagination", async ({ page }) => {
  const recent = tasks(20).reverse().map((row) => ({
    ...row,
    id: row.id.replace("card", "archive"),
    title: "Archived " + row.title,
    time: { ...row.time, archived: row.time.updated + 1 },
  }))
  const last = recent.at(-1)!
  const cursor = `${last.time.updated}:${last.id}`
  const older = {
    ...fixture.sessions[0]!, id: "ses_old_archive", title: "Old deployment notes",
    time: { created: 1, updated: 1, archived: 2 },
  }
  let offline = true
  const reads: (string | null)[] = []
  await workspace(page, tasks(12))
  await page.route(api("/session"), (route) => {
    const query = new URL(route.request().url()).searchParams
    if (query.get("archivedOnly") !== "true") return route.fallback()
    if (offline) return route.fulfill({ status: 503, json: { message: "Offline" } })
    reads.push(query.get("cursor"))
    if (query.get("cursor") === cursor) return route.fulfill({ json: [older] })
    return route.fulfill({
      json: recent,
      headers: { "x-next-cursor": cursor, "access-control-expose-headers": "x-next-cursor" },
    })
  })
  await page.goto(home)
  await expect(page.locator('[data-island-tab="idle"]')).toContainText("12")
  await page.locator('[data-island-tab="archived"]').click()
  const panel = page.locator(".workbench-island-popover")
  const retry = panel.getByRole("alert").getByRole("button", { name: "Retry" })
  await expect(retry).toBeVisible({ timeout: 20_000 })
  await expect(panel.getByText("No archived sessions yet.")).toHaveCount(0)
  offline = false
  await retry.click()
  await expect(panel.getByText(recent[0]!.title)).toBeVisible()
  await expect(panel.getByText(older.title)).toHaveCount(0)
  const search = panel.locator('[data-slot="island-search"]')
  await search.fill(older.title)
  const more = panel.locator('[data-action="island-load-more"][data-group="archived"]')
  await expect(panel.getByText(recent[0]!.title)).toHaveCount(0)
  await more.click()
  await expect(search).toHaveValue(older.title)
  await expect(panel.locator(".workbench-island-row")).toHaveCount(1)
  await expect(panel.getByText(older.title)).toBeVisible()
  await expect(more).toHaveCount(0)
  expect(reads).toEqual([null, cursor])
  await search.clear()
  await expect(panel.locator(".workbench-island-row")).toHaveCount(21)
  await expect(panel.getByText(recent[0]!.title)).toBeVisible()
  await expect(panel.getByText(older.title)).toBeVisible()
})

test("workspaces can be searched and collapsed without leaving Code or losing the previous draft", async ({ page }) => {
  const other = { ...fixture.project, id: "proj_extra", name: "ExtraWorkspace", worktree: "C:/RedCode/ExtraWorkspace" }
  await workspace(page)
  await page.route(api("/project"), (route) => route.fulfill({ json: [fixture.project, other] }))
  await page.goto(home)
  const toggle = page.locator("[data-home-project]")
  const filter = page.locator('[data-slot="workspace-search"]')
  await toggle.click()
  await page.locator(`[data-home-project-id="${fixture.project.id}"]`).click()
  await expect(toggle).toContainText(fixture.project.name)
  await page.locator(draft).fill("Task for the first project")
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(filter).toBeFocused()
  await filter.fill("extrawork")
  const result = page.locator("[data-home-project-id]")
  await expect(result).toHaveCount(1)
  await expect(result).toContainText(other.name)
  await result.click()
  await expect(toggle).toContainText(other.name)
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(page.locator(draft)).toHaveValue("")
  await toggle.click()
  await expect(page.locator(`[data-home-project-id="${other.id}"]`)).toHaveAttribute("aria-pressed", "true")
  await filter.press("Escape")
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(toggle).toBeFocused()
  await toggle.click()
  await page.locator(`[data-home-project-id="${fixture.project.id}"]`).click()
  await expect(page.locator(draft)).toHaveValue("Task for the first project")
  await expect(page).toHaveURL(home)
})

test("Skill Deck reuses slash selection, keeps the draft and supports favorites", async ({ page }) => {
  await workspace(page)
  await page.route(api("/command"), (route) => route.fulfill({ json: [
    { name: "review-ui", description: "Review a screenshot", source: "skill" },
    { name: "explain", description: "Explain a project", source: "skill" },
    { name: "reopen", description: "A regular command", source: "command" },
  ] }))
  const posts: string[] = []
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === "POST" && path.startsWith("/session")) posts.push(path)
  })
  // Skill Deck 位于项目的新会话编辑器，首页嵌入的紧凑编辑器不挂载该控件。
  await page.goto(`${home}/${fixture.project.id}/new`)
  const editor = page.locator(draft)
  const trigger = page.locator('[data-action="prompt-skills"]')
  const search = page.locator('[data-action="prompt-skills-search"]')
  const panel = page.getByRole("dialog", { name: "Skills" })
  const insert = panel.getByRole("button", { name: "Insert", exact: true })
  await editor.fill("Existing draft")
  await trigger.click()
  await expect(search).toBeFocused()
  await search.fill("review")
  await expect(insert).toBeDisabled()
  await expect(editor).toHaveValue("Existing draft")
  await search.press("Escape")
  await expect(trigger).toBeFocused()
  await editor.fill("")
  await trigger.click()
  await search.clear()
  await expect(panel.locator("[data-skill]")).toHaveCount(2)
  await expect(panel.getByText("reopen", { exact: true })).toHaveCount(0)
  await panel.getByRole("button", { name: "Favorite: review-ui" }).click()
  await panel.getByRole("button", { name: "Favorites", exact: true }).click()
  await expect(panel.locator("[data-skill]")).toHaveCount(1)
  await expect(insert).toBeEnabled()
  await insert.click()
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue("/review-ui ")
  await expect(search).toBeHidden()
  // 合成的 compositionstart 不会让 Chromium 接管真实按键，直接触发输入法发出的 keydown。
  await editor.dispatchEvent("compositionstart")
  await editor.dispatchEvent("keydown", { key: "Enter", code: "Enter", isComposing: true })
  await editor.dispatchEvent("compositionend")
  await expect(editor).toHaveValue("/review-ui ")
  await trigger.click()
  await expect(panel.locator('[data-slot="skill-deck-loaded"]')).toHaveCount(0)
  await expect(panel.locator('[data-skill="review-ui"] [data-action="prompt-skills-favorite"]')).toHaveAttribute("aria-pressed", "true")
  expect(posts).toHaveLength(0)
})

test("recent image tiles use completed workspace outputs and open the shared preview", async ({ page }) => {
  const session = fixture.sessions[0]!
  const imagePath = ".redcode/temp/smoke.png"
  const [user, assistant] = fixture.messages[fixture.sourceID].slice(-2)
  const tool = {
    id: "prt_smoke_image",
    type: "tool",
    tool: "image",
    sessionID: session.id,
    messageID: assistant!.info.id,
    callID: "call_smoke_image",
    state: {
      status: "completed",
      input: {},
      title: "smoke.png",
      output: "Generated image",
      metadata: { filepath: `${fixture.directory}/${imagePath}`, bytes: 68 },
      time: { start: 1700000000000, end: 1700000001000 },
    },
  }
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [session],
    pageMessages: () => ({ items: [user!, { ...assistant!, parts: [
      tool,
      { ...tool, id: "prt_failed_image", callID: "call_failed_image",
        state: { ...tool.state, status: "error", error: "Failed", metadata: { filepath: `${fixture.directory}/failed.png` } } },
    ] }] }),
  })
  const reads: { directory: string | null; path: string | null }[] = []
  await page.route(api("/file/content"), (route) => {
    const query = new URL(route.request().url()).searchParams
    reads.push({ directory: query.get("directory"), path: query.get("path") })
    return route.fulfill({ json: {
      type: "binary", encoding: "base64", mimeType: "image/png",
      content: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
    } })
  })
  await page.goto(home)
  const images = page.locator('[data-component="workbench-home-images"]')
  const toggle = images.locator('[data-action="home-images-toggle"]')
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  expect(reads).toEqual([])
  await toggle.click()
  const tile = images.getByRole("button", { name: "smoke.png", exact: true })
  await expect(tile).toBeVisible()
  await expect(images.locator('[data-slot="home-image-tile"]')).toHaveCount(1)
  await expect(tile.locator("img")).toHaveAttribute("src", /^data:image\/png;base64,/)
  await tile.press("Enter")
  const preview = page.getByRole("dialog", { name: "smoke.png" }).getByRole("img")
  await expect(preview).toBeVisible()
  await expect(preview).toHaveAttribute("src", (await tile.locator("img").getAttribute("src"))!)
  await page.keyboard.press("Escape")
  await expect(preview).toBeHidden()
  await expect(tile).toBeFocused()
  expect(reads).toEqual([{ directory: fixture.directory, path: imagePath }])
})

// 旧 Web 链接只兼容带 ses_* 的已有会话（utils/web-paths.ts）。新建草稿的 prompt 参数
// 属于原生 redcode://new-session，冷启动和热启动均由 gui-v2-deep-links.spec.ts 验证。
const homeEntry = `/v1/${base64Encode(fixture.directory)}/session`
test("the old new-session URL opens the same workspace and preserves its deep-link prompt", async ({ page }) => {
  test.skip(true, "V1 新建会话 URL 已退役。V2 Web 仅兼容已有会话，带提示词的新建链接由原生入口处理。")
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/companion", (route) => route.fulfill({ json: [] }))
  await page.goto(`${homeEntry}?prompt=Carry%20this%20draft`)
  await expect(page.locator('[data-component="home-compose-section"] [data-component="prompt-input"]')).toHaveText("Carry this draft")
  await expect(page.locator('[data-component="home-board-section"]')).toBeVisible()
})

// V2 项目选择器没有右键删除项目操作。浏览器不显示本地目录箭头，由
// gui-v2-workspaces.spec.ts 覆盖，服务器目录选择由 gui-v2-web-directory.spec.ts 覆盖。
test("a browser project menu only offers actions available in the browser", async ({ page }) => {
  test.skip(true, "V1 项目右键删除菜单已退役。V2 浏览器通过工作区选择器切换项目，只提供服务器目录选择。")
  await page.addInitScript((directory) => {
    localStorage.setItem("RedCode.global.dat:server", JSON.stringify({
      projects: { local: [{ worktree: directory, expanded: true }] },
    }))
  }, fixture.directory)
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.goto("/v1")
  await page.locator('[data-action="home-project-row"]').first().click({ button: "right" })
  await expect(page.getByRole("menuitem", { name: "Delete", exact: true })).toBeVisible()
  await expect(page.locator('[data-action="home-project-reveal"]')).toHaveCount(0)
})
