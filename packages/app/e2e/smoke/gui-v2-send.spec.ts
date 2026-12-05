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
  await page.route(api("/provider/quota"), (r) =>
    r.fulfill({
      json: [
        {
          providerID: "local",
          capturedAt: 1,
          planType: "pro",
          primary: { usedPercent: 12, windowMinutes: 300, resetAfterSeconds: 0, resetAt: 0 },
        },
      ],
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
  // 悬停即读真实供应商额度；点开同一弹层仍能看到这份快照（触屏路径）。
  await page.locator('[data-action="choose-model"]').hover()
  await expect(page.locator(".gui-v2-model-quota-hint [data-slot=model-quota]")).toBeVisible()
  await expect(page.locator(".gui-v2-model-quota-hint [data-slot=model-quota]")).toContainText("12%")
  await page.locator('[data-action="choose-model"]').click()
  await expect(page.locator(".gui-v2-mep-popover [data-slot=model-quota]")).toContainText("12%")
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
  await expect(page.locator(".mep-effort-head .e-value")).toHaveText("low")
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
  await page.locator(".mep-provider-row").click()
  await page.locator('.mep-fly-row[data-provider-id="other"]').click()
  await page.locator('[data-model-id="small"]').click()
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
  const delivery = page.locator('summary[data-slot="busy-delivery"]')
  const agent = page.locator('[data-action="choose-agent"]')
  await expect(delivery).toBeVisible()
  // A working native select still sends the right payload; also protect the actual composer surface.
  await expect(delivery).toHaveCSS("height", await agent.evaluate((el) => getComputedStyle(el).height))
  await expect(delivery).toHaveCSS("border-radius", await agent.evaluate((el) => getComputedStyle(el).borderRadius))
  const steer = page.locator('[data-delivery="steer"]')
  const queue = page.locator('[data-delivery="queue"]')
  await delivery.press("ArrowDown")
  await expect(steer).toBeFocused()
  await steer.press("ArrowDown")
  await expect(queue).toBeFocused()
  await queue.press("Escape")
  await expect(delivery).toBeFocused()
  await delivery.press("Enter")
  await expect(steer).toHaveAttribute("aria-pressed", "true")
  await steer.press("ArrowUp")
  await queue.press("Enter")
  await expect(delivery).toBeFocused()
  await expect(queue).toHaveCount(0)
  await expect(editor).toHaveValue("Keep this draft while I answer")
  expect(actions).toHaveLength(0)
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
  await expect(delivery).toHaveCount(0)
  await expect(editor).toHaveValue("Keep this draft while I answer")
  expect(actions).toEqual([
    ["permission", { reply: "once" }],
    ["permission", { reply: "once" }],
    ["question", { answers: [["Markdown with code"]] }],
    ["stop", null],
  ])
  await expect(page).toHaveURL(new RegExp(`v2\\.html#code/.+/${session.id}$`))
})

test("a new draft typed before the debounce crosses the V1 handoff back to the same route and text", async ({
  page,
}) => {
  test.setTimeout(120_000)
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const draft = `handoff draft ${crypto.randomUUID()}`
  await page.goto(`/v2.html#code/${fixture.project.id}/new`)
  const editor = page.locator('textarea[data-slot="draft"]')
  await expect(editor).toBeVisible()

  // No wait for the 200ms draft debounce: fill and ask to return immediately.
  await editor.fill(draft)
  const origin = new URL(page.url()).hash
  const dialog = page.locator('[data-slot="v2-handoff"]')
  await page.locator('[data-action="return-v1"]').click()
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-action="handoff-stay"]').click()
  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/v2\\.html#code/${fixture.project.id}/new$`))
  await expect(editor).toHaveValue(draft)

  await page.locator('[data-action="return-v1"]').click()
  await expect(dialog).toBeVisible()
  await page.evaluate(() => {
    const original = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (this === sessionStorage && key === "RedCode.gui-v2.handoff.v1") {
        Storage.prototype.setItem = original
        throw new DOMException("Fixture quota", "QuotaExceededError")
      }
      return original.call(this, key, value)
    }
  })
  await dialog.locator('[data-action="handoff-return"]').click()
  await expect(dialog.locator('[data-slot="handoff-failed"]')).toBeVisible()
  await expect(editor).toHaveValue(draft)
  await dialog.locator('[data-action="handoff-return"]').click()
  await expect(page.locator('[data-component="home-dashboard"]')).toBeVisible({ timeout: 30_000 })
  const notice = page.locator('[data-slot="v2-handoff-notice"]')
  await expect(notice).toBeVisible({ timeout: 30_000 })

  await notice.locator('button[data-action="handoff-back-to-v2"]').click()
  await expect(page).toHaveURL(new RegExp(`/v2\\.html#code/${fixture.project.id}/new$`))
  const restored = page.locator('textarea[data-slot="draft"]')
  await expect(restored).toBeVisible()
  await expect(restored).toHaveValue(draft)
  expect(new URL(page.url()).hash).toBe(origin)
})

test("an accepted send with an unknown receipt reconciles its original IDs through V1 without another POST", async ({
  page,
}) => {
  test.setTimeout(120_000)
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
  type Body = { messageID: string; parts: Array<{ id: string; type: string; text?: string }> }
  const posts: Body[] = []
  await page.route(isAPI(`/session/${session.id}/prompt_async`), (r) => {
    posts.push(r.request().postDataJSON())
    return r.fulfill({ status: 204 })
  })
  const lookups: Array<{ url: URL; route: Route }> = []
  await page.route(
    (url: URL) =>
      url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") &&
      url.pathname.startsWith(`/session/${session.id}/message/`),
    (route) => {
      lookups.push({ url: new URL(route.request().url()), route })
    },
  )

  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const editor = page.locator('textarea[data-slot="draft"]')
  const send = page.locator('[data-action="send-message"]')
  await expect(editor).toBeVisible()
  const sent = `accepted ${crypto.randomUUID()}`
  await editor.fill(sent)
  await editor.press("Enter")
  await expect.poll(() => posts.length).toBe(1)
  const accepted = posts[0]!
  const part = accepted.parts[0]!
  expect(part).toMatchObject({ type: "text", text: sent })

  // The command was accepted (204) but the receipt lookup stays unanswered.
  await expect.poll(() => lookups.length).toBe(1)
  expect(lookups[0]!.url.pathname).toBe(`/session/${session.id}/message/${accepted.messageID}`)
  await expect(send).toBeDisabled()

  // Type the next draft and return immediately; both the stored send and the
  // in-memory draft must be reported as handoff facts.
  const next = `next draft ${crypto.randomUUID()}`
  await editor.fill(next)
  await page.locator('[data-action="return-v1"]').click()
  const dialog = page.locator('[data-slot="v2-handoff"]')
  await expect(dialog).toBeVisible()
  await dialog.locator('[data-action="handoff-return"]').click()
  await expect(page.locator('[data-component="home-dashboard"]')).toBeVisible({ timeout: 30_000 })
  const notice = page.locator('[data-slot="v2-handoff-notice"]')
  await expect(notice).toBeVisible({ timeout: 30_000 })
  await notice.locator('button[data-action="handoff-back-to-v2"]').click()
  await expect(page).toHaveURL(new RegExp(`/v2\\.html#code/${fixture.project.id}/${session.id}$`))
  const restored = page.locator('textarea[data-slot="draft"]')
  await expect(restored).toHaveValue(next)
  expect(posts).toHaveLength(1)

  // The remounted reader reconciles the same stable message; a different part
  // must not count as its receipt.
  await expect.poll(() => lookups.length).toBeGreaterThanOrEqual(2)
  const wrong = lookups.at(-1)!
  expect(wrong.url.pathname).toBe(`/session/${session.id}/message/${accepted.messageID}`)
  await wrong.route.fulfill({
    json: {
      info: { id: accepted.messageID, role: "user", sessionID: session.id },
      parts: [
        {
          id: "prt_not_the_original",
          sessionID: session.id,
          messageID: accepted.messageID,
          type: "text",
          text: sent,
        },
      ],
    },
  })
  await expect(send).toBeDisabled()
  await expect(restored).toHaveValue(next)

  // A reload starts one more reconciliation; the exact original part confirms
  // the send, clears the unconfirmed slot and keeps the next draft.
  await page.reload()
  await expect(restored).toHaveValue(next)
  await expect.poll(() => lookups.length).toBeGreaterThanOrEqual(3)
  const exact = lookups.at(-1)!
  expect(exact.url.pathname).toBe(`/session/${session.id}/message/${accepted.messageID}`)
  await exact.route.fulfill({
    json: {
      info: { id: accepted.messageID, role: "user", sessionID: session.id },
      parts: [{ id: part.id, sessionID: session.id, messageID: accepted.messageID, type: "text", text: sent }],
    },
  })
  await expect(send).toBeEnabled()
  await expect(restored).toHaveValue(next)
  expect(posts).toHaveLength(1)
})

test("a verified session with no local work returns directly to the same V1 session", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sourceID}`)
  await expect(page.locator('textarea[data-slot="draft"]')).toBeVisible()
  await page.locator('[data-action="return-v1"]').click()
  await expect(page).toHaveURL(new RegExp(`/session/${fixture.sourceID}$`), { timeout: 30_000 })
  await expect(page.locator('[data-slot="v2-handoff-notice"]')).toHaveCount(0)
})
