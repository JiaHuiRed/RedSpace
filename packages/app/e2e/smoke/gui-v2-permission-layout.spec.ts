import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("a long running transcript leaves the complete external-directory decision visible", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 780 })
  const cdp = await page.context().newCDPSession(page)
  const transparency = (value: string) => cdp.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-reduced-motion", value: "reduce" },
    { name: "prefers-reduced-transparency", value },
  ] })
  await transparency("no-preference")
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 780"><defs><linearGradient id="g"><stop stop-color="#25344f"/><stop offset="1" stop-color="#776377"/></linearGradient></defs><path fill="url(#g)" d="M0 0h1440v780H0z"/><path fill="#b09793" opacity=".38" d="M0 530q390-130 670 70t770-90v270H0z"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  const requestID = "per_external_preview"
  const [request, response] = fixture.messages[fixture.sourceID]!
  const paragraphs = Array.from({ length: 85 }, (_, i) => `第 ${i + 1} 条：长会话滚动测试。`).join("\n\n")
  const rows = [request!, { ...response!, parts: [{ ...response!.parts[0]!, text: paragraphs }] }]
  const api = (path: string) => (url: URL) =>
    url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  let pending = true
  const replies: unknown[] = []
  await page.route(api("/permission"), (route) => route.fulfill({ json: pending ? [{
    id: requestID,
    sessionID: fixture.sourceID,
    permission: "external_directory",
    patterns: ["D:/Preview/OtherProject/data/*"],
    always: ["D:/Preview/OtherProject/data/*"],
    metadata: {},
  }] : [] }))
  await page.route(api("/session/status"), (route) => route.fulfill({ json: { [fixture.sourceID]: { type: "busy" } } }))
  await page.route(api(`/permission/${requestID}/reply`), (route) => {
    replies.push(route.request().postDataJSON())
    pending = false
    return route.fulfill({ json: true })
  })

  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const main = page.locator("main")
  const reader = main.locator('[data-component="session-reader"]')
  const controls = reader.locator('[data-component="session-controls"]')
  const permission = controls.locator('[data-slot="permission"]')
  const editor = reader.locator('textarea[data-slot="draft"]')
  await expect(main).toHaveAttribute("data-wallpaper", "")
  await expect(permission).toBeVisible()
  await expect(permission).toHaveCSS("backdrop-filter", /blur/)
  await expect(editor).toBeVisible()
  await editor.fill("保留这条草稿，先处理权限。")
  const viewport = reader.locator('[data-slot="viewport"]')
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(900)
  const fullyVisible = [
    permission.locator(".session-controls-head"),
    permission.locator('[data-slot="patterns"]'),
    permission.locator('[data-slot="always-patterns"]'),
    permission.locator('[data-action="permission-reject"]'),
    permission.locator('[data-action="permission-always"]'),
    permission.locator('[data-action="permission-once"]'),
  ]
  for (const [width, height] of [[1440, 780], [390, 580]]) {
    await page.setViewportSize({ width, height })
    if (process.env.REDCODE_E2E_CAPTURE_PERMISSION === "1" && width === 1440) {
      await main.screenshot({ path: info.outputPath("RedSpace-授权窗口.png"), animations: "disabled" })
    }
    for (const target of fullyVisible) await expect(target).toBeInViewport({ ratio: 1, timeout: 4000 })
    await expect(editor).toBeInViewport({ ratio: 1 })
    expect(await controls.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThan(2)
  }
  await transparency("reduce")
  await expect(permission).toHaveCSS("backdrop-filter", "none")
  for (const target of fullyVisible) await expect(target).toBeInViewport({ ratio: 1 })
  const latest = reader.locator('[data-slot="latest"]')
  await viewport.evaluate((el) => { el.scrollTop -= 650 })
  await expect(latest).toBeEnabled()
  await permission.locator('[data-action="permission-reject"]').click()
  await expect(permission).toHaveCount(0)
  expect(replies).toEqual([{ reply: "reject" }])
  await expect(latest).toBeDisabled()
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
  await expect(editor).toHaveValue("保留这条草稿，先处理权限。")
})

for (const mode of ["once", "always", "reject", "custom-send", "multiple"]) {
  test(`permission keys only answer the intended request · ${mode}`, async ({ page }) => {
    const pending = (id: string) => ({
      id, sessionID: fixture.sourceID, permission: "destructive", metadata: {},
      patterns: ["example"], always: ["example *"],
    })
    const requests = [pending("per_a")]
    if (mode === "multiple") requests.push(pending("per_b"))
    if (mode === "custom-send") await page.addInitScript(() => {
      localStorage.setItem("settings.v3", JSON.stringify({ keybinds: { "v2.prompt.send": "mod+enter" } }))
    })
    const replies: unknown[] = []
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    await page.route(/\/permission(\?|$)/, (route) => route.fulfill({ json: requests }))
    await page.route(/\/permission\/per_.*\/reply/, (route) => {
      replies.push(route.request().postDataJSON())
      return route.fulfill({ json: true })
    })
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
    const editor = page.locator('main textarea[data-slot="draft"]')
    const once = page.locator('[data-action="permission-once"]').first()
    await expect(once).toBeVisible()
    await editor.fill("keep my draft")
    await editor.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true })
    await editor.press("Control+Shift+Enter")
    if (mode === "always" || mode === "multiple") {
      if (mode === "multiple") await editor.press("Control+Enter")
      await editor.press("Control+Shift+y")
      await expect(page.locator(".session-controls-card").first()).toBeFocused()
    }
    expect(replies).toEqual([])
    const key = mode === "always" ? "Control+Shift+Enter" : mode === "reject" ? "Escape"
      : mode === "custom-send" ? "Control+Alt+Enter" : "Control+Enter"
    await page.keyboard.press(key)
    await expect.poll(() => replies).toEqual([{ reply: mode === "always" || mode === "reject" ? mode : "once" }])
    await expect(editor).toHaveValue("keep my draft")
  })
}

test("long-term approval respects the focused action and opens clipped rules for review", async ({ page }) => {
  const replies: unknown[] = []
  const rules = Array.from({ length: 20 }, (_, i) => "demo-command-" + i + "-with-long-scope *")
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(/\/permission(\?|$)/, (route) => route.fulfill({ json: [{
    id: "per_rules", sessionID: fixture.sourceID, permission: "edit", patterns: ["file"], always: rules, metadata: {},
  }] }))
  await page.route(/\/permission\/per_rules\/reply/, (route) => {
    replies.push(route.request().postDataJSON())
    return route.fulfill({ json: true })
  })
  await page.setViewportSize({ width: 650, height: 645 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const reject = page.locator('[data-action="permission-reject"]')
  await expect(reject).toBeVisible()
  await page.locator("main textarea[data-slot=draft]").press("Control+Shift+y")
  await page.keyboard.press("Tab")
  await expect(reject).toBeFocused()
  await page.keyboard.press("Control+Shift+Enter")
  await expect(page.getByRole("alertdialog")).toHaveCount(0)
  await page.keyboard.press("Control+Shift+y")
  await page.keyboard.press("Control+Shift+Enter")
  const modal = page.getByRole("alertdialog")
  await expect(modal.locator("code")).toContainText(rules.at(-1)!)
  await expect(modal.locator("[data-action=cancel-permission-scope]")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(modal).toHaveCount(0)
  expect(replies).toEqual([])
  await page.locator("[data-slot=permission]").press("Control+Shift+Enter")
  await page.locator("[data-action=confirm-permission-scope]").click()
  await expect.poll(() => replies).toEqual([{ reply: "always" }])
})

for (const choice of ["always", "once"]) {
  test(`a double click cannot approve two different rules · ${choice}`, async ({ page }) => {
    const requests = [0, 1].map((i) => ({
      id: "per_" + i, sessionID: fixture.sourceID, permission: "edit", metadata: {},
      patterns: ["file-" + i], always: ["folder-" + i + "/*"],
    }))
    const replies: string[] = []
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    await page.route(/\/permission(\?|$)/, (route) => route.fulfill({ json: requests }))
    await page.route(/\/permission\/per_.*\/reply/, (route) => {
      const path = new URL(route.request().url()).pathname
      replies.push(path)
      requests.splice(requests.findIndex((r) => path.includes(r.id)), 1)
      return route.fulfill({ json: true })
    })
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
    const cards = page.locator("[data-slot=permission]")
    await expect(cards).toHaveCount(2)
    await cards.last().locator(`[data-action=permission-${choice}]`).dblclick({ delay: 130 })
    await expect(cards).toHaveCount(1)
    await expect(cards.first()).toHaveAttribute("data-request-id", "per_0")
    expect(replies).toEqual(["/permission/per_1/reply"])
    await cards.first().locator("[data-action=permission-reject]").click()
    await expect(cards).toHaveCount(0)
    expect(replies).toEqual(["/permission/per_1/reply", "/permission/per_0/reply"])
  })
}
