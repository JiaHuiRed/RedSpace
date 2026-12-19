import { expect, test } from "@playwright/test"
import { fixture } from "./session-timeline.fixture"
import { json, mockRedCodeServer } from "../utils/mock-server"

test("user guidance preserves drafts, retries the same request, and never restarts an ended task", async ({ page }) => {
  const failures: string[] = []
  const prompts: string[] = []
  page.on("pageerror", (error) => failures.push(error.message))
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname
    if (request.method() === "POST" && /\/(prompt_async|message)$/.test(path)) prompts.push(path)
  })

  const parent = fixture.sessions[0]!
  const children = ["ses_guidance_a", "ses_guidance_b"].map((id, index) => ({
    ...parent,
    id,
    parentID: parent.id,
    title: `Guidance child ${index + 1}`,
  }))
  const tasks = children.map((child, index) => {
    const messageID = `msg_task_${index}`
    return {
      info: { ...fixture.messages[parent.id]![1]!.info, id: messageID, time: { created: 1700000001000 + index } },
      parts: [
        {
          id: `prt_${child.id}`,
          messageID,
          sessionID: parent.id,
          type: "tool",
          tool: "task",
          callID: `call_${index}`,
          state: {
            status: "running",
            title: child.title,
            input: {},
            metadata: { sessionId: child.id },
            time: { start: 1 },
          },
        },
      ],
    }
  })
  const guidance = "只核查 KH 的同步入口，先别看归档"
  const requests: { sessionID: string; requestID: string; message: string }[] = []
  let delivered = false
  let ended = false
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [parent, ...children],
    pageMessages: (sessionID) => {
      if (sessionID === parent.id) return { items: [fixture.messages[parent.id]![0], ...tasks] }
      // V2 derives the receipt from the child transcript, including on remount.
      const items = requests.slice(1).flatMap((request, index) => {
        if (request.sessionID !== sessionID) return []
        const id = `msg_guidance_${index + 2}`
        const delivery = index === 0 && delivered ? "delivered" : "queued"
        return [
          {
            info: {
              ...fixture.messages[parent.id]![0]!.info,
              id,
              sessionID,
              delivery,
              time: { created: 1700000002000 + index },
            },
            parts: [{ id: `prt_${id}`, type: "text", messageID: id, sessionID, text: request.message }],
          },
        ]
      })
      return { items }
    },
  })
  await page.route(
    (url) => url.pathname === `/session/${parent.id}/children`,
    (route) => json(route, children),
  )
  await page.route(
    (url) => url.pathname === "/background",
    (route) =>
      json(
        route,
        children.map(({ id, title }) => ({
          id,
          title,
          type: "task",
          status: ended && id === children[0]!.id ? "completed" : "running",
          sessionID: id,
          parentSessionID: parent.id,
          startedAt: 1700000000000,
        })),
      ),
  )
  await page.route(/\/background\/tasks\/[^/]+\/steer(?:\?|$)/, (route) => {
    if (route.request().method() === "OPTIONS") return route.fallback()
    const sessionID = new URL(route.request().url()).pathname.split("/")[3]!
    requests.push({ sessionID, ...route.request().postDataJSON() })
    if (requests.length === 1) return json(route, { message: "temporary guidance failure" }, 500)
    return json(route, { messageID: `msg_guidance_${requests.length}`, state: "queued" })
  })

  await page.goto(`/v2.html#code/${fixture.project.id}/${parent.id}`)
  const side = page.locator(".gui-v2-side")
  const composer = side.locator(".child-session-compose")
  const input = composer.locator("textarea")
  const send = composer.locator('[data-action="send-child-guidance"]')
  const receipt = composer.locator(".child-session-receipt")
  const open = async (child: (typeof children)[number]) => {
    if (await input.isVisible()) await side.locator('[data-action="close-side-pane"]').click()
    await page.locator(`main [data-part-id="prt_${child.id}"] [data-action="open-child-session"]`).click()
    await expect(input).toBeVisible()
  }
  await open(children[0]!)
  await input.fill(guidance)
  await send.click()
  await expect(composer.getByRole("alert")).toHaveAttribute("data-state", "warning")
  await expect(input).toHaveValue(guidance)
  await send.click()
  await expect(input).toHaveValue("")
  await expect(receipt).toHaveAttribute("data-state", "queued")
  expect(requests).toHaveLength(2)
  expect(requests[0]).toMatchObject({ sessionID: children[0]!.id, requestID: expect.any(String), message: guidance })
  expect(requests[1]).toEqual(requests[0])
  delivered = true
  await open(children[0]!)
  await expect(receipt).toHaveAttribute("data-state", "delivered")
  await expect(receipt).toContainText(/Delivered|已送达/)

  await input.fill(guidance)
  await send.click()
  await expect(receipt).toHaveAttribute("data-state", "queued")
  expect(requests).toHaveLength(3)
  expect(requests[2]!.requestID).not.toBe(requests[1]!.requestID)
  expect(requests[2]).toMatchObject({ sessionID: children[0]!.id, message: guidance })
  ended = true
  await expect(side.locator(".child-session-status")).toHaveAttribute("data-state", "ended", { timeout: 10_000 })
  await expect(receipt).toContainText(/Not delivered|未送达/)
  await composer.locator('[data-action="restore-guidance"]').click()
  await expect(input).toHaveValue(guidance)
  await expect(send).toBeDisabled()

  await open(children[1]!)
  await expect(input).toHaveValue("")
  await input.fill("B 的未发送草稿")
  await open(children[0]!)
  await expect(input).toHaveValue(guidance)
  await expect(send).toBeDisabled()
  await open(children[1]!)
  await expect(input).toHaveValue("B 的未发送草稿")
  expect(requests).toHaveLength(3)
  expect(prompts).toEqual([])
  expect(failures).toEqual([])
})
