import { expect, test } from "@playwright/test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { fixture } from "./session-timeline.fixture"
import { mockRedCodeServer } from "../utils/mock-server"

test("turn outputs open a document and retain the producing tool as the return target", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const sessionID = "ses_deliverables"
  const userID = "msg_outputs_user"
  const assistantID = "msg_outputs_assistant"
  const now = Date.now()
  const needle = "unique delivery marker"
  const files = ["docs/brief.md", "prototype/index.html", "src/one.ts", "src/two.ts", "src/three.ts"]
  const write = (path: string, index: number) => ({
    id: `prt_output_${index}`,
    sessionID,
    messageID: assistantID,
    type: "tool",
    tool: "write",
    callID: `call_output_${index}`,
    state: {
      status: "completed",
      input: { filePath: `${fixture.directory}/${path}`, content: "# Output" },
      metadata: {
        filepath: `${fixture.directory}/${path}`,
        exists: false,
        diagnostics:
          index === 0
            ? {
                [`${fixture.directory}/${path}`]: [
                  {
                    message: needle,
                    severity: 1,
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } },
                  },
                ],
              }
            : undefined,
      },
      output: index === 0 ? `Wrote ${path}\n${needle}` : `Wrote ${path}`,
      title: path,
      time: { start: now + index, end: now + index + 1 },
    },
  })
  const parts = [
    ...files.map(write),
    {
      id: "prt_output_final",
      sessionID,
      messageID: assistantID,
      type: "text",
      text: "The brief and prototype are ready to review.",
    },
  ]
  const messages = [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        time: { created: now },
        agent: "build",
        model: { providerID: "redcode", modelID: "claude-opus-4-6" },
      },
      parts: [
        {
          id: "prt_output_user",
          sessionID,
          messageID: userID,
          type: "text",
          text: "Create a brief and an HTML prototype.",
        },
      ],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        role: "assistant",
        parentID: userID,
        time: { created: now + 1, completed: now + 20 },
        providerID: "redcode",
        modelID: "claude-opus-4-6",
        agent: "build",
        mode: "build",
        finish: "stop",
        cost: 0,
        path: { cwd: fixture.directory, root: fixture.directory },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts,
    },
  ]
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [{ ...fixture.sessions[0]!, id: sessionID, title: "Deliverables smoke" }],
    pageMessages: () => ({ items: messages }),
  })
  await page.route(`**/session/${sessionID}/outline?**`, (route) =>
    route.fulfill({ json: { entries: [] }, headers: { "access-control-allow-origin": "*" } }),
  )
  await page.route(`**/session/${sessionID}/query?**`, (route) =>
    route.fulfill({
      headers: { "access-control-allow-origin": "*" },
      json: {
        results: [{ sessionID, messageID: assistantID, partID: "prt_output_0", createdAt: now + 1, role: "assistant", text: needle, offset: 0 }],
        scannedParts: parts.length,
      },
    }),
  )
  const contents = new Map([
    ["docs/brief.md", "# Delivery brief\n\nThis is the actual rendered document."],
    ["src/three.ts", "export const third = 3"],
    ["prototype/index.html", "<!doctype html><html><body><h1>Prototype preview</h1></body></html>"],
  ])
  const reads: string[] = []
  await page.route("**/file/content?**", (route) => {
    const params = new URL(route.request().url()).searchParams
    const path = params.get("path") ?? ""
    reads.push(path)
    if (params.get("directory") !== fixture.directory || !contents.has(path)) return route.fulfill({ status: 404 })
    return route.fulfill({ json: { type: "text", content: contents.get(path) } })
  })
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  await page.locator('main [data-component="session-reader"]').waitFor()
  const panel = page.locator('[data-component="turn-deliverables"]')
  const card = (path: string) => panel.locator(`[data-action="open-deliverable"][aria-label$=" ${path}"]`)
  const origin = (path: string) => panel.locator(`[data-action="deliverable-source"][aria-label$=" ${path}"]`)
  const tool = (index: number) => page.locator(`[data-slot="tool"][data-part-id="prt_output_${index}"]`)
  await expect(panel).toBeVisible()
  await expect(panel.locator('[data-slot="deliverable-count"]')).toHaveText("5")
  await expect(panel.locator("article")).toHaveCount(4)
  await expect(card("src/three.ts")).toHaveCount(0)
  await panel.locator('[data-action="deliverable-more"]').click()
  await expect(panel.locator("article")).toHaveCount(5)
  await expect(card("src/three.ts")).toBeVisible()
  expect(reads).toEqual([])

  // V2 uses a split preview instead of V1's dock / float modes and review tabs.
  const pane = page.locator(".gui-v2-side")
  const close = pane.locator('[data-action="close-side-pane"]')
  const preview = pane.locator('[data-component="workspace-file-preview"]')
  const brief = card("docs/brief.md")
  await brief.click()
  await expect(preview.getByRole("heading", { name: "Delivery brief", exact: true })).toBeVisible()
  await expect(preview).toContainText("This is the actual rendered document.")
  for (const width of [1279, 1280, 1440, 1600]) {
    await page.setViewportSize({ width, height: 820 })
    await expect.poll(async () => {
      const [cards, side] = await Promise.all([panel.boundingBox(), pane.boundingBox()])
      return !!cards && !!side && cards.x + cards.width <= side.x + 1 && side.x + side.width <= width + 1
    }).toBe(true)
  }
  await close.click()
  await expect(brief).toBeFocused()
  const code = card("src/three.ts")
  await code.focus()
  await code.press("Enter")
  await expect(preview.locator('[data-slot="file-text"]')).toContainText("export const third = 3")
  await close.click()
  await expect(code).toBeFocused()
  await panel.locator('[data-action="deliverable-less"]').click()
  await expect(panel.locator("article")).toHaveCount(4)

  // Locate a folded write by output text, then ensure the next source action
  // replaces its highlight with the exact producer even when every tool is write.
  await expect(tool(0).locator('[data-slot="tool-output"]')).toHaveCount(0)
  const capsule = page.locator('[data-component="reader-capsules"]')
  if (!(await capsule.locator('[data-slot="capsules-panel"]').isVisible()))
    await capsule.locator('[data-action="open-capsules"]').click()
  const tab = (name: string) => capsule.locator(`[data-action="capsule-tab"][data-tab="${name}"]`)
  for (const name of ["review", "context", "outline"]) {
    await tab(name).click()
    await expect(tab(name)).toHaveAttribute("aria-selected", "true")
  }
  const search = page.locator('[data-slot="session-search-input"]')
  await search.fill(needle)
  await search.press("Enter")
  await page.locator('[data-action="locate-search-hit"][data-part-id="prt_output_0"]').click()
  const highlight = () => page.evaluate(() => {
    const first = CSS.highlights.get("gui-v2-search")?.values().next().value as Range | undefined
    return [first?.toString(), first?.startContainer.parentElement?.closest("[data-part-id]")?.getAttribute("data-part-id")]
  })
  await expect(tool(0)).toBeInViewport()
  await expect(tool(0).locator('[data-slot="tool-output"]')).toContainText(needle)
  await expect.poll(highlight).toEqual([needle, "prt_output_0"])
  await origin("prototype/index.html").click()
  await expect(tool(1)).toBeInViewport()
  await expect(tool(1).locator('[data-slot="tool-output"]')).toContainText("Wrote prototype/index.html")
  await expect(tool(0)).not.toHaveAttribute("data-search-target", "")
  await expect.poll(highlight).toEqual(["write", "prt_output_1"])
  await card("prototype/index.html").click()
  await expect(pane.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts")
  await expect(pane.frameLocator("iframe").getByRole("heading", { name: "Prototype preview" })).toBeVisible()
  await expect(preview).toHaveCount(0)
  expect(reads).toEqual(["docs/brief.md", "src/three.ts", "prototype/index.html"])
  expect(errors).toEqual([])
})

test("Chat opens a diary deliverable in the reading pane and returns focus to its card", async ({ page }) => {
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const sessionID = "ses_chat_deliverable"
  const userID = "msg_chat_deliverable_user"
  const assistantID = "msg_chat_deliverable_assistant"
  const now = Date.now()
  const profile = { id: "scribe", soulID: "soul-scribe", name: "Scribe", directory: fixture.directory }
  const messages = [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        time: { created: now },
        agent: "build",
        model: { providerID: "redcode", modelID: "claude-opus-4-6" },
      },
      parts: [
        { id: "prt_chat_deliverable_user", sessionID, messageID: userID, type: "text", text: "Write today's diary." },
      ],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        role: "assistant",
        parentID: userID,
        time: { created: now + 1, completed: now + 20 },
        providerID: "redcode",
        modelID: "claude-opus-4-6",
        agent: "build",
        mode: "build",
        finish: "stop",
        cost: 0,
        path: { cwd: fixture.directory, root: fixture.directory },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: "prt_chat_deliverable_write",
          sessionID,
          messageID: assistantID,
          type: "tool",
          tool: "write",
          callID: "call_chat_deliverable",
          state: {
            status: "completed",
            input: { filePath: `${fixture.directory}/memory/2026-11-21.md`, content: "# Diary title" },
            metadata: { filepath: `${fixture.directory}/memory/2026-11-21.md`, exists: false },
            output: "Wrote memory/2026-11-21.md",
            title: "memory/2026-11-21.md",
            time: { start: now + 2, end: now + 3 },
          },
        },
        { id: "prt_chat_deliverable_text", sessionID, messageID: assistantID, type: "text", text: "Diary saved." },
      ],
    },
  ]
  const sessions = [
    {
      ...fixture.sessions[0]!,
      id: sessionID,
      title: "Chat deliverable",
      mode: "chat",
      companionID: profile.id,
      soul: profile.soulID,
    },
  ]
  await mockRedCodeServer(page, {
    ...fixture,
    sessions,
    pageMessages: () => ({ items: messages }),
  })
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (url.pathname === "/companion") return route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify([profile]),
    })
    return route.fallback()
  })
  await page.route("**/file/content?**", (route) =>
    route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({
        type: "text",
        content: "# Diary title\n\nA line only the reading dialog can show.",
        mimeType: "text/markdown",
      }),
    }),
  )
  await page.goto(`/v2.html#chat/${profile.id}/${sessionID}`)
  const opener = page.locator('[data-action="open-deliverable"][aria-label$=" memory/2026-11-21.md"]')
  await opener.click()
  const pane = page.locator(".gui-v2-side")
  const document = pane.locator('[data-slot="file-markdown"]')
  await expect(document.getByRole("heading", { name: "Diary title" })).toBeVisible()
  await expect(document.getByText("A line only the reading dialog can show.")).toBeVisible()
  await pane.locator('[data-action="close-side-pane"]').click()
  await expect(pane).toHaveCount(0)
  await expect(opener).toBeFocused()
  await expect(page).toHaveURL(/#chat\/scribe\/ses_chat_deliverable$/)
  expect(errors).toEqual([])
})

test("reading dialog survives background refreshes without losing the reading spot", async ({ page }) => {
  test.skip(true, "V2 成果卡使用 WorkspaceFilePreview，未订阅 file.watcher.updated；项目抽屉的刷新不能验证 V1 阅读弹窗在途补读和锚段保持")
  // 261121 Red 方案④验收：读到中段，连续两次原子保存（第二次发生在第一次读取在途时）。
  // 旧实现会把正文顶成加载占位（阅读被打断、滚动归零），且第二次保存的补读被在途
  // promise 复用吞掉——末次改动永远不上屏。现在正文不卸载（锚段节点全程 connected）、
  // 在途期间的更新合并成一次补读，末次改动可见、同一段仍在视野。
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  const sessionID = "ses_read_refresh"
  const userID = "msg_read_refresh_user"
  const assistantID = "msg_read_refresh_assistant"
  const now = Date.now()
  const profile = { id: "scribe-r", soulID: "soul-scribe-r", name: "ScribeR", directory: fixture.directory }
  const filePath = `${fixture.directory}/memory/2026-11-21.md`
  const messages = [
    {
      info: {
        id: userID,
        sessionID,
        role: "user",
        time: { created: now },
        agent: "build",
        model: { providerID: "redcode", modelID: "claude-opus-4-6" },
      },
      parts: [{ id: "prt_read_refresh_user", sessionID, messageID: userID, type: "text", text: "Write today's diary." }],
    },
    {
      info: {
        id: assistantID,
        sessionID,
        role: "assistant",
        parentID: userID,
        time: { created: now + 1, completed: now + 20 },
        providerID: "redcode",
        modelID: "claude-opus-4-6",
        agent: "build",
        mode: "build",
        finish: "stop",
        cost: 0,
        path: { cwd: fixture.directory, root: fixture.directory },
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        {
          id: "prt_read_refresh_write",
          sessionID,
          messageID: assistantID,
          type: "tool",
          tool: "write",
          callID: "call_read_refresh",
          state: {
            status: "completed",
            input: { filePath, content: "# Diary title" },
            metadata: { filepath: filePath, exists: false },
            output: "Wrote memory/2026-11-21.md",
            title: "memory/2026-11-21.md",
            time: { start: now + 2, end: now + 3 },
          },
        },
        { id: "prt_read_refresh_text", sessionID, messageID: assistantID, type: "text", text: "Diary saved." },
      ],
    },
  ]
  const sessions = [
    {
      ...fixture.sessions[0]!,
      id: sessionID,
      title: "Reading refresh",
      mode: "chat",
      companionID: profile.id,
      soul: profile.soulID,
    },
  ]
  await mockRedCodeServer(page, {
    ...fixture,
    sessions,
    pageMessages: () => ({ items: messages }),
  })
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url())
    if (url.port !== (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096")) return route.fallback()
    if (url.pathname === "/companion")
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        headers: { "access-control-allow-origin": "*" },
        body: JSON.stringify([profile]),
      })
    return route.fallback()
  })

  // 三个版本的正文：打开读到 v1；两次保存（watcher 事件）后最终应读到 v3。
  const paragraphs = Array.from({ length: 24 }, (_, i) => `Paragraph ${i + 1} of the diary entry.`)
  const v1 = `# Diary title\n\n${paragraphs.join("\n\n")}`
  const v2 = `${v1}\n\nIntermediate save landed.`
  const v3 = `${v2}\n\nFinal saved line.`
  let contentRequests = 0
  await page.route("**/file/content?**", async (route) => {
    contentRequests += 1
    const body = contentRequests === 1 ? v1 : contentRequests === 2 ? v2 : v3
    // 第一次后台刷新慢一拍：给第二次保存留出「在途窗口」
    if (contentRequests === 2) await new Promise((done) => setTimeout(done, 800))
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      headers: { "access-control-allow-origin": "*" },
      body: JSON.stringify({ type: "text", content: body, mimeType: "text/markdown" }),
    })
  })

  // SSE 先挂起不放行：等弹窗打开、锚段装上观察器之后再推两个 watcher 事件。
  let releaseEvents!: () => void
  const eventsReleased = new Promise<void>((done) => (releaseEvents = done))
  await page.route("**/global/event", async (route) => {
    await eventsReleased
    const watcher = (id: string) =>
      JSON.stringify({
        directory: fixture.directory,
        payload: { id, type: "file.watcher.updated", properties: { file: filePath, event: "change" } },
      })
    await route.fulfill({
      status: 200,
      contentType: "text/event-stream",
      headers: { "access-control-allow-origin": "*" },
      body: `event: message\ndata: ${watcher("evt_read_refresh_a")}\n\nevent: message\ndata: ${watcher("evt_read_refresh_b")}\n\n`,
    })
  })

  await page.goto(`/v1/${base64Encode(fixture.directory)}/session/${sessionID}`)
  const opener = page.getByRole("button", { name: /^(Read document|阅读文档) memory\/2026-11-21\.md$/ })
  await opener.click()
  const dialog = page.getByRole("dialog", { name: /memory\/2026-11-21\.md/ })
  await expect(dialog.getByText("Paragraph 12 of the diary entry.")).toBeVisible()

  // 把锚段滚进视野，并给节点装上观察器：只要它被卸载过（哪怕重新挂出同文案）就算打断
  await dialog.getByText("Paragraph 12 of the diary entry.").scrollIntoViewIfNeeded()
  await page.evaluate(() => {
    const anchor = [...document.querySelectorAll("p")].find((p) => p.textContent?.includes("Paragraph 12 of the diary"))
    ;(window as unknown as { anchorKept: boolean }).anchorKept = !!anchor?.isConnected
    if (!anchor) return
    new MutationObserver(() => {
      if (!anchor.isConnected) (window as unknown as { anchorKept: boolean }).anchorKept = false
    }).observe(document.body, { childList: true, subtree: true })
  })

  // 放行两个 watcher 事件：保存 1 → 慢读取；保存 2 在其途中到达 → 合并成一次补读
  releaseEvents()
  await expect(dialog.getByText("Intermediate save landed.")).toBeVisible()
  await expect(dialog.getByText("Final saved line.")).toBeVisible()
  // 补读确实发生了（三读：打开 + 保存 1 + 合并补读），锚段节点全程未卸载
  expect(contentRequests).toBeGreaterThanOrEqual(3)
  expect(await page.evaluate(() => (window as unknown as { anchorKept: boolean }).anchorKept)).toBe(true)
  // 同一段仍在视野（窗口内可见）
  const anchorRect = await page.evaluate(() => {
    const anchor = [...document.querySelectorAll("p")].find((p) => p.textContent?.includes("Paragraph 12 of the diary"))
    if (!anchor) return null
    const rect = anchor.getBoundingClientRect()
    return { top: rect.top, bottom: rect.bottom, height: window.innerHeight }
  })
  expect(anchorRect).not.toBeNull()
  expect(anchorRect!.top).toBeGreaterThanOrEqual(0)
  expect(anchorRect!.bottom).toBeLessThanOrEqual(anchorRect!.height)
  expect(errors).toEqual([])
})
