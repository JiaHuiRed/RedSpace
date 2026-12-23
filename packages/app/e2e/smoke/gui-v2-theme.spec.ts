import { expect, test, type Locator } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"
import { openSettings } from "./gui-v2-settings.fixture"

async function followsSurface(element: Locator, token = "--v2-background-bg-layer-01") {
  await expect(element).toBeVisible()
  expect(await element.evaluate((node, token) => {
    const sample = document.createElement("span")
    sample.style.background = `var(${token})`
    node.append(sample)
    const color = getComputedStyle(sample).backgroundColor
    sample.remove()
    return color !== "rgba(0, 0, 0, 0)" && getComputedStyle(node).backgroundColor === color
  }, token)).toBe(true)
}

test("the home keeps its original banner, composer and expanded usage side by side", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const home = page.locator(".workbench-home")
  const banner = home.locator(".workbench-home-hero")
  const draft = home.locator('textarea[data-slot="draft"]')
  const panel = home.locator(".workbench-home-usage-panel")
  await expect(banner.locator(".workbench-wordmark")).toBeVisible()
  await expect(draft).toBeVisible()
  await expect(panel.locator('[data-usage-tab="overview"]')).toBeVisible()
  await expect(panel).not.toHaveAttribute("aria-busy", "true")
  const [hero, composer, usage] = await Promise.all([banner.boundingBox(), draft.boundingBox(), panel.boundingBox()])
  expect(hero!.height).toBeGreaterThanOrEqual(196)
  expect(usage!.x).toBeGreaterThan(hero!.x + hero!.width)
  expect(Math.abs(usage!.y - hero!.y)).toBeLessThan(2)
  expect(composer!.y).toBeGreaterThan(hero!.y + hero!.height)
  if (process.env.REDCODE_E2E_CAPTURE_HOME === "1") {
    await home.screenshot({ path: info.outputPath("RedSpace-home.png"), animations: "disabled" })
  }
  await draft.fill("先保留这条草稿。")
  await panel.locator('[data-action="home-usage-collapse"]').click()
  await expect(panel).toHaveAttribute("data-collapsed", "")
  await expect(draft).toHaveValue("先保留这条草稿。")
  await page.reload()
  await expect(panel.locator('[data-action="home-usage-expand"]')).toBeVisible()
})

test("dark theme reaches the island, completion and session actions", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/command", (route) =>
    route.fulfill({ json: [{ name: "review", description: "Review the patch", template: "Review the patch" }] }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  await followsSurface(page.locator(".workbench-island-bar"))
  await page.locator('[data-action="session-menu"]').click()
  await followsSurface(page.locator(".gui-v2-session-menu-panel"))
  await page.keyboard.press("Escape")
  await page.locator('textarea[data-slot="draft"]').fill("/rev")
  await followsSurface(page.locator(".composer-completion"))
})

test("session cards follow the composer across themes while reasoning follows the appearance", async ({ page }, info) => {
  await page.setViewportSize({ width: 1800, height: 900 })
  await page.emulateMedia({ colorScheme: "light" })
  await page.addInitScript(() => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="lavender"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await page.evaluate((hash) => { location.hash = hash }, `#code/${fixture.project.id}/${fixture.targetID}`)
  const html = page.locator("html")
  const left = page.locator(".gui-v2-session-fan-front")
  const composer = page.locator(".session-reader-composer")
  const checkCards = async () => {
    const fill = await composer.evaluate((node) => getComputedStyle(node).backgroundImage)
    await expect(left).toHaveCSS("background-image", fill)
    await expect(page.locator(".gui-v2-session-fan-wing")).toHaveCSS("background-image", fill)
  }
  const right = page.locator(".reader-capsules-bar")
  const reasoning = page.locator('main[data-wallpaper] [data-slot="reasoning"]').last()
  await expect(html).toHaveAttribute("data-theme", "yuqi")
  await expect(left).toBeVisible()
  if (!(await right.isVisible())) await page.locator('[data-action="open-capsules"]').click()
  await expect(right).toHaveCSS("background-image", /linear-gradient/)
  const selected = right.locator('[role="tab"][aria-selected="true"]')
  const lightBar = await right.evaluate((el) => getComputedStyle(el).backgroundImage)
  const lightTab = await selected.evaluate((el) => getComputedStyle(el).backgroundColor)
  await checkCards()
  if (process.env.REDCODE_E2E_CAPTURE_FAN === "1") {
    await page.locator(".gui-v2-session-tabs-panel").screenshot({ path: info.outputPath("yuqi-cards.png") })
  }
  await followsSurface(reasoning, "--v2-surface-panel")
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(html).toHaveAttribute("data-color-scheme", "dark")
  await expect(right).toHaveCSS("background-image", /linear-gradient/)
  await expect(right).not.toHaveCSS("background-image", lightBar)
  await expect(selected).not.toHaveCSS("background-color", lightTab)
  const darkBar = await right.evaluate((el) => getComputedStyle(el).backgroundImage)
  await checkCards()
  await followsSurface(reasoning)

  const settings = await openSettings(page)
  await settings.locator('[data-section="appearance"]').click()
  await settings.locator('[data-theme-choice="eye-green"]').click()
  await page.keyboard.press("Escape")
  await expect(html).toHaveAttribute("data-theme", "eye-green")
  await expect(right).not.toHaveCSS("background-image", darkBar)
  await checkCards()
})

test("general and appearance share settings rows while preserving name and appearance controls", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  await page.locator('[data-action="open-settings"]').click()
  const modal = page.locator(".gui-v2-settings")
  const general = modal.locator('[data-slot="settings-general"]')
  const appearance = modal.locator('[data-slot="settings-appearance"]')
  const rows = '[data-component="settings-row"]'
  // 必需控件仍挂在共享 settings-row 上；不把通用设置的行数锁死在当前新增项上。
  await expect(general.locator(`${rows}:has(input[type="text"])`)).toHaveCount(1)
  await expect(general.locator(`${rows}:has(input[type="file"])`)).toHaveCount(1)
  await expect(general.locator(`${rows}:has([data-action="settings-release-notes"])`)).toHaveCount(1)
  const releaseNotes = general.locator('[data-action="settings-release-notes"]')
  await expect(releaseNotes).toHaveRole("switch")
  const initial = await releaseNotes.isChecked()
  await releaseNotes.press("Space")
  await expect(releaseNotes).toBeChecked({ checked: !initial })
  await releaseNotes.press("Space")
  await expect(releaseNotes).toBeChecked({ checked: initial })
  await general.getByRole("textbox").fill("横竖都清楚")
  if (process.env.REDCODE_E2E_CAPTURE_SETTINGS === "1") {
    await modal.screenshot({ path: info.outputPath("RedSpace-settings-dark.png"), animations: "disabled" })
  }
  await modal.locator('[data-section="appearance"]').click()
  const fonts = appearance.locator(".gui-v2-settings-group").filter({ hasText: "字体与字号" })
  await expect(fonts.locator(rows)).toHaveCount(4)
  await expect(appearance.locator(rows)).toHaveCount(8)
  await expect(appearance.locator('[data-action="settings-font-size"]')).toBeVisible()
  await expect(appearance.locator('[data-theme-choice="oc-2"]')).toBeVisible()
  const dim = appearance.getByRole("slider")
  await dim.press("Home")
  await dim.press("ArrowRight")
  await expect(dim).toHaveAttribute("aria-valuetext", "2%")
  await expect(appearance.locator(".gui-v2-settings-range output")).toHaveText("2%")
  const light = appearance.locator('button[data-value="light"]')
  await light.click()
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  await modal.locator('[data-section="general"]').click()
  await expect(general.getByRole("textbox")).toHaveValue("横竖都清楚")
  await page.setViewportSize({ width: 390, height: 740 })
  expect(await general.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
})

test("the island shares the sidebar palette without tinting the title bar", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 760 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const cdp = await page.context().newCDPSession(page)
  const island = page.locator(".workbench-island-bar")
  const header = page.locator(".gui-v2-header")
  for (const scheme of ["light", "dark"]) {
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: scheme },
        { name: "prefers-reduced-transparency", value: "no-preference" },
      ],
    })
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    await expect(island).toHaveCSS("background-image", /radial-gradient/)
    await expect(header).toHaveCSS("background-image", "none")
    if (process.env.REDCODE_E2E_CAPTURE_ISLAND === "1") {
      await header.screenshot({ path: info.outputPath(`RedSpace-island-${scheme}.png`), animations: "disabled" })
    }
  }
  const toggle = page.locator('[data-action="island-toggle"]')
  const popover = page.locator(".workbench-island-popover")
  await toggle.click()
  await expect(popover).toHaveCSS("background-image", /radial-gradient/)
  await cdp.send("Emulation.setEmulatedMedia", {
    features: [{ name: "prefers-reduced-transparency", value: "reduce" }],
  })
  await expect(popover).toHaveCSS("background-image", "none")
  await toggle.click()
  await expect(island).toHaveCSS("background-image", "none")
})

test("home follows its palette in warm RedCode, cream, green and deep blue", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "redcode")
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const main = page.locator('main[data-home][data-workspace="code"]')
  const home = main.locator(".workbench-home")
  const usage = home.locator(".workbench-home-usage-panel")
  const colors = new Set<string>()
  for (const scheme of ["light", "cream", "green", "deepblue"]) {
    await page.evaluate((value) => localStorage.setItem("redcode-color-scheme", value), scheme)
    await page.reload()
    await expect(page.locator("html")).toHaveAttribute("data-theme", "redcode")
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    await expect(home.locator('textarea[data-slot="draft"]')).toBeVisible()
    await expect(usage).not.toHaveAttribute("aria-busy", "true")
    const [actualBase, expectedBase, actualCard, expectedCard] = await main.evaluate((node, warm) => {
      const swatch = document.createElement("span")
      node.append(swatch)
      const color = (token: string) => {
        swatch.style.backgroundColor = `var(${token})`
        return getComputedStyle(swatch).backgroundColor
      }
      const base = getComputedStyle(node).backgroundColor
      const card = getComputedStyle(node.querySelector(".workbench-home-usage-panel")!).backgroundColor
      const result = warm
        ? [base, "rgb(245, 243, 239)", card, "rgb(255, 254, 253)"]
        : [base, color("--v2-background-bg-base"), card, color("--v2-background-bg-layer-01")]
      swatch.remove()
      return result
    }, scheme === "light")
    expect(actualBase).toBe(expectedBase)
    expect(actualCard).toBe(expectedCard)
    colors.add(actualBase!)
    if (process.env.REDCODE_E2E_CAPTURE_PALETTES === "1") {
      await home.screenshot({ path: info.outputPath(`RedSpace-palette-${scheme}.png`), animations: "disabled" })
    }
  }
  expect(colors.size).toBe(4)
})

test("the top bar keeps Office, and settings no longer offer a V1 escape hatch", async ({ page }, info) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1280, height: 780 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const header = page.locator(".gui-v2-header")
  await expect(header.locator('[data-action="office"]')).toBeVisible()
  await expect(header.locator('[data-action="return-v1"]')).toHaveCount(0)
  if (process.env.REDCODE_E2E_CAPTURE_HEADER_D === "1") {
    await header.screenshot({ path: info.outputPath("RedSpace-header-D.png"), animations: "disabled" })
  }
  // V1 已退役：设置里不再有返回旧版入口，宽窄两种视口都只留 V2。
  const settings = await openSettings(page)
  await expect(settings.locator('[data-action="return-v1"]')).toHaveCount(0)
  await expect(settings.getByRole("button", { name: "返回 V1" })).toHaveCount(0)
  if (process.env.REDCODE_E2E_CAPTURE_HEADER_D === "1") {
    await settings.screenshot({ path: info.outputPath("RedSpace-advanced.png"), animations: "disabled" })
  }
  await page.keyboard.press("Escape")
  await expect(settings).toHaveCount(0)
  await page.setViewportSize({ width: 390, height: 740 })
  const narrow = await openSettings(page)
  await expect(narrow.locator('[data-action="return-v1"]')).toHaveCount(0)
  await expect(page.locator('[data-slot="v2-handoff"]')).toHaveCount(0)
})

test("search opens an exact settings row and themes can be picked from palette previews", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  await page.locator('[data-action="open-settings"]').click()
  const modal = page.locator(".gui-v2-settings")
  const search = modal.locator('[data-slot="settings-search"]')
  await expect(modal.locator(".gui-v2-settings-nav-group")).toHaveCount(4)
  await search.fill("发送键")
  const results = modal.locator('[data-slot="settings-search-results"]')
  await expect(results.getByRole("button", { name: /发送消息/ })).toBeVisible()
  if (process.env.REDCODE_E2E_CAPTURE_SETTINGS_F === "1") {
    await modal.screenshot({ path: info.outputPath("RedSpace-settings-search.png"), animations: "disabled" })
  }
  await search.press("Enter")
  await expect(modal.locator('[data-section="keys"]')).toHaveAttribute("aria-current", "page")
  await expect(modal.getByRole("combobox", { name: "发送消息" })).toBeFocused()

  await search.fill("没有命中的词")
  await expect(results.getByRole("status")).toBeVisible()
  await search.press("Escape")
  await expect(modal).toBeVisible()
  await expect(search).toHaveValue("")
  await modal.locator('[data-section="appearance"]').click()
  const gallery = modal.locator(".gui-v2-theme-gallery")
  const cards = gallery.locator("[data-theme-choice]")
  const green = gallery.locator('[data-theme-choice="eye-green"]')
  const initial = await cards.count()
  expect(initial).toBeGreaterThan(3)
  await expect(green).toBeVisible()
  await expect.poll(() => green.locator(".gui-v2-theme-sample").evaluate((node) =>
    (node as HTMLElement).style.getPropertyValue("--settings-sample-accent"),
  )).not.toBe("")
  if (process.env.REDCODE_E2E_CAPTURE_SETTINGS_F === "1") {
    await modal.screenshot({ path: info.outputPath("RedSpace-settings-themes.png"), animations: "disabled" })
  }
  const initialTheme = await page.locator("html").getAttribute("data-theme")
  await green.focus()
  await expect(green.locator(".gui-v2-theme-sample svg")).toBeVisible()
  expect(await page.locator("html").getAttribute("data-theme")).toBe(initialTheme)
  await green.press("Enter")
  await expect(green).toHaveAttribute("aria-pressed", "true")
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eye-green")
  await gallery.locator('[data-action="toggle-all-themes"]').click()
  await expect.poll(() => cards.count()).toBeGreaterThan(initial)
  await search.fill("字体与字号")
  await search.press("Enter")
  const fonts = modal.getByRole("heading", { name: "字体与字号" })
  await expect(fonts).toBeFocused()
  await expect(fonts).toBeInViewport()
  await expect(modal.locator('[data-action="settings-ui-font"]')).toBeInViewport()
  await expect(modal.locator('[data-action="settings-font-size"]')).toBeInViewport()
  await search.fill("界面字体")
  await search.press("Enter")
  await expect(modal.locator('[data-action="settings-ui-font"]')).toBeFocused()
  await page.reload()
  await expect(page.locator("html")).toHaveAttribute("data-theme", "eye-green")

  await page.setViewportSize({ width: 390, height: 740 })
  await page.locator('[data-action="open-settings"]').click()
  await search.fill("首页壁纸")
  await expect(results.getByRole("button", { name: /主页背景/ })).toBeVisible()
  await search.press("Enter")
  await expect(modal.locator('[data-section="appearance"]')).toHaveAttribute("aria-current", "page")
  expect(await modal.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
})

test("settings tint stays on the navigation and respects system contrast preferences", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  await page.locator('[data-action="open-settings"]').click()
  const modal = page.locator(".gui-v2-settings")
  const nav = modal.locator(".gui-v2-settings-nav")
  const content = modal.locator(".gui-v2-settings-content")
  await modal.locator('[data-section="appearance"]').click()
  await expect(modal.locator('[data-theme-choice="oc-2"]')).toBeVisible()
  const cdp = await page.context().newCDPSession(page)
  const capture = process.env.REDCODE_E2E_CAPTURE_SETTINGS_RAIL === "1"
  for (const scheme of ["light", "dark"]) {
    await cdp.send("Emulation.setEmulatedMedia", {
      features: [{ name: "prefers-color-scheme", value: scheme }, { name: "prefers-reduced-transparency", value: "no-preference" }],
    })
    await expect(page.locator("html")).toHaveAttribute("data-color-scheme", scheme)
    await expect(nav).toHaveCSS("background-image", /radial-gradient/)
    await expect(content).toHaveCSS("background-image", "none")
    if (capture) await modal.screenshot({ path: info.outputPath(`RedSpace-settings-彩色侧栏-${scheme}.png`), animations: "disabled" })
  }
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(nav).toHaveCSS("background-image", /^linear-gradient/)
  await modal.locator('[data-section="keys"]').click()
  await expect(nav.locator('[data-section="keys"]')).toHaveAttribute("aria-current", "page")
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "reduce" }] })
  await expect(nav).toHaveCSS("background-image", "none")
  await cdp.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-reduced-transparency", value: "no-preference" },
    { name: "forced-colors", value: "active" },
  ] })
  await expect(nav).toHaveCSS("background-image", "none")
})
