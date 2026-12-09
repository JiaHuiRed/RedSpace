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
      chatBackground: location.hash.startsWith("#chat/") ? "data:image/svg+xml," + encodeURIComponent(sky) : "",
      wallpaperDim: 30,
    }))
  })
  const companion = { id: "companion_palette", name: "秋秋", soulID: "qiuqiu", directory: fixture.directory }
  const original = fixture.sessions.find((entry) => entry.id === fixture.sourceID)!
  const chat = { ...original, title: "镜湖的月光", id: "ses_smoke_bluepink", mode: "chat", companionID: companion.id }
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
      items: sessionID === chat.id
        ? rows(chat.id, "今晚去镜湖边走走？听说月亮刚升起来。", "好呀。我们走水边那条小路，晚风一吹，湖面上的月光也跟着晃。")
        : rows(original.id, "把这次调整的范围列出来。", "本次只调整用户气泡，模型回复继续保留原来的正文排版。"),
    }),
  })
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  const api = (path: string) => (url: URL) => url.port === port && url.pathname === path
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  await page.route(api("/experimental/session"), (route) =>
    route.request().url().includes("mode=chat") || route.request().url().includes("companionID=")
      ? route.fulfill({ json: [chat] })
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
})
