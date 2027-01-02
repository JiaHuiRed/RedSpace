import { expect, test } from "@playwright/test"
import { trackPageErrors } from "../utils/errors"
import { json, mockRedCodeServer } from "../utils/mock-server"
import { createRenderingBaseline, frozenRenderingSizes } from "./session-timeline.fixture"

const nativeControl = process.env.REDCODE_E2E_NATIVE_CONTROL === "1"
const kindList = ["manyTurns", "giantTurn"] as const
const row = '[data-slot="row"][data-row-id]'
const viewportSelector = '[data-component="session-reader"] [data-slot="viewport"]'

test.describe("GUI V2 rendering workloads", () => {
  test.skip(process.env.REDCODE_E2E_HEAVY !== "1", "run with REDCODE_E2E_HEAVY=1")
  for (const kind of kindList)
    test(kind, async ({ page }) => {
      const fixture = createRenderingBaseline(kind)
      const errors = trackPageErrors(page)
      expect({ turns: fixture.sample.turns, ...fixture.sample.stats }).toEqual(frozenRenderingSizes[kind])
      const calls: number[] = []
      await mockRedCodeServer(page, {
        ...fixture,
        pageMessages: (id, limit, before) => {
          const result = fixture.pageMessages(id, limit, before)
          if (id === fixture.sample.sessionID) calls.push(result.items.length)
          return result
        },
      })
      await page.addInitScript((native) => {
        if (native) localStorage.setItem("redcode:native-timeline", "1")
        let key = 0
        const probe = { started: performance.now(), keys: [] as number[] }
        Object.assign(window, { v2RenderingProbe: probe })
        window.addEventListener(
          "keydown",
          (event) => {
            if (event.target instanceof HTMLTextAreaElement && event.key.length === 1) key = performance.now()
          },
          true,
        )
        window.addEventListener(
          "input",
          (event) => {
            if (event.target instanceof HTMLTextAreaElement && key) probe.keys.push(performance.now() - key)
            key = 0
          },
          true,
        )
      }, nativeControl)
      await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sample.sessionID}`)
      const viewport = page.locator(viewportSelector)
      const tail = viewport.getByText(fixture.sample.expected.tailText, { exact: true })
      await expect(tail).toBeInViewport({ timeout: 30_000 })
      const initial = await viewport.locator(row).count()
      const tailMs = await page.evaluate(
        () =>
          performance.now() -
          (
            window as unknown as {
              v2RenderingProbe: { started: number }
            }
          ).v2RenderingProbe.started,
      )
      if (fixture.sample.kind === "manyTurns") {
        const { firstUserID, lastUserID } = fixture.sample.expected
        await expect(viewport.locator(`[data-row-id="${firstUserID}"]`)).toHaveCount(0)
        await expect(viewport.locator(`[data-row-id="${lastUserID}"]`)).toHaveCount(1)
        const older = viewport.locator('[data-slot="older"]')
        for (let i = 1; i <= 6; i++) {
          await older.click()
          await expect.poll(() => calls.length).toBeGreaterThanOrEqual(i + 1)
          await expect(older).toBeEnabled()
        }
        expect(calls.slice(0, 7)).toEqual([40, 80, 80, 80, 80, 80, 80])
      } else {
        expect(calls).toContain(2)
        await expect(viewport.locator('[data-slot="row"][data-role="user"]')).toHaveCount(1)
        await expect(viewport.locator('[data-slot="tool"]')).toHaveCount(100)
      }
      const mounted = await viewport.locator(row).count()
      if (fixture.sample.kind === "manyTurns") {
        if (nativeControl) expect(mounted).toBe(400)
        else expect(mounted).toBeLessThan(40)
      } else {
        const tools = viewport.locator('[data-action="open-turn-tool"]')
        const summary = viewport.locator('details[data-slot="turn-stats"] summary')
        await expect(tools).toHaveCount(0)
        await summary.click()
        const ids = await tools.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-part-id")).sort())
        expect(ids).toEqual([...fixture.sample.expected.toolPartIDs].sort())
        await expect(tools.filter({ hasText: "file-001.ts" })).toBeVisible()
        await expect(tools.filter({ hasText: "file-100.ts" })).toBeVisible()
        await summary.click()
        await viewport.evaluate((node) => node.scrollTo({ top: node.scrollHeight }))
        await expect(tail).toBeInViewport()
        const before = await viewport.evaluate((node) => node.scrollTop)
        await viewport.hover()
        await page.mouse.wheel(0, -500)
        await expect.poll(() => viewport.evaluate((node) => node.scrollTop)).toBeLessThan(before)
        await page.locator('[data-component="session-reader"] [data-slot="latest"]').click()
        await expect(tail).toBeInViewport()
      }
      const editor = page.locator('[data-component="session-reader"] textarea')
      await editor.pressSequentially(fixture.sample.expected.draft)
      await expect(editor).toHaveValue(fixture.sample.expected.draft)
      const keys = await page.evaluate(() =>
        (
          window as unknown as {
            v2RenderingProbe: { keys: number[] }
          }
        ).v2RenderingProbe.keys.sort((a, b) => a - b),
      )
      expect(keys.length).toBe(fixture.sample.expected.draft.length)
      console.log(
        `[v2-rendering] ${nativeControl ? "plain" : "virtual"}/${kind} init=${initial} loaded=${kind === "manyTurns" ? 400 : 2} mounted=${mounted} tailObservedMs=${Math.round(tailMs)} keydownToInputMedianMs=${keys[Math.floor(keys.length / 2)]?.toFixed(2)}`,
      )
      await page.reload()
      await expect(editor).toHaveValue(fixture.sample.expected.draft)
      await expect(page.locator('[data-component="toast"][data-variant="error"]')).toHaveCount(0)
      expect(errors).toEqual([])
    })
})

test("V2 virtual reader keeps a reading anchor across capped prepend and reveals an unmounted tool", async ({
  page,
}) => {
  const fixture = createRenderingBaseline("manyTurns")
  const source = fixture.sample.messages.at(-37)!
  const end = fixture.sample.messages.at(-1)!
  const tool = createRenderingBaseline("giantTurn")
    .sample.messages.at(-1)!
    .parts.find((part) => part.type === "tool")!
  const partID = tool.id
  end.info.parentID = source.info.parentID
  source.parts.push({ ...tool, messageID: source.info.id, sessionID: fixture.sample.sessionID })
  let olderReads = 0
  await mockRedCodeServer(page, {
    ...fixture,
    pageMessages: (id, limit, before) => {
      if (id === fixture.sample.sessionID && before) olderReads++
      return fixture.pageMessages(id, limit, before)
    },
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sample.sessionID}`)
  const viewport = page.locator(viewportSelector)
  const sourceRow = viewport.locator(`[data-row-id="${source.info.id}"]`)
  const stats = viewport.locator(`[data-row-id="${end.info.id}"] + [data-slot="turn-stats"]`)
  await expect(stats).toBeVisible()
  await expect(sourceRow).toHaveCount(0)
  await stats.locator("summary").click()
  await stats.locator(`[data-action="open-turn-tool"][data-part-id="${partID}"]`).click()
  const toolRow = sourceRow.locator(`[data-slot="tool"][data-part-id="${partID}"]`)
  await expect(toolRow).toBeInViewport()
  await expect(toolRow.locator("button[aria-expanded]")).toHaveAttribute("aria-expanded", "true")

  const older = viewport.locator('[data-slot="older"]')
  const frames = () =>
    page.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
  for (let i = 1; i <= 6; i++) {
    // Keep reading halfway down the window while initiating a prepend.
    await viewport.evaluate((node, fraction) => (node.scrollTop = node.scrollHeight * fraction), i === 1 ? 0.32 : 0.15)
    await frames()
    const anchor = await viewport.evaluate((node) => {
      const top = node.getBoundingClientRect().top
      const first = [...node.querySelectorAll<HTMLElement>("[data-row-id]")].find(
        (item) => item.getBoundingClientRect().bottom > top + 1,
      )
      return { id: first?.dataset.rowId, offset: (first?.getBoundingClientRect().top ?? 0) - top }
    })
    expect(anchor.id).toBeTruthy()
    await older.evaluate((button: HTMLButtonElement) => button.click())
    await expect.poll(() => olderReads).toBe(i)
    await expect(older).toBeEnabled()
    await frames()
    const row = viewport.locator(`[data-row-id="${anchor.id}"]`)
    await expect(row).toBeInViewport()
    const error = await row.evaluate(
      (node, saved) =>
        Math.abs(
          node.getBoundingClientRect().top -
            node.closest('[data-slot="viewport"]')!.getBoundingClientRect().top -
            saved,
        ),
      anchor.offset,
    )
    expect(error).toBeLessThan(5)
  }

  // A narrow reader has different line breaks and offscreen measurement estimates.
  const reading = await viewport.evaluate((node) => {
    const top = node.getBoundingClientRect().top
    const visible = [...node.querySelectorAll<HTMLElement>("[data-row-id]")].find(
      (item) => item.getBoundingClientRect().bottom > top + 1,
    )!
    return { id: visible.dataset.rowId, offset: visible.getBoundingClientRect().top - top }
  })
  await page.setViewportSize({ width: 880, height: 720 })
  // ResizeObserver switches the desktop dock to a closed overlay. Measure
  // the final width rather than racing the disappearing collapse button.
  await expect(page.locator('[data-component="reader-capsules"]')).toHaveAttribute("data-open", "false")
  const readingRow = viewport.locator(`[data-row-id="${reading.id}"]`)
  await expect(readingRow).toBeInViewport()
  await expect
    .poll(() =>
      readingRow.evaluate(
        (node, offset) =>
          Math.abs(
            node.getBoundingClientRect().top -
              node.closest('[data-slot="viewport"]')!.getBoundingClientRect().top -
              offset,
          ),
        reading.offset,
      ),
    )
    .toBeLessThan(5)
  expect(await viewport.locator(row).count()).toBeLessThan(40)
  await page.locator('[data-component="session-reader"] [data-slot="latest"]').click({ timeout: 5000 })
  const tail = viewport.getByText(fixture.sample.expected.tailText, { exact: true })
  await expect(tail).toBeAttached()
  await frames()
  await expect(tail).toBeInViewport()
})

test("the turn rail only fetches in a wide, unsplit reader and reuses its current outline", async ({ page }) => {
  const fixture = createRenderingBaseline("manyTurns")
  const { sessionID, expected } = fixture.sample
  await page.setViewportSize({ width: 1280, height: 900 })
  await mockRedCodeServer(page, fixture)
  let reads = 0
  await page.route((url) => url.pathname === `/session/${sessionID}/outline`, (route) => {
    reads++
    const entries = [expected.firstUserID, expected.lastUserID].map((messageID, i) => ({
      messageID, turn: i + 1, prompt: `Marker ${i + 1}`,
    }))
    return route.fulfill({ json: { sessionID, entries }, headers: { "access-control-allow-origin": "*" } })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  await expect(page.locator(viewportSelector).getByText(expected.tailText, { exact: true })).toBeInViewport()
  const split = page.locator(".gui-v2-split")
  const gutter = await split.evaluate((el) => window.innerWidth - el.clientWidth)
  await page.locator('[data-action="rail-flight"]').click()
  await expect(split).toHaveAttribute("data-pane", "flight")
  await page.setViewportSize({ width: gutter + 1560, height: 900 })
  await expect.poll(() => split.evaluate((el) => el.clientWidth)).toBe(1560)
  await page.setViewportSize({ width: gutter + 1559, height: 900 })
  await page.locator('[data-action="close-side-pane"]').click()
  await expect(page.locator(".gui-v2-side")).toHaveCount(0)
  expect(reads).toBe(0)
  await page.setViewportSize({ width: gutter + 1560, height: 900 })
  const rail = page.locator('[data-component="session-turn-rail"]')
  await expect(rail).toBeVisible()
  await page.locator('[data-action="rail-flight"]').click()
  await expect(rail).toBeHidden()
  await page.locator('[data-action="close-side-pane"]').click()
  await expect(rail).toBeVisible()
  expect(reads).toBe(1)
})

test("a cached session fills the viewport before the fresh page arrives and stays at the tail", async ({ page }) => {
  const fixture = createRenderingBaseline("manyTurns")
  const { sessionID, expected } = fixture.sample
  const hash = `#code/${fixture.project.id}/`
  await page.setViewportSize({ width: 1280, height: 1080 })
  await mockRedCodeServer(page, fixture)
  await page.goto(`/v2.html${hash}${sessionID}`)
  const viewport = page.locator(viewportSelector)
  const tail = viewport.getByText(expected.tailText, { exact: true })
  await expect(tail).toBeInViewport()
  const other = fixture.sessions[0]!
  await page.evaluate((value) => { location.hash = value }, hash + other.id)
  await expect(page.locator("main h1")).toHaveText(other.title)
  const snapshot = Promise.withResolvers<void>()
  await page.route((url) => url.pathname === `/session/${sessionID}/message`, async (route) => {
    await snapshot.promise
    return route.fallback()
  })
  await page.locator(`[data-fan-side][href="${hash}${sessionID}"]`).click()
  await expect(tail).toBeInViewport()
  const reader = page.locator('[data-component="session-reader"]')
  await expect(reader).toHaveAttribute("data-state", "loading")
  const draft = reader.locator('textarea[data-slot="draft"]')
  await expect(draft).toBeVisible()
  await expect(draft).toBeEditable()
  await expect(viewport.locator('[data-slot="versions"]')).toHaveCount(0)
  await expect.poll(() => viewport.evaluate((el) =>
    el.querySelector("[data-row-id]")!.getBoundingClientRect().top - el.getBoundingClientRect().top,
  )).toBeLessThan(2)
  snapshot.resolve()
  await expect(reader).toHaveAttribute("data-state", "ready")
  await expect(tail).toBeInViewport()
})

test("switching back to a changed session shows its tab first, then a single windowed turn rail", async ({ page }) => {
  const fixture = createRenderingBaseline("manyTurns")
  const { session, sessionID, messages, expected } = fixture.sample
  const other = fixture.sessions[0]!
  const path = `/session/${sessionID}`
  const hash = `#code/${fixture.project.id}/`
  await page.setViewportSize({ width: 1280, height: 900 })
  await mockRedCodeServer(page, fixture)
  await page.goto(`/v2.html${hash}${sessionID}`)
  const tail = page.locator(viewportSelector).getByText(expected.tailText, { exact: true })
  await expect(tail).toBeInViewport()
  await page.evaluate((value) => { location.hash = value }, hash + other.id)
  await expect(page.locator("main h1")).toHaveText(other.title)
  await page.setViewportSize({ width: 1920, height: 1080 })

  const identity = Promise.withResolvers<void>()
  const snapshot = Promise.withResolvers<void>()
  const entries = messages.filter((m) => m.info.role === "user").map(({ info }, i) => ({
    messageID: info.id, turn: i + 1, prompt: `Marker ${i + 1}`,
  }))
  const reads: string[] = []
  let versions = 0
  await page.route((url) => url.pathname === path + "/message-versions", (route) => {
    versions++
    return json(route, [{
      current: expected.lastUserID,
      versions: [
        { messageID: "msg_earlier", timeCreated: 1 },
        { messageID: expected.lastUserID, timeCreated: 2 },
      ],
    }])
  })
  await page.route((url) => url.pathname === path, async (route) => {
    await identity.promise
    return json(route, { ...session, title: "Updated title", time: { ...session.time, updated: session.time.updated + 1 } })
  })
  await page.route((url) => url.pathname === path + "/message", async (route) => {
    reads.push("page")
    await snapshot.promise
    return route.fallback()
  })
  await page.route((url) => url.pathname === path + "/outline", (route) => {
    reads.push("outline")
    return json(route, { sessionID, entries })
  })
  await page.locator(`[data-fan-side][href="${hash}${sessionID}"]`).click()
  await expect(page.locator("main h1")).toHaveText(session.title)
  await expect(page.locator(`[data-fan-tab="${sessionID}"]`)).toBeVisible()
  await expect(page.locator('[data-component="session-reader"]')).toHaveCount(0)
  expect(reads).toEqual([])
  identity.resolve()
  await expect(page.locator("main h1")).toHaveText("Updated title")
  await expect.poll(() => reads.length).toBeGreaterThan(0)
  expect(reads).toEqual(["page"])
  expect(versions).toBe(0)
  await expect(tail).not.toBeAttached()
  snapshot.resolve()
  await expect(tail).toBeInViewport()
  await expect(page.locator(`[data-row-id="${expected.lastUserID}"] [data-action="version-prev"]`)).toBeEnabled()
  const list = page.locator(".session-turn-rail-list")
  await expect(list.getByRole("button", { name: "Marker 1", exact: true })).toBeVisible()
  expect(await list.locator("button").count()).toBeLessThan(50)
  await list.evaluate((el) => { el.scrollTop = el.scrollHeight })
  const last = list.locator(`[data-message-id="${expected.lastUserID}"]`)
  await expect(last).toBeInViewport()
  await last.click()
  await expect(last).toHaveAttribute("aria-current", "true")
  expect(reads).toEqual(["page", "outline"])
  expect(versions).toBeGreaterThan(0)
})

test("side chat turn rail follows outline order after wheeling away from focus", async ({ page }, info) => {
  const fixture = createRenderingBaseline("manyTurns")
  const { session, sessionID, messages } = fixture.sample
  const companion = { id: "summer", name: "小满", directory: "C:/RedCode/companions/summer" }
  const today = {
    ...session, mode: "chat", companionID: companion.id, directory: companion.directory,
    time: { created: Date.now(), updated: Date.now() },
  }
  const entries = messages.filter((m) => m.info.role === "user").map(({ info }, i) => ({
    messageID: info.id, turn: i + 1, prompt: `Marker ${i + 1}`,
  }))
  await page.setViewportSize({ width: 1280, height: 800 })
  await mockRedCodeServer(page, { ...fixture, sessions: [today, fixture.sessions[0]!] })
  await page.route((url) => url.pathname === "/companion", (route) => json(route, [companion]))
  await page.route((url) => url.pathname === `/session/${sessionID}/outline`, (route) => json(route, { sessionID, entries }))
  await page.goto(`/v2.html#code/${fixture.project.id}/${fixture.sessions[0]!.id}`)
  await page.locator('[data-action="daily-toggle"]').click()
  const side = page.locator("#daily-dock")
  const toggle = side.locator('[data-action="toggle-session-turns"]')
  const list = side.locator(".session-turn-rail-list")
  const marker = (i: number) => list.locator(`[data-message-id="${entries.at(i)!.messageID}"]`)
  await expect(side.locator(`[data-row-id="${entries.at(-1)!.messageID}"]`)).toBeAttached()
  await toggle.click()
  await expect(marker(-1)).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(marker(-1)).toBeFocused()
  await list.hover()
  await page.mouse.wheel(0, -entries.length * 52)
  await expect(marker(0)).toBeInViewport()
  await expect(marker(-1)).toBeFocused()
  expect(await list.locator("button").count()).toBeLessThan(32)
  await page.keyboard.press("ArrowUp")
  await expect(marker(-2)).toBeFocused()
  await expect(marker(-2)).toBeInViewport({ ratio: 0.99 })
  await expect(marker(-1)).toHaveAttribute("aria-current", "true")
  if (process.env.REDCODE_E2E_CAPTURE_GLASS === "1") await side.screenshot({ path: info.outputPath("side-rail.png") })
  await page.keyboard.press("Enter")
  await expect(toggle).toBeFocused()
  await toggle.click()
  await expect(marker(-2)).toHaveAttribute("aria-current", "true")
  await expect(marker(-2)).toBeFocused()
  await page.keyboard.press("ArrowUp")
  await expect(marker(-3)).toBeFocused()
  await list.hover()
  await page.mouse.wheel(0, -entries.length * 52)
  await expect(marker(0)).toBeInViewport()
  await expect(marker(-3)).toBeFocused()
  await page.keyboard.press("ArrowDown")
  await expect(marker(-2)).toBeFocused()
  await expect(marker(-2)).toBeInViewport({ ratio: 0.99 })
  await page.mouse.wheel(0, -entries.length * 52)
  await expect(marker(0)).toBeInViewport()
  await marker(0).focus()
  await page.keyboard.press("ArrowUp")
  await expect(marker(0)).toBeFocused()
  await page.mouse.wheel(0, entries.length * 52)
  await expect(marker(-1)).toBeInViewport()
  await page.keyboard.press("ArrowDown")
  await expect(marker(1)).toBeFocused()
  await expect(marker(1)).toBeInViewport({ ratio: 0.99 })
  await marker(1).evaluate((el) => (el as HTMLElement).blur())
  await page.mouse.wheel(0, entries.length * 52)
  await expect(marker(-1)).toBeInViewport()
  await expect(list.locator("button:focus")).toHaveCount(0)
  await page.keyboard.press("Escape")
  await expect(toggle).toBeFocused()
})

test("turn rail anchors uneven virtual rows through measurement and releases them to wheel scrolling", async ({ page }, info) => {
  await page.setViewportSize({ width: 1920, height: 1080 })
  await page.emulateMedia({ colorScheme: "light" })
  await page.addInitScript(() => {
    localStorage.setItem("redcode-theme-id", "yuqi")
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="lavender"/></svg>'
    localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({
      chatBackground: "data:image/svg+xml," + encodeURIComponent(svg),
    }))
  })
  const fixture = createRenderingBaseline("manyTurns")
  const { messages, sessionID } = fixture.sample
  for (let i = 9; i < messages.length; i += 10) {
    const part = messages[i]!.parts[0]!
    part.text += Array.from({ length: 18 }, (_, n) =>
      `\n\n### Section ${n}\n\nNotes with a code sample.\n\n\`\`\`ts\nconst trial = "${n}"\n\`\`\``,
    ).join("")
  }
  const recent = messages.at(-18)!.info.id
  const old = messages[20]!.info.id
  const markers = [recent, old]
  await mockRedCodeServer(page, fixture)
  const port = process.env.PLAYWRIGHT_SERVER_PORT ?? "4096"
  const api = (name: string) => (url: URL) => url.port === port && url.pathname === `/session/${sessionID}/${name}`
  await page.route(api("outline"), (route) => route.fulfill({
    json: { sessionID, entries: markers.map((messageID, i) => ({ messageID, turn: i + 1, prompt: `Marker ${i + 1}` })) },
    headers: { "access-control-allow-origin": "*" },
  }))
  let aroundReads = 0
  await page.route(api("message"), (route) => {
    const params = new URL(route.request().url()).searchParams
    const limit = Number(params.get("limit"))
    const before = params.get("before")
    const after = params.get("after")
    if (before || after) aroundReads++
    const end = before ? messages.findIndex((entry) => entry.info.id === before) : messages.length
    const start = after ? messages.findIndex((entry) => entry.info.id === after) + 1 : Math.max(0, end - limit)
    const stop = after ? Math.min(start + limit, messages.length) : end
    const cursor = after ? (stop < messages.length ? messages[stop - 1]?.info.id : undefined)
      : start > 0 ? messages[start]?.info.id : undefined
    return route.fulfill({
      json: messages.slice(start, stop),
      headers: {
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "x-next-cursor",
        ...(cursor ? { "x-next-cursor": cursor } : {}),
      },
    })
  })
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  const viewport = page.locator(viewportSelector)
  const rail = page.locator('[data-component="session-turn-rail"]')
  const composer = page.locator(".session-reader-composer")
  const fill = () => composer.evaluate((el) => getComputedStyle(el).backgroundImage)
  await expect(rail).toHaveCSS("background-image", "none")
  await rail.locator("button").first().focus()
  await expect(rail.locator(".session-turn-rail-preview").first()).toBeVisible()
  const light = await fill()
  expect(light).toContain("linear-gradient(145deg")
  await expect(rail).toHaveCSS("background-image", light)
  if (process.env.REDCODE_E2E_CAPTURE_GLASS === "1") await rail.screenshot({ path: info.outputPath("turn-rail.png") })
  await page.emulateMedia({ colorScheme: "dark" })
  await expect(page.locator("html")).toHaveAttribute("data-color-scheme", "dark")
  await composer.locator("textarea").focus()
  await expect(rail).toHaveCSS("background-image", "none")
  await rail.hover()
  expect(await fill()).not.toBe(light)
  await expect(rail).toHaveCSS("background-image", await fill())
  const firstVisible = () => viewport.evaluate((node) => {
    const top = node.getBoundingClientRect().top
    return [...node.querySelectorAll<HTMLElement>("[data-row-id]")].find((item) =>
      item.getBoundingClientRect().bottom > top + 1,
    )?.dataset.rowId
  })
  const paint = () => page.evaluate(() => new Promise<void>((resolve) => {
    let left = 8
    const frame = () => { if (--left > 0) requestAnimationFrame(frame); else resolve() }
    requestAnimationFrame(frame)
  }))
  const wheelAbove = async (delta: number) => {
    const area = (await viewport.boundingBox())!
    await page.mouse.move(area.x + area.width * 0.38, area.y + area.height * 0.45)
    await page.mouse.wheel(0, delta)
    await paint()
  }
  await expect.poll(() => viewport.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(2)
  // Leave the tail but keep the target offscreen; don't let the initial font/Markdown paint hide the race.
  for (let i = 0; i < 5; i++) await wheelAbove(-275)
  for (const messageID of markers) {
    const marker = rail.locator(`[data-message-id="${messageID}"]`)
    await marker.click()
    await expect(marker).toHaveAttribute("aria-current", "true")
    await paint()
    expect(await firstVisible()).toBe(messageID)
    expect(await viewport.locator(row).count()).toBeLessThan(24)
  }
  expect(aroundReads).toBe(2)
  // A real scroll gesture releases the explicit jump, even if a row above is remeasured.
  await wheelAbove(-420)
  await expect.poll(firstVisible).not.toBe(old)
  await paint()
  expect(await firstVisible()).not.toBe(old)
  await page.locator('[data-component="session-reader"] [data-slot="latest"]').click()
  await expect(viewport.locator(`[data-row-id="${fixture.sample.expected.lastAssistantID}"]`)).toBeInViewport()
})
