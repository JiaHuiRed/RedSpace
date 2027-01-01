import { readFileSync } from "node:fs"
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

async function open(page: Page, mode: "code" | "chat", visual = false) {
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
  const extra = visual
    ? Object.fromEntries(
        Array.from({ length: 24 }, (_, i) => [
          "test-" + i,
          {
            id: "test-" + i,
            name: i === 0 ? "DeepSeek V4.1 Flash 1214" : "Demo " + i,
            variants: { low: {}, high: {}, max: {} },
          },
        ]),
      )
    : {}
  await mockRedCodeServer(page, {
    ...fixture,
    sessions: [session],
    provider: {
      ...fixture.provider,
      all: [{ ...provider, models: { ...provider.models, ...extra, swift: { id: "swift", name: "Swift" } } }],
    },
    pageMessages: () => ({ items: [user, active, queued] }),
  })
  await page.route(api("/session/status"), (route) => json(route, { [sessionID]: { type: "busy" } }))
  // Standalone Code discussions have no daily dock. A pair uses the group room covered by gui-v2-workspaces.
  await page.route(api("/companion"), (route) => json(route, mode === "code" ? [] : [main, guest]))
  if (visual)
    await page.route(api("/provider/quota"), (route) =>
      json(route, [
        {
          providerID: "redcode",
          capturedAt: 1,
          planType: "pro",
          primary: { usedPercent: 34, windowMinutes: 300, resetAfterSeconds: 0, resetAt: 0 },
        },
      ]),
    )
  await page.route(api("/soul"), (route) =>
    json(
      route,
      visual
        ? [
            {
              id: "cedar",
              name: "大肥鱼",
              displayName: "大肥鱼",
              description: "贪吃、傲娇、满脑子碳水但又极度依赖主人。",
            },
            {
              id: "ash",
              name: "敏敏",
              displayName: "敏敏",
              description: "那个在屏幕里陪你熬夜、会因为一行报错而较劲的人。",
            },
            { id: "autumn", name: "秋秋", displayName: "秋秋", description: "倾听生活中的小事，也会认真拆解难题。" },
            {
              id: "star",
              name: "元英",
              displayName: "元英",
              description: "台上自信完美，台下会因为一点小事笑个不停。",
            },
            { id: "rain", name: "雨琦", displayName: "雨琦", description: "活泼直率，笑起来像个小太阳。" },
          ]
        : [
            { id: "cedar", name: "Cedar", displayName: "Cedar" },
            { id: "ash", name: "Ash", displayName: "Ash", description: "A second opinion on code" },
          ],
    ),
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
    await expect(passage).toBeInViewport()
    await passage.evaluate((el) => window.getSelection()!.selectAllChildren(el))
    await passage.dispatchEvent("pointerup")
    const ask = page.locator('[data-action="side-chat-selection"]')
    await expect(ask).toBeVisible()
    await page.setViewportSize({ width: 1600, height: 980 })
    await draft.evaluate((el) => el.dispatchEvent(new Event("scroll")))
    await ask.click()
    await expect(panel.locator('[data-slot="side-chat-selection"]')).toHaveValue("stable identifier")
    const context = panel.locator('[data-slot="side-chat-context"]')
    await context.locator("summary").click()
    await expect(context).toContainText("Review the document migration.")
    await expect(context).toContainText("Each document needs a stable identifier.")
    await expect(context).not.toContainText(/private reasoning|Follow up with a diagram/)
    await context.locator("summary").click()
    await expect(panel.locator("select")).toHaveCount(0)
    await panel.locator('[data-slot="side-chat-identity"]').click()
    const person = panel.locator('[data-soul-id="' + (mode === "code" ? "ash" : guest.id) + '"]')
    if (mode === "code") await expect(person).toContainText("A second opinion")
    await expect(person.locator(".gui-v2-soul-avatar")).toBeVisible()
    await person.click()
    if (mode === "chat") await expect(panel.locator('[data-slot="side-chat-cross"]')).toBeVisible()
    await panel.locator('[data-slot="side-chat-model"]').click()
    await panel.locator('[data-model-id="swift"]').click()
    await expect(panel.locator(".gui-v2-soul-name")).toHaveText(mode === "code" ? "Ash" : "Birch")
    await expect(panel.locator(".gui-v2-model-name")).toHaveText("Swift")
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
    await expect(draft).toHaveValue(`Existing draft\n\n${quoted}\n\n`)
    await expect(page.locator('[data-action="choose-model"]')).toContainText("Claude Opus 4.6")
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
          const agent = page.locator(".gui-v2-agent-picker")
          const submit = page.locator('[data-action="send-message"]')
          await expect.poll(async () => {
            const [left, right] = await Promise.all([agent.boundingBox(), submit.boundingBox()])
            return !!left && !!right && left.x + left.width <= right.x
          }).toBe(true)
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
    await expect(draft).toHaveValue(`Existing draft\n\n${quoted}\n\n`)
    expect(requests).toHaveLength(1)
    expect(mutations).toEqual([])
  })
}

test("an in-flight side reply follows its session and first-turn failure allows a manual model change", async ({ page }) => {
  const { requests, panel, action, send } = await open(page, "code")
  const toggle = page.locator('[data-action="side-chat"]')
  await toggle.click()
  await send(question)
  await expect.poll(() => requests.length).toBe(1)
  const hash = new URL(page.url()).hash
  await page.evaluate(() => { location.hash = "#home" })
  await expect(toggle).toHaveCount(0)
  const background = page.locator('[data-action="background-chats"]')
  await expect(background).toHaveText("1")
  await page.evaluate((target) => { location.hash = target }, hash)
  await toggle.click()
  await expect(action("stop")).toBeVisible()
  await requests[0]!.fulfill({
    contentType: "text/event-stream", headers: { "access-control-allow-origin": "*" },
    body: 'data: {"type":"error","code":"model"}\n\n',
  })
  await expect(action("retry")).toBeVisible()
  const picker = panel.locator('[data-slot="side-chat-model"]')
  await picker.click()
  await panel.locator('[data-model-id="swift"]').click()
  expect(requests).toHaveLength(1)
  await action("retry").click()
  await expect.poll(() => requests.length).toBe(2)
  expect(requests[1]!.request().postDataJSON()).toMatchObject({ question, model })
  await reply(requests[1]!)
  await expect(panel.locator('[data-slot="side-chat-answer"]')).toHaveText(answer)
  await expect(picker).toHaveAttribute("aria-disabled", "true")
  await expect(background).toHaveCount(0)
  await send("Private follow-up")
  await expect.poll(() => requests.length).toBe(3)
  await page.evaluate(() => { location.hash = "#home" })
  await background.click()
  await expect(page.locator("body")).not.toContainText("Private follow-up")
  await page.locator('[data-action="stop-background-chat"]').click()
  await expect(background).toHaveCount(0)
  await page.evaluate((target) => { location.hash = target }, hash)
  await toggle.click()
  await expect(action("retry")).toBeVisible()
  expect(requests).toHaveLength(3)
})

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

test("wallpaper, glass and shared side pickers stay inside the panel in both themes", async ({ page }, info) => {
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" })
  const avatar =
    "data:image/png;base64," +
    readFileSync(new URL("../../public/favicon-96x96-redspace.png", import.meta.url)).toString("base64")
  await page.addInitScript((avatar) => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 820 500"><defs><linearGradient id="bg" x2="1" y2="1"><stop stop-color="#332758"/><stop offset=".62" stop-color="#7078b8"/><stop offset="1" stop-color="#eca3ad"/></linearGradient></defs><path fill="url(#bg)" d="M0 0h820v500H0z"/><circle cx="688" cy="260" r="99" fill="#f7d7a3"/><path d="M0 392L436 182L626 364L788 246L820 300V500H0Z" fill="#34366b"/><path d="M0 407L210 285L516 431L780 330L820 374V500H0Z" fill="#1c2045"/></svg>'
    const wallpaper = "data:image/svg+xml," + encodeURIComponent(svg)
    localStorage.setItem(
      "RedCode.media.dat:settings.media.v1",
      JSON.stringify({
        homeBackground: wallpaper,
        chatBackground: wallpaper,
        wallpaperDim: 10,
        soulAvatars: { cedar: avatar },
      }),
    )
  }, avatar)
  const { panel, requests, send } = await open(page, "code", true)
  await page.locator('[data-action="side-chat"]').click()
  await expect(panel).toBeVisible()
  await expect(page.locator("main[data-wallpaper]")).toBeVisible()
  const snap = async (name: string) => {
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await panel.screenshot({ path: info.outputPath(name + ".png") })
  }
  const layer = panel.locator(".gui-v2-model-popover, .gui-v2-soul-popover")
  const check = async () => {
    await expect(layer).toBeVisible()
    const bounds = (await panel.boundingBox())!
    const menu = (await layer.boundingBox())!
    expect(menu.x).toBeGreaterThanOrEqual(bounds.x)
    expect(menu.x + menu.width).toBeLessThanOrEqual(bounds.x + bounds.width + 1)
    expect(menu.y + menu.height).toBeLessThanOrEqual(bounds.y + bounds.height + 1)
  }
  await expect.poll(() => panel.evaluate((el) => getComputedStyle(el).backdropFilter)).toContain("blur")
  await expect(panel.locator(".gui-v2-soul-trigger img")).toHaveAttribute("src", avatar)
  await snap("empty-dark")
  await panel.locator('[data-slot="side-chat-identity"]').click()
  await check()
  await expect(layer.locator('[aria-selected="true"]')).toContainText("大肥鱼")
  await expect(layer.locator(".gui-v2-soul-check")).toBeVisible()
  await expect(layer.locator('[aria-selected="true"] img')).toHaveAttribute("src", avatar)
  await snap("soul-dark")
  await page.keyboard.press("End")
  const last = layer.getByRole("option").last()
  await expect(last).toBeFocused()
  await expect(last).toBeInViewport({ ratio: 0.95 })
  await page.keyboard.press("Escape")
  await expect(layer).toBeHidden()
  const trigger = panel.locator('[data-slot="side-chat-model"]')
  await trigger.click()
  await check()
  await panel.locator(".mep-provider-row").click()
  await expect(panel.locator(".mep-panel-providers")).toBeVisible()
  await panel.locator(".mep-panel-providers button[data-provider-id=redcode]").first().click()
  const search = panel.locator("input[type=search]")
  await expect(search).toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
  await search.fill("DeepSeek")
  await expect(panel.locator(".mep-model-row")).toHaveCount(1)
  await panel.locator('[data-model-id="test-0"]').click()
  await panel.locator('[role="slider"]').press("End")
  await expect(trigger).toContainText("max")
  await snap("model-dark")
  await page.emulateMedia({ colorScheme: "light" })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "light")
  await snap("model-light")
  await page.setViewportSize({ width: 790, height: 570 })
  await check()
  await snap("model-compact")
  const effort = panel.locator('[role="slider"]')
  await effort.scrollIntoViewIfNeeded()
  await expect(effort).toBeInViewport({ ratio: 0.98 })
  await check()
  await snap("model-compact-effort")
  await page.keyboard.press("Escape")
  await expect(layer).toBeHidden()
  await expect(panel).toBeVisible()
  await send("A separate question")
  await expect.poll(() => requests.length).toBe(1)
  expect(requests[0]!.request().postDataJSON().model).toMatchObject({ modelID: "test-0", variant: "max" })
  await reply(requests[0]!)
  await expect(trigger).toHaveAttribute("aria-disabled", "true")
  await expect(page.locator('[data-action="choose-model"]')).toContainText("Claude Opus 4.6")
})
