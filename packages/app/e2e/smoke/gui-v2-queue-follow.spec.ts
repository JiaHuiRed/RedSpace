import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

for (const method of ["mouse", "keyboard"] as const)
  test("sending a follow-up keeps the streaming tail unless the reader scrolls (" + method + ")", async ({ page }) => {
    const width = 1440
    const height = 780
    await page.setViewportSize({ width, height })
    await page.addInitScript(() => {
      const fetchOriginal = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const u = new URL(input instanceof Request ? input.url : input, location.href)
        if (u.pathname !== "/global/event") return fetchOriginal(input, init)
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(c) {
                Object.assign(window, {
                  emitReaderEvent: (event: unknown) =>
                    c.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n")),
                })
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          ),
        )
      }
    })
    const sessionID = fixture.sourceID
    const history = fixture.messages[sessionID]!.slice(-24)
    const active = history.at(-1)!
    const time = (active.info.time as { created: number }).created
    const textPart = {
      id: "prt_follow_active",
      type: "text",
      sessionID,
      messageID: active.info.id,
      text: "Current reply before test.",
    }
    const rows = [
      ...history.slice(0, -1),
      { ...active, info: { ...active.info, time: { created: time }, finish: undefined }, parts: [textPart] },
    ]
    await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
    const api = (p: string) => (u: URL) => u.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && u.pathname === p
    await page.route(api("/session/status"), (r) => r.fulfill({ json: { [sessionID]: { type: "busy" } } }))
    const event = (type: string, properties: unknown) => ({
      directory: fixture.directory,
      payload: { type, properties },
    })
    const emit = (events: unknown[]) =>
      page.evaluate((xs) => {
        for (const e of xs) (window as unknown as { emitReaderEvent: (e: unknown) => void }).emitReaderEvent(e)
      }, events)
    let posted = ""
    const delta = (text: string) =>
      event("message.part.delta", {
        sessionID,
        messageID: active.info.id,
        partID: textPart.id,
        field: "text",
        delta: text,
      })
    const emitSteer = async (body: { messageID: string; parts: { id: string; type: string; text: string }[] }) => {
      const usr = {
        id: body.messageID,
        sessionID,
        role: "user",
        agent: "build",
        model: { providerID: "redcode", modelID: "claude-opus-4-6" },
        time: { created: Date.now() },
        delivery: "pending_steer",
      }
      const part = { ...body.parts[0], sessionID, messageID: usr.id }
      await emit([
        event("message.updated", { info: usr }),
        event("message.part.updated", { part }),
        delta("\n\n" + "Still writing beside the followup. \n\n".repeat(12)),
      ])
    }
    await page.route(api("/session/" + sessionID + "/prompt_async"), async (r) => {
      const payload = r.request().postDataJSON()
      posted = payload.delivery
      await r.fulfill({ status: 204 })
      await emitSteer(payload)
    })
    await page.goto("/v2.html#code/" + fixture.project.id + "/" + sessionID)
    await page.waitForFunction(() => Object.hasOwn(window, "emitReaderEvent"))
    const viewport = page.locator('[data-slot="viewport"]')
    const draft = page.locator('textarea[data-slot="draft"]')
    const latest = page.locator('[data-slot="latest"]')
    const gap = () => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    await expect(page.locator('[data-slot="row"][data-row-id="' + active.info.id + '"]')).toBeVisible()
    const banner = page.locator('[data-slot="session-error"]')
    await emit([event("session.error", { sessionID, error: { name: "MessageAbortedError", data: { message: "Aborted" } } })])
    await expect(banner).toHaveText("Aborted")
    await emit([event("session.status", { sessionID, status: { type: "busy" } })])
    await expect(banner).toHaveCount(0)
    await expect.poll(gap).toBeLessThan(2)
    await emit([delta("\n\n" + "Baseline stream is following. \n\n".repeat(8))])
    await expect.poll(gap).toBeLessThan(2)
    await expect(latest).toBeHidden()
    await draft.fill("补充一句，请继续当前任务。")
    if (method === "mouse") {
      const box = (await page.locator('[data-action="send-message"]').boundingBox())!
      await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2)
    } else {
      await draft.press("Enter")
    }
    await expect.poll(() => posted).toBe("steer")
    await expect(page.locator('[data-slot="queue-item"]')).toHaveCount(1)
    await emit([delta("\n\n" + "More text after the follow-up.\n\n".repeat(12) + "Latest output after the follow-up.")])
    await expect(viewport.getByText("Latest output after the follow-up.", { exact: true })).toBeInViewport()
    await expect.poll(gap).toBeLessThan(2)
    await expect(latest).toBeHidden()

    await viewport.hover()
    await page.mouse.wheel(0, -280)
    await expect(latest).toBeVisible()
    const scrolledTop = await viewport.evaluate((el) => el.scrollTop)
    await emit([delta("\n\n" + "Text still streams while reading history.\n\n".repeat(12))])
    await expect(viewport.getByText("Text still streams while reading history.", { exact: true })).toHaveCount(12)
    await expect(latest).toBeVisible()
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(scrolledTop)
    await latest.click()
    await expect.poll(gap).toBeLessThan(2)
    await expect(latest).toBeHidden()
    await emit([event("session.error", { sessionID, error: { name: "ProviderAuthError", data: { message: "New error" } } })])
    await expect(banner).toContainText(/authentication failed.*Sign in|鉴权失败.*登录/)
    await expect(banner).not.toContainText("New error")
  })

for (const withDeliverable of [false, true]) {
  test(`sending after a finished reply returns to the new message (${withDeliverable ? "deliverable" : "text"})`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 780 })
    await page.addInitScript(() => {
      const originalFetch = window.fetch.bind(window)
      window.fetch = (input, init) => {
        const url = new URL(input instanceof Request ? input.url : input, location.href)
        if (url.pathname !== "/global/event") return originalFetch(input, init)
        return Promise.resolve(new Response(new ReadableStream<Uint8Array>({
          start(controller) {
            Object.assign(window, {
              emitReaderEvent: (event: unknown) =>
                controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n")),
            })
          },
        }), { headers: { "content-type": "text/event-stream" } }))
      }
    })
    const sessionID = fixture.sourceID
    const history = fixture.messages[sessionID]!
    const answer = history.at(-1)!
    const answerText = answer.parts[0]!
    const path = "docs/delivery.md"
    const delivery = {
      type: "tool", id: "prt_completed_delivery", sessionID, messageID: answer.info.id,
      tool: "write", callID: "call_completed_delivery",
      state: {
        status: "completed", input: { filePath: path }, output: "done", title: path,
        metadata: { filepath: path }, time: { start: 1, end: 2 },
      },
    }
    const rows = [...history.slice(0, -1), {
      ...answer,
      parts: [...(withDeliverable ? [delivery] : []), answerText],
    }]
    await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: rows }) })
    const emit = (events: Array<[string, unknown]>) => page.evaluate(({ events, directory }) => {
      const send = (window as Window & { emitReaderEvent?: (event: unknown) => void }).emitReaderEvent
      for (const [type, properties] of events) send?.({ directory, payload: { type, properties } })
    }, { events, directory: fixture.directory })
    await page.route(`**/session/${sessionID}/prompt_async?**`, async (route) => {
      const payload = route.request().postDataJSON()
      expect(payload.delivery).toBeUndefined()
      const info = {
        id: payload.messageID, sessionID, role: "user" as const, time: { created: Date.now() },
        agent: "build", model: { providerID: "redcode", modelID: "claude-opus-4-6" },
      }
      const part = { ...payload.parts[0], sessionID, messageID: info.id }
      rows.push({ info, parts: [part] })
      await route.fulfill({ status: 204 })
      await emit([["message.updated", { info }], ["message.part.updated", { part }]])
    })
    await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
    await page.waitForFunction(() => Object.hasOwn(window, "emitReaderEvent"))
    const viewport = page.locator('[data-slot="viewport"]')
    const latest = page.locator('[data-slot="latest"]')
    const composer = page.locator('textarea[data-slot="draft"]')
    const gap = () => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    const deliverable = page.locator('[data-action="open-deliverable"]')
    await expect(deliverable).toHaveCount(withDeliverable ? 1 : 0)
    await expect(viewport.locator(`[data-row-id="${answer.info.id}"]`)).toBeVisible()
    await expect.poll(gap).toBeLessThan(2)
    await expect(latest).toBeHidden()
    await composer.fill("Send from the bottom after a completed reply.")
    await composer.press("Enter")
    await expect(viewport.getByText("Send from the bottom after a completed reply.")).toBeInViewport()
    await expect.poll(gap).toBeLessThan(2)

    await viewport.hover()
    await page.mouse.wheel(0, -385)
    await expect(latest).toBeVisible()
    const readingTop = await viewport.evaluate((el) => el.scrollTop)
    const backgroundText = "Extra text loaded for the completed reply."
    await emit([["message.part.updated", {
      part: { ...answerText, text: answerText.text + "\n\n" + backgroundText },
    }]])
    await expect(viewport.getByText(backgroundText, { exact: true })).toHaveCount(1)
    await expect.poll(() => viewport.evaluate((el) => el.scrollTop)).toBe(readingTop)
    await expect(latest).toBeVisible()

    await composer.fill("Send from history after a completed reply.")
    await page.locator('[data-action="send-message"]').click()
    await expect(viewport.getByText("Send from history after a completed reply.")).toBeInViewport()
    await expect.poll(gap).toBeLessThan(2)
    await expect(latest).toBeHidden()
  })
}
