import { expect, test, type Page } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import type { GlobalRuntimeStats } from "@redcode-ai/sdk/v2/client"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { summary } from "./flight-recorder.fixture"
import { fixture, pageMessages } from "./session-timeline.fixture"

function snapshot(index: number): GlobalRuntimeStats {
  const mib = 1024 * 1024
  return {
    sampledAt: Date.UTC(2026, 11, 18, 8, 42, index),
    server: {
      uptimeSeconds: 12_345 + index,
      rssBytes: (index === 1 ? 253 : 267) * mib,
      heapUsedBytes: 74 * mib,
      heapTotalBytes: 96 * mib,
      externalBytes: 14 * mib,
    },
    instances: { registered: 3 },
    mcp: { local: 2, remote: 1, connecting: 0, deferred: 5, failed: 1, disabled: 2 },
    lsp: { connected: 3, starting: 1, broken: 0 },
    pty: { running: 2, exited: 1, subscribers: 2, bufferChars: 82_391 },
    background: { running: 4, tasks: 1 },
    sessions: { busy: 2, retry: 1, permissions: 1, questions: 0 },
    recorder: {
      pending: 2,
      capacity: 512,
      dropped: 1,
      batches: 137,
      lastWriteMs: 3,
      cleanupFailures: 0,
      cleanupDeleted: 574,
      cleanupActive: false,
      ready: true,
      configFailed: false,
    },
  }
}

async function openRecorder(page: Page) {
  const queries: string[] = []
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages,
    flightRecorderSummary: (query) => {
      queries.push(`summary:${query.toString()}`)
      return summary
    },
    flightRecorderRows: (query) => {
      queries.push(`rows:${query.toString()}`)
      if (query.get("source") === "requests") {
        const item = {
          id: "req_compare", sessionID: fixture.sourceID, messageID: "msg_compare", time: 1700000200000,
          providerID: "openai", modelID: "fixture", outcome: "completed", sub: false,
          input: 2000, cacheRead: 1600, cacheMiss: 400, output: 25,
          durationMs: 1500, firstEventMs: 200,
          diagnostics: {
            version: 1, runtime: "ai-sdk", firstOutputMs: 250, generationMs: 125,
            cacheComparison: { type: "cache_miss", reason: "tools_changed", missedTokens: 32, reusableTokens: 0 },
          },
        }
        return { items: [item], scanned: 1, truncated: false }
      }
      return { items: [], scanned: 0, truncated: false }
    },
  })
  let reads = 0
  await page.route("**/global/runtime-stats*", (route) => {
    if (route.request().method() !== "GET") return route.fallback()
    reads++
    if (reads > 2) return json(route, { error: "unavailable" }, 503)
    return json(route, snapshot(reads))
  })
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(String(error)))
  await page.goto("/v2.html#code")
  // 等工作台的目标项目加载完再打开记录，保证查询范围稳定。
  await expect(page.locator("[data-home-project]")).toBeVisible()
  await expect(page.locator("[data-home-project]")).toContainText(fixture.project.name)
  const flight = page.locator('[data-action="rail-flight"]')
  if (!(await flight.isVisible())) await page.locator('[aria-controls="gui-v2-rail-details"]').click()
  await flight.click()
  const pane = page.locator('[data-slot="flight-recorder-scroll"]')
  await expect(pane).toBeVisible()
  const side = page.locator(".gui-v2-side")
  await expect(side.getByTestId("flight-recorder-global-steps-hit-rate")).toBeVisible()
  return { queries, errors, side, reads: () => reads }
}

test("provider comparison stays separate from measured cache usage in the request detail", async ({ page }, info) => {
  await page.setViewportSize({ width: 1080, height: 820 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const { side, errors } = await openRecorder(page)
  await side.getByTestId("flight-recorder-global-source-requests").click()
  await side.locator('[data-row-id="req_compare"] button').first().click()
  const detail = side.getByTestId("flight-recorder-global-detail")
  const comparison = detail.getByTestId("flight-recorder-diagnostics")
  await expect(detail).toContainText("400")
  await expect(comparison.getByText("工具定义变化")).toHaveAttribute("title", "tools_changed")
  await expect(comparison).toContainText("预计受影响 Token32")
  await expect(comparison).toContainText("对比前缀可复用 Token0")
  await expect(comparison).toContainText("250 ms")
  await expect(comparison).toContainText("125 ms")
  await expect(comparison).toContainText("200 tok/s")
  await comparison.scrollIntoViewIfNeeded()
  expect(await comparison.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  await captureVisual(page, info, "cache-comparison.png")
  expect(errors).toEqual([])
})

test("the flight recorder opens in the side pane from the rail and closes again", async ({ page }, info) => {
  const { errors, side, reads } = await openRecorder(page)
  await expect(side.getByRole("heading")).toHaveCount(1)
  await expect(side.getByTestId("flight-recorder-global-rows-error")).toHaveCount(0)
  await expect(side.getByTestId("flight-recorder-global-trend-title")).toHaveCount(0)
  await expect(side.getByTestId("flight-recorder-global-sections-empty")).toHaveCount(0)
  await expect(side.getByTestId("flight-recorder-global-mcp-title")).toBeVisible()
  await expect(side.getByTestId("flight-recorder-global-mcp-webqa")).toContainText("4")
  await expect(side.getByTestId("flight-recorder-global-mcp-fff")).toContainText("3")
  expect(reads()).toBe(0)
  await side.locator('[data-action="flight-history"]').click()
  for (const ledger of ["steps", "requests"] as const) {
    const details = side.locator(`[data-ledger="${ledger}"] .recorder-metrics`)
    const toggle = details.locator("summary")
    await toggle.click()
    const values = details.locator("dl dd")
    await expect(values.first()).toBeVisible()
    const usage = summary[ledger].usage
    await expect(values).toHaveText(
      [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cacheMiss].map((n) => n.toLocaleString("en-US")),
    )
    await toggle.click()
  }
  expect(reads()).toBe(0)
  await side.locator(".recorder-filters > summary").click()
  await expect(side.getByTestId("flight-recorder-global-model-input")).toBeVisible()
  await side.locator(".recorder-filters > summary").click()
  expect(errors).toEqual([])
  // Opening the side pane must leave the collapsed usage bar above the composer.
  const home = page.locator(".workbench-home")
  const compose = home.locator(".session-reader-composer")
  const usage = home.locator(".workbench-home-usage-panel")
  await expect(compose.locator('[data-action="send-message"]')).toBeInViewport()
  await expect(usage).toHaveAttribute("data-collapsed", "")
  const bar = (await usage.boundingBox())!
  expect(bar.y + bar.height).toBeLessThanOrEqual((await compose.boundingBox())!.y)
  await captureVisual(page, info, "flight-pane.png")

  await page.locator('[data-action="close-side-pane"]').click()
  await expect(page.locator('[data-slot="flight-recorder-scroll"]')).toHaveCount(0)
  expect(reads()).toBe(0)
})

for (const mode of ["dark", "light"] as const) {
  test(`runtime sampling is on demand and keeps the last snapshot and history filters (${mode})`, async ({ page }, info) => {
    const dark = mode === "dark"
    await page.setViewportSize(dark ? { width: 1536, height: 960 } : { width: 812, height: 850 })
    await page.emulateMedia({ colorScheme: mode, reducedMotion: "reduce" })
    await page.addInitScript((dark) => {
      localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: dark ? "en" : "zh" }))
      localStorage.setItem("redcode-theme-id", "yuqi")
      if (!dark) return
      const svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 500"><defs><linearGradient id="sky" x2="1" y2="1"><stop stop-color="#372347"/><stop offset="1" stop-color="#204765"/></linearGradient></defs><path fill="url(#sky)" d="M0 0h800v500H0z"/><circle cx="640" cy="390" r="160" fill="#955277" opacity=".6"/></svg>'
      localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
        homeBackground: "data:image/svg+xml," + encodeURIComponent(svg),
      }))
    }, dark)
    const { side, queries, reads, errors } = await openRecorder(page)
    if (dark) await expect(page.locator("main[data-wallpaper]")).toBeVisible()
    const week = side.getByTestId("flight-recorder-global-range-7d")
    await week.click()
    await expect(week).toHaveAttribute("aria-pressed", "true")
    await expect.poll(() => queries.filter((query) => query.includes("from=")).length).toBe(2)
    const historyQueries = [...queries]
    const runtime = side.locator('[data-action="flight-runtime"]')
    const history = side.locator('[data-action="flight-history"]')
    const refresh = side.locator('[data-action="flight-refresh"]')
    const server = side.getByTestId("flight-server")
    const rss = side.getByTestId("flight-rss")
    const noOverflow = async () => {
      for (const region of [side, side.locator('[data-slot="flight-recorder-scroll"]'), side.locator(".flight-runtime"), server]) {
        expect(await region.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      }
    }

    expect(reads()).toBe(0)
    await runtime.click()
    await expect(server).toBeVisible()
    await expect(rss).toContainText("253.0 MiB")
    await expect(side.getByTestId("flight-desktop")).toHaveCount(0)
    await expect(side.locator('[data-action="flight-electron"], [data-action="flight-tree"]')).toHaveCount(0)
    expect(reads()).toBe(1)
    await history.click()
    await expect(week).toBeVisible()
    await expect(week).toHaveAttribute("aria-pressed", "true")
    expect(queries).toEqual(historyQueries)
    await runtime.click()
    await expect(rss).toContainText("253.0 MiB")
    expect(reads()).toBe(1)

    await refresh.click()
    await expect(rss).toContainText("267.0 MiB")
    await expect(server).toContainText("+14.0 MiB")
    expect(reads()).toBe(2)
    await noOverflow()
    await captureVisual(page, info, `flight-runtime-${mode}.png`)

    await refresh.click()
    await expect(side.getByTestId("flight-server-error")).toContainText(
      dark ? "Refresh failed. Showing the last snapshot." : "刷新失败，保留上次采样。",
    )
    await expect(rss).toContainText("267.0 MiB")
    expect(reads()).toBe(3)
    await noOverflow()
    await history.click()
    await expect(week).toHaveAttribute("aria-pressed", "true")
    expect(queries).toEqual(historyQueries)
    expect(errors).toEqual([])
  })
}
