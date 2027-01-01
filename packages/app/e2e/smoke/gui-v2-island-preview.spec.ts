import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("the short island keeps explicit paging visible and never requests later pages on scroll or search", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const sessions = Array.from({ length: 21 }, (_, index) => ({
    ...fixture.sessions[0]!,
    id: `ses_island_${index}`,
    title: index === 20 ? "A match only on the second page" : `Island session ${index + 1}`,
    time: { created: 1, updated: 100 - index },
  }))
  await mockRedCodeServer(page, { ...fixture, pageMessages, sessions })
  let moreReads = 0
  let archiveReads = 0
  let finish: () => void
  const next = new Promise<void>((resolve) => { finish = resolve })
  await page.route((url) => url.pathname === "/session" &&
    url.searchParams.get("scope") === "project" && url.searchParams.get("limit") === "20", async (route) => {
    const params = new URL(route.request().url()).searchParams
    if (params.get("archivedOnly") === "true") {
      archiveReads++
      return route.fulfill({ json: [] })
    }
    if (params.get("cursor")) {
      moreReads++
      await next
      return route.fulfill({ json: sessions.slice(20) })
    }
    return route.fulfill({ json: sessions.slice(0, 20), headers: { "x-next-cursor": "idle-page-2", "access-control-expose-headers": "x-next-cursor" } })
  })

  await page.goto(`/v2.html#code/${fixture.project.id}`)
  await expect(page.locator("[data-home-project]")).toContainText(fixture.project.name)
  const island = page.locator(".workbench-island")
  const idle = island.locator('[data-island-tab="idle"]')
  await idle.click()
  await expect(idle.locator("b")).toHaveText("20+")
  const popup = island.locator(".workbench-island-popover")
  const list = popup.locator(".workbench-island-list")
  const nextButton = popup.locator('[data-action="island-load-more"][data-group="idle"]')
  await expect(popup.locator(".workbench-island-row")).toHaveCount(20)
  await expect(nextButton).toBeInViewport({ ratio: 1 })
  const bounds = (await popup.boundingBox())!
  expect(bounds.height).toBeLessThanOrEqual(266)
  expect(bounds.y + bounds.height).toBeLessThanOrEqual(273)
  expect(await list.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true)
  await captureVisual(page, info, "RedSpace-island-up-to-270.png")
  await list.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await expect(nextButton).toBeInViewport({ ratio: 1 })
  const search = popup.getByRole("searchbox")
  await search.fill("only on the second page")
  await expect(popup.locator(".workbench-island-row")).toHaveCount(0)
  await expect.poll(() => archiveReads).toBe(1)
  await expect(nextButton).toBeVisible()
  expect(moreReads).toBe(0)
  await search.press("ArrowDown")
  await expect(nextButton).toBeFocused()
  await nextButton.press("Enter")
  await expect(nextButton).toHaveAttribute("aria-disabled", "true")
  await expect(nextButton).toBeFocused()
  await expect.poll(() => moreReads).toBe(1)
  finish!()
  await expect(popup.locator(".workbench-island-row")).toHaveCount(1)
  await expect(popup.getByRole("link", { name: /A match only on the second page/ })).toBeVisible()
  await expect(nextButton).toHaveCount(0)
  await expect(search).toBeFocused()
  await expect(idle.locator("b")).toHaveText("21")
})

test("opening the session panel before project discovery keeps it open when the first project arrives", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const gate = Promise.withResolvers<void>()
  await page.route((url) => ["/project", "/project/current"].includes(url.pathname), async (route) => {
    await gate.promise
    await route.fallback()
  })
  await page.goto("/v2.html#code")
  const toggle = page.locator('[data-action="island-toggle"]')
  try {
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
  } finally {
    gate.resolve()
  }
  await expect(page.locator("[data-home-project]")).toContainText(fixture.project.name)
  await expect(page.locator('[data-island-tab="idle"] b')).not.toHaveText("")
  await expect(toggle).toHaveAttribute("aria-expanded", "true")
  await expect(page.locator('[data-action="search-workspace-body"]')).toBeVisible()
})
