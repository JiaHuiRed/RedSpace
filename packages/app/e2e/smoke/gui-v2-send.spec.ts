import { expect, test, type Route } from "@playwright/test"
import { captureVisual } from "../utils/capture-visual"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

test.use({ trace: "off" })

test("the actual sparkle slider is mounted only while open and commits the model's real effort on send", async ({ page }, info) => {
  await page.setViewportSize({ width: 1486, height: 900 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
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
          primary: { usedPercent: 12, windowMinutes: 10080, resetAfterSeconds: 0, resetAt: 0 },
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
  const panel = page.locator('[data-slot="capsules-panel"]')
  await panel.locator("summary").filter({ hasText: "套餐额度" }).click()
  await expect(panel.locator(".reader-quota-window span:first-child")).toHaveText(["7 天额度"])
  // 悬停即读真实供应商额度；点开同一弹层仍能看到这份快照（触屏路径）。
  await page.locator('[data-action="choose-model"]').hover()
  await expect(page.locator(".gui-v2-model-quota-hint [data-slot=model-quota]")).toBeVisible()
  await expect(page.locator(".gui-v2-model-quota-hint .gui-v2-model-quota-row")).toHaveText(["7 天额度已用 12% · 剩余 88%"])
  if (process.env.REDCODE_E2E_CAPTURE_CONTEXT === "1")
    await page.screenshot({ path: info.outputPath("weekly-quota.png"), animations: "disabled" })
  await page.locator('[data-action="choose-model"]').click()
  await expect(page.locator(".gui-v2-mep-popover .gui-v2-model-quota-row")).toHaveText(["7 天额度已用 12% · 剩余 88%"])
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

test("Code home remembers per-model effort when switching and opening a fresh draft", async ({ page }) => {
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(
    (url) => url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") && url.pathname === "/config/providers",
    (r) =>
      r.fulfill({
        json: {
          providers: [{
            id: "local",
            name: "Local",
            models: {
              alpha: { id: "alpha", variants: { low: {}, high: {} } },
              beta: { id: "beta", variants: { low: {}, high: {} } },
            },
          }],
          default: { local: "alpha" },
        },
      }),
  )
  await page.goto(`/v2.html#code/${fixture.project.id}`)
  const home = page.locator('[data-component="workbench-home"]')
  const picker = home.locator('[data-action="choose-model"]')
  const value = home.locator(".mep-effort-head .e-value")
  const thumb = home.locator('[data-slot="effort-slider-v2-thumb"]')
  await expect(picker).toContainText("alpha")
  await picker.click()
  await thumb.focus()
  await page.keyboard.press("End")
  await expect(value).toHaveText("high")
  await home.locator('[data-model-id="beta"]').click()
  await thumb.focus()
  await page.keyboard.press("Home")
  await expect(value).toHaveText("low")
  await home.locator('[data-model-id="alpha"]').click()
  await expect(value).toHaveText("high")
  await home.locator('[data-model-id="beta"]').click()
  await expect(value).toHaveText("low")

  // Keep recent model preferences, but simulate a new draft with no saved model or effort.
  await page.evaluate(() => {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith("RedCode.gui-v2.new-draft.v1:") && key.endsWith(":identity")) localStorage.removeItem(key)
    }
  })
  await page.reload()
  await expect(picker).toContainText("beta")
  await expect(picker).toContainText("low")
  await picker.click()
  await home.locator('[data-model-id="alpha"]').click()
  await expect(value).toHaveText("high")

  await home.locator('[data-action="reset-effort"]').click()
  await home.locator('[data-model-id="beta"]').click()
  await home.locator('[data-model-id="alpha"]').click()
  await expect(home.locator('[data-slot="effort-slider-v2"]')).toHaveAttribute("data-unselected", "")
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
  let versionReads = 0
  await page.route(isAPI(`/session/${session.id}/message-versions`), (route) => {
    versionReads++
    return route.fulfill({ json: [] })
  })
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
  await expect.poll(() => versionReads).toBe(1)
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
  expect(versionReads).toBe(1)
  await page.reload()
  await expect(editor).toHaveValue("second draft")
  expect(calls).toBe(1)
})

test("the changed send shortcut leaves Enter for new lines", async ({ page }) => {
  const session = fixture.sessions.find((row) => row.id === fixture.sourceID)!
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  const posts: Array<{ parts: Array<{ text: string }> }> = []
  await page.route(
    (url) =>
      url.port === (process.env.PLAYWRIGHT_SERVER_PORT ?? "4096") &&
      url.pathname === `/session/${session.id}/prompt_async`,
    (route) => {
      posts.push(route.request().postDataJSON())
      return route.fulfill({ status: 204 })
    },
  )
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const editor = page.locator('main textarea[data-slot="draft"]')
  await expect(editor).toBeVisible()
  await page.locator('[data-action="open-settings"]').click()
  await page.locator('[data-section="keys"]').click()
  await page.locator('[data-keybind="v2.prompt.send"] select').selectOption("mod+enter")
  await page.keyboard.press("Escape")

  await editor.fill("First line")
  await editor.press("Enter")
  await page.keyboard.type("Second line")
  await expect(editor).toHaveValue("First line\nSecond line")
  expect(posts).toHaveLength(0)

  await editor.press("ControlOrMeta+Enter")
  await expect.poll(() => posts.length).toBe(1)
  expect(posts[0]?.parts).toMatchObject([{ type: "text", text: "First line\nSecond line" }])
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
  const interrupt = page.locator('[data-action="interrupt-and-send"]')
  await expect(interrupt).toBeEnabled()
  await expect(page.locator('[data-slot="busy-delivery"]')).toHaveCount(0)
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
  await expect(interrupt).toHaveCount(0)
  await expect(editor).toHaveValue("Keep this draft while I answer")
  expect(actions).toEqual([
    ["permission", { reply: "once" }],
    ["permission", { reply: "once" }],
    ["question", { answers: [["Markdown with code"]] }],
    ["stop", null],
  ])
  await expect(page).toHaveURL(new RegExp(`v2\\.html#code/.+/${session.id}$`))
})

test("a queued message waits above the editor and can be edited or withdrawn", async ({ page }, info) => {
  const session = fixture.sessions.find((s) => s.id === fixture.sourceID)!
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  // 附加消息必须晚于夹具最后一条，feed 按 created 排序；从夹具推导，不手写时间戳。
  const lastCreated = (fixture.messages[session.id]!.at(-1)!.info.time as { created: number }).created
  const waiting = (step: number, id: string, text: string, delivery: string) => ({
    info: { id, sessionID: session.id, role: "user", time: { created: lastCreated + 10_000 * step }, delivery },
    parts: [{ id: `${id}_text`, sessionID: session.id, messageID: id, type: "text", text }],
  })
  const queued = waiting(1, "msg_queued", "Summarise the uncommitted changes\nand list the risks", "queued")
  const steering = waiting(2, "msg_steering", "Keep the answer under ten lines", "pending_steer")
  const errors: string[] = []
  page.on("pageerror", (error) => errors.push(error.message))
  await mockRedCodeServer(page, {
    ...fixture,
    // 两条还在服务端等待队列里的用户消息：一条排在本轮之后，一条等下一步送达。
    // 夹具原有 24 行，加上它们刚好跨过虚拟化门槛（24）：尾部行必须真的挂进视口。
    pageMessages: (sessionID, limit, before) => {
      const page = pageMessages(sessionID, limit, before)
      return sessionID === session.id && !before ? { ...page, items: [...page.items, queued, steering] } : page
    },
  })
  // 队列命令走真实 SDK 序列化：方法、路径、目录与正文都要对得上服务端路由。
  const commands: Array<{ method: string; path: string; directory: string | null; body: unknown }> = []
  await page.route(
    (url) => url.port === port && url.pathname.startsWith(`/session/${session.id}/message/msg_`),
    (route) => {
      const request = route.request()
      const url = new URL(request.url())
      commands.push({
        method: request.method(),
        path: url.pathname,
        directory: url.searchParams.get("directory"),
        body: request.postData() ? request.postDataJSON() : null,
      })
      if (request.method() === "PATCH") {
        const text = request.postDataJSON().text
        return route.fulfill({ json: { info: queued.info, parts: [{ ...queued.parts[0], text }] } })
      }
      return route.fulfill({ json: true })
    },
  )
  await page.setViewportSize({ width: 1280, height: 760 })
  await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
  const composer = page.locator(".session-reader-composer")
  const queue = composer.locator('[data-slot="queue"]')
  const draft = composer.getByRole("textbox", { name: "Message draft" })
  const items = queue.locator('[data-slot="queue-item"]')
  await expect(page.locator('[data-component="session-reader"]')).toHaveAttribute("data-state", "ready")
  await expect(items).toHaveCount(2)
  // 队列条贴在输入框上方、输入区之内；预览取正文第一行。
  await expect(queue).toBeVisible()
  await expect(draft).toBeVisible()
  const [queueBox, draftBox] = await Promise.all([queue.boundingBox(), draft.boundingBox()])
  if (!queueBox || !draftBox) throw Error("Queue or message draft has no geometry")
  expect(queueBox.y + queueBox.height).toBeLessThanOrEqual(draftBox.y)
  await expect(items.nth(0).locator(".session-reader-queue-state")).toHaveText("After this turn")
  await expect(items.nth(0).locator('[data-slot="queue-text"]')).toHaveText("Summarise the uncommitted changes")
  await expect(items.nth(1).locator(".session-reader-queue-state")).toHaveText("At the next step")
  await expect(items.nth(1).locator('[data-slot="queue-text"]')).toHaveText("Keep the answer under ten lines")
  // 正文里对应的消息标出未送达：标签在行头左侧，不压到右侧的头像；正文框是虚线。
  const marked = page.locator('[data-slot="row"][data-row-id="msg_queued"]')
  await expect(marked).toHaveAttribute("data-delivery", "queued")
  await expect(marked.locator('[data-slot="delivery"]')).toHaveText("After this turn")
  const label = (await marked.locator('[data-slot="delivery"]').boundingBox())!
  const avatar = (await marked.locator('[data-action="edit-user-profile"]').boundingBox())!
  expect(label.x + label.width).toBeLessThanOrEqual(avatar.x)
  const frame = (scope: string) =>
    page.locator(scope).first().evaluate((el) => getComputedStyle(el.querySelector(".session-reader-row-body")!).borderStyle)
  expect(await frame('[data-slot="row"][data-row-id="msg_queued"]')).toBe("dashed")
  expect(await frame('[data-slot="row"][data-row-id="msg_steering"]')).toBe("dashed")
  expect(await frame('[data-slot="row"][data-role="user"]:not([data-delivery])')).toBe("solid")
  await captureVisual(page, info, "queue-light.png")

  const editor = page.locator('textarea[data-slot="queue-editor"]')
  await items.nth(0).locator('[data-action="queue-edit"]').click()
  await expect(editor).toBeFocused()
  await expect(editor).toHaveValue("Summarise the uncommitted changes\nand list the risks")
  // 空白正文不能保存：服务端会把这条消息改成空串。
  await editor.fill("   ")
  await expect(items.nth(0).locator('[data-action="queue-save"]')).toBeDisabled()
  await editor.fill("List only the risks")
  await captureVisual(page, info, "queue-editing.png")
  await page.setViewportSize({ width: 390, height: 760 })
  await page.evaluate(() => {
    document.documentElement.dataset.colorScheme = "dark"
  })
  await expect(items.first()).toBeInViewport({ ratio: 0.95 })
  await captureVisual(page, info, "queue-editing-dark-390.png")
  await page.setViewportSize({ width: 1280, height: 760 })
  await page.evaluate(() => {
    delete document.documentElement.dataset.colorScheme
  })
  await editor.press("Control+Enter")
  await expect.poll(() => commands.length).toBe(1)
  expect(commands[0]).toEqual({
    method: "PATCH",
    path: `/session/${session.id}/message/msg_queued/queued`,
    directory: fixture.directory,
    body: { text: "List only the risks" },
  })
  await expect(editor).toHaveCount(0)
  await expect(items.nth(0).locator('[data-action="queue-edit"]')).toBeFocused()
  // 模拟服务不回 SSE：预览仍是服务端最后给出的正文，界面不替它改写。
  await expect(items.nth(0).locator('[data-slot="queue-text"]')).toHaveText("Summarise the uncommitted changes")

  const withdraw = items.nth(0).locator('[data-action="queue-withdraw"]')
  await withdraw.focus()
  await withdraw.click()
  await expect(items).toHaveCount(1)
  expect(commands[1]).toMatchObject({
    method: "DELETE",
    path: `/session/${session.id}/message/msg_queued/queued`,
    directory: fixture.directory,
  })
  // 焦点原本在被撤回的那条里：交给队列里的下一条，不丢到页面上。
  await expect(items.nth(0).locator('[data-action="queue-edit"]')).toBeFocused()
  await expect(page.locator('[data-action="queue-send"]')).toHaveCount(0)
  await draft.fill("Keep my new draft")
  await items.nth(0).locator('[data-action="queue-withdraw"]').click()
  await expect(items).toHaveCount(0)
  expect(commands[2]).toMatchObject({
    method: "DELETE",
    path: `/session/${session.id}/message/msg_steering/queued`,
    directory: fixture.directory,
  })
  await expect(draft).toBeFocused()
  await expect(draft).toHaveValue("Keep my new draft")
  expect(errors).toEqual([])
})

test("an accepted send with an unknown receipt reconciles its original IDs across a reload without another POST", async ({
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

  // Type the next draft and remount immediately; the stored send and the
  // in-memory draft must both survive, and the remount must not send again.
  const next = `next draft ${crypto.randomUUID()}`
  await editor.fill(next)
  await page.reload()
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

test("busy composer steers at the next step or interrupts in one explicit request", async ({ page }, info) => {
  const session = fixture.sessions.find((item) => item.id === fixture.sourceID)!
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  const api = (path: string) => (url: URL) => url.port === port && url.pathname === path
  await page.setViewportSize({ width: 1400, height: 900 })
  await page.addInitScript(() => localStorage.setItem("RedCode.global.dat:language", JSON.stringify({ locale: "zh" })))
  await mockRedCodeServer(page, { ...fixture, pageMessages })
  await page.route(api("/session/status"), (route) => route.fulfill({ json: { [session.id]: { type: "busy" } } }))
  type Payload = { messageID: string; delivery?: string; parts: { id: string; type: string; text: string }[] }
  const posts: { endpoint: string; directory: string | null; body: Payload }[] = []
  const persisted = new Map<string, Payload>()
  const restart = Promise.withResolvers<void>()
  for (const endpoint of ["prompt_async", "interrupt_prompt", "abort"]) {
    await page.route(api(`/session/${session.id}/${endpoint}`), async (route) => {
      const request = route.request()
      const body = request.postDataJSON() as Payload
      posts.push({ endpoint, directory: new URL(request.url()).searchParams.get("directory"), body })
      if (endpoint === "interrupt_prompt") await restart.promise
      if (body?.messageID) persisted.set(body.messageID, body)
      return route.fulfill({ status: 204 })
    })
  }
  await page.route((url) => url.port === port && url.pathname.startsWith(`/session/${session.id}/message/`), (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-1)!
    const payload = persisted.get(id)
    return payload
      ? route.fulfill({ json: {
          info: { id, role: "user", sessionID: session.id, time: { created: Date.now() } },
          parts: payload.parts.map((part) => ({ ...part, sessionID: session.id, messageID: id })),
        } })
      : route.fulfill({ status: 404, json: {} })
  })
  try {
    await page.goto(`/v2.html#code/${fixture.project.id}/${session.id}`)
    const editor = page.locator('textarea[data-slot="draft"]')
    const normal = page.locator('[data-action="send-message"]')
    const interrupt = page.locator('[data-action="interrupt-and-send"]')
    const transcript = page.locator('[data-component="session-reader"] [data-slot="viewport"]')
    const latest = page.locator('[data-component="session-reader"] [data-slot="latest"]')
    await expect.poll(() => transcript.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(700)
    await transcript.evaluate((el) => { el.scrollTop -= 600 })
    await expect(latest).toBeEnabled()
    await expect(interrupt).toBeDisabled()
    await page.route(api("/command"), (route) => route.fulfill({ json: [{ name: "review", source: "command" }] }))
    await page.evaluate(() => window.dispatchEvent(new Event("gui-v2:commands-changed")))
    await editor.fill("/review README.md")
    await expect(page.locator('[data-slot="compose-intent"]')).toContainText("本轮结束后")
    await expect(normal).toBeDisabled()
    await expect(interrupt).toBeDisabled()
    await editor.press("Enter")
    expect(posts).toHaveLength(0)
    await expect(editor).toHaveValue("/review README.md")
    await editor.fill("补充：保留原来的文件命名。")
    await expect(normal).toHaveText("发送补充")
    await expect(interrupt).toHaveText("中断并发送")
    if (process.env.REDCODE_E2E_CAPTURE_INTERRUPT === "1") {
      await page.screenshot({ path: info.outputPath("RedSpace-发送补充与中断.png"), animations: "disabled" })
    }
    await editor.press("Enter")
    await expect.poll(() => posts.length).toBe(1)
    await expect(page.locator('[data-slot="unconfirmed"]')).toHaveCount(0)
    expect(posts[0]).toMatchObject({ endpoint: "prompt_async", directory: fixture.directory, body: {
      delivery: "steer", parts: [{ type: "text", text: "补充：保留原来的文件命名。" }],
    } })

    await editor.fill("本轮后排队。")
    const timing = page.locator('[data-action="send-timing"]')
    await timing.selectOption("queue")
    await normal.click()
    await expect.poll(() => posts.length).toBe(2)
    await expect(page.locator('[data-slot="unconfirmed"]')).toHaveCount(0)
    expect(posts[1]).toMatchObject({ endpoint: "prompt_async", body: {
      delivery: "queue", parts: [{ type: "text", text: "本轮后排队。" }],
    } })
    await editor.fill("保持默认")
    await expect(timing).toHaveValue("steer")

    await expect(latest).toBeEnabled()
    await editor.fill("改方向：先只修复加载失败。")
    await interrupt.click()
    await expect.poll(() => posts.length).toBe(3)
    expect(posts[2]).toMatchObject({ endpoint: "interrupt_prompt", directory: fixture.directory, body: {
      parts: [{ type: "text", text: "改方向：先只修复加载失败。" }],
    } })
    expect(posts[2]?.body.delivery).toBeUndefined()
    expect(posts[2]?.body.messageID).not.toBe(posts[0]?.body.messageID)
    await expect(interrupt).toBeDisabled()
    await expect(interrupt).toHaveText("正在中断…")
    await expect(page.locator('[data-action="stop-session"]')).toBeDisabled()
    await editor.fill("下一条草稿，不要抢发。")
    await editor.press("Enter")
    expect(posts).toHaveLength(3)
    restart.resolve()
    await expect(page.locator('[data-slot="unconfirmed"]')).toHaveCount(0)
    await expect(editor).toHaveValue("下一条草稿，不要抢发。\n")
    await expect(latest).toBeDisabled()
    await expect.poll(() => transcript.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
    expect(posts.map(({ endpoint }) => endpoint)).toEqual(["prompt_async", "prompt_async", "interrupt_prompt"])
  } finally {
    restart.resolve()
  }
})
