import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test("child transcript follows streaming at the tail and can return after reading history", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 760 })
  await page.addInitScript(() => {
    const originalFetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return originalFetch(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitChildEvent: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode("data: " + JSON.stringify(event) + "\n\n")),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })

  const parentID = fixture.sourceID
  const childID = "ses_scrolling_child"
  const child = { ...fixture.sessions[0]!, id: childID, parentID, title: "Long child transcript" }
  const parentMessage = "msg_child_task"
  const childRow = (index: number) => {
    const id = "msg_child_" + index.toString().padStart(3, "0")
    return {
      info: {
        id,
        sessionID: childID,
        role: "assistant",
        time: { created: index },
        tokens: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      },
      parts: [{ id: "prt_" + id, sessionID: childID, messageID: id, type: "text", text: "Child reply " + index }],
    }
  }
  const rows = Array.from({ length: 22 }, (_, i) => childRow(i + 10))
  const tail = rows.at(-1)!
  let latestReads = 0
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [...fixture.sessions, child],
    pageMessages: (id, limit, before) => {
      if (id !== childID) return pageMessages(id, limit, before)
      if (before) return { items: Array.from({ length: 8 }, (_, i) => childRow(i + 1)) }
      latestReads++
      return { items: rows, cursor: "child-older" }
    },
  })
  const api = (path: string) => (url: URL) => url.pathname === path
  await page.route(api(`/session/${parentID}/children`), (route) => route.fulfill({ json: [child] }))
  await page.route(api(`/session/${parentID}/message`), (route) =>
    route.fulfill({
      json: [
        {
          info: { ...tail.info, id: parentMessage, sessionID: parentID },
          parts: [
            {
              id: "prt_open_child",
              sessionID: parentID,
              messageID: parentMessage,
              type: "tool",
              tool: "task",
              callID: "call",
              state: {
                status: "running",
                title: child.title,
                input: {},
                metadata: { sessionId: childID },
                time: { start: 3 },
              },
            },
          ],
        },
      ],
    }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${parentID}`)
  await page.locator('[data-action="open-child-session"]').click()
  const pane = page.locator('[data-component="child-session"]')
  const viewport = pane.locator('[data-slot="log"]')
  const latest = pane.locator('[data-action="load-latest"]')
  const gap = () => viewport.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop)
  const scrollTop = () => viewport.evaluate((el) => el.scrollTop)
  const emitDelta = async (marker: string) => {
    await page.waitForFunction(() => Object.hasOwn(window, "emitChildEvent"))
    await page.evaluate(
      (event) => {
        ;(window as unknown as { emitChildEvent: (event: unknown) => void }).emitChildEvent(event)
      },
      {
        directory: fixture.directory,
        payload: {
          type: "message.part.delta",
          properties: {
            sessionID: childID,
            messageID: tail.info.id,
            partID: tail.parts[0]!.id,
            field: "text",
            delta: "\n\n" + Array.from({ length: 12 }, (_, i) => marker + " " + (i + 1)).join("\n\n"),
          },
        },
      },
    )
  }

  await expect(viewport.getByText("Child reply 31", { exact: true })).toBeInViewport()
  await expect.poll(gap).toBeLessThan(2)
  expect(await scrollTop()).toBeGreaterThan(0)
  await expect(latest).toBeHidden()
  await emitDelta("First stream")
  await expect(viewport.getByText("First stream 12", { exact: true })).toBeInViewport()
  await expect.poll(gap).toBeLessThan(2)

  await viewport.hover()
  await page.mouse.wheel(0, -240)
  await expect(latest).toBeInViewport()
  await expect.poll(gap).toBeGreaterThan(150)
  const readingTop = await scrollTop()
  await emitDelta("While reading")
  await expect(viewport.getByText("While reading 12", { exact: true })).toHaveCount(1)
  await expect.poll(scrollTop).toBe(readingTop)

  const readsBeforeJump = latestReads
  await latest.click()
  await expect(viewport.getByText("While reading 12", { exact: true })).toBeInViewport()
  await expect(latest).toBeHidden()
  expect(latestReads).toBe(readsBeforeJump)

  await viewport.press("Home")
  await pane.locator('[data-action="load-older"]').click()
  await expect(viewport.getByText("Child reply 1", { exact: true })).toHaveCount(1)
  await expect(latest).toBeInViewport()
  await latest.click()
  await expect.poll(gap).toBeLessThan(2)
  await emitDelta("Following again")
  await expect(viewport.getByText("Following again 12", { exact: true })).toBeInViewport()
  await expect.poll(gap).toBeLessThan(2)
  await expect(latest).toBeHidden()
})
