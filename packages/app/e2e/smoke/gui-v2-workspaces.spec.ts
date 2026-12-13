import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const projects = Array.from({ length: 36 }, (_, i) => ({
  ...fixture.project,
  id: `project_${i}`,
  name: i === 35 ? "Night Studio" : `Studio ${i + 1}`,
  worktree: `D:\\work\\checkout-${i}`,
}))

test("all workspaces are reachable by scrolling the home picker, not just by programmatic focus", async ({
  page,
}, info) => {
  await page.setViewportSize({ width: 1280, height: 720 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: projects }),
  )
  await page.goto("/v2.html")
  // 首页只显示当前投递项目；全部工作区在展开的项目选择器里。
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toContainText("Studio 1")
  await trigger.click()
  const options = page.locator("[data-home-project-id]")
  await expect(options).toHaveCount(5)
  const more = page.locator(".workbench-project-picker-more")
  await expect(more).toHaveAttribute("aria-expanded", "false")
  await more.click()
  await expect(more).toHaveAttribute("aria-expanded", "true")
  await expect(options).toHaveCount(projects.length)
  await expect(page.locator(`[data-home-project-id="${projects[35]!.id}"]`)).toContainText("Night Studio")
  await page.screenshot({ path: info.outputPath("directory.png") })

  const list = page.locator(".workbench-home-menu .workbench-home-options")
  await expect
    .poll(() => list.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true)
  await expect(list).toHaveCSS("scrollbar-width", "auto")
  expect(await list.evaluate((el) => getComputedStyle(el, "::-webkit-scrollbar-button").display)).toBe("none")
  await list.hover()
  await page.mouse.wheel(0, 8000)
  await expect
    .poll(() =>
      options.last().evaluate((option) => {
        const r = option.getBoundingClientRect()
        const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
        return !!hit && option.contains(hit)
      }),
    )
    .toBe(true)
  await more.click()
  await expect(options).toHaveCount(5)
})

test("workspace search finds a display name or checkout path and switches the home target in place", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: projects }),
  )
  let creates = 0
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === "/session") creates++
  })
  await page.goto("/v2.html")
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toContainText("Studio 1")
  await trigger.click()
  const search = page.locator('[data-slot="workspace-search"]')
  const results = page.locator("[data-home-project-id]")
  await search.fill("not-a-workspace")
  await expect(results).toHaveCount(0)
  await expect(page.locator('[data-state="no-matches"]')).toBeVisible()
  await search.fill("NIGHT studio")
  await expect(results).toHaveCount(1)
  await expect(results.first()).toContainText("Night Studio")
  // 组词的确认和取消应交给输入法，包括结束组词后单独出现的 229。
  for (const key of ["Escape", "Enter"]) {
    for (const ime of [{ isComposing: true }, { keyCode: 229 }]) {
      await search.dispatchEvent("keydown", { key, ...ime })
      await expect(search).toBeFocused()
      await expect(trigger).toContainText("Studio 1")
    }
  }
  await search.press("Escape")
  await expect(trigger).toBeFocused()
  await trigger.click()
  await search.fill("work/checkout-35")
  await expect(results).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true)
  await search.press("Enter")
  // 搜索回车是就地换投递项目，不打开工作区，也不创建会话。
  await expect(trigger).toContainText("Night Studio")
  await expect(page).toHaveURL(/\/v2\.html$/)
  expect(creates).toBe(0)

  // 全量搜索选中的项目立即进入最近五个，无需再搜索。
  await trigger.click()
  await expect(results).toHaveCount(5)
  await expect(results.first()).toHaveAttribute("data-home-project-id", projects[35]!.id)
  // 浏览器没有本地桌面桥，不显示一个看似能打开磁盘的箭头。
  await expect(page.locator('[data-action="open-project-directory"]')).toHaveCount(0)
  await expect(page).toHaveURL(/\/v2\.html$/)
  expect(creates).toBe(0)
})

test("the draft and its controls fit both desktop and narrow windows without scrolling the editor away", async ({
  page,
}, info) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const api = (path: string) => (url: URL) => url.pathname === path
  const project = { ...fixture.project, name: "Aurora Studio", worktree: fixture.directory }
  const exampleSouls = [
    {
      id: "starlight",
      displayName: "星遥",
      name: "Starlight",
      description: "一同写代码的伙伴。",
      commitPrefix: "Starlight",
    },
    { id: "maple", displayName: "枫", name: "Maple", description: "从线索中理清问题。", commitPrefix: "Maple" },
  ]
  await page.route(api("/project"), (r) => r.fulfill({ json: [project, ...projects] }))
  await page.route(api("/soul"), (r) => r.fulfill({ json: exampleSouls }))
  await page.route(api("/soul/default"), (r) => r.fulfill({ json: { id: "starlight" } }))
  await page.route(api("/companion"), (r) => r.fulfill({ json: [] }))
  await page.setViewportSize({ width: 1440, height: 850 })
  await page.goto("/v2.html")
  // 首页直接就是当前项目的草稿；全部项目在项目选择器里。
  const trigger = page.locator("[data-home-project]")
  await expect(trigger).toContainText("Aurora Studio")
  await trigger.click()
  await expect(page.locator("[data-home-project-id]")).toHaveCount(5)
  await page.keyboard.press("Escape")
  await expect(page.locator("[data-home-project-id]")).toHaveCount(0)
  const editor = page.locator('textarea[data-slot="draft"]')
  const send = page.locator('[data-action="send-message"]')
  const soul = page.locator('[data-action="choose-soul"]')
  await expect(editor).toBeVisible()
  await editor.fill("梳理这个工程的入口，先给我看思路。")
  await expect(send).toBeEnabled()
  await page.evaluate(() => {
    document.documentElement.dataset.colorScheme = "dark"
  })
  await page.screenshot({ path: info.outputPath("workspaces-dark.png") })
  for (const [width, height, scheme] of [
    [1440, 850, "dark"],
    [390, 730, "light"],
  ] as const) {
    await page.setViewportSize({ width, height })
    await page.evaluate((value) => {
      document.documentElement.dataset.colorScheme = value
    }, scheme)
    for (const control of [
      editor,
      soul,
      page.locator('[data-action="choose-agent"]'),
      page.locator('[data-action="choose-model"]'),
      send,
    ]) {
      await expect(control).toBeInViewport({ ratio: 0.95 })
    }
    await soul.click()
    await expect(page.locator('[data-soul-id="maple"]')).toBeInViewport({ ratio: 0.95 })
    await page.screenshot({ path: info.outputPath(`draft-${scheme}-${width}.png`) })
    await page.keyboard.press("Escape")
    await expect(editor).toHaveValue("梳理这个工程的入口，先给我看思路。")
  }
})

test("the home fits short windows and shows clear project and worktree controls", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const home = page.locator(".workbench-home")
  const main = page.locator('main[data-home][data-workspace="code"]')
  const editor = home.locator('textarea[data-slot="draft"]')
  const hero = home.locator(".workbench-home-hero")
  const usage = home.locator(".workbench-home-usage-panel")
  const project = home.locator("[data-home-project]")
  const tree = home.locator("[data-home-tree]")
  await expect(editor).toBeVisible()
  await expect(editor).toHaveCSS("font-size", "15px")
  await expect(project).toHaveCSS("border-top-style", "solid")
  await expect(tree).toHaveCSS("border-top-style", "solid")
  await expect(usage).not.toHaveAttribute("aria-busy", "true")
  await tree.focus()
  await tree.press("Enter")
  await expect(tree).toHaveAttribute("aria-expanded", "true")
  await expect(home.locator("[data-home-worktree][aria-pressed=true]")).toBeFocused()
  await page.keyboard.press("Escape")
  await expect(tree).toHaveAttribute("aria-expanded", "false")
  await expect(tree).toBeFocused()

  if (process.env.REDCODE_E2E_CAPTURE_HOME_C === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-home-C.png"), animations: "disabled" })
  }

  await editor.fill("这条草稿不因为窗口变矮而丢失。")
  const tall = await hero.boundingBox()
  await page.setViewportSize({ width: 1280, height: 480 })
  await main.evaluate((element) => { element.scrollTop = 0 })
  const short = await hero.boundingBox()
  expect(short!.y).toBeLessThan(tall!.y)
  expect(short!.y).toBeGreaterThanOrEqual((await main.boundingBox())!.y)
  await expect(hero).toBeInViewport()
  await tree.scrollIntoViewIfNeeded()
  await expect(tree).toBeInViewport()
  await expect(editor).toHaveValue("这条草稿不因为窗口变矮而丢失。")

  await page.setViewportSize({ width: 390, height: 740 })
  await main.evaluate((element) => { element.scrollTop = 0 })
  await expect(editor).toBeInViewport({ ratio: 0.95 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
  expect((await usage.boundingBox())!.y).toBeGreaterThan((await editor.boundingBox())!.y)
  if (process.env.REDCODE_E2E_CAPTURE_HOME_C === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-home-C-narrow.png"), animations: "disabled" })
  }
})

test("the Code home uses an evening greeting and keeps it while the view stays mounted", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.clock.setFixedTime(new Date(2026, 11, 7, 18, 0))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto("/v2.html")
  const name = page.locator(".workbench-home-hero h1")
  await expect(name).toHaveText(/^(晚上好|睡前记得|夜幕降临|忙了一天)/)
  const phrase = await name.textContent()
  await page.clock.setFixedTime(new Date(2026, 11, 7, 23, 0))
  await page.setViewportSize({ width: 390, height: 740 })
  await expect(name).toHaveText(phrase!)
  await page.reload()
  await expect(name).not.toHaveText(phrase!)
})

test("the sidebar keeps the five most recently opened projects after collapsing and reloading", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 860 })
  const list = projects.slice(0, 7)
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route((url) => url.pathname === "/project", (route) => route.fulfill({ json: list }))
  await page.goto("/v2.html")
  const rail = page.locator("#gui-v2-rail")
  const toggle = rail.locator('[data-action="toggle-sidebar"]')
  const rows = rail.locator("[data-rail-owner]")
  const more = rail.locator(".gui-v2-rail-projects-more")
  await toggle.click()
  await expect(rows).toHaveCount(5)
  await expect(rows.first()).toHaveAttribute("data-rail-owner", list[0]!.id)
  await more.click()
  await expect(rows).toHaveCount(7)
  await rows.filter({ hasText: "Studio 7" }).click()
  await expect(page).toHaveURL(/#code\/project_6$/)
  await expect(rows).toHaveCount(5)
  await expect(rows.first()).toHaveAttribute("data-rail-owner", list[6]!.id)
  await expect(rows.first()).toHaveAttribute("aria-current", "location")
  await more.click()
  await rows.filter({ hasText: "Studio 6" }).click()
  await expect(rows).toHaveCount(5)
  await expect(rows.nth(0)).toHaveAttribute("data-rail-owner", list[5]!.id)
  await expect(rows.nth(1)).toHaveAttribute("data-rail-owner", list[6]!.id)
  await toggle.click()
  await toggle.click()
  await expect(rows.nth(1)).toHaveAttribute("data-rail-owner", list[6]!.id)
  await rail.locator('[data-mode="code"]').click()
  await expect(page).toHaveURL(/#code$/)
  await page.reload()
  if ((await toggle.getAttribute("aria-expanded")) === "false") await toggle.click()
  await expect(rows).toHaveCount(5)
  await expect(rows.nth(0)).toHaveAttribute("data-rail-owner", list[5]!.id)
  await expect(rows.nth(1)).toHaveAttribute("data-rail-owner", list[6]!.id)

  const trigger = page.locator("[data-home-project]")
  await trigger.click()
  const pickerRows = page.locator("[data-home-project-id]")
  await expect(pickerRows).toHaveCount(5)
  await expect(pickerRows.nth(0)).toHaveAttribute("data-home-project-id", list[5]!.id)
  await expect(pickerRows.nth(1)).toHaveAttribute("data-home-project-id", list[6]!.id)
  await page.locator(".workbench-project-picker-more").click()
  await pickerRows.filter({ hasText: "Studio 5" }).click()
  await expect(rows.first()).toHaveAttribute("data-rail-owner", list[4]!.id)
  await expect(trigger).toContainText("Studio 5")
})

test("workspace hover uses the themed tooltip and keeps the picker usable", async ({ page }, info) => {
  await page.setViewportSize({ width: 1024, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.pathname === "/project",
    (route) => route.fulfill({ json: projects.slice(0, 4) }),
  )
  await page.goto("/v2.html")
  const workspace = page.locator("[data-home-project]")
  const tree = page.locator("[data-home-tree]")
  const tooltip = page.locator('[data-component="v2-tooltip"]')
  await expect(workspace).toContainText("Studio 1")
  await expect(page.locator("[data-home-project][title], [data-home-tree][title]")).toHaveCount(0)

  await workspace.hover()
  await expect(tooltip).toBeVisible()
  await expect(tooltip).toHaveText(projects[0]!.worktree)
  await expect(tooltip).toHaveCSS("pointer-events", "none")
  await tree.hover()
  await expect(tooltip).toHaveText(projects[0]!.worktree)
  await page.keyboard.press("Escape")
  await expect(tooltip).toHaveCount(0)

  await workspace.click()
  const other = page.locator(`[data-home-project-id="${projects[1]!.id}"]`)
  await expect(page.locator(".workbench-home-menu [title]")).toHaveCount(0)
  await other.hover()
  await expect(tooltip).toHaveText(projects[1]!.worktree)
  await page.evaluate(() => { document.documentElement.dataset.colorScheme = "dark" })
  await page.screenshot({ path: info.outputPath("workspace-tooltip.png") })
  await other.click()
  await expect(workspace).toContainText("Studio 2")
  await expect(tooltip).toHaveCount(0)

  await workspace.press("Tab")
  await expect(tree).toBeFocused()
  await expect(tooltip).toHaveText(projects[1]!.worktree)
  const description = await tooltip.getAttribute("id")
  expect(description).toBeTruthy()
  await expect(tree).toHaveAttribute("aria-describedby", description!)
  await page.keyboard.press("Escape")
  await expect(tooltip).toHaveCount(0)
  await expect(tree).not.toHaveAttribute("aria-describedby", description!)
})
