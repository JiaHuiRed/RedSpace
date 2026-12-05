import { expect, test, type Page } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const api = (path: string) => (url: URL) => url.pathname === path
const toggle = (page: Page) => page.locator('[data-action="toggle-sidebar"]')
const shell = (page: Page) => page.locator('[data-component="gui-v2"]')

test("the icon rail opens real scoped history on demand without moving its icons", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const reqs: URL[] = []
  await page.route(api("/experimental/session"), (route) => {
    reqs.push(new URL(route.request().url()))
    return route.fulfill({
      json: [
        ...fixture.sessions,
        { ...fixture.sessions[0], id: "ses_unknown", projectID: "not-in-catalog" },
        { ...fixture.sessions[0], id: "ses_other_mode", mode: "chat" },
      ],
    })
  })
  await page.goto("/v2.html")
  const rail = page.locator("#gui-v2-rail")
  await expect(page.locator(`[data-entry-id="${fixture.project.id}"]`)).toBeVisible()
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  const code = rail.locator('[data-mode="code"]')
  await expect(code).toHaveAttribute("aria-current", "page")
  await expect(code.locator(".gui-v2-rail-label")).toBeHidden()
  expect(reqs).toHaveLength(0)
  const x = (await code.locator("svg").boundingBox())!.x
  const closed = (await rail.boundingBox())!.width
  await toggle(page).press("Enter")
  await expect(rail.locator(`[data-rail-session="${fixture.sourceID}"]`)).toBeVisible()
  await expect(rail.locator("[data-rail-session=ses_unknown], [data-rail-session=ses_other_mode]")).toHaveCount(0)
  expect(reqs).toHaveLength(1)
  expect(reqs[0]!.searchParams.get("withUserMessages")).toBe("true")
  expect(reqs[0]!.searchParams.get("mode")).toBe("code")
  expect((await rail.boundingBox())!.width).toBeGreaterThan(closed + 100)
  expect((await code.locator("svg").boundingBox())!.x).toBeCloseTo(x)
  await expect(code.locator(".gui-v2-rail-label")).toBeVisible()
  const beforeBrowse = page.url()
  await rail.locator(`[data-browse-owner="${fixture.project.id}"]`).click()
  const branch = rail.locator(`[data-rail-branch="${fixture.project.id}"]`)
  await expect(branch.locator(`[data-rail-session="${fixture.sourceID}"]`)).toBeVisible()
  expect(page.url()).toBe(beforeBrowse)
  await page.screenshot({ path: info.outputPath("rail-expanded.png") })
  await branch.locator(`[data-rail-session="${fixture.sourceID}"]`).click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/${fixture.sourceID}$`))
  await expect(page.locator("main [data-component=session-reader]")).toHaveAttribute("data-state", "ready")
  await page.keyboard.press("Escape")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  await expect(rail.locator("[data-rail-session]")).toHaveCount(0)
  await code.click()
  await expect(page.locator(`[data-entry-id="${fixture.project.id}"]`)).toBeVisible()
})

test("opening and closing the rail holds the editor selection, current reader and visible history row", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 740 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let subscriptions = 0
  page.on("request", (req) => {
    if (new URL(req.url()).pathname.endsWith("/event")) subscriptions++
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const viewport = page.locator('[data-slot="viewport"]')
  const editor = page.locator('textarea[data-slot="draft"]')
  await expect(viewport.locator("article").first()).toBeVisible()
  await editor.fill("未发的下一句，不要吃掉光标")
  const original = await editor.elementHandle()
  await editor.evaluate((el) => (el as HTMLTextAreaElement).setSelectionRange(2, 5))
  await viewport.evaluate((el) => {
    el.scrollTop = Math.max(1, Math.floor((el.scrollHeight - el.clientHeight) * 0.45))
  })
  await expect(page.locator('[data-slot="latest"]')).toBeVisible()
  const anchor = await viewport.evaluate((el) => {
    const base = el.getBoundingClientRect().top
    const row = [...el.querySelectorAll<HTMLElement>("article[data-row-id]")].find(
      (node) => node.getBoundingClientRect().bottom > base + 1,
    )!
    return { id: row.dataset.rowId!, offset: row.getBoundingClientRect().top - base }
  })
  const baseline = subscriptions
  for (const expected of ["open", "closed"]) {
    await toggle(page).click()
    await expect(shell(page)).toHaveAttribute("data-sidebar", expected)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveValue("未发的下一句，不要吃掉光标")
    expect(await original!.evaluate((el) => el === document.querySelector('textarea[data-slot="draft"]'))).toBe(true)
    expect(
      await editor.evaluate((el) => [
        (el as HTMLTextAreaElement).selectionStart,
        (el as HTMLTextAreaElement).selectionEnd,
      ]),
    ).toEqual([2, 5])
    await expect
      .poll(() =>
        viewport.evaluate((el, a) => {
          const row = [...el.querySelectorAll<HTMLElement>("article[data-row-id]")].find(
            (node) => node.dataset.rowId === a.id,
          )!
          return Math.abs(row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.offset)
        }, anchor),
      )
      .toBeLessThanOrEqual(1)
  }
  expect(subscriptions).toBe(baseline)
})

test("narrow rail overlays the canvas, dismisses on Escape, and New opens a local draft", async ({ page }, info) => {
  await page.setViewportSize({ width: 390, height: 760 })
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let creates = 0
  page.on("request", (r) => {
    if (r.method() === "POST" && new URL(r.url()).pathname === "/session") creates++
  })
  await page.goto("/v2.html")
  await expect(page.locator(`[data-entry-id="${fixture.project.id}"]`)).toBeVisible()
  const main = page.locator("main")
  const previous = await main.boundingBox()
  await toggle(page).click()
  await expect(page.locator(".gui-v2-rail-scrim")).toBeVisible()
  expect(await main.boundingBox()).toEqual(previous)
  await page.screenshot({ path: info.outputPath("rail-narrow.png") })
  await page.keyboard.press("Escape")
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  await page.locator('[data-action="rail-new"]').click()
  await page.locator(`[data-rail-owner="${fixture.project.id}"]`).click()
  await expect(page).toHaveURL(new RegExp(`#code/${fixture.project.id}/new$`))
  await expect(page.locator('textarea[data-slot="draft"]')).toBeVisible()
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false")
  expect(creates).toBe(0)
})
