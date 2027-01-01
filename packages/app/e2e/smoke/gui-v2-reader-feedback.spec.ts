import { expect, test } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { trackPageErrors } from "../utils/errors"
import { mockRedCodeServer } from "../utils/mock-server"
import { sessionEvents } from "../utils/session-events"
import { fixture } from "./session-timeline.fixture"

const sessionID = fixture.sourceID
const url = `/v2.html#code/${fixture.project.id}/${sessionID}`
const [request, response] = fixture.messages[sessionID]!

function program(id: string, title: string, last: "read" | "grep" | "failed") {
  const children = Array.from({ length: 6 }, (_, i) => ({
    callID: `${id}:rc${i + 1}`, tool: i === 5 && last === "grep" ? "grep" : "read",
    started: true, state: i === 5 && last === "failed" ? "failed" : "completed", effect: "read",
  }))
  return {
    sessionID, messageID: response!.info.id, id, callID: id, type: "tool", tool: "run_code",
    state: {
      status: "completed", title, time: { start: 1, end: 2 }, input: { description: title }, output: "5 files checked",
      metadata: { calls: children.length, truncated: false, nestedCalls: { parent: id, children } },
    },
  }
}

test("child receipts stay discoverable in a collapsed program group; the current provider error is shown once", async ({ page }, info) => {
  const errors = trackPageErrors(page)
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  const emit = await sessionEvents(page, fixture.directory)
  const error = { name: "APIError", data: {
    statusCode: 402, message: "Insufficient Balance", isRetryable: false,
    responseBody: '{"error":{"code":"insufficient_balance","message":"private"}}',
  } }
  const items = [request!, { info: { ...response!.info, error }, parts: [
    program("prt_1", "读取项目配置", "read"),
    program("prt_2", "查找入口并对照实现", "grep"),
    program("prt_3", "核对各个工作区的测试结果", "failed"),
  ] }]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  await page.goto(url)
  const group = page.locator('main [data-slot="tool-group"][data-grouped]')
  const toggle = group.locator('[data-action="toggle-tool-group"]')
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(toggle.locator('[data-slot="tool-group-nested-issue"]')).toHaveText("子调用异常")
  await expect(toggle.locator('[data-slot="tool-group-failures"]')).toHaveCount(0)
  const stored = page.locator('[data-slot="message-error"]')
  await expect(stored).toContainText(/余额不足.*充值/)
  const live = page.locator('[data-slot="session-error"]')
  await emit({ id: "evt_auth", type: "session.error", properties: {
    sessionID, error: { name: "ProviderAuthError", data: { providerID: "test", message: "private" } },
  } })
  await expect(live).toContainText(/鉴权失败.*登录/)
  await emit({ id: "evt_balance", type: "session.error", properties: { sessionID, error } })
  await expect(live).toHaveCount(0)
  await expect(stored).toBeInViewport()
  await toggle.click()
  await expect(group.locator('[data-slot="nested-count"]')).toHaveText(["读取 × 6", "6/6", "5/6"])
  await expect(group.locator('[data-slot="nested-issue"]')).toHaveCount(1)
  await captureVisual(page, info, "program-receipts.png")
  const failed = group.locator('[data-part-id="prt_3"]')
  await failed.locator(".session-reader-toggle").click()
  await expect(failed.locator('[data-slot="nested-call"][data-state="failed"]')).toContainText(/read.*失败/)
  await captureVisual(failed, info, "child-failure.png")
  await failed.locator(".session-reader-toggle").click()
  await toggle.click()
  await expect(toggle).toHaveAttribute("aria-expanded", "false")
  await expect(page.locator("main")).not.toContainText("private")
  expect(errors).toEqual([])
})

test("a narrow reader preserves reset guidance and replaces live failures without echoing the provider body", async ({ page }, info) => {
  const errors = trackPageErrors(page)
  await page.setViewportSize({ width: 440, height: 820 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "en" }))
    const wallpaper = "data:image/svg+xml," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="480" height="840"><rect width="100%" height="100%" fill="#483465"/></svg>')
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({ chatBackground: wallpaper, wallpaperDim: 16 }))
  })
  const emit = await sessionEvents(page, fixture.directory)
  const error = { name: "APIError", data: {
    statusCode: 429, isRetryable: false, message: "ChatGPT 订阅5 小时窗口额度已用完（private 套餐），将于 18:25 重置。已停止自动重试。",
  } }
  const failed = program("prt_4", "Verify the results for each workspace and summarize any missing tests", "failed")
  const state = { ...failed.state, metadata: { ...failed.state.metadata, isError: true } }
  const items = [request!, { info: { ...response!.info, error }, parts: [{ ...failed, state }] }]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  await page.goto(url)
  const stored = page.locator('[data-slot="message-error"]')
  await expect(stored).toContainText(/Usage limit.*18:25/)
  const live = page.locator('[data-slot="session-error"]')
  const draft = page.locator('main textarea[data-slot="draft"]')
  await draft.fill("Keep this draft")
  await emit({ id: "evt_context", type: "session.error", properties: {
    sessionID, error: { name: "ContextOverflowError", data: { message: "private" } },
  } })
  await expect(live).toContainText(/context window.*new session/)
  await emit({ id: "evt_rate", type: "session.error", properties: {
    sessionID, error: { name: "APIError", data: { statusCode: 429, isRetryable: false, message: "private" } },
  } })
  await expect(live).toContainText(/Too many requests.*later/)
  await expect(live).not.toContainText("new session")
  await expect(page.locator("main")).not.toContainText("private")
  await expect(draft).toHaveValue("Keep this draft")
  await captureVisual(page, info, "narrow-feedback.png")
  for (const el of [live, stored, page.locator('main [data-part-id="prt_4"] .session-reader-toggle')]) {
    await expect(el).toBeInViewport()
    expect(await el.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  }
  await emit({ id: "evt_busy", type: "session.status", properties: { sessionID, status: { type: "busy" } } })
  await expect(live).toHaveCount(0)
  await expect(stored).toContainText("18:25")
  await page.setViewportSize({ width: 360, height: 740 })
  const toggle = page.locator('main [data-part-id="prt_4"] .session-reader-toggle')
  await expect(toggle.locator('[data-slot="nested-issue"]')).toBeInViewport()
  await expect(toggle.locator('.session-reader-status[data-status="error"]')).toHaveCount(2)
  expect(await toggle.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await captureVisual(toggle, info, "narrow-status.png")
  expect(errors).toEqual([])
})
