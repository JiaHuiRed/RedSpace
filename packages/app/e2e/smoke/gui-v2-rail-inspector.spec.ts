import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("sidebar browser and flight buttons close their own pane, and switch when another pane is open", async ({ page }) => {
  await page.setViewportSize({ width: 1480, height: 900 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)

  const browser = page.locator('[data-action="rail-browser"]')
  const flight = page.locator('[data-action="rail-flight"]')
  const rail = page.locator('[data-action="toggle-sidebar"]')
  const side = page.locator(".gui-v2-side")
  const layout = page.locator(".gui-v2-split")
  for (const expanded of [false, true]) {
    if (expanded) await rail.click()
    for (const [button, kind] of [[browser, "html"], [flight, "flight"]] as const) {
      await expect(button).toHaveAttribute("aria-pressed", "false")
      await button.click()
      await expect(layout).toHaveAttribute("data-pane", kind)
      await expect(button).toHaveAttribute("aria-pressed", "true")
      await button.click()
      await expect(side).toHaveCount(0)
      await expect(button).toHaveAttribute("aria-pressed", "false")
      await expect(button).toBeFocused()
    }
  }
  await browser.click()
  await flight.click()
  await expect(layout).toHaveAttribute("data-pane", "flight")
  await expect(browser).toHaveAttribute("aria-pressed", "false")
  await expect(flight).toHaveAttribute("aria-pressed", "true")
  await side.locator('[data-action="close-side-pane"]').click()
  await expect(flight).toHaveAttribute("aria-pressed", "false")
  await expect(flight).toBeFocused()
})

test("the sidebar browser can hide and reopen WebQA while the run continues", async ({ page }) => {
  await page.setViewportSize({ width: 1480, height: 900 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let revision = 0
  await page.route(/\/session\/[^/]+\/webqa-preview(?:\?|$)/, (route) => route.fulfill({
    json: { snapshot: { run: "rail-toggle-run", revision: ++revision, active: true } },
  }))
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const browser = page.locator('[data-action="rail-browser"]')
  const live = page.getByRole("complementary", { name: "Live browser" })
  await expect(live).toBeVisible()
  await expect(browser).toHaveAttribute("aria-pressed", "true")
  await browser.click()
  await expect(live).toBeHidden()
  const closedRevision = revision
  await expect.poll(() => revision).toBeGreaterThan(closedRevision + 1)
  await expect(live).toBeHidden()
  await expect(browser).toHaveAttribute("aria-pressed", "false")
  await browser.click()
  await expect(live.getByText("WebQA working")).toBeVisible()
  await expect(browser).toHaveAttribute("aria-pressed", "true")
})

test("browser panes share the Code wallpaper backdrop without tinting WebQA frames", async ({ page }, info) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.addInitScript(() => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1440 900"><rect width="1440" height="900" fill="#393c69"/><circle cx="1010" cy="520" r="252" fill="#6069a6"/><path d="M0 775 Q450 355 1440 768 V900 H0Z" fill="#303558"/><path d="M0 859 Q740 420 1440 855" fill="none" stroke="#929ad0" stroke-opacity=".52" stroke-width="12"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
      wallpaperDim: 18,
    }))
  })
  const cdp = await page.context().newCDPSession(page)
  const setMedia = (scheme: string, transparency: string) => cdp.send("Emulation.setEmulatedMedia", { features: [
    { name: "prefers-color-scheme", value: scheme },
    { name: "prefers-reduced-transparency", value: transparency },
  ] })
  await setMedia("dark", "no-preference")
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let showWebQa = true
  const jpeg = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 640
    canvas.height = 320
    const context = canvas.getContext("2d")!
    context.fillStyle = "#112c45"
    context.fillRect(0, 0, 640, 320)
    context.fillStyle = "#1d4c75"
    context.fillRect(24, 24, 140, 272)
    context.fillStyle = "#dfebfa"
    context.font = "24px sans-serif"
    context.fillText("WebQA preview", 190, 58)
    context.fillStyle = "#5287b7"
    for (const y of [96, 146, 196, 246]) context.fillRect(190, y, 410, 19)
    return canvas.toDataURL("image/jpeg").split(",")[1]!
  })
  await page.route(/\/session\/[^/]+\/webqa-preview(?:\?|$)/, (route) => route.fulfill({
    json: showWebQa ? { snapshot: { run: "wallpaper", revision: 1, active: false, jpeg } } : {},
  }))
  const url = `/v2.html#code/${fixture.project.id}/${fixture.sourceID}`
  await page.goto(url)

  const browser = page.locator('[data-action="rail-browser"]')
  const main = page.locator(".gui-v2-main")
  const side = page.locator(".gui-v2-side")
  await expect(main).toHaveAttribute("data-wallpaper", "")
  const frame = side.getByRole("img", { name: "Live browser" })
  await expect(frame).toBeVisible()
  await expect(frame).toHaveJSProperty("naturalWidth", 640)
  if (process.env.REDCODE_E2E_CAPTURE_GLASS === "1")
    await page.screenshot({ path: info.outputPath("browser-wallpaper.png"), animations: "disabled" })

  const underlay = (element: typeof side) => element.evaluate((el) => getComputedStyle(el, "::before").backdropFilter)
  const shell = page.locator('[data-component="gui-v2"][data-wallpaper]')
  await expect.poll(() => underlay(shell)).toBe("blur(4px)")
  await expect.poll(() => underlay(side)).toBe("none")
  await expect(side).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(side.locator(".gui-v2-webqa-stage")).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(frame).toHaveCSS("opacity", "1")
  await expect(frame).toHaveCSS("filter", "none")

  showWebQa = false
  await page.reload()
  await browser.click()
  await expect(page.locator(".gui-v2-split")).toHaveAttribute("data-pane", "html")
  const html = side.locator('[data-component="html-preview-pane"]')
  await expect(html).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await setMedia("light", "no-preference")
  await expect.poll(() => underlay(shell)).toBe("blur(4px)")
  await expect(html).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await setMedia("light", "reduce")
  await expect.poll(() => underlay(shell)).toBe("none")
  await expect(html).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
})
