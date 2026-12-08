import { expect, test, type Page } from "@playwright/test"
import { base64Encode } from "@redcode-ai/core/util/encode"
import { createRenderingBaseline, frozenRenderingSizes } from "./session-timeline.fixture"
import { expectNoSmokeErrors, trackPageErrors } from "../utils/errors"
import { mockRedCodeServer } from "../utils/mock-server"

// V1 已退役：openSession() 走 `/v1/...`，断言还依赖 V1 的 `prompt-input` 与
// `data-timeline-part-id`。待按 V2 入口与选择器重写后，再删掉这行跳过。
test.skip(true, "V1 已退役，待按 V2 入口与选择器重写")

// Heavy M0 probe. The samples are only built inside the test bodies; the daily
// smoke suite skips this file without constructing the 1,000-message history.
const heavy = process.env.REDCODE_E2E_HEAVY === "1"

type BaselineWindow = Window & {
  __renderingBaseline?: { startedAt: number; keydownToInput: number[]; lastKeydownAt: number }
}

type PageCall = {
  sessionID: string
  limit: number
  before?: string
  items: number
  bytes: number
  cursor?: string
  last?: string
}

test.describe("smoke: session rendering baseline", () => {
  test.skip(!heavy, "set REDCODE_E2E_HEAVY=1 to run the frozen heavy samples")
  test.setTimeout(240_000)

  test("500 short turns: tail visible in a bounded window, real keys persist a draft", async ({ page }) => {
    const baseline = createRenderingBaseline("manyTurns")
    const sample = baseline.sample
    expect({ turns: sample.turns, ...sample.stats }).toEqual(frozenRenderingSizes.manyTurns)
    expectAssociated(sample)
    const errors = trackPageErrors(page)
    const calls: PageCall[] = []
    await mockRedCodeServer(page, {
      sessions: baseline.sessions,
      provider: baseline.provider,
      directory: baseline.directory,
      project: baseline.project,
      pageMessages: recordPages(baseline, calls),
    })
    await configurePage(page, baseline.directory)
    await openSession(page, baseline.directory, sample.sessionID)

    const tailPart = page.locator(`[data-timeline-part-id="${sample.expected.tailPartID}"]`)
    await expect(tailPart).toBeInViewport({ timeout: 60_000 })
    // First assertion that saw the tail: an upper bound for init script -> tail visible.
    const initToTailObservedMs = await observed(page)
    expect(normalize(await tailPart.innerText())).toContain(normalize(sample.expected.tailText))

    const mounted = await mountedRowIDs(page)
    expect(mounted.length).toBeGreaterThan(0)
    expect(mounted.length).toBeLessThan(sample.turns)
    expect(mounted).not.toContain(sample.expected.firstUserID)
    expect(mounted).toContain(sample.expected.lastUserID)

    const latest = sample.page(200)
    const initial = calls.find((call) => call.sessionID === sample.sessionID && call.limit >= 200 && !call.before)!
    expect(initial.items).toBe(latest.items.length)
    expect(initial.items).toBeLessThan(sample.messages.length)
    expect(initial.cursor).toBe(latest.cursor)
    expect(initial.last).toBe(sample.expected.lastAssistantID)
    const older = sample.page(200, latest.cursor)
    expect(older.items).toHaveLength(200)
    expect(older.items.at(-1)!.info.id).toBe(sample.messages.at(-201)!.info.id)
    expect(older.items[0]!.info.id).toBe(sample.messages.at(-400)!.info.id)
    expect(older.items.some((message) => latest.items.includes(message))).toBe(false)

    const echo = await typeDraft(page, sample.sessionID, sample.expected.draft)
    console.log(
      `[rendering-baseline] manyTurns initToTailObservedMs=${initToTailObservedMs.toFixed(0)} initialPageBytes=${initial.bytes} mountedRows=${mounted.length} messages=${sample.stats.messages} parts=${sample.stats.parts} jsonBytes=${sample.stats.jsonBytes} keydownToInputMs=${JSON.stringify(echo)}`,
    )
    expectNoSmokeErrors(errors, await toastErrors(page), [])
  })

  test("one giant turn: 100 tool rows expand, one wheel scroll keeps the tail reachable", async ({ page }) => {
    const baseline = createRenderingBaseline("giantTurn")
    const sample = baseline.sample
    expect({ turns: sample.turns, ...sample.stats }).toEqual(frozenRenderingSizes.giantTurn)
    expectAssociated(sample)
    const errors = trackPageErrors(page)
    const calls: PageCall[] = []
    await mockRedCodeServer(page, {
      sessions: baseline.sessions,
      provider: baseline.provider,
      directory: baseline.directory,
      project: baseline.project,
      pageMessages: recordPages(baseline, calls),
    })
    await configurePage(page, baseline.directory)
    await openSession(page, baseline.directory, sample.sessionID)

    const tail = page.locator(`[data-timeline-part-id="${sample.expected.tailPartID}"]`)
    await expect(tail).toBeInViewport({ timeout: 60_000 })
    const initToTailObservedMs = await observed(page)
    expect(normalize(await tail.innerText())).toContain(normalize(sample.expected.tailText))
    await expect(page.locator('[data-timeline-row="UserMessage"]')).toHaveCount(1)

    const trigger = page.locator('[data-component="context-tool-group-trigger"]').first()
    await expect(trigger).toBeVisible()
    const groupIDs = await trigger.evaluate(
      (element) => element.closest("[data-timeline-part-ids]")?.getAttribute("data-timeline-part-ids") ?? "",
    )
    expect(groupIDs.split(",").sort()).toEqual(sample.expected.toolPartIDs.slice().sort())
    await trigger.click()
    const list = page.locator('[data-component="context-tool-group-list"]')
    await expect(list.locator('[data-slot="context-tool-group-item"]')).toHaveCount(100)
    await expect(list.getByText("file-001.ts", { exact: false }).first()).toBeVisible()
    await expect(list.getByText("file-100.ts", { exact: false }).first()).toBeVisible()

    const scrollBefore = await wheelUp(page)
    const scrollAfter = await scrollTop(page)
    await scrollToBottom(page)
    await expect(tail).toBeInViewport({ timeout: 10_000 })

    const echo = await typeDraft(page, sample.sessionID, sample.expected.draft)
    console.log(
      `[rendering-baseline] giantTurn initToTailObservedMs=${initToTailObservedMs.toFixed(0)} initialPageBytes=${calls.find((call) => call.sessionID === sample.sessionID)?.bytes ?? 0} toolParts=${sample.expected.toolPartIDs.length} totalMessages=${sample.stats.messages} totalBytes=${sample.stats.jsonBytes} scrollBefore=${scrollBefore} scrollAfter=${scrollAfter} keydownToInputMs=${JSON.stringify(echo)}`,
    )
    expectNoSmokeErrors(errors, await toastErrors(page), [])
  })
})

function recordPages(
  baseline: {
    pageMessages: (sessionID: string, limit: number, before?: string) => { items: unknown[]; cursor?: string }
  },
  calls: PageCall[],
) {
  return (sessionID: string, limit: number, before?: string) => {
    const page = baseline.pageMessages(sessionID, limit, before)
    calls.push({
      sessionID,
      limit,
      before,
      items: page.items.length,
      bytes: new TextEncoder().encode(JSON.stringify(page.items)).byteLength,
      cursor: page.cursor,
      last: messageIDOf(page.items.at(-1)),
    })
    return page
  }
}

function messageIDOf(item: unknown) {
  return (item as { info?: { id?: string } } | undefined)?.info?.id
}

function normalize(value: string) {
  return value.replace(/\s+/g, " ").trim()
}

function expectAssociated(sample: {
  sessionID: string
  messages: readonly {
    info: { id: string; role: string; parentID?: unknown; sessionID?: unknown }
    parts: readonly Record<string, unknown>[]
  }[]
}) {
  for (let index = 0; index < sample.messages.length; index += 2) {
    const user = sample.messages[index]!
    const assistant = sample.messages[index + 1]!
    expect(user.info.role).toBe("user")
    expect(assistant.info.role).toBe("assistant")
    expect(assistant.info.parentID).toBe(user.info.id)
    for (const message of [user, assistant]) {
      expect(message.info.sessionID).toBe(sample.sessionID)
      for (const part of message.parts) {
        expect(part.sessionID).toBe(sample.sessionID)
        expect(part.messageID).toBe(message.info.id)
      }
    }
  }
}

async function configurePage(page: Page, directory: string) {
  await page.addInitScript((directory) => {
    localStorage.setItem(
      "RedCode.global.dat:server",
      JSON.stringify({
        projects: { local: [{ worktree: directory, expanded: true }] },
        lastProject: { local: directory },
      }),
    )
    const state = { startedAt: performance.now(), keydownToInput: [] as number[], lastKeydownAt: 0 }
    ;(window as BaselineWindow).__renderingBaseline = state
    window.addEventListener(
      "keydown",
      (event) => {
        if ((event.target as HTMLElement | null)?.closest?.('[data-component="prompt-input"]'))
          state.lastKeydownAt = performance.now()
      },
      true,
    )
    window.addEventListener(
      "input",
      (event) => {
        if ((event.target as HTMLElement | null)?.getAttribute("data-component") !== "prompt-input") return
        if (state.lastKeydownAt)
          state.keydownToInput.push(Math.round((performance.now() - state.lastKeydownAt) * 100) / 100)
        state.lastKeydownAt = 0
      },
      true,
    )
  }, directory)
}

async function openSession(page: Page, directory: string, sessionID: string) {
  await page.goto(`/v1/${base64Encode(directory)}/session/${sessionID}`)
  await expect(page.locator('[data-component="prompt-input"]')).toBeVisible({ timeout: 60_000 })
  await expect(page.locator('[data-timeline-row]:not([data-timeline-row="bottom-spacer"])').first()).toBeVisible({
    timeout: 60_000,
  })
}

async function observed(page: Page) {
  return page.evaluate(() => performance.now() - (window as BaselineWindow).__renderingBaseline!.startedAt)
}

async function typeDraft(page: Page, sessionID: string, draft: string) {
  const editor = page.locator('[data-component="prompt-input"]')
  await editor.click()
  await page.keyboard.type(draft)
  await expect(editor).toHaveText(draft)
  await expect
    .poll(() =>
      page.evaluate(
        ({ sessionID, draft }) => {
          for (let index = 0; index < localStorage.length; index++) {
            const key = localStorage.key(index) ?? ""
            if (key.includes(sessionID) && key.includes("prompt") && (localStorage.getItem(key) ?? "").includes(draft))
              return true
          }
          return false
        },
        { sessionID, draft },
      ),
    )
    .toBe(true)
  // Browser keydown -> DOM input event; this is not a key -> paint measurement.
  return page.evaluate(() => {
    const samples = (window as BaselineWindow).__renderingBaseline!.keydownToInput.slice().sort((a, b) => a - b)
    if (!samples.length) return { samples: 0 }
    return {
      samples: samples.length,
      min: samples[0],
      median: samples[Math.floor(samples.length / 2)],
      max: samples.at(-1),
    }
  })
}

async function mountedRowIDs(page: Page) {
  return page.evaluate(() => {
    const scroller = [...document.querySelectorAll<HTMLElement>(".scroll-view__viewport")].find((element) =>
      element.querySelector("[data-timeline-row]"),
    )
    return [
      ...(scroller?.querySelectorAll<HTMLElement>('[data-timeline-row]:not([data-timeline-row="bottom-spacer"])') ??
        []),
    ]
      .map((row) => row.dataset.messageId)
      .filter((id): id is string => !!id)
  })
}

function timelineScroller(page: Page) {
  return page.locator(".scroll-view__viewport", { has: page.locator("[data-timeline-row]") })
}

async function scrollTop(page: Page) {
  return page.evaluate(() => {
    const scroller = [...document.querySelectorAll<HTMLElement>(".scroll-view__viewport")].find((element) =>
      element.querySelector("[data-timeline-row]"),
    )
    return Math.round(scroller?.scrollTop ?? 0)
  })
}

async function wheelUp(page: Page) {
  const box = await timelineScroller(page).boundingBox()
  if (!box) throw new Error("Timeline scroller is not visible")
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  const before = await scrollTop(page)
  await page.mouse.wheel(0, -Math.max(200, Math.round(box.height * 0.5)))
  await expect.poll(() => scrollTop(page), { timeout: 10_000 }).toBeLessThan(before)
  return before
}

async function scrollToBottom(page: Page) {
  await page.evaluate(() => {
    const scroller = [...document.querySelectorAll<HTMLElement>(".scroll-view__viewport")].find((element) =>
      element.querySelector("[data-timeline-row]"),
    )
    scroller?.scrollTo({ top: scroller.scrollHeight })
  })
}

async function toastErrors(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('[data-component="toast"][data-variant="error"]')]
      .map((toast) => toast.textContent?.trim() ?? "")
      .filter(Boolean),
  )
}
