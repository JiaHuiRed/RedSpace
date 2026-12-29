import { expect, test, type Page } from "@playwright/test"
import { fixture, pageMessages } from "./session-timeline.fixture"
import { trackPageErrors } from "../utils/errors"
import { json, mockRedCodeServer } from "../utils/mock-server"

const reader = 'main [data-component="session-reader"]'
const viewport = `${reader} [data-slot="viewport"]`
const sessionRoute = (id: string) => `#code/${fixture.project.id}/${id}`

async function openSource(page: Page) {
  await page.goto(`/v2.html${sessionRoute(fixture.sourceID)}`)
  await expect(page.locator("main h1")).toHaveText(fixture.expected.sourceTitle)
  await expect(page.locator(`${viewport} [data-role="user"]`).last()).toBeVisible()
}

async function switchTarget(page: Page) {
  await page.evaluate((hash) => {
    location.hash = hash
  }, sessionRoute(fixture.targetID))
  await expect(page.locator("main h1")).toHaveText(fixture.expected.targetTitle)
  const last = fixture.messages[fixture.targetID]!.at(-1)!
  await expect(page.locator(`${viewport} [data-row-id="${last.info.id}"]`)).toBeInViewport()
}

test.describe("smoke: session timeline", () => {
  async function openHistory(page: Page) {
    const errors = trackPageErrors(page)
    const pages: { before?: string; count: number }[] = []
    const rows = fixture.messages[fixture.targetID]!
    await mockRedCodeServer(page, {
      ...fixture,
      pageMessages: (id, limit, before) => {
        const data = pageMessages(id, limit, before)
        if (id !== fixture.targetID) return data
        pages.push({ before, count: data.items.length })
        // V2 推理折叠项没有 data-part-id，用可见的 Markdown 标题区分每一条。
        return {
          ...data,
          items: data.items.map((item) => ({
            ...item,
            parts: item.parts.map((part) =>
              part.type === "reasoning" ? { ...part, text: `**${part.id}**\n${part.text}` } : part,
            ),
          })),
        }
      },
    })
    await openSource(page)
    await switchTarget(page)
    const scroller = page.locator(viewport)
    const older = scroller.locator('[data-slot="older"]')
    const prepend = async (id: string) => {
      const count = pages.length
      const anchor = scroller.locator(`[data-row-id="${id}"]`)
      await expect(anchor).toBeInViewport()
      await older.click()
      await expect.poll(() => pages.length).toBe(count + 1)
      await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(1)
      await expect(anchor).toBeInViewport()
    }
    return { errors, pages, rows, scroller, older, prepend }
  }

  test("prepending older messages keeps the first loaded row in view", async ({ page }) => {
    const { errors, pages, rows, older, prepend } = await openHistory(page)
    const first = rows.at(-40)!.info.id
    await older.scrollIntoViewIfNeeded()
    await prepend(first)
    expect(pages).toEqual([
      { before: undefined, count: 40 },
      { before: first, count: 80 },
    ])
    await expect(page.locator('[data-component="toast"][data-variant="error"]')).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test("renders seeded timeline in order while paging through history", async ({ page }) => {
    test.skip(process.env.REDCODE_E2E_HEAVY !== "1", "run with REDCODE_E2E_HEAVY=1")
    test.setTimeout(240_000)
    const { errors, pages, rows, scroller, older, prepend } = await openHistory(page)
    const seenParts = new Set<string>()
    const seenRows = new Set<string>()
    const expected = rows.map((item) => ({
      id: item.info.id,
      parts: item.parts.map((part) => part.id).sort(),
    }))
    // 每次移动不足一屏，保留相邻样本的重叠区；在页面里采样，减少长列表的跨进程往返。
    for (let pageIndex = 0; pageIndex < 3; pageIndex++) {
      const windows = await scroller.evaluate(async (node) => {
        if (!(node instanceof HTMLElement)) throw new Error("Missing session viewport")
        const samples = []
        for (let step = 0; step < 180; step++) {
          await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
          const rect = node.getBoundingClientRect()
          const mounted = [...node.querySelectorAll<HTMLElement>('[data-slot="row"]')]
          const visible = (element: HTMLElement) => {
            const box = element.getBoundingClientRect()
            return box.bottom > rect.top && box.top < rect.bottom
          }
          // 一次生成多个文件时，交付面板本身就能占满整个视口。
          const deliveries = [...node.querySelectorAll<HTMLElement>('[data-component="turn-deliverables"]')]
          if (!mounted.some(visible) && !deliveries.some(visible))
            throw new Error(`Empty timeline at ${node.scrollTop}`)
          const forbidden = node.innerText.match(/Load details|Show earlier steps/)
          if (forbidden) throw new Error(`Unexpected placeholder: ${forbidden[0]}`)
          samples.push(
            mounted.map((row) => ({
              id: row.dataset.rowId!,
              parts: [...row.querySelectorAll<HTMLElement>('[data-part-id], [data-slot="reasoning-preview"]')].map(
                (part) => part.dataset.partId ?? part.textContent!,
              ),
            })),
          )
          if (node.scrollTop <= 1) return samples
          node.scrollBy({ top: -Math.ceil(node.clientHeight * 0.8), behavior: "instant" })
        }
        throw new Error(`Could not reach the top of the timeline at ${node.scrollTop}`)
      })
      for (const sample of windows) {
        const start = expected.findIndex(({ id }) => id === sample[0]!.id)
        expect(start).toBeGreaterThanOrEqual(0)
        expect(sample).toEqual(expected.slice(start, start + sample.length))
        for (const row of sample) {
          seenRows.add(row.id)
          for (const id of row.parts) seenParts.add(id)
        }
      }
      if (!(await older.count())) break
      await prepend(windows.at(-1)![0]!.id)
    }
    expect(pages).toEqual([
      { before: undefined, count: 40 },
      { before: rows.at(-40)!.info.id, count: 80 },
      { before: rows.at(-120)!.info.id, count: 24 },
    ])
    await expect(older).toHaveCount(0)
    expect(await scroller.evaluate((node) => node.scrollTop)).toBeLessThanOrEqual(1)
    await expect(scroller.locator('[data-slot="row"]').first()).toHaveAttribute("data-row-id", rows[0]!.info.id)
    expect([...seenRows].sort()).toEqual(rows.map((row) => row.info.id).sort())
    expect(seenParts.size).toBe(331)
    expect([...seenParts].sort()).toEqual([...fixture.expected.targetPartIDs].sort())
    await expect(page.locator('[data-component="toast"][data-variant="error"]')).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test("cached messages remain readable while version navigation loads on return", async ({ page }) => {
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    await openSource(page)
    const user = fixture.messages[fixture.sourceID]!.at(-2)!
    const row = page.locator(`${viewport} [data-row-id="${user.info.id}"]`)
    await expect(row).toContainText(user.parts[0]!.text!)
    await switchTarget(page)

    // 同时暂停消息刷新和版本读取，避免网络回包比缓存更早到达而误判。
    const messages = `/session/${fixture.sourceID}/message`
    const versions = `${messages}-versions`
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    await page.route(
      (url) => url.pathname === messages || url.pathname === versions,
      async (route) => {
        await gate
        if (new URL(route.request().url()).pathname === messages) return route.fallback()
        return json(route, [
          {
            current: user.info.id,
            versions: [
              { messageID: "msg_earlier", timeCreated: 1 },
              { messageID: user.info.id, timeCreated: 2 },
            ],
          },
        ])
      },
    )
    try {
      await Promise.all([
        page.waitForRequest((request) => new URL(request.url()).pathname === messages),
        page.waitForRequest((request) => new URL(request.url()).pathname === versions),
        page
          .locator(`a[href="${sessionRoute(fixture.sourceID)}"]`)
          .filter({ hasText: fixture.expected.sourceTitle })
          .first()
          .click(),
      ])
      await expect(row).toBeInViewport()
      await expect(row).toContainText(user.parts[0]!.text!)
      await expect(row.locator('[data-slot="versions"]')).toHaveCount(0)
      await expect(page.locator(`${reader} textarea[data-slot="draft"]`)).toBeVisible()
    } finally {
      release()
    }
    await expect(row.locator('[data-action="version-prev"]')).toBeEnabled()
  })

  test("an inline image preview fits the picture rather than filling the desktop", async ({ page }, info) => {
    const errors = trackPageErrors(page)
    await page.setViewportSize({ width: 2560, height: 1400 })
    await page.emulateMedia({ colorScheme: "dark" })
    await page.addInitScript(() => {
      const sky = '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><rect width="1" height="1" fill="#423c63"/></svg>'
      localStorage.setItem("RedCode.media.dat:settings.media.v1", JSON.stringify({ chatBackground: "data:image/svg+xml," + encodeURIComponent(sky) }))
    })
    const url = await page.evaluate(() => {
      const canvas = document.createElement("canvas")
      canvas.width = 922
      canvas.height = 686
      const ctx = canvas.getContext("2d")!
      ctx.fillStyle = "#204357"
      ctx.fillRect(0, 0, canvas.width, canvas.height)
      ctx.fillStyle = "white"
      ctx.font = "32px monospace"
      ctx.fillText("922 × 686", 36, 60)
      return canvas.toDataURL()
    })
    const messageID = fixture.messages[fixture.sourceID].at(-2)!.info.id
    const file = { id: "prt_inline", type: "file", sessionID: fixture.sourceID, messageID, filename: "image.png", mime: "image/png", url }
    await mockRedCodeServer(page, {
      ...fixture,
      pageMessages: (id, limit, before) => {
        const data = pageMessages(id, limit, before)
        return { ...data, items: data.items.map(item => item.info.id === messageID ? { ...item, parts: [...item.parts, file] } : item) }
      },
    })
    await openSource(page)
    const row = page.locator(`[data-row-id="${messageID}"]`)
    await row.locator('[data-action="preview-attachment"]').click()
    await row.locator('[data-action="enlarge-attachment"]').click()
    const dialog = page.getByRole("dialog", { name: file.filename })
    const image = dialog.locator("img")
    await image.evaluate((node: HTMLImageElement) => node.decode())
    await expect(image).toHaveCSS("width", "922px")
    const frame = (await dialog.boundingBox())!
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("image-desktop.png") })
    expect(frame.width).toBe(924)
    expect(frame.x + frame.width / 2).toBeCloseTo(1280, 0)
    expect(frame.y + frame.height / 2).toBeCloseTo(700, 0)
    expect((await dialog.locator(".image-dialog-stage").boundingBox())!.height).toBe(688)
    await image.dblclick()
    await expect(image).toHaveCSS("width", "1844px")
    expect(await dialog.boundingBox()).toEqual(frame)
    await dialog.locator('[data-action="image-fit"]').click()
    await page.emulateMedia({ colorScheme: "light" })
    await page.setViewportSize({ width: 390, height: 720 })
    await expect.poll(async () => (await image.boundingBox())!.width).toBeLessThan(390)
    await expect(dialog.locator('[data-action="image-fit"]')).toBeInViewport()
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("image-narrow.png") })
    await page.setViewportSize({ width: 1920, height: 1080 })
    await expect(image).toHaveCSS("width", "922px")
    await page.mouse.click(30, 30)
    await expect(dialog).toHaveCount(0)
    expect(errors).toEqual([])
  })

  test("a read thumbnail opens a zoomable original without moving the transcript", async ({ page }, info) => {
    const source = fixture.messages[fixture.sourceID].at(-1)!
    const partID = "prt_smoke_image_attachment"
    const filename = "Captured screenshot"
    const toolImage = {
      id: partID,
      sessionID: fixture.sourceID,
      messageID: source.info.id,
      type: "tool",
      tool: "read",
      callID: "call_smoke_image",
      state: {
        status: "completed",
        title: "Read image",
        input: { filePath: "capture.png" },
        output: "Image read successfully",
        metadata: {},
        time: { start: 1, end: 2 },
        attachments: [{ type: "file", mime: "image/png", filename, url: "redcode-attachment:0" }],
      },
    }
    await mockRedCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages: (id, limit, before) => {
        const messages = pageMessages(id, limit, before)
        return {
          ...messages,
          items: messages.items.map((item) =>
            item.info.id === source.info.id ? { ...item, parts: [...item.parts, toolImage] } : item,
          ),
        }
      },
    })
    const requests: (string | null)[] = []
    // A contact sheet like the multi-frame captures inspected by the read tool.
    const [thumbnailPNG, originalPNG] = await page.evaluate(() => [0.25, 1].map((scale) => {
      const canvas = document.createElement("canvas")
      canvas.width = 1920 * scale
      canvas.height = 2160 * scale
      const context = canvas.getContext("2d")!
      context.scale(scale, scale)
      context.font = "64px monospace"
      for (let n = 0; n < 8; n++) {
        const x = 960 * (n % 2)
        const y = 540 * Math.floor(n / 2)
        context.fillStyle = n % 3 ? "#195954" : "#204357"
        context.fillRect(x, y, 960, 540)
        context.fillStyle = "#fff"
        context.fillText("Frame " + (n + 1), x + 40, y + 96)
      }
      return canvas.toDataURL().split(",")[1]!
    }))
    await page.route(new RegExp(`/part/${partID}/attachment/0(?:\\?|$)`), async (route) => {
      const variant = new URL(route.request().url()).searchParams.get("variant")
      requests.push(variant)
      const png = Buffer.from(variant ? thumbnailPNG! : originalPNG!, "base64")
      await route.fulfill({ body: png, contentType: "image/png", headers: { "access-control-allow-origin": "*" } })
    })
    await openSource(page)
    const tool = page.locator(`${viewport} [data-slot="tool"][data-part-id="${partID}"]`)
    await tool.locator("button[aria-expanded]").click()
    const file = tool.locator('[data-slot="file"]').filter({ hasText: filename })
    await expect(file).toBeVisible()
    expect(requests).toEqual([])
    await file.locator('[data-action="preview-attachment"]').click()
    const image = file.locator('[data-slot="attachment-preview"]')
    await expect(image).toHaveAttribute("src", /^blob:/)
    await expect(image).toHaveJSProperty("naturalWidth", 480)
    const thumbnail = await image.getAttribute("src")
    expect(requests).toEqual(["thumbnail"])
    await image.scrollIntoViewIfNeeded()
    const scroll = () => tool.evaluate((el) => [
      el.closest('[data-slot="viewport"]')!.scrollTop,
      el.querySelector(".session-reader-fold-body")!.scrollTop,
    ])
    const before = await scroll()
    await image.click()
    const dialog = page.getByRole("dialog", { name: filename })
    const original = dialog.locator("img")
    await expect(original).toHaveJSProperty("naturalWidth", 1920)
    expect(requests).toEqual(["thumbnail", null])
    const box = async () => (await original.boundingBox())!
    await expect.poll(async () => (await box()).height).toBeGreaterThan(320)
    const fitted = await box()
    expect(fitted.height).toBeLessThan(page.viewportSize()!.height)
    if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("image-fit.png") })

    await dialog.locator('[data-action="image-actual"]').click()
    expect((await box()).width).toBeCloseTo(1920, 1)
    const center = await dialog.locator(".image-dialog-stage").boundingBox()
    const x = center!.x + center!.width * 0.6
    const y = center!.y + center!.height * 0.4
    const actual = await box()
    await page.mouse.move(x, y)
    await page.mouse.wheel(0, -100)
    await expect.poll(async () => (await box()).width).toBeGreaterThan(actual.width)
    const zoomed = await box()
    expect((x - zoomed.x) / zoomed.width).toBeCloseTo((x - actual.x) / actual.width, 3)
    expect((y - zoomed.y) / zoomed.height).toBeCloseTo((y - actual.y) / actual.height, 3)
    await page.mouse.down()
    await page.mouse.move(x - 80, y + 100, { steps: 4 })
    await page.mouse.up()
    expect((await box()).x).toBeCloseTo(zoomed.x - 80, 0)
    expect((await box()).y).toBeCloseTo(zoomed.y + 100, 0)
    await dialog.locator('[data-action="image-fit"]').click()
    expect((await box()).height).toBeCloseTo(fitted.height, 0)
    await original.dblclick()
    expect((await box()).width).toBeCloseTo(1920, 1)
    await dialog.locator('[data-action="zoom-in"]').click()
    await expect(dialog.locator('[data-slot="image-scale"]')).toHaveText("125%")
    await dialog.locator('[data-action="zoom-out"]').click()
    await expect(dialog.locator('[data-slot="image-scale"]')).toHaveText("100%")
    await page.keyboard.press("Escape")
    await expect(dialog).toHaveCount(0)
    await expect(file.locator('[data-action="enlarge-attachment"]')).toBeFocused()
    await expect(image).toHaveAttribute("src", thumbnail!)
    expect(await scroll()).toEqual(before)
    expect(requests).toEqual(["thumbnail", null])
  })

  test("removing a document reference preserves the draft and an empty mention picker lets Enter send it", async ({
    page,
  }) => {
    await mockRedCodeServer(page, { ...fixture, pageMessages })
    const path = `/session/${fixture.sourceID}/prompt_async`
    await page.route(
      (url) => url.pathname === path,
      (route) => json(route, {}),
    )
    await page.route(
      (url) => url.pathname === "/find/file",
      (route) => {
        const query = new URL(route.request().url()).searchParams.get("query")
        return json(route, query === "plan" ? ["docs/plan.md"] : [])
      },
    )
    await openSource(page)
    const editor = page.locator(`${reader} textarea[data-slot="draft"]`)
    await editor.fill("@plan")
    await page.locator('[data-item-id="docs/plan.md"]').click()
    await editor.fill("Keep my draft")
    const reference = page.locator('[data-slot="attachment"]').filter({ hasText: "plan.md" })
    await reference.locator('[data-action="remove-attachment"]').press("Enter")
    await expect(reference).toHaveCount(0)
    await expect(editor).toHaveValue("Keep my draft")
    await editor.press("End")
    await page.keyboard.insertText(" @missing-reference-for-smoke")
    await expect(page.locator('[data-slot="composer-completion-empty"]')).toHaveText("No matching files.")
    const sent = page.waitForRequest((r) => new URL(r.url()).pathname === path && r.method() === "POST")
    await editor.press("Enter")
    const { parts } = (await sent).postDataJSON()
    expect(parts).toHaveLength(1)
    expect(parts[0]).toMatchObject({ type: "text", text: "Keep my draft @missing-reference-for-smoke" })
  })
})
