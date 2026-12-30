import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("Chat uses fixed blue and pink bubbles; Code only gives the user a blue bubble", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 830 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
    const sky = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 830"><path d="M0 0h1280v830H0z" fill="#84899b"/><circle cx="1020" cy="175" r="45" fill="#e3ceeb"/><path d="M0 430Q240 342 473 420T900 410T1280 400V830H0Z" fill="#626b91"/><path d="M0 532Q230 476 521 514T1020 500T1280 486V830H0Z" fill="#565f84"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: location.hash.startsWith("#code/") ? "" : "data:image/svg+xml," + encodeURIComponent(sky),
      wallpaperDim: 30,
    }))
  })
  const companion = { id: "companion_palette", name: "秋秋", soulID: "qiuqiu", directory: fixture.directory }
  const original = fixture.sessions.find((entry) => entry.id === fixture.sourceID)!
  const chat = {
    ...original, title: "镜湖的月光", id: "ses_smoke_bluepink", mode: "chat", companionID: companion.id,
    time: { created: Date.now(), updated: Date.now() },
  }
  const previous = { ...chat, id: "ses_previous", time: original.time }
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  function rows(sessionID: string, prompt: string, reply: string) {
    return [
      { info: { ...user!.info, sessionID }, parts: [{ ...user!.parts[0]!, sessionID, text: prompt }] },
      { info: { ...assistant!.info, sessionID }, parts: [{
        id: "prt_palette_text", messageID: assistant!.info.id, sessionID, type: "text", text: reply,
      }] },
    ]
  }
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: (sessionID) => ({
      items: sessionID === original.id
        ? rows(original.id, "把这次调整的范围列出来。", "本次只调整用户气泡，模型回复继续保留原来的正文排版。")
        : rows(sessionID, "今晚去镜湖边走走？听说月亮刚升起来。", "好呀。我们走水边那条小路，晚风一吹，湖面上的月光也跟着晃。"),
    }),
  })
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  const api = (path: string) => (url: URL) => url.port === port && url.pathname === path
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  await page.route(api("/experimental/session"), (route) =>
    route.request().url().includes("mode=chat") || route.request().url().includes("companionID=")
      ? route.fulfill({ json: [chat, previous] })
      : route.fallback(),
  )
  await page.route(api(`/session/${chat.id}`), (route) => route.fulfill({ json: chat }))

  const html = page.locator("html")
  const body = (role: string) => page.locator(`main .session-reader-row[data-role="${role}"] > .session-reader-row-body`)
  const userBubble = body("user")
  const replyBody = body("assistant")
  const capture = process.env.REDCODE_E2E_CAPTURE_BUBBLES === "1"
  await page.goto(`/v2.html#chat/${companion.id}/${chat.id}`)
  await expect(html).toHaveAttribute("data-theme", "yuqi")
  await expect(page.locator('main[data-workspace="chat"][data-wallpaper]')).toBeVisible()
  await expect(replyBody).toContainText("湖面上的月光")
  await expect(userBubble).toHaveCSS("background-color", "rgb(36, 55, 80)")
  await expect(replyBody).toHaveCSS("background-color", "rgb(69, 43, 66)")
  if (capture) await page.screenshot({ path: info.outputPath("RedSpace-Chat-蓝粉气泡.png"), animations: "disabled" })

  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await expect(html).toHaveAttribute("data-color-scheme", "light")
  await expect(userBubble).toHaveCSS("background-color", "rgb(228, 242, 255)")
  await expect(replyBody).toHaveCSS("background-color", "rgb(255, 233, 243)")

  // Daily history is also used in the dock. Only the dock should use the compact layout.
  await page.setViewportSize({ width: 2560, height: 1400 })
  const reader = page.locator('main [data-component="session-reader"]')
  const fullWidth = (await reader.boundingBox())!.width
  await page.route(api("/session/status"), (route) => route.fulfill({ json: { [chat.id]: { type: "busy" } } }))
  await page.goto("/v2.html?bubble-mode=home#home")
  await expect(page.locator(".daily-conversation")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(replyBody).toHaveCSS("background-color", "rgb(255, 233, 243)")
  await expect(userBubble).toHaveCSS("background-color", "rgb(228, 242, 255)")
  await expect(reader.locator(".reader-capsules-panel")).toBeVisible()
  expect((await reader.boundingBox())!.width).toBe(fullWidth)
  const composer = reader.locator(".session-reader-composer")
  const status = reader.locator(".session-controls-status")
  await expect(status).toBeVisible()
  expect((await status.boundingBox())!.x).toBeCloseTo((await composer.boundingBox())!.x, 0)
  expect((await reader.locator(".session-reader-stream").boundingBox())!.width).toBeCloseTo((await composer.boundingBox())!.width, 0)
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await expect(userBubble).toHaveCSS("background-color", "rgb(36, 55, 80)")
  await expect(replyBody).toHaveCSS("background-color", "rgb(69, 43, 66)")
  if (capture) await page.screenshot({ path: info.outputPath("daily-main.png"), animations: "disabled" })
  await reader.locator(".daily-history > button").click()
  await expect(reader.locator('.daily-history [data-role="user"] > div')).toHaveCSS("background-color", "rgb(36, 55, 80)")
  await expect(reader.locator('.daily-history [data-role="assistant"] > div')).toHaveCSS("background-color", "rgb(69, 43, 66)")

  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.goto(`/v2.html?bubble-mode=code#code/${fixture.project.id}/${original.id}`)
  await expect(page.locator('main[data-workspace="code"]:not([data-wallpaper])')).toBeVisible()
  await expect(userBubble).toContainText("调整的范围")
  await expect(userBubble).toHaveCSS("background-color", "rgb(228, 242, 255)")
  await expect(replyBody).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(replyBody).toHaveCSS("border-top-width", "0px")
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await expect(html).toHaveAttribute("data-color-scheme", "dark")
  await expect(userBubble).toHaveCSS("background-color", "rgb(36, 55, 80)")
  await expect(replyBody).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  if (capture) await page.screenshot({ path: info.outputPath("RedSpace-Code-蓝色用户气泡.png"), animations: "disabled" })

  await page.locator('[data-action="daily-toggle"]').click()
  const dock = page.locator("#daily-dock")
  await expect(dock.locator('[data-role="user"] > .session-reader-row-body')).toHaveCSS("background-color", "rgb(36, 55, 80)")
  await expect(dock.locator('[data-role="assistant"] > .session-reader-row-body')).toHaveCSS("background-color", "rgb(69, 43, 66)")
  await expect(dock.locator('[data-component="reader-capsules"]')).toHaveCount(0)
  await expect(dock).toHaveCSS("width", "585px")
  if (capture) await page.screenshot({ path: info.outputPath("daily-dock.png"), animations: "disabled" })
  await page.setViewportSize({ width: 3840, height: 2160 })
  await expect(dock).toHaveCSS("width", "585px")
  for (const width of [585, 950]) {
    await expect(dock).toHaveCSS("width", `${width}px`)
    const capsule = (await reader.locator(".reader-capsules-panel").boundingBox())!
    expect(capsule.x + capsule.width).toBeLessThanOrEqual((await dock.boundingBox())!.x)
    if (capture) await page.screenshot({ path: info.outputPath(`dock-4k-${width}.png`), animations: "disabled" })
    await dock.locator('[data-action="dock-split"]').click()
  }
  await page.setViewportSize({ width: 1560, height: 900 })
  const available = (await page.locator(".gui-v2-panes").boundingBox())!.width
  expect((await dock.boundingBox())!.width).toBeCloseTo(available * 0.36, 0)
})

test("long patch paths wrap inside daily side chat at narrow, regular and split widths", async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const friend = { id: "qiuqiu", name: "秋秋", directory: fixture.directory }
  const id = "ses_daily_paths"
  const today = { ...fixture.sessions[0]!, id, mode: "chat", companionID: friend.id,
    time: { created: Date.now(), updated: Date.now() } }
  const path = "companions/qiuqiu/workspace/2026/" + "yearEndSummary".repeat(7) + ".md"
  const title = "Success. Updated the following files: M " + path
  const [user, assistant] = fixture.messages[fixture.sourceID]!
  await mockRedCodeServer(page, {
    ...fixture, sessions: [today, ...fixture.sessions],
    pageMessages: (sessionID) => sessionID !== id ? { items: [] } : { items: [
      { info: { ...user!.info, sessionID }, parts: [{ ...user!.parts[0]!, sessionID, text: "检查这份文件" }] },
      { info: { ...assistant!.info, sessionID }, parts: [{
        type: "tool", tool: "apply_patch", id: "prt_path", sessionID, messageID: assistant!.info.id, callID: "patch",
        state: { status: "completed", title, input: { filePath: path }, output: title, metadata: {}, time: { start: 1, end: 2 } },
      }] },
    ] },
  })
  await page.route((url) => url.pathname === "/companion", (r) => r.fulfill({ json: [friend] }))
  await page.setViewportSize({ width: 1680, height: 960 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await page.locator("[data-action=daily-toggle]").click()
  const dock = page.locator("#daily-dock")
  const bubble = dock.locator('[data-role="assistant"] > .session-reader-row-body')
  const header = bubble.locator(".session-reader-tool-title")
  await expect(header).toHaveText(title)
  const check = async (label: string) => {
    if (process.env.REDCODE_E2E_CAPTURE_BUBBLES) await dock.screenshot({ path: info.outputPath(label + ".png") })
    expect(await bubble.evaluate((el) => {
      const text = el.querySelector<HTMLElement>(".session-reader-tool-title")!
      return Math.max(el.scrollWidth - el.clientWidth, text.scrollWidth - text.clientWidth,
        text.getBoundingClientRect().right - el.getBoundingClientRect().right)
    })).toBeLessThanOrEqual(1)
  }
  await check("paths")
  await dock.locator("[data-action=dock-split]").click()
  await expect(dock).toHaveAttribute("data-split", "true")
  await check("paths-split")
  await header.click()
  await expect(bubble.locator(".session-reader-fold-body")).toContainText(path)
  await check("paths-expanded")
  await page.setViewportSize({ width: 390, height: 740 })
  await page.emulateMedia({ colorScheme: "light" })
  await expect(dock).not.toHaveAttribute("data-split", "true")
  await check("paths-narrow")
  await header.click()
  await check("paths-narrow-collapsed")
})
