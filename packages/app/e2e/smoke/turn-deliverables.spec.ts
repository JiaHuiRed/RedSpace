import { expect, test } from "@playwright/test"
import { fixture } from "./session-timeline.fixture"
import { mockRedCodeServer } from "../utils/mock-server"

test("turn patch shows the move route even when both patch headers name the old file", async ({ page }, info) => {
  const { sourceID, directory } = fixture
  const [user, assistant] = fixture.messages[sourceID]!.slice(-2)
  const from = "src/legacy/components/very-long-original-filename.ts"
  const to = "src/current/components/renamed.ts"
  const filePath = `${directory}/${from}`
  const patch = `--- ${filePath}\n+++ ${filePath}\n@@ -1 +1 @@\n-export const a = 1\n+export const b = 2`
  const move = {
    id: "prt_move", sessionID: sourceID, messageID: assistant!.info.id, type: "tool", tool: "apply_patch", callID: "call_move",
    state: {
      status: "completed", input: {}, title: to, output: `M ${to}`, time: { start: 1, end: 2 },
      metadata: { files: [{ type: "move", filePath, movePath: `${directory}/${to}`, patch }] },
    },
  }
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: () => ({ items: [user, { ...assistant, parts: [move, ...assistant!.parts] }] }),
  })
  for (const scheme of ["light", "dark"] as const) {
    await page.emulateMedia({ colorScheme: scheme })
    if (scheme === "dark") await page.addInitScript(() => {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="purple"/></svg>'
      localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
        chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
      }))
    })
    await page.goto(`/v2.html?scheme=${scheme}#code/${fixture.project.id}/${sourceID}`)
    if (scheme === "dark") await expect(page.locator("main[data-wallpaper]")).toBeVisible()
    const trigger = page.locator('[data-action="turn-patch"]')
    await trigger.click()
    const dialog = page.getByRole("dialog", { name: new RegExp("very-long-original-filename.*renamed") })
    const path = dialog.locator(".gui-v2-turn-patch-path")
    await expect(path).toHaveText(`${from} → ${to}`)
    if (scheme === "dark") await page.setViewportSize({ width: 420, height: 760 })
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    await expect(dialog.locator('[data-kind="add"] code')).toHaveText("+export const b = 2")
    expect(await path.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)).toBe(true)
    await page.screenshot({ path: info.outputPath(`move-${scheme}.png`) })
    await dialog.locator('[data-action="turn-patch-wrap"]').click()
    await expect(dialog).toHaveAttribute("data-wrap", "")
    await page.keyboard.press("Escape")
    await expect(dialog).not.toBeVisible()
    await expect(trigger).toBeFocused()
  }
})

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
