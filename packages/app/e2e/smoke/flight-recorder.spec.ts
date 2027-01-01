import { expect, test, type Page } from "@playwright/test"
import type { FlightRecorderRow } from "@redcode-ai/sdk/v2/client"
import { trackPageErrors } from "../utils/errors"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { summary } from "./flight-recorder.fixture"
import { fixture, pageMessages } from "./session-timeline.fixture"

// V2 把会话记录仪并入项目侧栏。按会话筛选后切换来源、定位低点、翻页，
// 每次都核对实际请求的会话 ID，防止旧步骤或其他会话被混入。

const stepPage1: FlightRecorderRow[] = [
  {
    id: "step-1",
    messageID: "msg_step_1",
    time: 1700000100000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "booked",
    summary: true,
    input: 1000,
    output: 240,
    cacheRead: 640,
    cacheWrite: 0,
    cacheMiss: 360,
    cost: 0.12,
    currency: "CNY",
  },
  {
    id: "step-2",
    messageID: "msg_step_2",
    time: 1700000090000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "booked",
    input: 1000,
    output: 180,
    cacheRead: 320,
    cacheWrite: 0,
    cacheMiss: 680,
    cost: 0.1,
    currency: "CNY",
  },
]

const stepPage2: FlightRecorderRow[] = [
  {
    id: "step-3",
    messageID: "msg_step_3",
    time: 1700000080000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "booked",
    input: 1000,
    output: 160,
    cacheRead: 300,
    cacheWrite: 0,
    cacheMiss: 700,
    cost: 0.09,
    currency: "CNY",
  },
  {
    id: "step-4",
    messageID: "msg_step_4",
    time: 1700000070000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "booked",
    input: 1000,
    output: 140,
    cacheRead: 200,
    cacheWrite: 0,
    cacheMiss: 800,
    cost: 0.08,
    currency: "CNY",
  },
]

const requestRows: FlightRecorderRow[] = [
  {
    id: "req-low",
    messageID: "msg_req_low",
    time: 1700000200000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "completed",
    input: 1000,
    output: 42,
    cacheRead: 321,
    cacheWrite: 100,
    cacheMiss: 679,
    durationMs: 2_500,
    firstEventMs: 450,
    prefix: { system: "baseline", tools: "append", history: "rewind", compressed: true },
  },
  {
    id: "req-high",
    messageID: "msg_req_high",
    time: 1700000190000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "completed",
    input: 1000,
    output: 56,
    cacheRead: 900,
    cacheWrite: 50,
    cacheMiss: 100,
    durationMs: 1_800,
    firstEventMs: 320,
    prefix: { system: "unchanged", tools: "unchanged", history: "unchanged", compressed: false },
  },
  {
    id: "req-mid",
    messageID: "msg_req_mid",
    time: 1700000180000,
    providerID: "redcode",
    modelID: "claude-opus-4-6",
    outcome: "completed",
    input: 1000,
    output: 30,
    cacheRead: 500,
    cacheWrite: 0,
    cacheMiss: 500,
    durationMs: 2_100,
    firstEventMs: 400,
  },
]

type RecorderCall = { sessionID: string | null; source: string | null; before: string | null }

async function openSession(page: Page) {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator('main [data-slot="context-panel"]')).toBeVisible()
}

async function filterSession(page: Page) {
  const filters = page.locator(".recorder-filters > summary")
  await filters.click()
  await page.getByTestId("flight-recorder-global-session-input").fill(fixture.sourceID)
  await page.getByTestId("flight-recorder-global-session-apply").click()
  await filters.click()
}

test.describe("smoke: flight recorder", () => {
  test.setTimeout(120_000)

  test("session-filtered ledgers load on demand, reveal the request prefix at the low point and page earlier steps", async ({
    page,
  }) => {
    const errors = trackPageErrors(page)
    const calls: RecorderCall[] = []
    const summaries: (string | null)[] = []
    const sessionID = fixture.sourceID
    await mockRedCodeServer(page, {
      ...fixture,
      pageMessages,
      flightRecorderSummary: (query) => {
        summaries.push(query.get("sessionID"))
        return { ...summary, retention: undefined }
      },
      flightRecorderRows: (query) => {
        const selected = query.get("sessionID")
        const source = query.get("source")
        const before = query.get("before")
        calls.push({ sessionID: selected, source, before })
        if (!selected) return { items: [], scanned: 0, truncated: false }
        const rows = source === "requests" ? requestRows : before ? stepPage2 : stepPage1
        return {
          items: rows.map((row) => ({ ...row, sessionID, sub: false })),
          scanned: rows.length,
          truncated: false,
          next: source === "steps" && !before ? "steps-cursor-2" : undefined,
        }
      },
    })
    await openSession(page)
    await page
      .locator('[data-slot="context-panel"] summary')
      .filter({ has: page.locator('[data-slot="cumulative-total"]') })
      .click()
    expect(summaries).toEqual([])
    expect(calls).toEqual([])

    await page.locator('[data-action="rail-flight"]').click()
    await expect(page.getByTestId("flight-recorder-global-rows-empty")).toBeVisible()
    expect(calls).toEqual([{ sessionID: null, source: "steps", before: null }])
    await filterSession(page)
    const row = page.getByTestId("flight-recorder-global-row")
    await expect(row).toHaveCount(stepPage1.length)
    expect(summaries).toEqual([null, sessionID])
    expect(calls.at(-1)).toEqual({ sessionID, source: "steps", before: null })

    await page.getByTestId("flight-recorder-global-source-requests").click()
    await expect(row).toHaveCount(requestRows.length)
    expect(calls.at(-1)).toEqual({ sessionID, source: "requests", before: null })
    await expect(page.getByTestId("flight-recorder-global-rows-scope")).toContainText("Loaded 3 rows")
    const notes = page.locator("details.recorder-notes > summary")
    await notes.click()
    await expect(page.getByTestId("flight-recorder-global-window")).toContainText("does not assume a fixed limit")
    await notes.click()
    await expect(page.getByTestId("flight-recorder-global-rows-end")).toContainText(
      "whether earlier records were evicted is unknown",
    )
    const low = page.getByTestId("flight-recorder-global-lowest")
    await expect(low).toContainText("32.1%")
    await low.click()
    const detail = page.locator('[data-testid="flight-recorder-global-detail"][data-detail-id="req-low"]')
    await expect(detail).toBeInViewport()
    await expect(detail).toContainText(sessionID)
    await expect(detail).toContainText("msg_req_low")
    const prefix = detail.getByTestId("flight-recorder-prefix")
    await expect(prefix).toBeVisible()
    for (const value of ["System: baseline", "Tools: append", "History: rewind"])
      await expect(prefix).toContainText(value)
    await expect(detail.getByText("new compaction observed", { exact: true })).toBeVisible()

    await page.getByTestId("flight-recorder-global-source-steps").click()
    await expect(row).toHaveCount(stepPage1.length)
    await expect(detail).toHaveCount(0)
    await page.getByTestId("flight-recorder-global-load-more").click()
    await expect(row).toHaveCount(stepPage1.length + stepPage2.length)
    expect(await row.evaluateAll((rows) => rows.map((row) => row.getAttribute("data-row-id")))).toEqual([
      "step-1",
      "step-2",
      "step-3",
      "step-4",
    ])
    expect(calls.slice(1)).toEqual([
      { sessionID, source: "steps", before: null },
      { sessionID, source: "requests", before: null },
      { sessionID, source: "steps", before: null },
      { sessionID, source: "steps", before: "steps-cursor-2" },
    ])
    await expect(page.getByTestId("flight-recorder-global-rows-end")).toBeVisible()
    expect(errors).toEqual([])
  })

  test("Chinese context shows session and child totals and the recorder distinguishes project and session scopes", async ({
    page,
  }) => {
    const parent = {
      ...fixture.sessions[0]!,
      tokens: { input: 400, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    const child = {
      ...parent,
      id: "ses_smoke_child",
      parentID: parent.id,
      tokens: { input: 80, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    }
    await mockRedCodeServer(page, {
      ...fixture,
      sessions: [parent, ...fixture.sessions.slice(1)],
      pageMessages,
      flightRecorderRows: (query) => {
        const items = [parent, child]
          .filter(({ id }) => !query.has("sessionID") || id === query.get("sessionID"))
          .map(({ id }, i) => ({ ...stepPage1[i], sessionID: id, sub: id === child.id }))
        return { items, scanned: items.length, truncated: false }
      },
    })
    await page.route(
      (url) => url.pathname === `/session/${parent.id}/children`,
      (route) => json(route, [child]),
    )
    await page.addInitScript(() => {
      localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    })
    await openSession(page)
    const totals = page
      .locator('[data-slot="context-panel"] details')
      .filter({ has: page.locator('[data-slot="cumulative-total"]') })
    await expect(totals.locator("summary")).toContainText("累计用量")
    await expect(totals.locator('[data-slot="cumulative-total"]')).toContainText("600")
    await totals.locator("summary").click()
    for (const [label, value] of [
      ["本会话", "500"],
      ["子代理", "100"],
    ] as const)
      await expect(totals.getByText(label, { exact: true }).locator("..")).toContainText(value)

    const entry = page.locator('[data-action="rail-flight"]')
    await expect(entry).toHaveAccessibleName("飞行记录仪")
    await entry.click()
    const scope = page.getByTestId("flight-recorder-global-scope")
    const rows = page.getByTestId("flight-recorder-global-row")
    await expect(scope).toContainText(fixture.directory)
    await expect(rows).toHaveCount(2)
    await filterSession(page)
    await expect(scope).toContainText(/会话 .*source/)
    await expect(rows).toHaveCount(1)
    await expect(rows).toHaveAttribute("data-row-id", "step-1")
    await page.locator('[data-action="close-side-pane"]').click()
    await expect(scope).toHaveCount(0)
    await expect(page.locator('[data-component="reader-capsules"]')).toHaveAttribute("data-open", "true")
    await expect(totals.locator('[data-slot="cumulative-total"]')).toContainText("600")
  })
})
