import { expect, test, type Page, type Route } from "@playwright/test"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { fixture } from "./session-timeline.fixture"

const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
const api = (path: string) => (url: URL) => url.port === port && url.pathname === path
const sessionID = fixture.sourceID
const endpoint = `/session/${sessionID}/side-chat`
const main = { id: "maple", name: "Maple", soulID: "maple", directory: fixture.directory }
const guest = { id: "birch", name: "Birch", soulID: "birch", directory: "C:/RedCode/companions/birch" }
const model = { providerID: "redcode", modelID: "swift" }
const question = "How do we avoid duplicates?"
const answer = "Keep one key.\nReuse it on retries."

async function open(page: Page, mode: "code" | "chat") {
  // Keep the existing main stream open independently of the SDK's side-chat POST.
  await page.addInitScript(() => {
    const original = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return original(input, init)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitMain: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(body, { headers: { "content-type": "text/event-stream" } }))
    }
  })

  const [user, active, queued] = structuredClone(fixture.messages[sessionID]!.slice(0, 3))
  user!.parts[0]!.text = "Review the document migration."
  const now = Date.now()
  user!.info.time = { created: now - 18_000 }
  active!.info.time = { created: now - 15_000 }
  queued!.info.time = { created: now - 4_000 }
  active!.info.finish = undefined
  const part = active!.parts[0]!
  part.text = "Each document needs a **stable identifier**."
  active!.parts.unshift({ ...part, id: "prt_private", type: "reasoning", text: "private reasoning" })
  queued!.info.delivery = "queued"
  queued!.parts[0]!.text = "Follow up with a diagram."
  const session = {
    ...fixture.sessions[0]!,
    mode,
    model: { providerID: "redcode", id: "claude-opus-4-6" },
    ...(mode === "chat" ? { companionID: main.id, soul: main.soulID } : { soul: "cedar" }),
  }
  const provider = fixture.provider.all[0]!
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [session],
    provider: {
      ...fixture.provider,
      all: [{ ...provider, models: { ...provider.models, swift: { id: "swift", name: "Swift" } } }],
    },
    pageMessages: () => ({ items: [user, active, queued] }),
  })
  await page.route(api("/session/status"), (route) => json(route, { [sessionID]: { type: "busy" } }))
  await page.route(api("/companion"), (route) => json(route, [main, guest]))
  await page.route(api("/soul"), (route) =>
    json(route, [
      { id: "cedar", name: "Cedar", displayName: "Cedar" },
      { id: "ash", name: "Ash", displayName: "Ash" },
    ]),
  )

  const requests: Route[] = []
  const mutations: string[] = []
  await page.route(api(endpoint), (route) => {
    requests.push(route)
  })
  page.on("request", (request) => {
    const url = new URL(request.url())
    if (url.port !== port || ["GET", "OPTIONS"].includes(request.method()) || url.pathname === endpoint) return
    if (/^\/(session|companion|soul)\b/.test(url.pathname)) mutations.push(`${request.method()} ${url.pathname}`)
  })

  await page.setViewportSize({ width: 1640, height: 980 })
  const owner = mode === "code" ? fixture.project.id : main.id
  await page.goto(`/v2.html#${mode}/${owner}/${sessionID}`)
  const draft = page.locator('[data-slot="draft"]')
  await expect(page.locator('[data-slot="queue-item"]')).toContainText("Follow up with a diagram.")
  await draft.fill("Existing draft")
  await expect(page.locator('[data-action="interrupt-and-send"]')).toBeEnabled()
  const advance = () =>
    page.evaluate(
      ({ directory, events }) => {
        const { emitMain } = window as unknown as { emitMain: (event: unknown) => void }
        for (const payload of events) emitMain({ directory, payload })
      },
      {
        directory: fixture.directory,
        events: [
          { type: "session.updated", properties: { info: { ...session, title: "Document migration review" } } },
          {
            type: "message.part.delta",
            properties: {
              sessionID,
              messageID: active!.info.id,
              partID: part.id,
              field: "text",
              delta: " Checking indexes.",
            },
          },
        ],
      },
    )
  const panel = page.locator('[data-slot="side-chat"]')
  const action = (name: string) => panel.locator(`[data-action="side-chat-${name}"]`)
  const send = async (text: string) => {
    await panel.locator('[data-slot="side-chat-input"]').fill(text)
    await action("send").click()
  }
  return { requests, mutations, advance, draft, panel, action, send }
}

const reply = (route: Route) =>
  route.fulfill({
    contentType: "text/event-stream",
    headers: { "access-control-allow-origin": "*" },
    body: [
      { type: "delta", text: "Keep one key." },
      { type: "delta", text: "\nReuse it on retries." },
      { type: "done" },
    ]
      .map((event) => `data: ${JSON.stringify(event)}\n\n`)
      .join(""),
  })

for (const mode of ["code", "chat"] as const) {
  test(`${mode} side chat keeps the main stream, model, draft, files and queue independent`, async ({ page }, info) => {
    const { requests, mutations, advance, draft, panel, action, send } = await open(page, mode)
    await page.locator('[data-slot="attachment-picker"]').setInputFiles({
      name: "private.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a2ioAAAAASUVORK5CYII=",
        "base64",
      ),
    })
    await expect(page.locator('[data-slot="attachment"]')).toContainText("private.png")
    const viewport = page.locator('[data-slot="viewport"]')
    const capsules = page.locator('[data-slot="capsules-panel"]')
    if (mode === "code") await expect(capsules).toBeVisible()
    const passage = viewport.getByText("stable identifier", { exact: true })
    await passage.evaluate((el) => window.getSelection()!.selectAllChildren(el))
    await passage.dispatchEvent("pointerup")
    await page.locator('[data-action="side-chat-selection"]').click()
    await expect(panel.locator('[data-slot="side-chat-selection"]')).toHaveValue("stable identifier")
    const context = panel.locator('[data-slot="side-chat-context"]')
    await context.locator("summary").click()
    await expect(context).toContainText("Review the document migration.")
    await expect(context).toContainText("Each document needs a stable identifier.")
    await expect(context).not.toContainText(/private reasoning|Follow up with a diagram/)
    await context.locator("summary").click()
    await panel.locator('[data-slot="side-chat-identity"]').selectOption(mode === "code" ? "ash" : guest.id)
    if (mode === "chat") await expect(panel.locator('[data-slot="side-chat-cross"]')).toBeVisible()
    await panel.locator('[data-slot="side-chat-model"]').selectOption(JSON.stringify([model.providerID, model.modelID]))
    await expect(panel.locator(".side-chat-choice")).toHaveText([mode === "code" ? "Ash" : "Birch", "Swift · RedCode"])
    const intro = panel.getByRole("heading", { level: 3 })
    expect(await intro.evaluate((el) => el.clientHeight / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThan(3)
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
      await page.screenshot({ path: info.outputPath(`${mode}-before-send.png`) })
    expect(requests).toHaveLength(0)
    await send(question)
    await expect.poll(() => requests.length).toBe(1)
    const request = requests[0]!.request()
    expect(request.method()).toBe("POST")
    expect(request.headers()["content-type"]).toContain("application/json")
    expect(request.headers().accept).toContain("text/event-stream")
    expect(new URL(request.url()).searchParams.get("directory")).toBe(fixture.directory)
    const body = request.postDataJSON()
    expect(body).toMatchObject({ mode, model, question, selection: "stable identifier" })
    if (mode === "chat") {
      expect(body.companionID).toBe(guest.id)
      expect(body.soul).toBeUndefined()
      expect(body.context).toBeUndefined()
    } else {
      expect(body.soul).toBe("ash")
      expect(body.companionID).toBeUndefined()
      expect(body.context).toContain("Review the document migration.")
    }
    expect(JSON.stringify(body)).not.toMatch(/private|Existing draft|Follow up with a diagram/)
    await expect(action("stop")).toBeVisible()
    await advance()
    await expect(page.getByRole("heading", { name: "Document migration review" })).toBeVisible()
    await expect(viewport).toContainText("Checking indexes.")
    await expect(action("stop")).toBeVisible()
    await reply(requests[0]!)
    const output = panel.locator('[data-slot="side-chat-answer"]')
    await expect(output).toHaveText(answer)
    await expect(draft).toHaveValue("Existing draft")
    if (mode === "chat") {
      await output.evaluate((element) => {
        const text = element.firstChild!
        window.getSelection()!.setBaseAndExtent(text, "Keep one key.\n".length, text, text.textContent!.length)
      })
      // The global clipboard also reacts to pointerup. It must leave Quote reachable.
      await output.dispatchEvent("pointerup")
    }
    await action("quote").click()
    const quoted = mode === "chat" ? "> Reuse it on retries." : "> Keep one key.\n> Reuse it on retries."
    await expect(draft).toHaveValue(`Existing draft\n\n${quoted}`)
    await expect(page.locator('[data-action="choose-model"]')).toContainText("claude-opus-4-6")
    await expect(page.locator('[data-slot="attachment"]')).toContainText("private.png")
    await expect(page.locator('[data-slot="queue-item"]')).toContainText("Follow up with a diagram.")
    await expect(page.locator('[data-action="interrupt-and-send"]')).toBeEnabled()

    for (const width of [1640, 1280, 790]) {
      await page.setViewportSize({ width, height: 980 })
      await expect(action("collapse")).toBeInViewport()
      await expect(panel.locator('[data-slot="side-chat-input"]')).toBeInViewport()
      const side = (await panel.boundingBox())!
      const reader = (await viewport.boundingBox())!
      expect(side.x + side.width).toBeLessThanOrEqual(width + 1)
      if (width !== 790) {
        expect(reader.x + reader.width).toBeLessThanOrEqual(side.x + 1)
        if (mode === "code") {
          const agent = (await page.locator('[data-action="choose-agent"]').boundingBox())!
          const submit = (await page.locator('[data-action="send-message"]').boundingBox())!
          expect(agent.x + agent.width).toBeLessThanOrEqual(submit.x)
        }
      } else {
        expect(side.x).toBeLessThan(reader.x + reader.width)
      }
      if (process.env.REDCODE_E2E_CAPTURE_VISUAL)
        await page.screenshot({ path: info.outputPath(`${mode}-${width}.png`) })
      if (mode === "code" && width === 1640) {
        await expect(capsules).toBeHidden()
        await action("collapse").click()
        await expect(capsules).toBeVisible()
        await page.locator('[data-action="side-chat"]').click()
        await expect(output).toHaveText(answer)
      }
    }

    await action("archive").click()
    await page.reload()
    await page.locator('[data-action="side-chat"]').click()
    await action("history").click()
    await action("restore").click()
    await expect(output).toHaveText(answer)
    await action("collapse").click()
    await expect(panel).toBeHidden()
    await expect(draft).toHaveValue(`Existing draft\n\n${quoted}`)
    expect(requests).toHaveLength(1)
    expect(mutations).toEqual([])
  })
}

test("side chat retries only on request and can stop separately from the main session", async ({ page }) => {
  const { requests, mutations, draft, panel, action, send } = await open(page, "code")
  await page.locator('[data-action="side-chat"]').click()
  await send(question)
  await expect.poll(() => requests.length).toBe(1)
  await json(requests[0]!, { error: "unavailable" }, 503)
  await expect(action("retry")).toBeVisible()
  expect(requests).toHaveLength(1)
  await action("retry").click()
  await expect.poll(() => requests.length).toBe(2)
  expect(requests[1]!.request().postDataJSON()).toEqual(requests[0]!.request().postDataJSON())
  await reply(requests[1]!)
  await expect(panel.locator('[data-slot="side-chat-answer"]')).toHaveText(answer)
  await send("What should be unique?")
  await expect.poll(() => requests.length).toBe(3)
  expect(requests[2]!.request().postDataJSON().history).toEqual([{ question, answer }])
  await action("new").click()
  await send("Check the migration plan.")
  await expect.poll(() => requests.length).toBe(4)
  await expect(action("select").and(page.locator("[data-running]"))).toHaveCount(2)
  await action("collapse").click()
  await reply(requests[3]!)
  await page.locator('[data-action="side-chat"]').click()
  await expect(panel.locator('[data-slot="side-chat-answer"]')).toHaveText(answer)
  await action("select").filter({ hasText: question }).click()
  const cancelled = page.waitForEvent("requestfailed", (request) => request === requests[2]!.request())
  await action("stop").click()
  await cancelled
  await expect(action("stop")).toBeHidden()
  await expect(page.locator('[data-action="interrupt-and-send"]')).toBeEnabled()
  await expect(draft).toHaveValue("Existing draft")
  expect(mutations).toEqual([])
  expect(requests).toHaveLength(4)
})
