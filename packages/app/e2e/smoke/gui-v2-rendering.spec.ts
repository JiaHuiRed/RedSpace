import { expect, test } from "@playwright/test"
import { trackPageErrors } from "../utils/errors"
import { mockRedCodeServer } from "../utils/mock-server"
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
  const collapse = page.locator('[data-action="collapse-capsules"]')
  if (await collapse.isVisible()) await collapse.click()
  await page.locator('[data-component="session-reader"] [data-slot="latest"]').click({ timeout: 5000 })
  const tail = viewport.getByText(fixture.sample.expected.tailText, { exact: true })
  await expect(tail).toBeAttached()
  await frames()
  await expect(tail).toBeInViewport()
})
