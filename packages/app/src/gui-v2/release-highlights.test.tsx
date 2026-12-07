import { afterEach, expect, test } from "bun:test"
import { createRoot } from "solid-js"
import { render } from "solid-js/web"
import {
  createReleaseHighlights,
  ReleaseHighlightsDialog,
  type ReleaseHighlightsController,
  type ReleaseHighlightsStorage,
  type ReleaseNote,
} from "./release-highlights"
import { releaseHighlightsT } from "./release-highlights.strings"

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
})

async function waitFor(check: () => boolean) {
  const limit = Date.now() + 1500
  while (!check()) {
    if (Date.now() >= limit) throw Error("Expected release highlights state did not arrive")
    await Bun.sleep(1)
  }
}

function memoryStorage(initial?: string) {
  const box = { value: initial ?? null as string | null }
  const storage: ReleaseHighlightsStorage = {
    async read() {
      return box.value
    },
    async write(value) {
      box.value = value
    },
  }
  return { storage, box }
}

// 可推进的定时器与时钟：弹窗展示有 500ms 延迟，测试不等真实时间。
function fakeClock() {
  let time = 0
  let nextID = 0
  const tasks = new Map<number, { at: number; run: () => void }>()
  return {
    now: () => time,
    setTimeout(callback: () => void, delay: number) {
      const id = ++nextID
      tasks.set(id, { at: time + delay, run: callback })
      return id
    },
    clearTimeout(handle: unknown) {
      tasks.delete(handle as number)
    },
    async advance(ms: number) {
      time += ms
      for (;;) {
        const due = [...tasks.entries()]
          .filter(([, task]) => task.at <= time)
          .sort((a, b) => a[1].at - b[1].at)
        const first = due[0]
        if (!first) break
        tasks.delete(first[0])
        first[1].run()
        await Bun.sleep(0)
      }
      await Bun.sleep(0)
    },
    pending: () => tasks.size,
  }
}

type FetchCall = { url: string; init?: RequestInit }

function recordingFetch(handler: (init?: RequestInit) => Response | Promise<Response>) {
  const calls: FetchCall[] = []
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init })
    return handler(init)
  }) as typeof fetch
  return { calls, fetcher }
}

function jsonResponse(body: unknown) {
  return { ok: true, status: 200, json: async () => body } as unknown as Response
}

function desktopRelease(tag: string, items: Array<Record<string, unknown>>) {
  return { tag, highlights: [{ source: "desktop", items }] }
}

function item(title: string, description = `${title} description`, extra: Record<string, unknown> = {}) {
  return { title, description, ...extra }
}

async function reveal(controller: ReleaseHighlightsController, clock: ReturnType<typeof fakeClock>) {
  await waitFor(() => clock.pending() > 0)
  await clock.advance(500)
  await waitFor(() => controller.state() === "ready")
}

test("first launch records the current version without requesting the changelog", async () => {
  const memory = memoryStorage()
  const fetcher = recordingFetch(() => jsonResponse({}))
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
  })

  expect(controller.state()).toBe("pending")
  await waitFor(() => controller.state() === "idle")
  expect(fetcher.calls).toHaveLength(0)
  expect(memory.box.value).toBe(JSON.stringify({ version: "1.1.0" }))
  controller.dispose()
})

test("an upgrade with the switch on requests the desktop highlights after a delay", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const fetcher = recordingFetch(() =>
    jsonResponse({ releases: [desktopRelease("1.1.0", [item("Faster reader", "Scrolls smoothly")])] }),
  )
  const clock = fakeClock()
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })

  await waitFor(() => fetcher.calls.length === 1)
  expect(fetcher.calls[0]!.url).toBe("https://redcode.dev/changelog.json")
  expect(fetcher.calls[0]!.init?.headers).toEqual({ Accept: "application/json" })
  expect(fetcher.calls[0]!.init?.signal).toBeInstanceOf(AbortSignal)

  await waitFor(() => clock.pending() > 0)
  expect(controller.state()).toBe("pending")
  await clock.advance(499)
  expect(controller.state()).toBe("pending")
  await clock.advance(1)
  expect(controller.state()).toBe("ready")
  expect(controller.notes().map((note) => note.title)).toEqual(["Faster reader"])
  // 弹出时还不算已看：只有关闭（或「不再显示」）才写已看版本。
  expect(memory.box.value).toBe(JSON.stringify({ version: "1.0.0" }))
  controller.dispose()
})

test("the switch being off makes no request and still records the new version", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const fetcher = recordingFetch(() => jsonResponse({}))
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => false,
    storage: memory.storage,
  })

  await waitFor(() => controller.state() === "idle")
  expect(fetcher.calls).toHaveLength(0)
  expect(memory.box.value).toBe(JSON.stringify({ version: "1.1.0" }))
  controller.dispose()
})

test("dismissing the dialog records the current version as seen", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const fetcher = recordingFetch(() =>
    jsonResponse({ releases: [desktopRelease("1.1.0", [item("One"), item("Two")])] }),
  )
  const clock = fakeClock()
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  await reveal(controller, clock)

  controller.dismiss()
  await waitFor(() => controller.state() === "idle")
  expect(memory.box.value).toBe(JSON.stringify({ version: "1.1.0" }))
  expect(controller.notes()).toEqual([])
  controller.dispose()
})

test("the dialog steps through notes and maps its footer buttons to dismiss and disable", () => {
  const notes: ReleaseNote[] = [
    { title: "First", description: "One" },
    { title: "Second", description: "Two" },
  ]
  const seen: string[] = []
  cleanups.push(
    render(
      () => (
        <ReleaseHighlightsDialog
          notes={notes}
          onDismiss={() => seen.push("dismiss")}
          onDisable={() => seen.push("disable")}
        />
      ),
      document.body,
    ),
  )

  const dialog = document.querySelector<HTMLElement>('[data-slot="release-highlights"]')!
  const title = () => document.querySelector('[data-slot="release-title"]')!.textContent
  const next = () => document.querySelector<HTMLButtonElement>('[data-action="release-continue"]')!
  expect(title()).toBe("First")
  expect(next().textContent).toBe(releaseHighlightsT("action.next"))

  next().click()
  expect(title()).toBe("Second")
  expect(next().textContent).toBe(releaseHighlightsT("action.getStarted"))

  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
  expect(seen).toEqual(["dismiss"])

  next().click()
  expect(seen).toEqual(["dismiss", "dismiss"])
  document.querySelector<HTMLButtonElement>('[data-action="release-hide-future"]')!.click()
  expect(seen).toEqual(["dismiss", "dismiss", "disable"])
})

test("the dialog pages with arrow keys and dot buttons", () => {
  const notes: ReleaseNote[] = [
    { title: "First", description: "One" },
    { title: "Second", description: "Two" },
    { title: "Third", description: "Three" },
  ]
  cleanups.push(render(() => <ReleaseHighlightsDialog notes={notes} onDismiss={() => {}} onDisable={() => {}} />, document.body))
  const dialog = document.querySelector<HTMLElement>('[data-slot="release-highlights"]')!
  const title = () => document.querySelector('[data-slot="release-title"]')!.textContent

  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  expect(title()).toBe("Second")
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  expect(title()).toBe("Third")
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }))
  expect(title()).toBe("Third")
  dialog.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }))
  expect(title()).toBe("Second")

  const dots = document.querySelectorAll<HTMLButtonElement>('[data-action="release-dot"]')
  expect(dots).toHaveLength(3)
  dots[2]!.click()
  expect(title()).toBe("Third")
  expect(document.querySelector('[data-action="release-dot"][aria-current="true"]')).toBe(dots[2]!)
})

test("a storage read failure reports failed instead of pretending it is a first launch", async () => {
  let writes = 0
  const storage: ReleaseHighlightsStorage = {
    async read() {
      throw new Error("store unavailable")
    },
    async write() {
      writes++
    },
  }
  const fetcher = recordingFetch(() => jsonResponse({ releases: [] }))
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage,
  })

  await waitFor(() => controller.state() === "failed")
  expect(fetcher.calls).toHaveLength(0)
  expect(writes).toBe(0)
  controller.dispose()
})

test("failed requests, non-ok responses and malformed payloads are not recorded as seen", async () => {
  const cases: Array<(init?: RequestInit) => Promise<Response>> = [
    async () => {
      throw new Error("offline")
    },
    async () => ({ ok: false, status: 503, json: async () => undefined }) as unknown as Response,
    async () => jsonResponse({ highlights: [] }),
  ]

  for (const handler of cases) {
    const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
    const fetcher = recordingFetch(handler)
    const controller = createReleaseHighlights({
      version: "1.1.0",
      fetch: fetcher.fetcher,
      enabled: () => true,
      storage: memory.storage,
    })
    await waitFor(() => controller.state() === "failed")
    expect(memory.box.value).toBe(JSON.stringify({ version: "1.0.0" }))
    expect(controller.notes()).toEqual([])
    controller.dispose()
  }
})

test("only desktop highlights survive, duplicates collapse, and at most five are shown", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const items = [
    item("A"),
    item("B"),
    item("A"),
    item("C"),
    item("D"),
    item("E"),
    item("F"),
  ]
  const fetcher = recordingFetch(() =>
    jsonResponse({
      releases: [
        {
          tag: "1.1.0",
          highlights: [
            { source: "web", items: [item("Web only")] },
            { source: "desktop", items },
          ],
        },
      ],
    }),
  )
  const clock = fakeClock()
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  await reveal(controller, clock)

  expect(controller.notes().map((note) => note.title)).toEqual(["A", "B", "C", "D", "E"])
  controller.dispose()
})

test("only releases between the last seen version and the current one are shown", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const fetcher = recordingFetch(() =>
    jsonResponse({
      releases: [
        desktopRelease("1.2.0", [item("Future")]),
        desktopRelease("1.1.0", [item("Current")]),
        desktopRelease("1.0.0", [item("Old")]),
      ],
    }),
  )
  const clock = fakeClock()
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  await reveal(controller, clock)

  expect(controller.notes().map((note) => note.title)).toEqual(["Current"])
  controller.dispose()
})

test("a range without desktop highlights is recorded as seen without showing a dialog", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const fetcher = recordingFetch(() =>
    jsonResponse({ releases: [desktopRelease("1.1.0", [])] }),
  )
  const clock = fakeClock()
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })

  await waitFor(() => controller.state() === "idle")
  expect(clock.pending()).toBe(0)
  expect(memory.box.value).toBe(JSON.stringify({ version: "1.1.0" }))
  controller.dispose()
})

test("unmounting the owner aborts the in-flight request", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const gate = Promise.withResolvers<Response>()
  let signal: AbortSignal | undefined
  let disposeRoot: () => void = () => {}
  createRoot((dispose) => {
    disposeRoot = dispose
    createReleaseHighlights({
      version: "1.1.0",
      storage: memory.storage,
      enabled: () => true,
      fetch: ((input: RequestInfo | URL, init?: RequestInit) => {
        signal = init?.signal ?? undefined
        return gate.promise
      }) as typeof fetch,
    })
    return undefined
  })

  await waitFor(() => signal !== undefined)
  expect(signal!.aborted).toBe(false)
  disposeRoot()
  expect(signal!.aborted).toBe(true)
})

test("dispose also cancels the delayed reveal", async () => {
  const memory = memoryStorage(JSON.stringify({ version: "1.0.0" }))
  const fetcher = recordingFetch(() => jsonResponse({ releases: [desktopRelease("1.1.0", [item("Late")])] }))
  const clock = fakeClock()
  const controller = createReleaseHighlights({
    version: "1.1.0",
    fetch: fetcher.fetcher,
    enabled: () => true,
    storage: memory.storage,
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  })
  await waitFor(() => clock.pending() > 0)
  controller.dispose()
  expect(clock.pending()).toBe(0)
  await clock.advance(500)
  expect(controller.state()).toBe("pending")
  expect(controller.notes()).toEqual([])
})

test("the default web storage uses the bare highlights.v1 key V1 writes", async () => {
  localStorage.setItem("highlights.v1", JSON.stringify({ version: "1.0.0" }))
  try {
    const fetcher = recordingFetch(() =>
      jsonResponse({ releases: [desktopRelease("1.1.0", [item("Fresh")])] }),
    )
    const clock = fakeClock()
    const controller = createReleaseHighlights({
      version: "1.1.0",
      fetch: fetcher.fetcher,
      enabled: () => true,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    })

    // 键不一致时这里会被当成首次启动而不发请求。
    await waitFor(() => fetcher.calls.length === 1)
    await reveal(controller, clock)
    controller.dismiss()
    await waitFor(() => controller.state() === "idle")
    expect(localStorage.getItem("highlights.v1")).toBe(JSON.stringify({ version: "1.1.0" }))
    controller.dispose()
  } finally {
    localStorage.removeItem("highlights.v1")
  }
})
