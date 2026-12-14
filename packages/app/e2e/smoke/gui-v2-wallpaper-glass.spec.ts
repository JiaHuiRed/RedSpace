import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("light Yuqi shares inner glass across outputs, verification and settings without tinting dark glass", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 850 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><defs><linearGradient id="sky" x2="1" y2="1"><stop stop-color="#ffe1e9"/><stop offset=".6" stop-color="#b9c6f4"/><stop offset="1" stop-color="#ffccd8"/></linearGradient></defs><path fill="url(#sky)" d="M0 0h800v500H0z"/><circle cx="670" cy="400" r="120" fill="#635392" opacity=".5"/></svg>'
    if (!sessionStorage.getItem("test:disable-wallpaper")) localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  const [user, reply] = fixture.messages[fixture.sourceID]!
  const files = ["docs/春日手记.md", "CHANGELOG.md", "src/reader/theme.ts", "src/styles/glass.css"]
  const parts = files.map((path, i) => ({
    id: `prt_glass_${i}`, sessionID: fixture.sourceID, messageID: reply!.info.id,
    type: "tool", tool: "write", callID: `call_glass_${i}`,
    state: {
      status: "completed", title: path, input: { filePath: path }, output: "done",
      metadata: { filepath: path, exists: i > 0 }, time: { start: 1700000001100, end: 1700000001200 },
    },
  }))
  const check = {
    id: "prt_glass_test", sessionID: fixture.sourceID, messageID: reply!.info.id,
    type: "tool", tool: "bash", callID: "call_glass_test",
    state: {
      status: "completed", input: { command: "bun test src/reader.test.ts" }, title: "Bun",
      output: "bun test v1.3.3\n\n 23 pass\n 0 fail", metadata: { exit: 0 }, time: { start: 1700000001200, end: 1700000001300 },
    },
  }
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: [
    { ...user!, parts: [{ ...user!.parts[0]!, text: "帮我整理一下春日手记和阅读页的配色。" }] },
    { ...reply!, parts: [...parts, check, { ...reply!.parts[0]!, type: "text", text: "手记和配色都整理好了。" }] },
  ] }) })
  await page.route((url) => url.pathname === "/command", (route) =>
    route.fulfill({ json: [{ name: "review-ui", source: "skill", description: "检查界面布局和配色" }] }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const outputs = page.locator('[data-component="turn-deliverables"]')
  const composer = page.locator(".session-reader-composer")
  const draft = composer.locator("textarea")
  const cards = outputs.locator("[data-slot=deliverable-grid] article")
  const verification = outputs.locator('[data-slot="verification"] article[data-runner="bun"]')
  await expect(cards).toHaveCount(files.length)
  await expect(verification).toHaveAttribute("data-result", "passed")
  const inner = "rgba(255, 255, 255, 0.667)"
  await expect(cards.first()).toHaveCSS("background-color", inner)
  await expect(verification).toHaveCSS("background-color", inner)
  await expect(verification.locator(".gui-v2-verification-result")).toHaveCSS("background-color", "rgb(231, 249, 234)")
  await draft.fill("把标题里的春天也留下来。")
  const capture = async (name: string) => {
    if (process.env.REDCODE_E2E_CAPTURE_GLASS === "1")
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: "disabled" })
  }
  await capture("yuqi-light")
  await expect(outputs).toHaveCSS("backdrop-filter", /v2-liquid-capsule/)
  await expect(composer).toHaveCSS("backdrop-filter", /v2-liquid-composer/)
  const tint = () => composer.evaluate((el) => getComputedStyle(el).backgroundImage.split(", linear-gradient(")[0])
  const light = await tint()
  expect(light).toContain("linear-gradient(145deg")
  expect(await outputs.evaluate((el) => getComputedStyle(el).backgroundImage)).toContain(light)
  await page.locator('[data-action="prompt-skills"]').click()
  const skills = page.locator(".gui-v2-skill-deck-panel")
  await expect(skills.locator(".gui-v2-skill-deck-item")).toHaveCSS("background-color", inner)
  await expect(skills).not.toHaveCSS("background-color", "rgb(238, 238, 240)")
  await expect(skills.locator('[data-filter="all"]')).not.toHaveCSS("background-color", "rgb(212, 211, 216)")
  const popover = await skills.evaluate((el) => getComputedStyle(el).backgroundColor)
  await capture("yuqi-skills")
  await page.keyboard.press("Escape")
  // The tooltip is rendered in a portal, not under the wallpaper element.
  const settings = page.locator('[data-action="open-settings"]')
  await settings.hover()
  await expect(page.locator('[data-component="v2-tooltip"]')).toHaveCSS("background-color", popover)
  await settings.click()
  await expect(page.locator(".gui-v2-settings-row").first()).toHaveCSS("background-color", inner)
  await page.locator('[data-slot="settings-search"]').fill("发送键")
  await expect(page.locator('[data-slot="settings-search-results"] button').first()).toHaveCSS("background-color", inner)
  await capture("yuqi-settings")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await draft.focus()
  await page.setViewportSize({ width: 390, height: 1050 })
  await expect(draft).toBeFocused()
  const collapse = page.locator('[data-action="collapse-capsules"]')
  if (await collapse.isVisible()) await collapse.click()
  await expect(outputs).toBeInViewport()
  await expect(verification).toBeInViewport()
  for (const surface of [composer, outputs]) {
    expect(await surface.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  }
  await capture("yuqi-narrow")
  await page.setViewportSize({ width: 1920, height: 850 })
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  await expect(outputs).toHaveCSS("background-image", "none")
  await expect(verification).not.toHaveCSS("background-color", inner)
  expect(await tint()).not.toBe(light)
  await expect(draft).toHaveValue("把标题里的春天也留下来。")
  await capture("yuqi-dark")
  const cd = await page.context().newCDPSession(page)
  await cd.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: "light" },
    { name: "prefers-reduced-transparency", value: "reduce" },
  ] })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  for (const surface of [composer, outputs]) {
    await expect(surface).toHaveCSS("backdrop-filter", "none")
    await expect(surface).toHaveCSS("background-image", "none")
  }
  await expect(verification).toHaveCSS("background-color", "rgb(238, 238, 240)")
  await cd.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: "light" },
    { name: "forced-colors", value: "active" },
  ] })
  await expect(outputs).toHaveCSS("backdrop-filter", "none")
  expect(await verification.evaluate((el) => getComputedStyle(el).getPropertyValue("--v2-glass-inset"))).toBe("")
  await page.evaluate(() => {
    sessionStorage.setItem("test:disable-wallpaper", "1")
    localStorage.removeItem("RedCode.media.dat:settings.media.v1")
  })
  await cd.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
  await page.reload()
  await expect(page.locator('[data-component="gui-v2"]')).not.toHaveAttribute("data-wallpaper", "")
  await expect(verification).toHaveCSS("background-color", "rgb(238, 238, 240)")
})

test("Yuqi wallpaper is visible through the shell surfaces without changing island tint", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 870 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(({ projectID, port }) => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    // A reused Vite may default to localhost instead of the Playwright server host.
    const server = `http://127.0.0.1:${port}/`
    localStorage.setItem("RedCode.settings.dat:defaultServerUrl", server)
    localStorage.setItem(`RedCode.gui-v2.last-place:${server}`, JSON.stringify({ mode: "code", ownerID: projectID }))
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 870"><defs><linearGradient id="sky" x2="0" y2="1" gradientUnits="objectBoundingBox"><stop stop-color="#90607e"/><stop offset=".64" stop-color="#f1a16a"/><stop offset=".65" stop-color="#656279"/><stop offset="1" stop-color="#313e52"/></linearGradient></defs><path d="M0 0h1440v870H0z" fill="url(#sky)"/><circle cx="990" cy="370" r="94" fill="#ffcb88"/><path d="M0 567q184-45 383-1t391-12q321-85 666 13v306H0z" fill="#49465a"/><path d="M0 727q257-78 526 10t516-36q185-42 398 0v169H0z" fill="#353d53"/><path d="M731 577h540m-490 37h410m-365 34h286m-220 47h150" stroke="#e2a677" stroke-width="5" stroke-linecap="round" opacity=".5"/></svg>'
    const wallpaper = "data:image/svg+xml," + encodeURIComponent(svg)
    if (!sessionStorage.getItem("test:disable-wallpaper")) localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      homeBackground: wallpaper,
      chatBackground: wallpaper,
      wallpaperDim: 18,
    }))
  }, { projectID: fixture.project.id, port: process.env.PLAYWRIGHT_SERVER_PORT ?? "4096" })
  const partner = { id: "cabin", name: "秋秋", soulID: "qiuqiu", directory: fixture.directory }
  const chats = Array.from({ length: 10 }, (_, i) => ({
    ...fixture.sessions[0]!,
    id: `ses_cabin_${i}`,
    mode: "chat",
    directory: partner.directory,
    companionID: partner.id,
    title: ["海边散步时看到的云", "给周末留一点空白", "旧照片里的夏天", "晚餐想做什么", "下雨天的歌单"][i % 5],
  }))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/companion", (route) => route.fulfill({ json: [partner] }))
  await page.route((url) => url.pathname === "/experimental/session" && url.searchParams.get("companionID") === partner.id,
    (route) => route.fulfill({ json: chats }))
  const cd = await page.context().newCDPSession(page)
  const setTransparency = (value: string) => cd.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: "dark" },
    { name: "prefers-reduced-motion", value: "reduce" },
    { name: "prefers-reduced-transparency", value },
  ] })
  await setTransparency("no-preference")
  const capture = process.env.REDCODE_E2E_CAPTURE_GLASS === "1"
  const baseline = process.env.REDCODE_E2E_GLASS_BASELINE === "1"
  await page.goto("/v2.html#code")
  await expect(page.locator("html")).toHaveAttribute("data-theme", "yuqi")
  await expect(page.locator('main[data-wallpaper]')).toBeVisible()
  const island = page.locator(".workbench-island-bar")
  const header = page.locator(".gui-v2-header")
  const hero = page.locator(".workbench-home-hero")
  const composer = page.locator(".workbench-home-compose .session-reader-composer")
  const usage = page.locator(".workbench-home-usage-panel")
  const resume = page.locator(".gui-v2-resume")
  await expect(composer).toBeVisible()
  await expect(resume).toBeVisible()
  await expect(usage).toBeVisible()
  await expect(usage).not.toHaveAttribute("aria-busy", "true")
  await expect(island).toHaveCSS("background-image", /radial-gradient/)
  if (capture) await page.screenshot({ path: info.outputPath("RedSpace-Yuqi-首页.png"), animations: "disabled" })
  const wallpaperBlur = () => page.locator('[data-component="gui-v2"][data-wallpaper]').evaluate((el) => getComputedStyle(el, "::before").backdropFilter)
  if (!baseline) {
    await expect.poll(wallpaperBlur).toBe("blur(4px)")
    await expect.poll(() => header.evaluate((el) => getComputedStyle(el, "::before").backdropFilter)).toContain("blur")
    const railToggle = page.locator('[data-action="toggle-sidebar"]')
    const railSurface = () => page.locator(".gui-v2-rail").evaluate((el) => getComputedStyle(el, "::before").backdropFilter)
    await expect.poll(railSurface).not.toContain("v2-liquid-rail")
    await railToggle.click()
    await expect.poll(railSurface).toContain("v2-liquid-rail")
    for (const surface of [hero, composer, usage, resume]) await expect(surface).toHaveCSS("backdrop-filter", /blur/)
    const toggle = page.locator('[data-action="island-toggle"]')
    await toggle.click()
    await expect(page.locator(".workbench-island-popover")).toHaveCSS("backdrop-filter", /v2-liquid-panel/)
    await expect(composer).toHaveCSS("backdrop-filter", /v2-liquid-composer/)
    await page.keyboard.press("Escape")
    await setTransparency("reduce")
    for (const surface of [hero, composer, usage, resume]) await expect(surface).toHaveCSS("backdrop-filter", "none")
    await expect.poll(wallpaperBlur).toBe("none")
    await expect.poll(railSurface).toBe("none")
    await expect.poll(() => header.evaluate((el) => getComputedStyle(el, "::before").backdropFilter)).toBe("none")
    await setTransparency("no-preference")
    if ((await railToggle.getAttribute("aria-expanded")) === "true") await railToggle.click()
  }

  await page.locator('[data-action="open-settings"]').click()
  const settings = page.locator(".gui-v2-settings")
  const settingsHeader = settings.locator(".gui-v2-settings-head")
  await expect(settings).toBeVisible()
  if (!baseline) {
    await expect(settingsHeader).toHaveCSS("background-image", /radial-gradient/)
    await expect(settings).toHaveCSS("backdrop-filter", /blur/)
    await setTransparency("reduce")
    await expect(settingsHeader).toHaveCSS("background-image", "none")
    await expect(settings).toHaveCSS("backdrop-filter", "none")
    await setTransparency("no-preference")
  }
  if (capture) {
    await page.screenshot({ path: info.outputPath("RedSpace-Yuqi-设置.png"), animations: "disabled" })
  }
  await page.keyboard.press("Escape")
  if (!baseline) {
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
    await expect(page.locator('[data-component="session-reader"]')).toBeVisible()
    await expect.poll(wallpaperBlur).toBe("blur(4px)")
    await expect(page.locator("main[data-wallpaper]")).toHaveCSS("filter", "none")
    const rail = page.locator(".gui-v2-rail")
    const main = page.locator(".gui-v2-main")
    const toggleRail = page.locator('[data-action="toggle-sidebar"]')
    for (const open of [false, true]) {
      if (open) await toggleRail.click()
      const [railBox, mainBox] = await Promise.all([rail.boundingBox(), main.boundingBox()])
      expect(railBox!.x + railBox!.width).toBe(mainBox!.x)
      await expect(rail).toHaveCSS("border-inline-end-color", "rgba(0, 0, 0, 0)")
      await expect.poll(() => main.evaluate((el) => getComputedStyle(el, "::before").backdropFilter)).toBe("none")
      if (capture) await page.screenshot({ path: info.outputPath(`rail-seam-${open ? "open" : "closed"}.png`), animations: "disabled" })
    }
    await toggleRail.click()
    const capsule = page.locator('[data-component="reader-capsules"]')
    const card = capsule.locator('[data-slot="capsules-panel"]')
    if (!(await card.isVisible())) await capsule.locator('[data-action="open-capsules"]').click()
    await expect(card).toHaveCSS("backdrop-filter", /v2-liquid-capsule/)
    const draft = page.locator(".session-reader-draft")
    await draft.fill("保留屋檐下柔和的阴影。")
    await expect(draft).toHaveValue("保留屋檐下柔和的阴影。")
    await page.locator('[data-action="open-context-usage"]').click()
    const weather = page.locator(".reader-context-weather")
    await expect(weather).toHaveCSS("backdrop-filter", /v2-liquid-panel/)
    await expect(capsule.locator(".reader-capsules-bar")).toHaveCSS("background-image", /linear-gradient/)
    await setTransparency("reduce")
    await expect(card).toHaveCSS("backdrop-filter", "none")
    await expect(weather).toHaveCSS("backdrop-filter", "none")
    await page.keyboard.press("Escape")
    await setTransparency("no-preference")
    if (capture) await page.screenshot({ path: info.outputPath("RedSpace-Yuqi-Code-会话.png"), animations: "disabled" })
  }
  await page.goto("/v2.html#chat/cabin")
  const cards = page.locator(".gui-v2-companion-recents-cards .gui-v2-row-link")
  await expect(cards).toHaveCount(10)
  if (!baseline) {
    await expect(cards.first()).toHaveCSS("backdrop-filter", /blur/)
    await setTransparency("reduce")
    await expect(cards.first()).toHaveCSS("backdrop-filter", "none")
    await setTransparency("no-preference")
  }
  if (capture) await page.screenshot({ path: info.outputPath("RedSpace-Yuqi-最近会话.png"), animations: "disabled" })
  if (!baseline) {
    const dark = await cards.first().evaluate((el) => getComputedStyle(el).backgroundColor)
    await cd.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] })
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
    await expect(cards.first()).not.toHaveCSS("background-color", dark)
    await expect(cards.first()).toHaveCSS("backdrop-filter", /blur/)
    if (capture) await page.screenshot({ path: info.outputPath("yuqi-chat-light.png"), animations: "disabled" })
    await page.evaluate(() => {
      sessionStorage.setItem("test:disable-wallpaper", "1")
      localStorage.removeItem("RedCode.media.dat:settings.media.v1")
    })
    await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
    await expect(page.locator(".session-reader-draft")).toBeVisible()
    await page.reload()
    await expect(page.locator(".session-reader-draft")).toBeVisible()
    await expect(page.locator(".v2-liquid-defs")).toHaveCount(0)
    await expect(page.locator(".session-reader-composer")).not.toHaveCSS("backdrop-filter", /v2-liquid/)
  }
})
