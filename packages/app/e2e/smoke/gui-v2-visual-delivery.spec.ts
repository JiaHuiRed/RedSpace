import { expect, test } from "@playwright/test"
import { mockRedCodeServer } from "../utils/mock-server"
import { fixture, pageMessages } from "./session-timeline.fixture"

const session = fixture.sessions[0]!
const route = `/v2.html#code/${session.projectID}/${session.id}`
const mock = (page: Parameters<typeof mockRedCodeServer>[0]) => mockRedCodeServer(page, { ...fixture, pageMessages })

async function images(page: Parameters<typeof mockRedCodeServer>[0]) {
  await page.goto("about:blank")
  return page.evaluate(() =>
    ["#8068b3", "#415a78"].map((color, index) => {
      const canvas = document.createElement("canvas")
      canvas.width = 640
      canvas.height = 400
      const ctx = canvas.getContext("2d")!
      ctx.fillStyle = "#181727"
      ctx.fillRect(0, 0, 640, 400)
      ctx.fillStyle = "#25213c"
      ctx.fillRect(20, 20, 600, 360)
      ctx.fillStyle = "#f5edff"
      ctx.font = "bold 28px system-ui"
      ctx.fillText("RedSpace  /  Workspace picker", 50, 78)
      ctx.font = "18px system-ui"
      ctx.fillStyle = "#c2b7d5"
      ctx.fillText("Recent projects", 50, 117)
      ctx.fillStyle = color
      ctx.roundRect(50, 142, index ? 305 : 515, 50, 10)
      ctx.fill()
      ctx.fillStyle = "#fff"
      ctx.fillText("SuperRedMon", 70, 175)
      ctx.fillText("Browse projects", 50, 254)
      return canvas.toDataURL("image/jpeg", 0.8).split(",")[1]!
    }),
  )
}

test("explicit local previews use lazy thumbnail requests; original is opened only on click", async ({
  page,
}, info) => {
  const content = await images(page)
  const items = structuredClone(pageMessages(session.id, 2).items)
  const final = items.at(-1)!
  final.parts = [
    {
      id: "prt_visual_final",
      sessionID: session.id,
      messageID: final.info.id,
      type: "text",
      text: "这里是工作区选择器的改前改后。\n\n![改前](docs/Visual/before.jpg)\n\n![改后](docs/Visual/after.jpg)\n\n![外部](https://example.invalid/pixel.png)\n\n```md\n![示例](example.jpg)\n```",
    },
  ]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  const reads: [string | null, string | null][] = []
  await page.route(
    (url) => url.pathname === "/file/content",
    (r) => {
      const url = new URL(r.request().url())
      const path = url.searchParams.get("path")
      reads.push([path, url.searchParams.get("variant")])
      return r.fulfill({
        json: {
          type: "binary",
          mimeType: "image/jpeg",
          encoding: "base64",
          content: content[path?.includes("after") ? 1 : 0],
        },
      })
    },
  )
  const external: string[] = []
  page.on("request", (r) => {
    if (r.url().includes("example.invalid")) external.push(r.url())
  })
  await page.goto(route)
  const gallery = page.locator('[data-component="visual-deliveries"]')
  await expect(gallery.locator("img")).toHaveCount(2)
  await expect(gallery.getByRole("button", { name: "改前" })).toBeVisible()
  expect(reads.sort()).toEqual([
    ["docs/Visual/after.jpg", "thumbnail"],
    ["docs/Visual/before.jpg", "thumbnail"],
  ])
  expect(external).toEqual([])
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("visual-deliveries.png") })
  await gallery.getByRole("button", { name: "改后" }).click()
  await expect(page.locator('[data-slot="file-image"] img')).toBeVisible()
  expect(reads.at(-1)).toEqual(["docs/Visual/after.jpg", null])
})

test("absolute image links in a saved reply preview the original from the matching project only on click", async ({
  page,
}, info) => {
  const items = structuredClone(pageMessages(session.id, 2).items)
  const final = items.at(-1)!
  final.parts = [{
    id: "prt_image_links", sessionID: session.id, messageID: final.info.id, type: "text",
    text: `[查看十二张实机效果图](F:/Game/Art/docs/sky%20rain.webp)\n\n[查看实际对白](${fixture.directory}/.redcode/temp/dialog.png)`,
  }]
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items }) })
  const other = { ...fixture.project, id: "proj_art", worktree: "F:\\Game\\Art" }
  await page.route((url) => url.pathname === "/project", (r) => r.fulfill({ json: [fixture.project, other] }))
  const reads: (string | null)[][] = []
  const images = await page.evaluate(() => {
    const canvas = document.createElement("canvas")
    canvas.width = 2160
    canvas.height = 1620
    const ctx = canvas.getContext("2d")!
    for (let i = 0; i < 12; i++) {
      ctx.fillStyle = `hsl(${190 + i * 8} 65% ${45 + i * 2}%)`
      ctx.fillRect(i % 3 * 720, Math.floor(i / 3) * 405, 716, 401)
    }
    const webp = canvas.toDataURL("image/webp").split(",")[1]
    canvas.width = 320
    canvas.height = 180
    ctx.fillRect(0, 0, 320, 180)
    return { webp, png: canvas.toDataURL().split(",")[1] }
  })
  await page.route((url) => url.pathname === "/file/content", (r) => {
    const query = new URL(r.request().url()).searchParams
    reads.push([query.get("directory"), query.get("path"), query.get("variant")])
    const format = query.get("path")?.endsWith(".webp") ? "webp" : "png"
    return r.fulfill({ json: { type: "text", encoding: "base64", mimeType: `image/${format}`, content: images[format] } })
  })
  await page.goto(route)
  const link = page.getByText("查看十二张实机效果图", { exact: true })
  const preview = page.locator('.gui-v2-side [data-slot="file-image"] img')
  await expect(link).toBeVisible()
  await expect(preview).toHaveCount(0)
  expect(reads).toEqual([])
  await link.click()
  await expect(preview).toBeVisible()
  await expect.poll(() => preview.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(2160)
  expect(reads).toEqual([[other.worktree, "docs/sky rain.webp", null]])
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("absolute-image.png") })
  await page.getByRole("link", { name: "查看实际对白" }).press("Enter")
  await expect.poll(() => preview.evaluate((el: HTMLImageElement) => el.naturalWidth)).toBe(320)
  expect(reads.at(-1)).toEqual([fixture.directory, ".redcode/temp/dialog.png", null])
  expect(new URL(page.url()).hash).toBe(route.slice(route.indexOf("#")))
})

test("freezing preserves the selected frame, annotation appends to draft, then compare uses a new frame", async ({
  page,
}, info) => {
  const jpeg = await images(page)
  await page.setViewportSize({ width: 1440, height: 900 })
  await mock(page)
  let revision = 1
  let sends = 0
  await page.route(
    (url) => url.pathname.endsWith("/webqa-preview"),
    (r) => {
      const url = new URL(r.request().url())
      const after = Number(url.searchParams.get("after"))
      return r.fulfill({
        json: {
          snapshot: {
            run: "demo",
            revision,
            active: true,
            location: "http://localhost:5173/",
            ...(after !== revision && { jpeg: jpeg[Math.min(revision - 1, 1)] }),
          },
        },
      })
    },
  )
  page.on("request", (r) => {
    if (r.url().includes("/prompt_async")) sends++
  })
  await page.goto(route)
  const pane = page.getByRole("complementary", { name: "Live browser" })
  const live = pane.getByRole("img", { name: "Live browser" })
  await expect(live).toBeVisible()
  await expect.poll(() => live.evaluate((n) => (n as HTMLImageElement).naturalWidth)).toBe(640)
  const draft = page.locator('textarea[data-slot="draft"]')
  await draft.fill("Keep the recent workspace layout.")
  await pane.getByRole("button", { name: "Freeze and annotate" }).click()
  const selection = pane.locator('[data-component="visual-selection"]')
  const bounds = (await selection.boundingBox())!
  await page.mouse.move(bounds.x + bounds.width * 0.08, bounds.y + bounds.height * 0.33)
  await page.mouse.down()
  await page.mouse.move(bounds.x + bounds.width * 0.9, bounds.y + bounds.height * 0.52)
  await page.mouse.up()
  await pane.getByRole("textbox").fill("Make the row narrower.")
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("webqa-annotation.png") })
  revision = 2
  await expect(selection.locator("img")).toHaveAttribute("src", `data:image/jpeg;base64,${jpeg[0]}`)
  await pane.getByRole("button", { name: "Add annotation and image to draft" }).click()
  await expect(draft).toHaveValue(/Keep the recent workspace layout\.[\s\S]*localhost:5173[\s\S]*Make the row narrower/)
  await expect(page.getByText("webqa-before.jpg", { exact: true })).toBeVisible()
  expect(sends).toBe(0)
  await expect(live).toHaveAttribute("src", `data:image/jpeg;base64,${jpeg[1]}`)
  await expect.poll(() => live.evaluate((n) => (n as HTMLImageElement).naturalWidth)).toBe(640)
  await pane.getByRole("button", { name: "Compare with current view" }).click()
  const comparison = pane.locator('[data-component="visual-comparison"]')
  await expect(comparison.getByRole("img", { name: "Before" })).toHaveAttribute(
    "src",
    `data:image/jpeg;base64,${jpeg[0]}`,
  )
  await expect(comparison.getByRole("img", { name: "After" })).toHaveAttribute(
    "src",
    `data:image/jpeg;base64,${jpeg[1]}`,
  )
  if (process.env.REDCODE_E2E_CAPTURE_VISUAL) await page.screenshot({ path: info.outputPath("webqa-comparison.png") })
})

test("only an explicitly requested finished Visual draft opens automatically in the sandbox", async ({ page }) => {
  const jpeg = (await images(page))[0]
  await page.addInitScript(() => {
    const fetch = window.fetch.bind(window)
    window.fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input, location.href)
      if (url.pathname !== "/global/event") return fetch(input, init)
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          Object.assign(window, {
            emitVisualTest: (event: unknown) =>
              controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`)),
          })
        },
      })
      return Promise.resolve(new Response(stream, { headers: { "content-type": "text/event-stream" } }))
    }
  })
  const base = structuredClone(pageMessages(session.id, 2).items)
  const oldReply = base.at(-1)!
  oldReply.parts.push({
    id: "prt_old_html",
    messageID: oldReply.info.id,
    sessionID: session.id,
    type: "tool",
    tool: "write",
    callID: "call_old",
    state: {
      status: "completed",
      input: {},
      output: "",
      title: "Old",
      metadata: { filepath: `${session.directory}/docs/Visual/old.html` },
      time: { start: 1, end: 2 },
    },
  })
  await mockRedCodeServer(page, { ...fixture, pageMessages: () => ({ items: base }) })
  const api = (path: string) => (url: URL) => url.pathname === path
  await page.route(api(`/session/${session.id}/webqa-preview`), (r) =>
    r.fulfill({
      json: {
        snapshot: { run: "demo", revision: 1, active: false, location: "http://localhost:5173/", jpeg },
      },
    }),
  )
  const html = "<!doctype html><html><body><h1>Prototype ready</h1><button>Adjust</button></body></html>"
  let fetched: string[] = []
  await page.route(api("/file/content"), (r) => {
    fetched.push(new URL(r.request().url()).searchParams.get("path")!)
    return r.fulfill({ json: { type: "text", content: html } })
  })
  let sent: { messageID: string; parts: { type: string; filename?: string; text?: string }[] } | undefined
  await page.route(api(`/session/${session.id}/prompt_async`), async (r) => {
    sent = r.request().postDataJSON()
    return r.fulfill({ status: 204 })
  })
  await page.goto(route)
  const pane = page.getByRole("complementary", { name: "Live browser" })
  await expect
    .poll(() =>
      pane.getByRole("img", { name: "Live browser" }).evaluate((img) => (img as HTMLImageElement).naturalWidth),
    )
    .toBe(640)
  expect(fetched).toEqual([])
  await pane.getByRole("button", { name: "Freeze and annotate" }).click()
  const box = (await pane.locator('[data-component="visual-selection"]').boundingBox())!
  await page.mouse.move(box.x + 20, box.y + 20)
  await page.mouse.down()
  await page.mouse.move(box.x + 100, box.y + 60)
  await page.mouse.up()
  await pane.getByRole("textbox").fill("Sketch another layout.")
  await pane.getByRole("button", { name: "Draft a Visual prototype request" }).click()
  await expect(page.getByText("webqa-before.jpg", { exact: true })).toBeVisible()
  await page.locator('[data-action="send-message"]').click()
  await expect.poll(() => !!sent).toBe(true)
  expect(sent?.parts).toEqual(
    expect.arrayContaining([expect.objectContaining({ type: "file", filename: "webqa-before.jpg" })]),
  )
  const emit = (type: string, properties: unknown) =>
    page.evaluate(
      ({ directory, type, properties }) => {
        ;(window as unknown as { emitVisualTest: (event: unknown) => void }).emitVisualTest({
          directory,
          payload: { type, properties },
        })
      },
      { directory: session.directory, type, properties },
    )
  const user = { ...base[0]!.info, id: sent!.messageID, time: { created: Date.now() } }
  const assistant = {
    ...base.at(-1)!.info,
    id: "msg_visual_done",
    parentID: user.id,
    time: { created: Date.now() + 1, completed: Date.now() + 2 },
  }
  const parts = [
    {
      id: "prt_visual_html",
      messageID: assistant.id,
      sessionID: session.id,
      type: "tool",
      tool: "write",
      callID: "call_visual",
      state: {
        status: "completed",
        input: {},
        output: "",
        title: "Prototype",
        metadata: { filepath: `${session.directory}/docs/Visual/new.html` },
        time: { start: 1, end: 2 },
      },
    },
  ]
  const receipt = {
    info: user,
    parts: sent!.parts.map((p, i) => ({ ...p, id: `prt_visual_user_${i}`, messageID: user.id, sessionID: session.id })),
  }
  base.push(receipt as (typeof base)[number], { info: assistant, parts })
  await emit("message.updated", { info: user })
  for (const part of receipt.parts) await emit("message.part.updated", { part })
  await emit("message.updated", {
    info: { ...assistant, time: { created: assistant.time.created }, finish: undefined },
  })
  await emit("message.part.updated", { part: parts[0] })
  await emit("message.updated", { info: assistant })
  const htmlPane = page.getByRole("complementary", { name: "HTML preview" })
  await expect(htmlPane.locator("iframe")).toHaveAttribute("sandbox", "allow-scripts")
  await expect(htmlPane.frameLocator("iframe").getByRole("heading", { name: "Prototype ready" })).toBeVisible()
  expect(fetched).toEqual(["docs/Visual/new.html"])
})
