import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("Chat recents fetch ten per click and float only when motion is allowed", async ({ page }, info) => {
  const companion = { id: "companion_recents", name: "秋秋", soulID: "qiuqiu", directory: fixture.directory }
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await page.setViewportSize({ width: 1360, height: 850 })
  const sampleTitles = ["海边散步时看到的云", "给周末留一点空白", "晚餐想做什么", "旧照片里的夏天", "下雨天的歌单", "关于那间小屋", "秋天去哪里玩", "一起看的电影", "阳台的新植物", "晚安，明天见"]
  const api = (path: string) => (url: URL) =>
    url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  const rows = Array.from({ length: 24 }, (_, index) => ({
    ...fixture.sessions[0]!,
    id: `ses_companion_recent_${index}`,
    title: sampleTitles[index] ?? `从前的对话 ${index + 1}`,
    directory: companion.directory,
    mode: "chat",
    companionID: companion.id,
    time: { created: 1760000000000 - index * 86400000, updated: 1760000000000 - index * 86400000 },
  }))
  const calls: { limit: number; cursor: string | null; archivedOnly: string | null }[] = []
  let rejectPageTwo = true
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/companion"), (route) => route.fulfill({ json: [companion] }))
  await page.route(api("/experimental/session"), (route) => {
    const query = new URL(route.request().url()).searchParams
    const limit = Number(query.get("limit"))
    const cursor = query.get("cursor")
    // The expanded rail loads its own snapshot, independently of the paged cards.
    if (limit === 12 && !cursor) return route.fulfill({ json: rows.slice(0, limit) })
    calls.push({ limit, cursor, archivedOnly: query.get("archivedOnly") })
    if (cursor === "page-10" && rejectPageTwo) {
      rejectPageTwo = false
      return route.fulfill({ status: 503, json: {} })
    }
    const offset = cursor === "page-10" ? 10 : cursor === "page-20" ? 20 : 0
    const next = offset + limit < rows.length ? `page-${offset + limit}` : undefined
    return route.fulfill({
      json: rows.slice(offset, offset + limit),
      headers: next ? { "x-next-cursor": next, "access-control-expose-headers": "x-next-cursor" } : {},
    })
  })
  await page.goto(`/v2.html#chat/${companion.id}`)
  const list = page.locator(".gui-v2-companion-recents-cards")
  const cards = list.locator("[data-session-id]")
  const more = page.locator('[data-action="more-companion-sessions"]')
  const rail = page.locator("#gui-v2-rail-history [data-rail-session]")
  await expect(rail).toHaveCount(12)
  await expect(cards).toHaveCount(10)
  await expect(more).toBeVisible()
  expect(calls).toEqual([{ limit: 10, cursor: null, archivedOnly: "false" }])

  const first = cards.first().locator("a")
  await first.hover()
  await expect(first).not.toHaveCSS("transform", "none")
  await page.emulateMedia({ reducedMotion: "reduce", colorScheme: "dark" })
  await expect(first).toHaveCSS("transform", "none")
  if (process.env.REDCODE_E2E_CAPTURE_RECENTS === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-companion-recents.png"), animations: "disabled" })
  }

  await more.click()
  await expect(page.locator(".gui-v2-companion-recents-more [role=alert]")).toBeVisible()
  await expect(cards).toHaveCount(10)
  await more.click()
  await expect(cards).toHaveCount(20)
  await more.click()
  await expect(cards).toHaveCount(rows.length)
  expect(await cards.evaluateAll((items) => items.map((item) => item.getAttribute("data-session-id"))))
    .toEqual(rows.map((row) => row.id))
  await expect(rail).toHaveCount(12)
  await expect(more).toHaveCount(0)
  expect(calls.map((call) => [call.limit, call.cursor])).toEqual([
    [10, null], [10, "page-10"], [10, "page-10"], [10, "page-20"],
  ])
})
