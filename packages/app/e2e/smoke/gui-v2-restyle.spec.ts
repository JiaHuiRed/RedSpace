import { expect, test, type Page } from "@playwright/test"
import { trackPageErrors } from "../utils/errors"
import { mockRedCodeServer } from "../utils/mock-server"
import { sessionEvents } from "../utils/session-events"
import { createRenderingBaseline } from "./session-timeline.fixture"

const row = '[data-slot="row"][data-row-id]'
const frames = (page: Page) => page.evaluate(() =>
  new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))

// Map backend IDs *before* acting: new Markdown nodes aren't old content. Counting
// UpdateLayoutTree events alone can't distinguish one updated button from the whole history.
async function trace(page: Page, label: string, tail: string, act: () => Promise<void>) {
  await frames(page)
  const cdp = await page.context().newCDPSession(page)
  const { root } = await cdp.send("DOM.getDocument", { depth: -1, pierce: true })
  const nodes = new Map<number, string>()
  function visit(node: typeof root, owner?: string) {
    const attrs = node.attributes ?? []
    const index = attrs.indexOf("data-row-id")
    if (index !== -1 && attrs[attrs.indexOf("data-slot") + 1] === "row") owner = attrs[index + 1]
    if (owner && node.nodeType === 1) nodes.set(node.backendNodeId, owner)
    for (const child of node.children ?? []) visit(child, owner)
  }
  visit(root)
  const mounted = new Set(nodes.values())
  expect(mounted.has(tail)).toBe(true)
  expect(mounted.size).toBeGreaterThan(3)
  const hits = new Set<string>()
  const elements = new Set<number>()
  let resolutions = 0
  let layouts = 0
  cdp.on("Tracing.dataCollected", ({ value }) => {
    for (const event of value) {
      if (event.name === "Layout" && event.ph === "X") layouts++
      if (event.name !== "StyleResolver::ResolveStyle") continue
      const data = (event.args as unknown as { data?: { nodeId: number; pseudoId?: number } })?.data
      if (!data || data.pseudoId) continue
      const id = nodes.get(data.nodeId)
      if (!id || id === tail) continue
      hits.add(id)
      elements.add(data.nodeId)
      resolutions++
    }
  })
  await cdp.send("Tracing.start", {
    transferMode: "ReportEvents",
    traceConfig: {
      excludedCategories: ["*"],
      includedCategories: ["devtools.timeline", "disabled-by-default-devtools.timeline.invalidationTracking"],
    },
  })
  const clock = await page.evaluateHandle(() => {
    const times: number[] = []
    const tick = (time: number) => {
      times.push(time)
      handle = requestAnimationFrame(tick)
    }
    let handle = requestAnimationFrame(tick)
    return () => {
      cancelAnimationFrame(handle)
      return times.slice(1).map((t, i) => Math.round((t - times[i]) * 10) / 10)
    }
  })
  try {
    await frames(page)
    await act()
    await frames(page)
  } finally {
    const gaps = await clock.evaluate((stop) => stop())
    await clock.dispose()
    const done = new Promise<boolean>((resolve) =>
      cdp.once("Tracing.tracingComplete", (info) => resolve(!!info.dataLossOccurred)))
    await cdp.send("Tracing.end")
    const dropped = await done
    await cdp.detach()
    expect(dropped).toBe(false)
    expect(gaps.length).toBeGreaterThan(0)
    console.log(`[v2-restyle] ${label}`, JSON.stringify({
      mounted: mounted.size, older: hits.size, elements: elements.size, resolutions, layouts,
      maxFrameMs: Math.max(...gaps), sample: [...hits].slice(0, 4),
    }))
  }
  return { hits, elements: elements.size, resolutions }
}

test("long reader keeps old messages out of unrelated style resolution", async ({ page }) => {
  test.skip(process.env.REDCODE_E2E_HEAVY !== "1", "run with REDCODE_E2E_HEAVY=1")
  const errors = trackPageErrors(page)
  const fixture = createRenderingBaseline("manyTurns")
  const { expected, messages, sessionID } = fixture.sample
  const emit = await sessionEvents(page, fixture.directory)
  if (process.env.REDCODE_E2E_NATIVE_CONTROL === "1")
    await page.addInitScript(() => localStorage.setItem("redcode:native-timeline", "1"))
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.emulateMedia({ reducedMotion: "reduce" })
  const last = messages.at(-1)!
  const tail = last.info.id
  last.info.time = { created: (last.info.time as { created: number }).created }
  last.info.finish = undefined
  await mockRedCodeServer(page, fixture)
  await page.goto(`/v2.html#code/${fixture.project.id}/${sessionID}`)
  const viewport = page.locator('main [data-component="session-reader"] [data-slot="viewport"]')
  const draft = page.locator('main textarea[data-slot="draft"]')
  await expect(viewport.getByText(expected.tailText, { exact: true })).toBeInViewport({ timeout: 30_000 })
  await page.evaluate(() => document.fonts.ready)
  await draft.focus()
  await frames(page)
  // Positive control: a Chromium trace format change must not silently turn everything green.
  const probe = viewport.locator(row).first()
  const id = await probe.getAttribute("data-row-id")
  const control = await trace(page, "control", tail, () => probe.evaluate((el) => {
    el.style.outlineOffset = "3px"
  }))
  expect([...control.hits]).toEqual([id])
  await probe.evaluate((el) => el.style.removeProperty("outline-offset"))
  const measure = async (label: string, action: () => Promise<void>) => {
    const { hits } = await trace(page, label, tail, action)
    expect.soft([...hits], label).toEqual([])
  }
  await measure("key", () => draft.press("x"))
  await expect(draft).toHaveValue("x")
  // The main textarea has fixed rows. A shell draft reveals the intent strip and grows the composer without sending.
  const height = () => viewport.evaluate((el) => el.clientHeight)
  const before = await height()
  await measure("grow", () => draft.fill("!git status"))
  expect(await height()).toBeLessThan(before)
  await draft.fill("")
  await measure("delta", async () => {
    await emit({ type: "message.part.delta", properties: {
      sessionID, messageID: tail, partID: expected.tailPartID, field: "text", delta: "\n\nstream-marker",
    } })
    await expect(viewport.getByText("stream-marker", { exact: true })).toBeInViewport()
  })
  await page.locator('[data-action="rail-flight"]').click()
  // The handle mounts before the lazy pane registers its styles and sets document.lang.
  await expect(page.locator('[data-component="flight-recorder-pane"]')).toBeVisible()
  const handle = page.locator('.gui-v2-side > [data-component="resize-handle"]')
  await expect(handle).toBeVisible()
  await frames(page)
  const box = (await handle.boundingBox())!
  const width = () => viewport.evaluate((el) => el.clientWidth)
  const initial = await width()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  // The shared handle disables body text selection for the gesture. Allow at
  // most one pass per element at each boundary, never one per pointer move.
  const down = await trace(page, "press", tail, () => page.mouse.down())
  expect.soft(down.resolutions).toBe(down.elements)
  await measure("drag", () => page.mouse.move(box.x - 85, box.y + box.height / 2, { steps: 6 }))
  const up = await trace(page, "release", tail, () => page.mouse.up())
  expect.soft(up.resolutions).toBe(up.elements)
  expect(await width()).toBeLessThan(initial - 50)
  const compose = page.locator("main .session-reader-compose-shell")
  expect(await compose.evaluate((el) => el.clientWidth)).toBe(await width())
  await expect(viewport.getByText("stream-marker", { exact: true })).toBeInViewport()
  expect(errors).toEqual([])
})
