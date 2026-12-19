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
  test.setTimeout(240_000)

  test("renders seeded timeline in order while paging through history", async ({ page }) => {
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
      const count = pages.length
      const id = windows.at(-1)![0]!.id
      const anchor = scroller.locator(`[data-row-id="${id}"]`)
      await expect(anchor).toBeInViewport()
      await older.click()
      await expect.poll(() => pages.length).toBe(count + 1)
      await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(1)
      await expect(anchor).toBeInViewport()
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

  test("requests visible tool thumbnails and opens originals on click", async ({ page }) => {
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
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l9sAAAAASUVORK5CYII=",
      "base64",
    )
    await page.route(new RegExp(`/part/${partID}/attachment/0(?:\\?|$)`), async (route) => {
      requests.push(new URL(route.request().url()).searchParams.get("variant"))
      await route.fulfill({ body: png, contentType: "image/png", headers: { "access-control-allow-origin": "*" } })
    })
    await openSource(page)
    const tool = page.locator(`${viewport} [data-slot="tool"][data-part-id="${partID}"]`)
    await tool.locator("button[aria-expanded]").click()
    const file = tool.locator('[data-slot="file"]').filter({ hasText: filename })
    await expect(file).toBeVisible()
    expect(requests).toEqual([])
    await file.locator('[data-action="preview-attachment"]').click()
    const image = file.getByRole("img", { name: filename })
    await expect(image).toHaveAttribute("src", /^blob:/)
    await expect(image).toHaveJSProperty("naturalWidth", 1)
    const thumbnail = await image.getAttribute("src")
    expect(requests).toEqual(["thumbnail"])
    await file.locator('[data-action="original-attachment"]').click()
    await expect(image).not.toHaveAttribute("src", thumbnail!)
    await expect(image).toHaveAttribute("src", /^blob:/)
    await expect(image).toHaveJSProperty("naturalWidth", 1)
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

  test("removing a quote keeps the draft and an empty mention picker does not swallow Enter", async ({ page }) => {
    test.skip(true, "V2 主输入框没有整条消息引用芯片和移除后焦点回送；上方另测可移除的文档引用和空 @ 列表。")
    await mockRedCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
    })
    const promptURL = new RegExp("/session/" + fixture.sourceID + "/prompt_async$")
    const headers = { "access-control-allow-origin": "*" }
    await page.route(promptURL, (route) => route.fulfill({ status: 204, headers }))
    await page.route(/\/find\/file(\?|$)/, (route) => route.fulfill({ json: [], headers }))
    await openSource(page)

    const editor = page.locator('[data-component="prompt-input"]')
    await editor.fill("Keep my draft")
    const row = page.locator('[data-timeline-row="UserMessage"]').last()
    // 261123 Red 历史首屏仍可能调整滚动位置，用户行移出指针会卸载悬停按钮。
    await expect(async () => {
      await row.hover({ timeout: 2000 })
      await row.locator('[data-action="quote-row"]').click({ timeout: 2000 })
    }).toPass({ timeout: 10_000 })
    await expect(editor.locator('[data-type="quote"]')).toBeVisible()
    await expect(editor).toBeFocused()
    await editor.getByRole("button", { name: "Remove quote" }).press("Enter")
    await expect(editor).toHaveText("Keep my draft")
    await expect(editor).toBeFocused()

    await editor.press("End")
    await page.keyboard.insertText(" @missing-reference-for-smoke")
    await expect(page.getByText("No matching results")).toBeVisible()
    const sent = page.waitForRequest((request) => promptURL.test(request.url()) && request.method() === "POST")
    await editor.press("Enter")
    const body = (await sent).postDataJSON()
    expect(body.parts).toHaveLength(1)
    expect(body.parts[0]).toMatchObject({ type: "text", text: "Keep my draft @missing-reference-for-smoke" })
  })

  test("a selection spanning two messages is not sent as a whole-message quote", async ({ page }) => {
    test.skip(true, "V2 主时间线没有跨消息选区引用入口或来源标记；侧聊的引用仅取该侧聊回复的纯文本。")
    await mockRedCodeServer(page, {
      sessions: fixture.sessions,
      provider: fixture.provider,
      directory: fixture.directory,
      project: fixture.project,
      pageMessages,
    })
    const promptURL = new RegExp("/session/" + fixture.sourceID + "/prompt_async$")
    await page.route(promptURL, (route) =>
      route.fulfill({ status: 204, headers: { "access-control-allow-origin": "*" } }),
    )
    await openSource(page)

    const user = '[data-slot="user-message-text"]'
    const assistant = '[data-slot="text-part-body"] p'
    await expect(page.locator(user).last()).toBeVisible()
    await expect(page.locator(assistant).last()).toBeVisible()
    const selected = await page.evaluate(
      ({ user, assistant }) => {
        const start = [...document.querySelectorAll(user)].at(-1)!
        const end = [...document.querySelectorAll(assistant)].at(-1)!
        const range = new Range()
        range.setStart(start, 0)
        range.setEnd(end, end.childNodes.length)
        window.getSelection()!.removeAllRanges()
        window.getSelection()!.addRange(range)
        end.dispatchEvent(new MouseEvent("mouseup", { bubbles: true }))
        return { user: start.textContent?.trim(), assistant: end.textContent?.trim() }
      },
      { user, assistant },
    )
    await page.locator('[data-action="quote-selection"]').click()
    const editor = page.locator('[data-component="prompt-input"]')
    await expect(editor.locator('[data-type="quote"]')).toBeVisible()

    const sent = page.waitForRequest((request) => promptURL.test(request.url()) && request.method() === "POST")
    await editor.press("Enter")
    const { parts } = (await sent).postDataJSON()
    const text = parts[0].text
    expect(text).toContain("来源不可定位")
    expect(text).not.toContain("整条消息")
    expect(text).toContain(selected.user?.split("\n")[0])
    expect(text).toContain(selected.assistant)
  })
})
