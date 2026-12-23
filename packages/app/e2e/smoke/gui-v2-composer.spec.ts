// 输入区三件套：/ 命令、! 直接执行、@ 文件；以及从用户轮次分叉出新会话。
// 全部走真实路由与请求体，不靠按钮成功响应伪造历史。
import { expect, test, type Page } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test.use({ trace: "off" })

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const id = fixture.sourceID
const directory = fixture.directory
const session = fixture.sessions.find((item) => item.id === id)!

type Part = { type: string; text?: string }
type Row = { info: { id: string; role: "user" | "assistant"; time: { created: number } }; parts: Part[] }

const loaded = ((fixture.messages[id] ?? []).slice(0, 4) as unknown as Row[]).slice()
const users = loaded.filter((row) => row.info.role === "user")
const firstBody = users[0]!.parts.find((part) => part.type === "text")?.text ?? ""

type Command = { method: string; path: string; body?: unknown; url?: string }

async function open(
  page: Page,
  options: {
    commands: Command[]
    searches: string[]
    files?: (query: string) => string[]
    forkID?: string | null
    forkGate?: Promise<void>
    rows?: Row[]
  },
) {
  await mockRedCodeServer(page, {
    provider: fixture.provider,
    directory,
    project: fixture.project,
    sessions: fixture.sessions,
    pageMessages: () => ({ items: options.rows ?? loaded }),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}`,
    (route) => json(route, session),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === `/session/${id}/shell`,
    async (route) => {
      options.commands.push({ method: "POST", path: "shell", body: route.request().postDataJSON() })
      return json(route, {})
    },
  )
  await page.route(
    (url) => url.port === PORT && /^\/session\/[^/]+\/fork$/.test(url.pathname),
    async (route) => {
      options.commands.push({
        method: "POST",
        path: "fork",
        body: route.request().postDataJSON(),
        url: new URL(route.request().url()).pathname,
      })
      await options.forkGate
      if (!options.forkID) return json(route, { error: { message: "nope" } }, 500)
      return json(route, {
        ...session,
        id: options.forkID,
        slug: "forked",
        title: "Forked",
      })
    },
  )
  // 分叉出来的会话要能被打开：详情和消息列表都给空集，避免导航后报错。
  if (options.forkID) {
    await page.route(
      (url) => url.port === PORT && url.pathname === `/session/${options.forkID}`,
      (route) => json(route, { ...session, id: options.forkID!, slug: "forked", title: "Forked" }),
    )
    await page.route(
      (url) => url.port === PORT && url.pathname === `/session/${options.forkID}/message`,
      (route) => json(route, { items: [] }),
    )
  }
  await page.route(
    (url) => url.port === PORT && url.pathname === "/command",
    (route) => json(route, [{ name: "init", description: "Create AGENTS.md" }]),
  )
  await page.route(
    (url) => url.port === PORT && url.pathname === "/find/file",
    (route) => {
      const query = new URL(route.request().url()).searchParams.get("query") ?? ""
      options.searches.push(query)
      return json(route, options.files?.(query) ?? [])
    },
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${id}`)
  const reader = page.locator('main [data-component="session-reader"]')
  await expect(reader.locator('[data-slot="row"]').first()).toBeVisible()
  return reader
}

test("the composer completes slash commands, files and runs shell text directly", async ({ page }) => {
  const commands: Command[] = []
  const searches: string[] = []
  await page.setViewportSize({ width: 1440, height: 900 })
  const reader = await open(page, {
    commands,
    searches,
    rows: loaded.map((row, index) => index === loaded.length - 1
      ? { ...row, parts: row.parts.map((part) => part.type === "text" ? { ...part, text: "Earlier output.\n\n".repeat(110) } : part) }
      : row),
    files: (query) => (query.startsWith("ap") ? ["src/app.ts"] : []),
  })
  const draft = reader.locator('textarea[data-slot="draft"]')
  const list = page.locator('[data-slot="composer-completion"]')

  // / 命令：候选来自真实 /command，Enter 只补全不发请求。
  await draft.click()
  await draft.type("/in")
  await expect(list).toBeVisible()
  await expect(list.locator('[data-item-id="init"]')).toBeVisible()
  await draft.press("Enter")
  await expect(draft).toHaveValue("/init ")
  await expect(list).toHaveCount(0)
  await expect.poll(() => commands.length).toBe(0)

  // @ 文件：走 /find/file，选中后插入路径。
  await draft.fill("look at @ap")
  await expect.poll(() => searches.includes("ap")).toBe(true)
  await expect(list.locator('[data-item-id="src/app.ts"]')).toBeVisible()
  await draft.press("Enter")
  await expect(draft).toHaveValue("look at @src/app.ts")
  await page.reload()
  await expect(draft).toHaveValue("look at @src/app.ts")
  await expect(reader.locator('[data-slot="attachment"]')).toContainText("app.ts")


  // 已添加的 @ 文件不能被 shell 静默吃掉。
  await draft.fill("!rg --files")
  await draft.press("Enter")
  await expect(reader.getByText("Commands cannot send attachments", { exact: false })).toBeVisible()
  await expect(draft).toHaveValue("!rg --files")
  expect(commands).toHaveLength(0)
  await reader.locator('[data-action="remove-attachment"]').click()

  const transcript = reader.locator('[data-slot="viewport"]')
  const latest = reader.locator('[data-slot="latest"]')
  await expect.poll(() => transcript.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(700)
  await transcript.evaluate((el) => { el.scrollTop -= 600 })
  await expect(latest).toBeEnabled()

  // 移除附件后走 /session/:id/shell，清空输入，不产生消息请求。
  await draft.press("Enter")
  await expect.poll(() => commands.length).toBe(1)
  expect(commands[0]).toMatchObject({ method: "POST", path: "shell" })
  expect((commands[0]!.body as { command: string }).command).toBe("rg --files")
  await expect(draft).toHaveValue("")
  await expect(latest).toBeDisabled()
  await expect.poll(() => transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
})

test("forking a turn opens a new session with the original text as its draft", async ({ page }) => {
  const commands: Command[] = []
  const searches: string[] = []
  const forkID = "ses_smoke_fork"
  await page.setViewportSize({ width: 1440, height: 900 })
  const reader = await open(page, { commands, searches, forkID })
  const row = page.locator(`[data-slot="viewport"] [data-row-id="${users[0]!.info.id}"]`)
  await row.hover()
  await row.locator('[data-action="fork-message"]').click()
  await expect.poll(() => commands.length).toBe(1)
  expect(commands[0]).toMatchObject({ method: "POST", path: "fork" })
  expect((commands[0]!.body as { messageID: string }).messageID).toBe(users[0]!.info.id)
  // 宿主换到新会话路由，原消息正文成为新会话草稿。
  await expect.poll(() => page.url()).toContain(forkID)
  const next = page.locator('main [data-component="session-reader"] textarea[data-slot="draft"]')
  await expect(next).toHaveValue(firstBody)
})

test("a late fork does not navigate away from the project the user opened", async ({ page }) => {
  const commands: Command[] = []
  const gate = Promise.withResolvers<void>()
  const forkID = "ses_smoke_late_fork"
  await open(page, { commands, searches: [], forkID, forkGate: gate.promise })
  const row = page.locator(`[data-slot="viewport"] [data-row-id="${users[0]!.info.id}"]`)
  await row.hover()
  await row.locator('[data-action="fork-message"]').click()
  await expect.poll(() => commands.length).toBe(1)
  await expect(row.locator('[data-action="fork-message"]')).toBeDisabled()
  await row.locator('[data-action="fork-message"]').dispatchEvent("click")
  expect(commands).toHaveLength(1)
  const projectHash = `#code/${fixture.project.id}`
  await page.evaluate((hash) => (location.hash = hash), projectHash)
  await expect(page.locator('main [data-component="session-reader"]:not([data-draft])')).toHaveCount(0)
  const response = page.waitForResponse((item) => item.url().includes("/fork") && item.status() === 200)
  gate.resolve()
  await response
  // The late response still seeds the new session's draft for later use.
  await expect
    .poll(() => page.evaluate((text) => Object.values(localStorage).some((value) => value.includes(text)), firstBody))
    .toBe(true)
  expect(new URL(page.url()).hash).toBe(projectHash)
})

test("a failed fork reports it and keeps the current session", async ({ page }) => {
  const commands: Command[] = []
  const searches: string[] = []
  await open(page, { commands, searches, forkID: null })
  const before = page.url()
  const row = page.locator(`[data-slot="viewport"] [data-row-id="${users[0]!.info.id}"]`)
  await row.hover()
  await row.locator('[data-action="fork-message"]').click()
  await expect(page.locator('[data-slot="rewind-error"]')).toBeVisible()
  expect(page.url()).toBe(before)
})

test("a tall composer image can be closed over the desktop title bar", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/verify-v2-host.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  await page.goto("/verify-v2-host.html")
  const editor = page.locator('textarea[data-slot="draft"]')
  await editor.fill("keep this draft")
  await editor.evaluate(async (field) => {
    const canvas = document.createElement("canvas")
    canvas.width = 400
    canvas.height = 1600
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"))
    const clipboardData = new DataTransfer()
    clipboardData.items.add(new File([blob!], "portrait.png", { type: "image/png" }))
    field.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }))
  })
  const thumbnail = page.locator('[data-action="preview-attachment"]')
  await thumbnail.click()
  const dialog = page.getByRole("dialog", { name: "portrait.png" })
  const close = dialog.locator('[data-action="close-image"]')
  const header = page.locator(".gui-v2-header")
  await expect(dialog.locator("img")).toHaveJSProperty("naturalHeight", 1600)
  const buttonBox = (await close.boundingBox())!
  const headerBox = (await header.boundingBox())!
  expect(buttonBox.y + buttonBox.height / 2).toBeLessThan(headerBox.y + headerBox.height)
  // A DOM click alone passes even when Electron consumes native pointer input here.
  await expect(header).toHaveCSS("-webkit-app-region", "no-drag")
  await close.click()
  await expect(dialog).toHaveCount(0)
  await expect(header).toHaveCSS("-webkit-app-region", "drag")
  await thumbnail.click()
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(thumbnail).toBeFocused()
  await expect(editor).toHaveValue("keep this draft")
})

test("XLSX and Markdown references persist and send only file URLs", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 960 })
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
    await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))

  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route((url) => url.pathname === "/verify-v2-host.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  await page.route((url) => url.pathname === "/find/file", (route) =>
    json(route, ["docs/Release Plan.md"]),
  )
  await page.goto(`/verify-v2-host.html?local-docs=1#code/${fixture.project.id}/${id}`)
  const editor = page.locator('textarea[data-slot="draft"]')
  const picker = page.locator('[data-slot="attachment-picker"]')
  const references = page.locator('[data-slot="attachment"]').filter({ has: page.locator('[data-slot="document-reference"]') })
  await expect(picker).toHaveAttribute("accept", /\.xlsx/)
  const fixturePath = process.env.REDCODE_E2E_WORKBOOK
  await picker.setInputFiles(fixturePath ?? {
    name: "redspace-plan.xlsx",
    mimeType: "application/x-zip-compressed",
    buffer: Buffer.from([0x50, 0x4b, 3, 4]),
  })
  await expect(references.first()).toContainText("redspace-plan.xlsx")

  // The other document uses the workspace picker and does not need a native copy.
  await editor.fill("@release")
  await page.locator('[data-item-id="docs/Release Plan.md"]').click()
  await editor.fill("对照这两份文件，核对发版清单。")
  await expect(references.nth(1)).toContainText("Release Plan.md")
  await page.reload()
  await expect(references).toHaveCount(2)
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) {
    await page.screenshot({ path: info.outputPath("document-references.png") })
  }
  const request = page.waitForRequest((request) => request.url().includes(`/session/${id}/prompt_async`))
  await page.locator('[data-action="send-message"]').click()
  const payload = (await request).postDataJSON() as { parts: Array<{ type: string; mime?: string; url?: string }> }
  const files = payload.parts.filter((part) => part.type === "file")
  expect(files).toHaveLength(2)
  expect(files.every((file) => file.mime === "application/x-redspace-document-reference")).toBe(true)
  expect(files[0]?.url).toMatch(/^file:\/\/\/C:\/RedCode\/SmokeProject\/\.attachments\/prt_.*\.xlsx$/)
  expect(files[1]?.url).toBe("file:///C:/RedCode/SmokeProject/docs/Release%20Plan.md")
  expect(JSON.stringify(payload)).not.toContain("base64")
})
