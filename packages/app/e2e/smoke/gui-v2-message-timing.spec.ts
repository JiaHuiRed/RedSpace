import { expect, test } from "@playwright/test"
import type { AssistantMessage, Part, ReasoningPart, UserMessage } from "@redcode-ai/sdk/v2/client"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

test("message and thinking clocks tick independently and retain recorded durations", async ({ page }, info) => {
  await page.setViewportSize({ width: 1366, height: 768 })
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  const now = Date.UTC(2026, 11, 9, 3)
  await page.clock.install({ time: now })
  await page.addInitScript(() => {
    localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" }))
    const fetchOriginal = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetchOriginal(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitTimingEvent: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })

  const sessionID = fixture.sourceID
  const user: UserMessage = {
    id: "msg_001", sessionID, role: "user", time: { created: now - 17_000 }, agent: "build",
    model: { providerID: "redcode", modelID: "claude-opus-4-6" },
  }
  const assistant: AssistantMessage = {
    id: "msg_002", sessionID, role: "assistant", parentID: user.id, time: { created: now - 15_000 },
    providerID: "redcode", modelID: "claude-opus-4-6", mode: "build", agent: "build",
    path: { cwd: fixture.directory, root: fixture.directory }, cost: 0,
    tokens: { input: 100, output: 10, reasoning: 5, cache: { read: 0, write: 0 } },
  }
  const thinking: ReasoningPart = {
    id: "prt_003", sessionID, messageID: assistant.id, type: "reasoning",
    text: "**核对会话计时**\n对照单条消息和思考的起止时间。", time: { start: now - 5_000 },
  }
  const olderThinking: ReasoningPart = {
    ...thinking, id: "prt_002", text: "**检查已有记录**\n读取保存的时间戳。",
    time: { start: now - 12_000, end: now - 9_400 },
  }
  const parts: Part[] = [olderThinking, thinking, {
    id: "prt_004", sessionID, messageID: assistant.id, type: "text",
    text: "已核对时间来源：消息和每段思考分别计时。",
  }]
  let current = assistant
  let busy = true
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: () => ({
      items: [
        { info: user, parts: [{ id: "prt_001", sessionID, messageID: user.id, type: "text", text: "看看会话里的计时。" }] },
        { info: current, parts },
      ],
    }),
  })
  await page.route((url) => url.port === "4096" && url.pathname === "/session/status", (route) =>
    route.fulfill({ json: busy ? { [sessionID]: { type: "busy" } } : {} }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  const emit = (type: string, properties: unknown) =>
    page.evaluate(({ directory, type, properties }) => {
      const target = window as unknown as { emitTimingEvent: (event: unknown) => void }
      target.emitTimingEvent({ directory, payload: { type, properties } })
    }, { directory: fixture.directory, type, properties })
  const row = page.locator('[data-row-id="msg_002"]')
  const message = row.locator('[data-slot="message-elapsed"]')
  const finished = row.getByRole("button", { name: /检查已有记录/ }).locator('[data-slot="reasoning-elapsed"]')
  const active = row.locator('[data-slot="reasoning"]').nth(1).locator('[data-slot="reasoning-elapsed"]')

  await expect(message).toBeVisible()
  await expect(active).toBeVisible()
  await expect(finished).toHaveText("2.6s")
  await expect(page.locator('[data-role="user"] [data-slot="message-elapsed"]')).toHaveCount(0)
  const before = await Promise.all([message.textContent(), active.textContent()])
  await page.clock.runFor(1_500)
  await expect(message).not.toHaveText(before[0]!)
  await expect(active).not.toHaveText(before[1]!)
  await expect(finished).toHaveText("2.6s")

  parts[1] = { ...thinking, time: { ...thinking.time, end: now + 3_500 } }
  await emit("message.part.updated", { part: parts[1] })
  await expect(active).toHaveText("8.5s")
  await row.locator('[data-slot="reasoning"]').nth(1).getByRole("button").click()
  await expect(active).toHaveText("8.5s")
  await expect(row).toContainText("对照单条消息和思考的起止时间。")
  await row.locator('[data-slot="reasoning"]').nth(1).getByRole("button").click()

  current = { ...assistant, finish: "stop", time: { ...assistant.time, completed: now + 6_200 } }
  await emit("message.updated", { info: current })
  await expect(message).toHaveText("耗时 21.2s")
  await expect(page.locator('[data-slot="turn-duration"]')).toHaveText("23s")
  busy = false
  await emit("session.status", { sessionID, status: { type: "idle" } })
  await expect(page.getByText("正在运行", { exact: true })).toHaveCount(0)
  await page.clock.runFor(2_000)
  await expect(message).toHaveText("耗时 21.2s")
  await expect(active).toHaveText("8.5s")
  if (process.env.REDCODE_E2E_CAPTURE_TIMING === "1") {
    await page.screenshot({ path: info.outputPath("RedSpace-消息与思考计时.png"), animations: "disabled" })
  }
})
