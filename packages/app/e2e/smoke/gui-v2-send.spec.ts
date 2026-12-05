import { expect, test, type Route } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test.use({ trace: "off" })

test("the actual sparkle slider is mounted only while open and commits the model's real effort on send", async ({
  page,
}) => {
  const id = fixture.sourceID
  const api = (path: string) => (url: URL) =>
    url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api(`/session/${id}`), (r) =>
    r.fulfill({
      json: {
        ...fixture.sessions.find((s) => s.id === id)!,
        model: { providerID: "local", id: "test", variant: "medium" },
      },
    }),
  )
  await page.route(api("/config/providers"), (r) =>
    r.fulfill({
      json: {
        providers: [
          {
            id: "local",
            name: "Local",
            models: { test: { id: "test", variants: { low: {}, medium: {}, high: {}, max: {} } } },
          },
        ],
      },
    }),
  )
  const posts: Array<{ variant: string }> = []
  await page.route(api(`/session/${id}/prompt_async`), (r) => {
    posts.push(r.request().postDataJSON())
    return r.fulfill({ status: 204 })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${id}`)
  const slider = page.locator('[data-slot="effort-slider-v2"]')
  const thumb = page.locator('[data-slot="effort-slider-v2-thumb"]')
  await expect(slider).toHaveCount(0)
  await page.locator('[data-action="choose-model"]').click()
  await expect(thumb).toBeVisible()
  await thumb.focus()
  await page.keyboard.press("End")
  await expect(slider).toHaveAttribute("data-max", "")
  const star = slider.locator("[data-max-only]").first()
  await expect(star).toBeVisible()
  await expect(star).toHaveCSS("animation-name", "effort-slider-v2-twinkle")
  await page.emulateMedia({ reducedMotion: "reduce" })
  await expect(star).toHaveCSS("animation-name", "none")
  const rail = await slider.boundingBox()
  if (!rail) throw Error("Effort slider has no geometry")
  await page.mouse.move(rail.x + rail.width - 15, rail.y + rail.height / 2)
  await page.mouse.down()
  await page.mouse.move(rail.x + 3, rail.y + rail.height / 2, { steps: 12 })
  await page.mouse.up()
  await expect(page.locator(".gui-v2-effort-head strong")).toHaveText("low")
  await expect(slider).not.toHaveAttribute("data-sparkling")
  expect(posts).toHaveLength(0)
  await thumb.focus()
  await page.keyboard.press("Escape")
  await expect(slider).toHaveCount(0)
  const editor = page.locator('textarea[data-slot="draft"]')
  await editor.fill("Use the selected effort")
  await editor.press("Enter")
  await expect.poll(() => posts.length).toBe(1)
  expect(posts[0]?.variant).toBe("low")
})

test("one explicit send, IME and a new draft while the first message is being accepted", async ({ page }) => {
  const session = fixture.sessions.find((s) => s.id === fixture.sourceID)!
  const isAPI = (path: string) => (url: URL) =>
    url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(isAPI(`/session/${session.id}`), (r) =>
    r.fulfill({ json: { ...session, agent: "plan", model: { providerID: "fixture", id: "old", variant: "high" } } }),
  )
  await page.route(isAPI("/config/providers"), (r) =>
    r.fulfill({
      json: { providers: [{ id: "other", name: "Other", models: { small: { id: "small", name: "Small" } } }] },
    }),
  )
  const post = Promise.withResolvers<Route>()
  let calls = 0
  await page.route(isAPI(`/session/${session.id}/prompt_async`), (r) => {
    calls++
    post.resolve(r)
  })

  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const editor = page.locator('textarea[data-slot="draft"]')
  const send = page.locator('[data-action="send-message"]')
  await expect(editor).toBeVisible()
  await page.locator('[data-action="choose-model"]').click()
  await page.locator('[data-slot="session-model"]').selectOption({ label: "Small" })
  await editor.focus()
  await page.keyboard.type("first")
  await editor.dispatchEvent("compositionstart", { data: "zhong" })
  await editor.press("Enter")
  expect(calls).toBe(0)
  await editor.dispatchEvent("compositionend", { data: "中" })
  await editor.fill("第一句")
  await editor.press("Shift+Enter")
  await page.keyboard.type("continued")
  await expect(editor).toHaveValue("第一句\ncontinued")
  expect(calls).toBe(0)

  await editor.press("Enter")
  const route = await post.promise
  const payload = route.request().postDataJSON()
  expect(new URL(route.request().url()).searchParams.get("directory")).toBe(fixture.directory)
  expect(payload).toMatchObject({
    agent: "plan",
    model: { providerID: "other", modelID: "small" },
    parts: [{ id: expect.stringMatching(/^prt_/), type: "text", text: "第一句\ncontinued" }],
  })
  expect(payload.variant).toBeUndefined()
  await expect(editor).toHaveValue("")
  await expect(editor).toBeFocused()
  await page.keyboard.type("second draft")
  await expect(editor).toHaveValue("second draft")
  await expect(send).toBeDisabled()
  const lookup = Promise.withResolvers<Route>()
  await page.route(isAPI(`/session/${session.id}/message/${payload.messageID}`), (r) => {
    lookup.resolve(r)
  })
  await route.fulfill({ status: 204 })
  const ack = await lookup.promise
  // The HTTP request was accepted; receipt of our exact persisted message is still pending.
  await expect(send).toBeDisabled()
  await ack.fulfill({
    json: {
      info: { id: payload.messageID, role: "user", sessionID: session.id },
      parts: [{ ...payload.parts[0], sessionID: session.id, messageID: payload.messageID }],
    },
  })
  await expect(send).toBeEnabled()
  await expect(editor).toHaveValue("second draft")
  await page.reload()
  await expect(editor).toHaveValue("second draft")
  expect(calls).toBe(1)
})

test("pending decisions and stopping stay with the selected session and never replay the draft", async ({ page }) => {
  const session = fixture.sessions.find((s) => s.id === fixture.sourceID)!
  const api = (path: string) => (url: URL) =>
    url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === path
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  let permission = true
  let question = true
  let running = true
  const actions: Array<[string, unknown]> = []
  await page.route(api("/permission"), (r) =>
    r.fulfill({
      json: permission
        ? [
            {
              id: "per_local",
              sessionID: session.id,
              permission: "read",
              patterns: ["notes.txt"],
              always: ["*.txt"],
              metadata: {},
            },
          ]
        : [],
    }),
  )
  await page.route(api("/question"), (r) =>
    r.fulfill({
      json: question
        ? [
            {
              id: "que_local",
              sessionID: session.id,
              questions: [
                {
                  header: "Format",
                  question: "Which format?",
                  options: [{ label: "Plain", description: "Plain text" }],
                  custom: true,
                },
              ],
            },
          ]
        : [],
    }),
  )
  await page.route(api("/session/status"), (r) =>
    r.fulfill({ json: running ? { [session.id]: { type: "busy" } } : {} }),
  )
  await page.route(api("/permission/per_local/reply"), (r) => {
    actions.push(["permission", r.request().postDataJSON()])
    if (actions.length === 1) return r.fulfill({ status: 503 })
    permission = false
    return r.fulfill({ json: true })
  })
  await page.route(api("/question/que_local/reply"), (r) => {
    actions.push(["question", r.request().postDataJSON()])
    question = false
    return r.fulfill({ json: true })
  })
  await page.route(api(`/session/${session.id}/abort`), (r) => {
    actions.push(["stop", null])
    running = false
    return r.fulfill({ json: true })
  })
  await page.route(api(`/session/${session.id}/prompt_async`), () => {
    throw Error("The draft was sent without a submit")
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const editor = page.locator('textarea[data-slot="draft"]')
  await editor.fill("Keep this draft while I answer")
  const once = page.locator('[data-action="permission-once"]')
  await once.click()
  await expect(page.locator('[data-slot="permission"] [role=alert]')).toBeVisible()
  await page.locator('[data-slot="question-custom"]').fill("Markdown with code")
  expect(actions).toEqual([["permission", { reply: "once" }]])
  await once.click()
  await expect(once).toHaveCount(0)
  await page.locator('[data-action="question-reply"]').click()
  await expect(page.locator('[data-slot="question"]')).toHaveCount(0)
  await page.locator('[data-action="stop-session"]').click()
  await expect(page.locator('[data-action="stop-session"]')).toHaveCount(0)
  await expect(editor).toHaveValue("Keep this draft while I answer")
  expect(actions).toEqual([
    ["permission", { reply: "once" }],
    ["permission", { reply: "once" }],
    ["question", { answers: [["Markdown with code"]] }],
    ["stop", null],
  ])
  await expect(page).toHaveURL(new RegExp(`v2\\.html#code/.+/${session.id}$`))
})
