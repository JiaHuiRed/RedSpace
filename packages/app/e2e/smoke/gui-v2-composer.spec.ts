// 输入区三件套：/ 命令、! 确认执行、@ 文件；以及从用户轮次分叉出新会话。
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
  await expect(reader.locator('[data-slot="compose-intent"]')).toContainText("rg --files")
  expect(commands).toHaveLength(0)
  await reader.locator('[data-action="confirm-shell"]').click()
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

test("a tall composer image can be closed over the desktop title bar", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ colorScheme: "dark" })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route("**/verify-v2-host.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  await page.goto(`/verify-v2-host.html#code/${fixture.project.id}/${id}`)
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
  expect((await dialog.boundingBox())!.width).toBeLessThan(400)
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("image-portrait.png") })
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

test("an in-flight file read stays with its original draft across a round trip", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route((url) => url.pathname === "/verify-v2-host.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  await page.goto(`/verify-v2-host.html?local-media=1#code/${fixture.project.id}/${id}`)
  const editor = page.locator('main [data-slot="draft"]')
  await editor.fill("original draft")
  await page.evaluate(() => {
    const read = Blob.prototype.arrayBuffer
    Blob.prototype.arrayBuffer = async function () {
      if (this instanceof File && this.name === "notes.txt")
        await new Promise<void>((resume) => { Object.assign(window, { resumeRead: () => resume() }) })
      return read.call(this)
    }
  })
  await page.locator('main [data-slot="attachment-picker"]').setInputFiles({
    name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("delay this file"),
  })
  await page.waitForFunction(() => "resumeRead" in window)
  const go = (target: string) => page.evaluate((hash) => { location.hash = hash }, `#code/${fixture.project.id}/${target}`)
  await go(fixture.targetID)
  await expect(editor).toHaveValue("")
  await page.evaluate(() => (window as unknown as { resumeRead(): void }).resumeRead())
  const tray = page.locator('main [data-slot="attachment"]')
  await expect(tray).toHaveCount(0)
  await go(id)
  await expect(editor).toHaveValue("original draft")
  await expect(tray).toHaveCount(1)
  await expect(tray).toContainText("notes.txt")
})

test("local recording picker and workspace mentions send references, not raw audio or video", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [] }) })
  await page.route((url) => url.pathname === "/verify-v2-host.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  await page.route((url) => url.pathname === "/find/file", (route) => json(route, ["audio/commentary.wav"]))
  await page.goto(`/verify-v2-host.html?local-docs=1&local-media=1#code/${fixture.project.id}/${id}`)
  const editor = page.locator('textarea[data-slot="draft"]')
  const picker = page.locator('[data-slot="attachment-picker"]')
  const badges = page.locator('[data-slot="media-reference"]')
  await expect(picker).toHaveAttribute("accept", /\.mp4/)
  const video = { name: "Demo #1.mp4", mimeType: "video/mp4", buffer: Buffer.from("not inline") }
  await picker.setInputFiles(video)
  await expect(badges).toHaveCount(1)
  await expect(page.locator('[data-action="video-codex"]')).toBeDisabled()
  await page.locator('[data-action="remove-attachment"]').click()
  await expect(badges).toHaveCount(0)
  await picker.setInputFiles(video)
  await editor.fill("@commentary")
  await page.locator('[data-item-id="audio/commentary.wav"]').click()
  await editor.fill("画面切换时，旁白说了什么？")
  await expect(badges).toHaveCount(2)
  await page.reload()
  await expect(badges).toHaveText([/视频|Video/, /音频|Audio/])
  await expect(page.locator('[data-action="video-local"]')).toHaveCount(1)
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
    await page.screenshot({ path: info.outputPath("recordings.png") })
  const request = page.waitForRequest((r) => r.url().includes(`/session/${id}/prompt_async`))
  await page.locator('[data-action="send-message"]').click()
  const submission = await request
  expect(submission.headers()["x-redspace-input"]).toBeUndefined()
  const payload = submission.postDataJSON() as { parts: Array<{ type: string; mime?: string; url?: string }> }
  const files = payload.parts.filter((part) => part.type === "file")
  expect(files.map((part) => part.url)).toEqual([
    "file:///C:/Clips/Demo%20%231.mp4",
    "file:///C:/RedCode/SmokeProject/audio/commentary.wav",
  ])
  expect(files.every((file) => file.mime === "application/x-redspace-media-reference")).toBe(true)
  expect(JSON.stringify(payload)).not.toContain("base64")
})

async function setupCodexVideo(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const model = { providerID: "openai", id: "gpt-6.3-astra" }
  const astra = { ...session, model }
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [astra],
    provider: {
      all: [{ id: "openai", name: "OpenAI", models: { [model.id]: { id: model.id, name: "GPT-6.3 Astra", limit: { context: 200_000 } } } }],
      connected: ["openai"],
      default: { providerID: model.providerID, modelID: model.id },
    },
    pageMessages: () => ({ items: [] }),
  })
  await page.route((url) => url.pathname === `/session/${id}`, (route) => json(route, astra))
  await page.route((url) => url.pathname === "/verify-v2-host.html", (route) => route.fulfill({
    contentType: "text/html",
    body: '<div id="root"></div><script type="module" src="/e2e/smoke/gui-v2-host.fixture.tsx"></script>',
  }))
  return `/verify-v2-host.html?local-docs=1&local-media=1#code/${fixture.project.id}/${id}`
}

test("Codex video intent is per attachment across picker, drop, @ and reload", async ({ page }, info) => {
  const url = await setupCodexVideo(page)
  await page.route((url) => url.pathname === "/find/file", (route) => json(route, ["clips/scene.webm"]))
  await page.goto(url)
  const editor = page.locator('textarea[data-slot="draft"]')
  const cloud = page.locator('[data-action="video-codex"]')
  const local = page.locator('[data-action="video-local"]')
  const notice = page.locator('[data-slot="codex-video-notice"]')
  await page.locator('[data-slot="attachment-picker"]').setInputFiles({
    name: "Demo #1.mp4", mimeType: "video/mp4", buffer: Buffer.from("fixture"),
  })
  await expect(local).toHaveAttribute("aria-pressed", "true")
  await cloud.press("Space")
  await expect(cloud).toBeFocused()
  await expect(notice).toContainText("单次确认")
  await local.click()
  await expect(notice).toHaveCount(0)
  await editor.dispatchEvent("drop", { dataTransfer: await page.evaluateHandle(() => {
    const data = new DataTransfer()
    data.items.add(new File(["fixture"], "take.MP4", { type: "video/mp4" }))
    return data
  }) })
  await editor.fill("@scene")
  await page.locator('[data-item-id="clips/scene.webm"]').click()
  await editor.fill("比较这三个片段。")
  await cloud.nth(2).click()
  await cloud.nth(1).click()
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) {
    await page.locator(".session-reader-composer").screenshot({ path: info.outputPath("video-light.png") })
    await page.setViewportSize({ width: 850, height: 800 })
    await page.emulateMedia({ colorScheme: "dark" })
    await page.evaluate(() => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="slateblue"/></svg>'
      localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({ chatBackground: "data:image/svg+xml," + encodeURIComponent(svg) }))
    })
  }
  await page.reload()
  await expect(local.first()).toHaveAttribute("aria-pressed", "true")
  await expect(cloud.nth(1)).toHaveAttribute("aria-pressed", "true")
  await expect(cloud.nth(2)).toHaveAttribute("aria-pressed", "true")
  await expect(notice).toContainText("整片上传至 OpenAI")
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
    await page.locator(".session-reader-composer").screenshot({ path: info.outputPath("video-dark.png") })
  await page.locator('[data-action="remove-attachment"]').nth(1).click()
  const request = page.waitForRequest((r) => r.url().includes(`/session/${id}/prompt_async`))
  await page.locator('[data-action="send-message"]').click()
  const payload = (await request).postDataJSON()
  expect(payload.parts).toMatchObject([
    { type: "text" },
    { type: "file", mime: "application/x-redspace-media-reference", url: "file:///C:/Clips/Demo%20%231.mp4" },
    { type: "file", mime: "application/x-redspace-codex-video-reference", url: "file:///C:/RedCode/SmokeProject/clips/scene.webm" },
  ])
  expect(JSON.stringify(payload)).not.toContain("base64")
})

for (const answer of ["不上传", "仅本次上传"]) {
  test(`Codex video without a pet bridge requires a separate upload answer: ${answer}`, async ({ page }, info) => {
    const url = await setupCodexVideo(page)
    const filename = `${"synthetic-camera-".repeat(8)}示例 #1.mp4`
    const path = `C:\\Clips\\${filename}`
    const question = {
      id: "que_video", sessionID: id,
      questions: [{
        header: "Codex 云端视频",
        question: `将完整原片上传到 OpenAI（Codex 视频理解）？即使只看片段也要上传整个文件，服务端可能保留副本。\n${path}\n9,123,456 字节`,
        options: [
          { label: "不上传", description: "停止这次读取。要用本地模式，请重新选择附件。" },
          { label: "仅本次上传", description: "仅上传这份文件，允许本会话后续读取已上传的片段。" },
        ],
        custom: false,
      }],
    }
    const replies: unknown[] = []
    let asked = false
    const sent = Promise.withResolvers<void>()
    await page.route((url) => url.pathname === "/global/event", async (route) => {
      await sent.promise
      const event = { directory, payload: { id: "evt_video", type: "question.asked", properties: question } }
      const body = asked ? ": ok\n\n" : `data: ${JSON.stringify(event)}\n\n`
      asked = true
      await route.fulfill({ contentType: "text/event-stream", headers: { "access-control-allow-origin": "*" }, body })
    })
    await page.route((url) => url.pathname === "/question", (route) => json(route, asked && !replies.length ? [question] : []))
    await page.route((url) => url.pathname === "/question/que_video/reply", (route) => {
      replies.push(route.request().postDataJSON())
      return json(route, true)
    })
    await page.goto(url)
    await page.locator('[data-slot="attachment-picker"]').setInputFiles({ name: filename, mimeType: "video/mp4", buffer: Buffer.from("fixture") })
    await page.locator('[data-action="video-codex"]').click()
    const request = page.waitForRequest((r) => r.url().includes(`/session/${id}/prompt_async`) && r.method() === "POST")
    await page.locator('[data-action="send-message"]').click()
    const submission = await request
    sent.resolve()
    expect(submission.headers()["x-redspace-input"]).toBe("desktop")
    expect(submission.postDataJSON().parts).toMatchObject([{
      mime: "application/x-redspace-codex-video-reference", url: `file:///C:/Clips/${encodeURIComponent(filename)}`,
    }])
    const card = page.locator('[data-slot="question"][data-request-id="que_video"]')
    const reply = card.locator('[data-action="question-reply"]')
    await expect(card.getByRole("region", { name: "Codex 云端视频" })).toBeVisible()
    await expect(card.locator(".session-controls-question")).toHaveText(question.questions[0]!.question)
    expect(await card.locator('[data-slot="question-body"]').evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await expect(card.locator('[data-slot="question-custom"]')).toHaveCount(0)
    await expect(card.getByRole("radio").first()).toContainText("不上传")
    await expect(card.getByRole("radio", { checked: true })).toHaveCount(0)
    await expect(reply).toBeDisabled()
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
      await card.screenshot({ path: info.outputPath("before-choice.png") })
    await card.getByRole("radio", { name: new RegExp(`^${answer}`) }).click()
    await expect(reply).toBeEnabled()
    expect(replies).toEqual([])
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
      await card.screenshot({ path: info.outputPath("explicit-choice.png") })
    await reply.click()
    await expect(card).toHaveCount(0)
    expect(replies).toEqual([{ answers: [[answer]] }])
  })
}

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

test("home quick actions preserve arguments and create a session before running the command", async ({ page }) => {
  const created = { ...session, id: "ses_home_command", title: "Review" }
  const sessions = [...fixture.sessions]
  const calls: string[] = []
  const api = (path: string) => (url: URL) => url.port === PORT && url.pathname === path
  await mockRedCodeServer(page, { ...fixture, sessions, pageMessages: () => ({ items: [] }) })
  await page.route(api("/command"), (r) => json(r, [{ name: "review", source: "command" }]))
  await page.route(api("/session"), (r) => {
    if (r.request().method() !== "POST") return r.fallback()
    calls.push("create")
    sessions.push(created)
    return json(r, created)
  })
  await page.route(api(`/session/${created.id}`), (r) => json(r, created))
  await page.route(api(`/session/${created.id}/command`), (r) => {
    calls.push("command")
    expect(r.request().postDataJSON()).toMatchObject({ command: "review", arguments: "src/main.ts" })
    return json(r, {})
  })
  page.on("request", (r) => {
    if (new URL(r.url()).pathname.endsWith("/prompt_async")) calls.push("prompt")
  })
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  const draft = page.locator('main textarea[data-slot="draft"]')
  await draft.fill("src/main.ts")
  const insert = async () => {
    await page.locator('[data-action="prompt-skills"]').click()
    await page.locator('[data-skill="review"] [data-action="prompt-skills-insert"]').click()
  }
  await insert()
  await expect(draft).toHaveValue("/review src/main.ts")
  await page.locator('[data-action="undo-insert"]').click()
  await expect(draft).toHaveValue("src/main.ts")
  await insert()
  expect(calls).toHaveLength(0)
  await page.locator('[data-action="send-message"]').click()
  await expect(page).toHaveURL(new RegExp(created.id + "$"))
  expect(calls).toEqual(["create", "command"])
})

test("compact previews preserve the editor and eight attachments leave room for model and mode", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 620 })
  const reader = await open(page, { commands: [], searches: [] })
  const toggle = page.locator('[data-action="toggle-sidebar"]')
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click()
  const draft = reader.locator('textarea[data-slot="draft"]')
  await draft.fill("keep me")
  await page.locator('[data-action="rail-browser"]').click()
  const switcher = page.locator('[data-action="switch-split-view"]')
  await expect(switcher).toBeVisible()
  await switcher.click()
  await expect(draft).toBeVisible()
  await expect(draft).toHaveValue("keep me")
  expect((await reader.locator('[data-slot="viewport"]').boundingBox())!.height).toBeGreaterThan(120)
  await reader.locator('[data-slot="attachment-picker"]').setInputFiles(
    Array.from({ length: 8 }, (_, index) => ({ name: `attachment-${index}.txt`, mimeType: "text/plain", buffer: Buffer.from("hello") })),
  )
  const attachments = reader.locator('[data-slot="attachment"]')
  await expect(attachments).toHaveCount(2)
  for (const control of ["choose-model", "choose-agent"]) {
    expect((await reader.locator(`[data-action="${control}"]`).boundingBox())!.width).toBeGreaterThan(65)
  }
  await reader.locator('[data-action="toggle-attachments"]').click()
  await expect(attachments).toHaveCount(8)
  const remove = reader.locator('[data-action="remove-attachment"]').last()
  expect((await remove.boundingBox())!.width).toBeGreaterThanOrEqual(28)
  await remove.press("Enter")
  await expect(attachments).toHaveCount(7)
})

test("title search and current history share the keyword, and quotes are reversible", async ({ page }) => {
  const reader = await open(page, { commands: [], searches: [] })
  const draft = reader.locator('textarea[data-slot="draft"]')
  await draft.fill("One more thing")
  const answer = reader.locator('[data-role="assistant"]:has([data-action="quote-reply"])').last()
  await answer.hover()
  await answer.locator('[data-action="quote-reply"]').click()
  await expect(draft).toHaveValue(/^One more thing\n\n> /)
  await reader.locator('[data-action="undo-insert"]').click()
  await expect(draft).toHaveValue("One more thing")
  await page.locator('[data-island-tab="idle"]').click()
  const search = page.locator('[data-slot="island-search"]')
  await search.fill("history")
  await page.locator('[data-action="search-current-body"]').click()
  const body = reader.locator('[data-slot="session-search-input"]')
  await expect(body).toHaveValue("history")
  await body.fill("navigation")
  await reader.locator('[data-action="search-titles"]').click()
  await expect(search).toHaveValue("navigation")
})
