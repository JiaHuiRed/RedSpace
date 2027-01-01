// V2 全会话搜索：Code 轮次页（胶囊 outline）与 Chat 折叠面板。
// 复用 manyTurns 基线（500 轮/1000 条）证明命中在首屏 40 条、甚至 400 条以外；
// 定位走 feed.loadAround 的两页定向邻页（每侧 20 条），before/after 都是普通 messageID。
import { expect, test, type Page, type Route } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { createRenderingBaseline, fixture as shared } from "./session-timeline.fixture"

const PORT = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const QUERY = "GildedAnchor-7f3a"
const OTHER_QUERY = "DifferentQuery-9c2e"
const directory = shared.directory
const codeSessionID = "ses_smoke_many_turns"
const chatSessionID = "ses_search_chat"
const chatOwner = { id: "companion_search", name: "Search Maple", soulID: "maple", directory }

type Part = Record<string, unknown> & { id: string; type: string; text?: string; tool?: string }
type Row = {
  info: Record<string, unknown> & { id: string; sessionID: string; time: { created: number } }
  parts: Part[]
}

const baseline = createRenderingBaseline("manyTurns")
const rows = baseline.sample.messages as unknown as Row[]
const target = rows[11]! // 第 6 轮 assistant：离最新 40 条 950 条消息
const late = rows[141]! // 第 71 轮 assistant：首屏 40 与 Code 目标窗口之外
const targetText = target.parts.find((part) => part.type === "text")!
const lateText = late.parts.find((part) => part.type === "text")!
targetText.text = `${targetText.text} ${QUERY}`
lateText.text = `${lateText.text} ${QUERY}`

const tool = (id: string, toolName: string, output: string): Part => ({
  id,
  sessionID: target.info.sessionID,
  messageID: target.info.id,
  type: "tool",
  tool: toolName,
  state: {
    status: "completed",
    input: { filePath: `notes/${id}.md` },
    output,
    title: toolName,
    // 核心 schema 的 ToolStateCompleted.metadata 是必填字段，真实后端总会落这个对象。
    metadata: {},
    time: { start: 1700000000000, end: 1700000000200 },
  },
})

const codeHitPartID = "prt_search_read_2005"
const codeSiblingPartID = "prt_search_glob_2005"
const codeHitMessageID = target.info.id
const chatHitPartID = targetText.id
const chatLatePartID = lateText.id
const chatLateMessageID = late.info.id
target.parts.push(
  tool(codeHitPartID, "read", `read result: ${QUERY} stays in this folded tool body`),
  tool(codeSiblingPartID, "glob", "glob result without the needle"),
)

const chatRows: Row[] = rows.map((row) => ({
  info: { ...row.info, sessionID: chatSessionID },
  parts: row.parts.map((part) => ({ ...part, sessionID: chatSessionID })),
}))
const decision = "仅撤销文件"
const earlier = rows[13]!
const earlierText = earlier.parts.find((part) => part.type === "text")!
earlierText.text = `未选中的前文

- [${decision}](https://example.org/undo)
- 保留 \`草稿\`

| 范围 | 状态 |
| --- | --- |
| 文件 | 已恢复 |

未选中的后文`
const rowsBySession: Record<string, Row[]> = {
  [codeSessionID]: rows, [chatSessionID]: chatRows,
  [shared.sourceID]: shared.messages[shared.sourceID]!.slice(0, 4) as unknown as Row[],
}
const chatSession = {
  ...baseline.sample.session,
  id: chatSessionID,
  slug: "search-chat",
  title: "Search regression (Chat)",
  mode: "chat",
  companionID: chatOwner.id,
  time: { created: 1700000000701, updated: 1700000000701 },
}

const baseHit = { role: "assistant" as const, offset: 0 }
const codeHit = {
  ...baseHit,
  sessionID: codeSessionID,
  messageID: codeHitMessageID,
  partID: codeHitPartID,
  createdAt: target.info.time.created,
  text: `read result: ${QUERY} stays in this folded tool body`,
}
const chatHit = {
  ...baseHit,
  sessionID: chatSessionID,
  messageID: target.info.id,
  partID: chatHitPartID,
  createdAt: target.info.time.created,
  text: targetText.text!,
}
const chatLateHit = {
  ...baseHit,
  sessionID: chatSessionID,
  messageID: chatLateMessageID,
  partID: chatLatePartID,
  createdAt: late.info.time.created,
  text: lateText.text!,
}

// 与真实后端邻页一致：cursor 是普通 messageID，边界严格不含；before 取最旧、after 取最新。
function pageOf(messages: Row[], limit: number, before?: string, after?: string) {
  const at = (id?: string) => (id ? messages.findIndex((message) => message.info.id === id) : -1)
  if ((before && at(before) < 0) || (after && at(after) < 0)) return { items: [] as Row[], cursor: undefined }
  const end = before ? at(before) : messages.length
  const start = after ? at(after) + 1 : Math.max(0, end - limit)
  const stop = after ? Math.min(messages.length, start + limit) : end
  const cursor = after
    ? stop < messages.length
      ? messages[stop - 1]!.info.id
      : undefined
    : start > 0
      ? messages[start]!.info.id
      : undefined
  return { items: messages.slice(start, stop), cursor }
}

type Recorder = { queries: URL[]; lists: URL[]; events: number; commands: string[]; held: number }

const recorder = (): Recorder => ({ queries: [], lists: [], events: 0, commands: [], held: 0 })

function hold() {
  return { target: "", release: Promise.withResolvers<void>(), done: Promise.withResolvers<void>() }
}

function json(route: Route, body: unknown, status = 200, headers: Record<string, string> = {}) {
  const all = { "access-control-allow-origin": "*", "access-control-expose-headers": "x-next-cursor", ...headers }
  return route.fulfill({ status, contentType: "application/json", headers: all, body: JSON.stringify(body ?? null) })
}

async function open(
  page: Page,
  mode: "code" | "chat",
  sessionID: string,
  record: Recorder,
  pin: ReturnType<typeof hold>,
  query: (sessionID: string, url: URL) => { status?: number; body: unknown },
) {
  await mockRedCodeServer(page, {
    provider: shared.provider,
    directory,
    project: shared.project,
    sessions: [baseline.sample.session, chatSession, shared.sessions[0]!],
    pageMessages: (id, limit, before) => pageOf(rowsBySession[id] ?? [], limit, before),
  })
  await page.route(
    (url) => url.port === PORT && url.pathname === "/companion",
    (route) => route.fulfill({ json: [chatOwner] }),
  )
  // mock 只认 before；loadAround 的 after 邻页在这里补，普通 messageID 严格不含边界。
  await page.route(
    (url) => url.port === PORT && /^\/session\/[^/]+\/message$/.test(url.pathname) && url.searchParams.has("after"),
    async (route) => {
      const url = new URL(route.request().url())
      const data = pageOf(
        rowsBySession[url.pathname.split("/")[2]!] ?? [],
        Number(url.searchParams.get("limit") ?? 20),
        undefined,
        url.searchParams.get("after")!,
      )
      const headers: Record<string, string> = data.cursor ? { "x-next-cursor": data.cursor } : {}
      if (url.searchParams.get("after") !== pin.target) return json(route, data.items, 200, headers)
      record.held++
      await pin.release.promise
      try {
        await json(route, data.items, 200, headers)
      } catch (error) {
        if (!route.request().failure()) throw error
      } finally {
        pin.done.resolve()
      }
    },
  )
  await page.route(
    (url) => url.port === PORT && /^\/session\/[^/]+\/query$/.test(url.pathname),
    async (route) => {
      const url = new URL(route.request().url())
      record.queries.push(url)
      const reply = query(url.pathname.split("/")[2]!, url)
      await json(route, reply.body, reply.status ?? 200)
    },
  )
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.port !== PORT) return
    if (/^\/session\/[^/]+\/message$/.test(url.pathname)) record.lists.push(url)
    if (url.pathname === "/event" || url.pathname === "/global/event") record.events++
    if (request.method() !== "GET" && url.pathname.startsWith("/session")) record.commands.push(url.pathname)
  })
  await page.goto(`/v2.html#${mode}/${mode === "code" ? shared.project.id : chatOwner.id}/${sessionID}`)
  const reader = page.locator('main [data-component="session-reader"]')
  await expect(reader.locator('[data-slot="row"]').first()).toBeVisible()
  return reader
}

// 命中范围必须落在阅读 viewport 内，而不是只落在 window 内。
function highlight(page: Page) {
  return page.evaluate(() => {
    const value = CSS.highlights.get("gui-v2-search")
    const range = value?.values().next().value as Range | undefined
    const start = range?.startContainer
    const element = start?.nodeType === Node.TEXT_NODE ? start.parentElement : (start as Element | null)
    const box = range?.getBoundingClientRect()
    const viewport = element?.closest('[data-slot="viewport"]')?.getBoundingClientRect()
    const visible =
      !!box &&
      !!viewport &&
      box.bottom > viewport.top &&
      box.top < viewport.bottom &&
      box.right > viewport.left &&
      box.left < viewport.right
    const row = element?.closest("[data-row-id]")?.getAttribute("data-row-id") ?? ""
    const part = element?.closest("[data-part-id]")?.getAttribute("data-part-id") ?? ""
    return `${range?.toString() ?? ""}|${row}|${part}|${value?.size ?? 0}|${visible}`
  })
}

const highlightOf = (messageID: string, partID: string) => `${QUERY}|${messageID}|${partID}|1|true`

const passage = {
  ...baseHit, sessionID: codeSessionID, title: "撤销时保留输入", messageID: earlier.info.id,
  partID: earlierText.id, createdAt: earlier.info.time.created, offset: 0,
  text: earlierText.text!.slice(0, earlierText.text!.indexOf(decision) + decision.length + 40),
  nextOffset: earlierText.text!.indexOf(decision) + decision.length + 40,
}
const historyPath = (url: URL) => url.port === PORT && url.pathname === "/session/search/history"

test("Code: search older workspace prose, quote without navigating, then open and copy just the Markdown selection", async ({ page, context }, info) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"])
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const record = recorder()
  const requests: URL[] = []
  const reader = await open(page, "code", shared.sourceID, record, hold(), () => ({ body: {} }))
  await page.route(historyPath, async (route) => {
    const url = new URL(route.request().url())
    requests.push(url)
    await json(route, url.searchParams.has("cursor")
      ? { results: [passage], scannedParts: 14 }
      : { results: [], scannedParts: 1000, nextCursor: "older" })
  })
  const draft = reader.locator("textarea[data-slot=draft]")
  await draft.fill("先别推")
  const original = await draft.elementHandle()
  const at = page.url()
  const search = page.locator("[data-slot=island-search]")
  const results = page.locator("[data-slot=history-results]")
  const hit = results.locator("[data-action=open-history-hit]")
  const show = async () => {
    await page.keyboard.press("Control+k")
    await search.fill(decision)
    await page.locator("[data-action=search-workspace-body]").click()
    await expect(results).toContainText("还有更早")
    await results.locator("[data-action=history-next]").click()
    await expect(hit.locator("mark")).toHaveText(decision)
    await expect(results.locator("[data-action=history-next]")).toHaveCount(0)
    await expect(hit).toBeFocused()
  }
  await show()
  expect(requests.map((url) => [url.searchParams.get("directory"), url.searchParams.get("q"), url.searchParams.get("cursor")]))
    .toEqual([[directory, decision, null], [directory, decision, "older"]])
  await captureVisual(page, info, "history-hits.png")
  await hit.dragTo(draft)
  await expect(draft).toHaveValue(/^先别推\n\n> .*撤销时保留输入[\s\S]*仅撤销文件/)
  await expect(draft).toBeFocused()
  expect(await draft.inputValue()).not.toContain("\n- 保留")
  await page.locator("[data-action=undo-insert]").click()
  await expect(draft).toHaveValue("先别推")
  await show()
  await results.locator("[data-action=quote-history-hit]").press("Enter")
  await expect(draft).toHaveValue(/仅撤销文件/)
  await draft.pressSequentially("more")
  await expect(page.locator("[data-action=undo-insert]")).toHaveCount(0)
  await expect(draft).toHaveValue(/more$/)
  expect(page.url()).toBe(at)
  expect(await original!.evaluate((node) => node === document.activeElement)).toBe(true)
  expect(record.commands).toEqual([])
  expect(record.queries).toEqual([])
  expect(record.lists.every((url) => url.pathname === `/session/${shared.sourceID}/message`)).toBe(true)

  await show()
  await hit.click()
  await expect.poll(() => highlight(page)).toBe(`${decision}|${earlier.info.id}|${earlierText.id}|1|true`)
  const part = reader.locator(`[data-part-id="${earlierText.id}"] [data-component=markdown]`)
  await part.evaluate((body) => {
    const range = document.createRange()
    range.setStart(body.querySelector("a")!.firstChild!, 0)
    range.setEndAfter(body.querySelector("td:last-child")!.lastChild!)
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
  })
  const copy = page.locator("[data-action=copy-selection-markdown]")
  await expect(copy).toBeVisible()
  await captureVisual(page, info, "history-markdown.png")
  await copy.click()
  await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll("\r\n", "\n"))).toBe(
    `- [${decision}](https://example.org/undo)\n- 保留 \`草稿\`\n\n| 范围 | 状态 |\n| --- | --- |\n| 文件 | 已恢复 |`,
  )
  expect(record.commands).toEqual([])
})

test("Code: a session reference stays in its workspace; closing search discards delayed pages", async ({ page }, info) => {
  await page.setViewportSize({ width: 540, height: 720 })
  await page.emulateMedia({ colorScheme: "dark" })
  await page.addInitScript(() => {
    const wallpaper = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="600" height="720"><rect width="100%" height="100%" fill="#483465"/></svg>')
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({ chatBackground: wallpaper, wallpaperDim: 16 }))
  })
  const record = recorder()
  const reader = await open(page, "code", shared.sourceID, record, hold(), () => ({ body: {} }))
  const draft = reader.locator("textarea[data-slot=draft]")
  await draft.fill("draft")
  await page.keyboard.press("Control+k")
  const search = page.locator("[data-slot=island-search]")
  await search.fill(baseline.sample.session.title)
  await page.locator(`.workbench-island-row[data-session-id="${codeSessionID}"] a`).dragTo(draft)
  await expect(draft).toHaveValue(new RegExp(`^draft\\n\\n> .*${codeSessionID}`))
  await page.locator("[data-action=undo-insert]").click()
  await draft.evaluate((el) => {
    const dataTransfer = new DataTransfer()
    dataTransfer.setData("application/x-redspace-history", "foreign")
    dataTransfer.setData("text/plain", "forged")
    el.dispatchEvent(new DragEvent("drop", { dataTransfer, bubbles: true, cancelable: true }))
  })
  await expect(draft).toHaveValue("draft")
  await draft.fill("!keep this as text")
  await page.locator("[data-action=send-as-text]").click()
  await page.keyboard.press("Control+k")
  await search.fill(baseline.sample.session.title)
  await page.locator(`.workbench-island-row[data-session-id="${codeSessionID}"] a`).press("Alt+Enter")
  await expect(draft).toHaveValue(/^!keep this as text\n\n> /)
  await expect(page.locator("[data-action=send-as-text]")).toHaveCount(0)
  await page.locator("[data-action=undo-insert]").click()
  await expect(draft).toHaveValue("!keep this as text")
  await expect(page.locator("[data-action=send-as-text]")).toHaveCount(0)
  await draft.fill("draft")
  const holdPage = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const finished = Promise.withResolvers<void>()
  await page.route(historyPath, async (route) => {
    const q = new URL(route.request().url()).searchParams.get("q")
    if (q === "late") {
      started.resolve()
      await holdPage.promise
      await json(route, { results: [{ ...passage, title: "STALE" }], scannedParts: 4 }).catch(() => {})
      finished.resolve()
      return
    }
    await json(route, { results: Array.from({ length: 12 }, (_, i) => ({
      ...passage, title: passage.title.repeat(12), messageID: `msg_${i}`,
      text: `第 ${i + 1} 项：选择“${decision}”后，保留输入框中的草稿和当前会话。`,
    })), scannedParts: 12 })
  })
  await page.keyboard.press("Control+k")
  await page.locator("[data-action=search-workspace-body]").click()
  await search.fill("late")
  await search.press("Enter")
  await started.promise
  await draft.click()
  await page.keyboard.press("Control+k")
  await search.fill(decision)
  await page.locator("[data-action=search-workspace-body]").click()
  const hits = page.locator("[data-action=open-history-hit]")
  await expect(hits).toHaveCount(12)
  holdPage.resolve()
  await finished.promise
  await expect(hits).toHaveCount(12)
  await expect(hits.first()).not.toContainText("STALE")
  await expect(page.locator("[data-action=quote-history-hit]").first()).toBeInViewport()
  await captureVisual(page, info, "history-narrow.png")
  expect(record.commands).toEqual([])
})

test("Code: a home draft can retry a history page and quote it without creating a session", async ({ page }) => {
  await mockRedCodeServer(page, { ...shared, pageMessages: () => ({ items: [] }) })
  const reads: (string | null)[] = []
  const writes: string[] = []
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.port === PORT && request.method() !== "GET" && url.pathname.startsWith("/session")) writes.push(url.pathname)
  })
  await page.route(historyPath, (route) => {
    const cursor = new URL(route.request().url()).searchParams.get("cursor")
    reads.push(cursor)
    if (!cursor) return json(route, { results: [], scannedParts: 1000, nextCursor: "older" })
    if (reads.length === 2) return json(route, {}, 500)
    return json(route, { results: [passage], scannedParts: 1 })
  })
  await page.goto(`/v2.html#code/${shared.project.id}`)
  const draft = page.locator("main textarea[data-slot=draft]")
  const next = page.locator("[data-action=history-next]")
  const quote = page.locator("[data-action=quote-history-hit]")
  const search = async () => {
    await page.keyboard.press("Control+k")
    await page.locator("[data-action=search-workspace-body]").click()
    const input = page.locator("[data-slot=island-search]")
    await input.fill(decision)
    await input.press("Enter")
    await next.click()
  }
  await draft.fill("!not a prompt")
  await search()
  const retry = page.locator("[data-action=history-retry]")
  await expect(retry).toBeFocused()
  await retry.press("Enter")
  await page.locator("[data-action=history-prev]").click()
  await next.click()
  await quote.click()
  expect(reads).toEqual([null, "older", "older", null, "older"])
  await expect(page.locator("[data-slot=history-results] [role=alert]")).toBeVisible()
  await expect(draft).toHaveValue("!not a prompt")
  await draft.fill("new draft")
  await search()
  await quote.click()
  await expect(draft).toHaveValue(/^new draft\n\n> [\s\S]*仅撤销文件/)
  expect(writes).toEqual([])
})

test("Code: paged search reaches a folded tool beyond 400 messages and highlights the exact part", async ({
  page,
}, info) => {
  const record = recorder()
  const pin = hold()
  await page.setViewportSize({ width: 1440, height: 900 })
  const reader = await open(page, "code", codeSessionID, record, pin, (_sessionID, url) =>
    url.searchParams.get("cursor")
      ? { body: { results: [codeHit], scannedParts: 700 } }
      : { body: { results: [], scannedParts: 300, nextCursor: "page-2" } },
  )
  expect(record.queries).toHaveLength(0)
  expect(record.events).toBeGreaterThan(0)

  const draft = reader.locator('textarea[data-slot="draft"]')
  await draft.fill("draft kept while searching")
  const original = await draft.elementHandle()
  await page.locator('[data-action="capsule-tab"][data-tab="outline"]').click()
  const input = page.locator('[data-slot="session-search-input"]')
  expect(record.queries).toHaveLength(0)

  await input.fill(QUERY)
  await input.press("Enter")
  await expect(page.locator('[data-action="search-more"]')).toBeVisible()
  // 改输入框后继续扫：仍用首次提交的 q 与游标，命中片段也按原 q 切高亮。
  await input.fill(OTHER_QUERY)
  await page.locator('[data-action="search-more"]').click()
  const hit = page.locator(
    `[data-action="locate-search-hit"][data-message-id="${codeHitMessageID}"][data-part-id="${codeHitPartID}"]`,
  )
  await expect(hit.locator("mark")).toHaveText(QUERY)
  expect(record.queries.map((url) => [url.searchParams.get("q"), url.searchParams.get("cursor")])).toEqual([
    [QUERY, null],
    [QUERY, "page-2"],
  ])

  const targetIndex = rows.findIndex((row) => row.info.id === codeHitMessageID)
  expect(rows.length - 40 - targetIndex).toBeGreaterThan(400)
  await hit.click()
  const row = page.locator(`[data-slot="viewport"] [data-row-id="${codeHitMessageID}"]`)
  await expect(row).toBeInViewport()
  await expect(row.locator(`[data-part-id="${codeHitPartID}"] .session-reader-toggle`)).toHaveAttribute(
    "aria-expanded",
    "true",
  )
  await expect(row.locator(`[data-part-id="${codeSiblingPartID}"] .session-reader-toggle`)).toHaveAttribute(
    "aria-expanded",
    "false",
  )
  await expect.poll(() => highlight(page)).toBe(highlightOf(codeHitMessageID, codeHitPartID))
  await expect(draft).toHaveValue("draft kept while searching")
  expect(await original!.evaluate((el) => el === document.querySelector('main textarea[data-slot="draft"]'))).toBe(true)
  expect(new URL(page.url()).hash).toBe(`#code/${shared.project.id}/${codeSessionID}`)
  await captureVisual(page, info, "code-search-hit.png")

  // 两次定向邻页（每侧 <= 40 条），不是从最新逐页回溯整段历史；没有发命令。
  const locatePages = record.lists.slice(1)
  expect(locatePages).toHaveLength(2)
  expect(locatePages[0]!.searchParams.get("before")).toBe(codeHitMessageID)
  expect(locatePages[1]!.searchParams.get("after")).toBe(rows[10]!.info.id)
  expect(locatePages.every((url) => Number(url.searchParams.get("limit")) <= 40)).toBe(true)
  expect(
    record.lists.every(
      (url) => url.searchParams.get("view") === "display" && url.searchParams.get("attachments") === "reference",
    ),
  ).toBe(true)
  expect(record.commands).toEqual([])

  await page.locator('[data-slot="latest"]').click()
  const tail = page.locator(`[data-slot="viewport"] [data-row-id="${baseline.sample.expected.lastAssistantID}"]`)
  await expect(tail).toBeVisible()
  await expect(tail).toContainText(baseline.sample.expected.tailText.slice(0, 24))
  await expect(page.locator('[data-slot="latest"]')).toBeHidden()
})

test("Chat: folded search opens, locates an old reply, and a late locate never hijacks navigation", async ({
  page,
}, info) => {
  const record = recorder()
  const pin = hold()
  let fail = true
  await page.setViewportSize({ width: 390, height: 760 })
  const reader = await open(page, "chat", chatSessionID, record, pin, (sessionID) => {
    if (sessionID !== chatSessionID) return { body: { results: [], scannedParts: 0 } }
    if (fail) {
      fail = false
      return { status: 500, body: { error: { message: "search unavailable" } } }
    }
    return { body: { results: [chatHit, chatLateHit], scannedParts: 321 } }
  })
  expect(record.queries).toHaveLength(0)
  const draft = reader.locator('textarea[data-slot="draft"]')
  await draft.fill("chat draft survives")
  const hash = `#chat/${chatOwner.id}/${chatSessionID}`

  const toggle = page.locator('[data-action="toggle-session-search"]')
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(page.locator('[data-slot="session-search-input"]')).toHaveCount(0)
  await toggle.click()
  const input = page.locator('[data-slot="session-search-input"]')
  // 失败只落在 search-error，不抢 URL / 草稿。
  await input.fill(QUERY)
  await input.press("Enter")
  await expect(page.locator('[data-slot="search-error"]')).toBeVisible()
  expect(new URL(page.url()).hash).toBe(hash)
  await expect(draft).toHaveValue("chat draft survives")
  await page.locator('[data-action="clear-session-search"]').click()

  await input.fill(QUERY)
  await page.locator('[data-action="search-session"]').click()
  const firstHit = page.locator(
    `[data-action="locate-search-hit"][data-message-id="${target.info.id}"][data-part-id="${chatHitPartID}"]`,
  )
  const lateHit = page.locator(
    `[data-action="locate-search-hit"][data-message-id="${chatLateMessageID}"][data-part-id="${chatLatePartID}"]`,
  )
  await expect(lateHit).toBeVisible()

  await firstHit.click()
  await expect.poll(() => highlight(page)).toBe(highlightOf(target.info.id, chatHitPartID))
  const oldRow = page.locator(`[data-slot="viewport"] [data-row-id="${target.info.id}"]`)
  await expect(oldRow).toBeInViewport()
  await expect(oldRow.locator(`[data-part-id="${chatHitPartID}"]`)).toHaveAttribute("data-search-target", "")
  // 窄窗定位成功后搜索面折起；重开保留关键词与命中，屏幕同时看到搜索面与正文。
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await toggle.click()
  await expect(input).toHaveValue(QUERY)
  await captureVisual(page, info, "chat-search-narrow.png")

  // 扣住 after 邻页，导航离开后再放行：迟到的定位不得把用户拽回会话。
  pin.target = rows[140]!.info.id
  await lateHit.click()
  await expect.poll(() => record.held).toBeGreaterThan(0)
  await page.evaluate((next) => (window.location.hash = next), `#chat/${chatOwner.id}`)
  await expect(page.locator('[data-action="toggle-session-search"]')).toHaveCount(0)
  pin.release.resolve()
  await pin.done.promise
  expect(new URL(page.url()).hash).toBe(`#chat/${chatOwner.id}`)
  await expect(page.locator('[data-slot="search-error"]')).toHaveCount(0)
  expect(record.queries).toHaveLength(2)
  expect(record.commands).toEqual([])
})
