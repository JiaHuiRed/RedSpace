import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const projects = [
  { ...fixture.project, name: "RedSpace" },
  { ...fixture.project, id: "proj_cedar", name: "SuperRedMon", worktree: "D:/Games/SuperRedMon" },
  { ...fixture.project, id: "proj_godot", name: "RedGD", worktree: "D:/Dev/RedGD" },
  { ...fixture.project, id: "proj_studio", name: "RedStudio", worktree: "D:/Dev/RedStudio" },
]
const rows = [
  { ...fixture.sessions[0]!, title: "游戏素材转换与工作台布局验收-long-project-name-without-spaces" },
  { ...fixture.sessions[1]!, title: "碧溪镇 · 暮色巡查" },
  { ...fixture.sessions[0]!, id: "ses_godot_demo", title: "场景校验与截图" },
  { ...fixture.sessions[0]!, id: "ses_studio_demo", title: "整理下一章分镜" },
].map((row, i) => ({ ...row, projectID: projects[i]!.id, directory: projects[i]!.worktree }))
const hash = (index: number) => `#code/${rows[index]!.projectID}/${rows[index]!.id}`

test("cards navigate directly, arrows only preview, and the full list stays reachable", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, project: projects[0]!, sessions: rows, pageMessages })
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({ json: projects }))
  const go = async (i: number) => {
    await page.evaluate((value) => { location.hash = value }, hash(i))
    await expect(page.locator("main h1")).toHaveText(rows[i]!.title)
  }
  await page.goto(`/v2.html${hash(0)}`)
  await expect(page.locator("main h1")).toHaveText(rows[0]!.title)
  await go(1)
  await go(2)
  await go(1)
  await page.evaluate(() => { document.documentElement.dataset.colorScheme = "dark" })
  const rail = page.locator("#gui-v2-rail")
  const railToggle = rail.locator('[data-action="toggle-sidebar"]')
  if (await railToggle.getAttribute("aria-expanded") === "true") await railToggle.click()
  const card = page.locator(".gui-v2-session-tabs-panel")
  const front = card.locator("[data-fan-tab]")
  const left = card.locator('[data-fan-side="left"]')
  const right = card.locator('[data-fan-side="right"]')
  const prev = card.getByRole("button", { name: "预览上一个会话" })
  const next = card.getByRole("button", { name: "预览下一个会话" })
  const capture = async (name: string) => {
    if (process.env.REDCODE_E2E_CAPTURE_FAN === "1") {
      await page.screenshot({ path: info.outputPath(`${name}.png`), animations: "disabled" })
    }
  }
  await expect(front).toHaveText(/碧溪镇/)
  await expect(card.locator("header")).toHaveCount(0)
  await expect(card).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await expect(front).toHaveAttribute("aria-current", "page")
  await expect(card.locator(".gui-v2-session-tab")).toHaveCount(0)
  await expect(card.getByRole("button", { name: "全部会话" })).toHaveCount(0)
  await expect(left.getByText(rows[0]!.title)).toBeVisible()
  await expect(left.getByText(projects[0]!.name)).toBeVisible()
  await expect(right.getByText(rows[2]!.title)).toBeVisible()
  await expect(right.getByText(projects[2]!.name)).toBeVisible()
  const tints = () => card.locator(".gui-v2-session-fan a").evaluateAll((links) =>
    links.map((link) => getComputedStyle(link, "::before").backgroundImage),
  )
  const original = await tints()
  expect(new Set(original).size).toBe(3)
  expect(original).not.toContain("none")
  await card.evaluate((node) => node.style.setProperty("--v2-theme-accent", "#019781"))
  expect(await tints()).not.toEqual(original)
  await card.evaluate((node) => node.style.removeProperty("--v2-theme-accent"))
  // Both lines sit inside the visible part of each card, including at large font sizes.
  const checkNeighbours = async () => {
    for (const link of [left, right]) {
      expect(await link.evaluate((node) => {
        const card = node.getBoundingClientRect()
        return Array.from(node.querySelectorAll("small, strong")).every((line) => {
          const r = line.getBoundingClientRect()
          return r.left >= card.left && r.right <= card.right && r.top >= card.top && r.bottom <= card.bottom &&
            node.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        })
      })).toBe(true)
    }
  }
  await checkNeighbours()
  const [frontBox, leftCopy, rightCopy] = await Promise.all([
    front.boundingBox(),
    left.locator("strong").boundingBox(),
    right.locator("small").boundingBox(),
  ])
  expect(Math.abs(frontBox!.width - frontBox!.height)).toBeLessThan(1)
  expect(frontBox!.width).toBeGreaterThan(140)
  expect(leftCopy!.y + leftCopy!.height).toBeLessThan(frontBox!.y)
  expect(rightCopy!.y).toBeGreaterThan(frontBox!.y + frontBox!.height)
  await card.evaluate((node) => node.style.setProperty("--gui-v2-font-scale", "1.5"))
  await checkNeighbours()
  await card.evaluate((node) => node.style.removeProperty("--gui-v2-font-scale"))
  const close = card.locator(".gui-v2-session-fan-close")
  await expect(close).toHaveAccessibleName(/碧溪镇/)
  const button = (await close.boundingBox())!
  expect(button.x).toBeGreaterThan(frontBox!.x)
  expect(button.x + button.width).toBeLessThan(frontBox!.x + frontBox!.width)
  expect(button.y).toBeGreaterThan(frontBox!.y)
  expect(button.y + button.height).toBeLessThan(frontBox!.y + frontBox!.height)
  const viewport = page.locator(".session-reader-viewport")
  const compose = page.locator(".session-reader-compose-shell")
  const heading = page.locator("main h1")
  const checkWideDock = async () => {
    const [dockBox, railBox, messageBox, composeBox, headingBox] = await Promise.all(
      [card, rail, viewport, compose, heading].map((locator) => locator.boundingBox()),
    )
    expect(dockBox!.x - (railBox!.x + railBox!.width)).toBeCloseTo(14, 0)
    expect(dockBox!.y - railBox!.y).toBeLessThan(30)
    expect(messageBox!.x - (dockBox!.x + dockBox!.width)).toBeGreaterThan(56)
    expect(composeBox!.x).toBeCloseTo(messageBox!.x, 0)
    expect(headingBox!.x).toBeCloseTo(messageBox!.x, 0)
  }
  await checkWideDock()
  await page.mouse.move(650, 75)
  await capture("01-当前会话")
  await page.setViewportSize({ width: 2200, height: 1080 })
  await railToggle.click()
  await expect(railToggle).toHaveAttribute("aria-expanded", "true")
  await checkWideDock()
  await railToggle.click()
  await page.setViewportSize({ width: 1920, height: 1080 })
  await next.click()
  await expect(front).toHaveText(/场景校验/)
  await expect(left.getByText(rows[1]!.title)).toBeVisible()
  await expect(right.getByText(rows[0]!.title)).toBeVisible()
  expect(await tints()).toEqual([original[1], original[2], original[0]])
  await expect(page.locator("main h1")).toHaveText(rows[1]!.title)
  await expect(front).toBeFocused()
  await expect(card.getByText("点击卡片进入")).toBeVisible()
  await page.mouse.move(650, 75)
  await capture("02-预览另一条")
  await prev.click()
  await expect(front).toHaveText(/碧溪镇/)
  await next.click()
  await left.click()
  await expect(front).toHaveAttribute("aria-current", "page")
  await expect(page.locator("main h1")).toHaveText(rows[1]!.title)
  await front.press("ArrowRight")
  await expect(front).toHaveText(/场景校验/)
  await front.press("Escape")
  await expect(front).toHaveAttribute("aria-current", "page")
  await front.press("ArrowRight")
  await front.press("Enter")
  await expect(page.locator("main h1")).toHaveText(rows[2]!.title)
  await expect(card).toBeVisible()
  await expect(front).toHaveAttribute("aria-current", "page")
  await left.click()
  await expect(page.locator("main h1")).toHaveText(rows[1]!.title)
  await right.click()
  await expect(page.locator("main h1")).toHaveText(rows[2]!.title)
  await capture("03-切换已完成")

  await go(3)
  await expect(front).toHaveText(/下一章/)
  await expect(card.locator("[data-fan-side]")).toHaveCount(2)
  await expect(card.getByText("4 / 4")).toBeVisible()
  await expect(card.locator("[data-slot=session-fan-list]")).toHaveCount(0)
  await page.mouse.move(650, 75)
  await capture("04-四条会话-叠卡")
  await card.getByRole("button", { name: "全部会话" }).click()
  await expect(card.locator(".gui-v2-session-tab")).toHaveCount(4)
  await page.mouse.move(650, 75)
  await capture("05-四条会话-全部列表")
  await card.getByRole("button", { name: "返回叠卡" }).click()
  await expect(front).toHaveText(/下一章/)
  await page.setViewportSize({ width: 1366, height: 768 })
  if (await railToggle.getAttribute("aria-expanded") === "false") await railToggle.click()
  const selector = page.locator('[data-action="toggle-session-cards"]')
  await expect(selector).toBeVisible()
  await expect(card).toBeHidden()
  await selector.click()
  await expect(card).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(selector).toBeFocused()
  await expect(card).toBeHidden()
  await page.setViewportSize({ width: 420, height: 760 })
  if (await railToggle.getAttribute("aria-expanded") === "true") await railToggle.click()
  const collapseRight = page.locator('[data-action="collapse-capsules"]')
  if (await collapseRight.isVisible()) await collapseRight.click()
  await selector.click()
  await expect(card).toBeInViewport({ ratio: 1 })
  await checkNeighbours()
  await capture("06-窄窗展开")
  await card.getByRole("button", { name: "全部会话" }).click()
  await card.locator(`[data-session-tab="${rows[0]!.id}"] a`).click()
  await expect(page.locator("main h1")).toHaveText(rows[0]!.title)
  await selector.click()
  await next.click()
  await expect(close).toHaveAccessibleName(new RegExp(rows[1]!.title))
  await close.click()
  await expect(page.locator("main h1")).toHaveText(rows[0]!.title)
  await expect(front).toHaveAttribute("aria-current", "page")
  await expect(card.getByText("1 / 3")).toBeVisible()
  await expect(card.getByText(rows[1]!.title)).toHaveCount(0)
})

test("home docks open sessions at the top-left without moving compose or usage", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="lavender"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      homeBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const home = page.locator(".workbench-home")
  const hero = home.locator(".workbench-home-hero")
  const composer = home.locator(".session-reader-composer")
  const usage = home.locator(".workbench-home-usage-panel")
  const dock = page.locator(".gui-v2-home-session-dock")
  const cards = dock.locator(".gui-v2-session-tabs-panel")
  const trigger = dock.locator('[data-action="toggle-home-session-dock"]')
  const railToggle = page.locator('#gui-v2-rail [data-action="toggle-sidebar"]')
  const positions = async () => (await Promise.all([hero, composer, usage].map((node) => node.boundingBox())))
    .map((box) => ({ x: Math.round(box!.x), y: Math.round(box!.y) }))
  await page.goto("/v2.html#code")
  if (await railToggle.getAttribute("aria-expanded") === "true") await railToggle.click()
  await expect(composer).toBeVisible()
  await expect(usage).toBeVisible()
  await expect(usage).not.toHaveAttribute("aria-busy", "true")
  await expect(dock).toHaveCount(0)
  const empty = await positions()

  await page.evaluate((value) => { location.hash = value }, hash(0))
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await page.evaluate(() => { location.hash = "#code" })
  await expect(cards).toBeVisible()
  await expect(composer).toBeVisible()
  await expect(usage).not.toHaveAttribute("aria-busy", "true")
  const [dockBox, mainBox, heroBox] = await Promise.all([dock.boundingBox(), page.locator("main").boundingBox(), hero.boundingBox()])
  expect(dockBox!.x - mainBox!.x).toBeLessThan(26)
  expect(dockBox!.y - mainBox!.y).toBeLessThan(26)
  expect(dockBox!.x + dockBox!.width).toBeLessThan(heroBox!.x)
  expect(await positions()).toEqual(empty)
  const checkSurfaces = async () => {
    const fill = await composer.evaluate((node) => getComputedStyle(node).backgroundImage)
    expect(fill).toContain("linear-gradient")
    for (const surface of [cards.locator("[data-fan-tab]"), usage, home.locator("[data-action=choose-soul]"),
      home.locator("[data-home-project]"), home.locator("[data-home-tree]")]) {
      await expect(surface).toHaveCSS("background-image", fill)
    }
    return fill
  }
  const dark = await checkSurfaces()
  await page.emulateMedia({ colorScheme: "light" })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  expect(await checkSurfaces()).not.toBe(dark)
  await usage.locator("[data-action=home-usage-collapse]").click()
  await expect(usage).toHaveCSS("background-image", "none")
  const compactUsage = usage.locator("[data-action=home-usage-expand]")
  await expect(compactUsage).toHaveCSS("background-image", await composer.evaluate((node) => getComputedStyle(node).backgroundImage))
  await compactUsage.click()
  await page.mouse.move(800, 100)
  if (process.env.REDCODE_E2E_CAPTURE_FAN === "1") {
    await page.screenshot({ path: info.outputPath("home-session-dock.png"), animations: "disabled" })
  }

  await page.setViewportSize({ width: 1100, height: 700 })
  await expect(trigger).toBeVisible()
  await expect(cards).toBeHidden()
  const compact = await positions()
  await trigger.click()
  await expect(cards).toBeVisible()
  expect(await positions()).toEqual(compact)
  await trigger.press("Escape")
  await expect(cards).toBeHidden()
  await expect(trigger).toBeFocused()
  await trigger.click()
  await cards.locator("[data-fan-tab]").click()
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
})
