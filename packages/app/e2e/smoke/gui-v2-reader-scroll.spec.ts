import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("both reader gutters scroll the conversation with two tool details open", async ({ page }) => {
  await page.setViewportSize({ width: 1800, height: 900 })
  const [request, response] = fixture.messages[fixture.sourceID]!
  const meta = { sessionID: fixture.sourceID, messageID: response!.info.id }
  const parts = ["prt_a", "prt_b"].map((id) => ({
    ...meta,
    type: "tool",
    id,
    tool: "read",
    callID: id,
    state: {
      status: "completed",
      input: { filePath: id },
      title: id,
      metadata: {},
      time: { start: 1, end: 2 },
      output: "long tool output\n".repeat(100),
    },
  }))
  const tail = { ...meta, id: "prt_c", type: "text", text: "More conversation.\n\n".repeat(60) }
  const rows = [request!, { ...response!, parts: [...parts, tail] }]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  const main = page.locator("main[data-reader]")
  const viewport = main.locator(".session-reader-viewport")
  const top = () => viewport.evaluate((el) => el.scrollTop)
  await main.locator('[data-action="toggle-tool-group"]').click()
  for (const part of parts) await main.locator(`[data-part-id="${part.id}"] .session-reader-toggle`).click()
  const details = main.locator('[data-slot="tool"] .session-reader-fold-body')
  await expect(details).toHaveCount(2)
  await details.first().evaluate((el) => el.scrollIntoView({ block: "center" }))
  const box = (await main.boundingBox())!
  const row = (await viewport.boundingBox())!
  const y = row.y + row.height / 2
  const start = await top()
  await main.evaluate((el, clientY) => {
    el.dispatchEvent(new WheelEvent("wheel", { clientY, deltaY: 100, ctrlKey: true }))
    el.dispatchEvent(new WheelEvent("wheel", { clientY, deltaY: 20, deltaX: 100 }))
  }, y)
  expect(await top()).toBe(start)
  await page.mouse.move(box.x + box.width - 8, y)
  await page.mouse.wheel(0, 240)
  await expect.poll(top).toBeGreaterThan(start)
  const down = await top()
  await page.mouse.move(box.x + 8, y)
  await page.mouse.wheel(0, -200)
  await expect.poll(top).toBeLessThan(down)
  const detail = details.first()
  await detail.hover()
  const before = await top()
  await page.mouse.wheel(0, 100)
  await expect.poll(() => detail.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  expect(await top()).toBe(before)
  await detail.evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await page.mouse.wheel(0, 160)
  await expect.poll(top).toBeGreaterThan(before)
  await detail.hover()
  await detail.evaluate((el) => {
    el.scrollTop = 0
  })
  const atStart = await top()
  await page.mouse.wheel(0, -120)
  await expect.poll(top).toBeLessThan(atStart)
  await expect(details).toHaveCount(2)
})
