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

test("home wallpaper keeps the island tint off the title bar and respects reduced transparency", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 760 })
  await page.addInitScript(() => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="lavender"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      homeBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  const cdp = await page.context().newCDPSession(page)
  const island = page.locator(".workbench-island-bar")
  const header = page.locator(".gui-v2-header")
  const composer = page.locator("main[data-home][data-wallpaper] .session-reader-composer")
  await expect(header.locator('[data-action="office"]')).toBeVisible()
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
    await expect(composer).toHaveCSS("backdrop-filter", /blur/)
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
  await expect(composer).toHaveCSS("backdrop-filter", "none")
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
  const nickname = modal.getByRole("textbox", { name: "我的昵称" })
  await nickname.fill("横竖都清楚")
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
  await expect(green).toBeVisible()
  const initial = await cards.count()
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
  const home = page.locator("main[data-home]")
  for (const id of ["redcode", "cream", "deep-blue", "eye-green"]) {
    const choice = gallery.locator(`[data-theme-choice="${id}"]`)
    await choice.press("Enter")
    await expect(choice).toHaveAttribute("aria-pressed", "true")
    await expect(page.locator("html")).toHaveAttribute("data-theme", id)
    await followsSurface(home, "--v2-background-bg-base")
  }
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
  await expect(nickname).toHaveValue("横竖都清楚")
  await search.fill("首页壁纸")
  await expect(results.getByRole("button", { name: /主页背景/ })).toBeVisible()
  await search.press("Enter")
  await expect(modal.locator('[data-section="appearance"]')).toHaveAttribute("aria-current", "page")
  const dim = modal.getByRole("slider", { name: "壁纸遮罩" })
  await dim.press("Home")
  await dim.press("ArrowRight")
  await expect(dim).toHaveAttribute("aria-valuetext", "2%")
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
