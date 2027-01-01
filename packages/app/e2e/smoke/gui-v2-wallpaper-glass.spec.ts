import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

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
  const capsule = page.locator('[data-slot="capsules-panel"]')
  await expect(capsule).toHaveCSS("backdrop-filter", /v2-liquid-capsule/)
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
  await expect(page.locator(".gui-v2-settings")).toHaveCSS("backdrop-filter", /blur/)
  await expect(page.locator(".gui-v2-settings-row").first()).toHaveCSS("background-color", inner)
  await page.locator('[data-slot="settings-search"]').fill("发送键")
  await expect(page.locator('[data-slot="settings-search-results"] button').first()).toHaveCSS("background-color", inner)
  await capture("yuqi-settings")
  await page.keyboard.press("Escape")
  await page.keyboard.press("Escape")
  await draft.focus()
  await page.setViewportSize({ width: 390, height: 1050 })
  await expect(page.locator('[data-action="open-capsules"]')).toHaveAttribute("aria-expanded", "false")
  await expect(draft).toBeFocused()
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
  await expect(capsule).toHaveCSS("backdrop-filter", "none")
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
  await expect(composer).toHaveCSS("backdrop-filter", "none")
  await expect(page.locator(".v2-liquid-defs")).toHaveCount(0)
  await expect(verification).toHaveCSS("background-color", "rgb(238, 238, 240)")
})
