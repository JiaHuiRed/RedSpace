import { afterEach, expect, test } from "bun:test"
import { createOpencodeClient, type OpencodeClient, type SideChatEvent } from "@redcode-ai/sdk/v2/client"
import { createRoot } from "solid-js"
import { createSideChat, SIDE_TEXT_LIMIT, SIDE_THREAD_LIMIT } from "./side-chat-store"

afterEach(() => localStorage.clear())

const initial = { providerID: "provider", modelID: "initial" }
const other = { providerID: "other", modelID: "different" }

function harness(overrides: Partial<Parameters<typeof createSideChat>[0]> = {}) {
  const attempts: {
    payload: Parameters<OpencodeClient["session"]["sideChat"]>[0]
    options: { signal: AbortSignal; sseMaxRetryAttempts: number }
    push(event: SideChatEvent): void
    close(): void
    finish(text: string): void
  }[] = []
  const client = {
    session: {
      sideChat: (payload: (typeof attempts)[number]["payload"], options: (typeof attempts)[number]["options"]) => ({
        // Deliberately ignore abort so the old iterator can deliver buffered frames after a retry.
        stream: new ReadableStream<SideChatEvent>({
          start(stream) {
            attempts.push({
              payload,
              options,
              push: (event) => stream.enqueue(event),
              close: () => stream.close(),
              finish(text) {
                stream.enqueue({ type: "delta", text })
                stream.enqueue({ type: "done" })
                stream.close()
              },
            })
          },
        }),
      }),
    },
  } as unknown as OpencodeClient
  return createRoot((dispose) => ({
    store: createSideChat({
      client,
      directory: "D:\\repo",
      sessionID: "ses_1",
      serverKey: "local",
      mode: "code",
      soul: "parent",
      model: () => initial,
      context: () => "recent",
      ...overrides,
    }),
    attempts,
    dispose,
    [Symbol.dispose]: dispose,
  }))
}

test("only an explicit send calls the SDK, with the selected provider, identity and reviewed text", async () => {
  const requests: { url: URL; method: string; body: unknown }[] = []
  const client = createOpencodeClient({
    baseUrl: "http://side-chat.test",
    fetch: Object.assign(
      async (input: RequestInfo | URL) => {
        const request = new Request(input)
        requests.push({ url: new URL(request.url), method: request.method, body: await request.json() })
        return new Response('data: {"type":"delta","text":"reply"}\n\ndata: {"type":"done"}\n\n', {
          headers: { "Content-Type": "text/event-stream" },
        })
      },
      { preconnect() {} },
    ),
  })
  let context = "snapshot"
  using view = harness({ client, context: () => context, companionID: "never-code" })
  const { store } = view
  store.open("selection")
  context = "late main change"
  const first = store.active()!
  expect(first.model).toEqual(initial)
  expect(first.soul).toBe("parent")
  store.setModel(other, "max")
  store.setPersona("analyst")
  store.setSelection("")
  expect(first.selection).toBe("")
  store.setSelection("edited")
  await store.send()
  expect(requests).toHaveLength(0)
  store.draft("  Why?  ")
  await store.send()
  expect(requests[0].method).toBe("POST")
  expect(requests[0].url.pathname).toBe("/session/ses_1/side-chat")
  expect(requests[0].url.searchParams.get("directory")).toBe("D:\\repo")
  expect(requests[0].body).toEqual({
    mode: "code",
    model: { ...other, variant: "max" },
    soul: "analyst",
    context: "snapshot",
    selection: "edited",
    history: [],
    question: "Why?",
  })
  expect(first.messages[0]).toMatchObject({ status: "done", answer: "reply" })
  store.setModel(initial)
  store.setPersona()
  store.enableContext(false)
  store.draft("Next")
  await store.send()
  expect(requests[1].body).toEqual({
    mode: "code",
    model: { ...other, variant: "max" },
    soul: "analyst",
    context: "snapshot",
    question: "Next",
    history: [{ question: "Why?", answer: "reply" }],
  })
  expect(store.active()).toBe(first)
  expect(requests).toHaveLength(2)
})

test("another companion only gets the explicit excerpt; excluded context stays out of disk and follow-ups", async () => {
  using view = harness({ mode: "chat", companionID: "original" })
  const { store, attempts } = view
  store.open("shared")
  expect(store.context()).toBe("recent")
  store.setPersona("second")
  store.enableContext(true)
  expect(store.context()).toBe("")
  store.draft("thoughts")
  const pending = store.send()
  expect(attempts[0].payload).toMatchObject({ companionID: "second", selection: "shared" })
  expect(attempts[0].payload.soul).toBeUndefined()
  expect(attempts[0].payload.context).toBeUndefined()
  attempts[0].finish("suggestion")
  await pending
  store.setPersona()
  store.draft("why")
  const next = store.send()
  expect(attempts[1].payload.companionID).toBe("second")
  expect(attempts[1].payload.context).toBeUndefined()
  expect(attempts[1].payload.selection).toBeUndefined()
  attempts[1].finish("because")
  await next
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain("recent")
  store.create()
  store.enableContext(false)
  store.draft("private question")
  const third = store.send()
  expect(attempts[2].payload.companionID).toBe("original")
  expect(attempts[2].payload.context).toBeUndefined()
  attempts[2].finish("ok")
  await third
})

test("concurrent threads isolate drafts and streams, and collapsing defers read acknowledgement", async () => {
  using view = harness()
  const { store, attempts } = view
  store.open()
  const a = store.active()!
  store.draft("a")
  const first = store.send()
  store.draft("a2")
  await store.send()
  expect(attempts).toHaveLength(1)
  store.open("quote")
  const b = store.active()!
  store.draft("b")
  const second = store.send()
  expect(store.running()).toBe(2)
  expect(attempts[1].payload.history).toEqual([])
  store.toggle()
  expect(store.visible()).toBe(false)
  expect(attempts.every(({ options }) => !options.signal.aborted)).toBe(true)
  attempts[0].finish("A")
  attempts[1].finish("B")
  await Promise.all([first, second])
  expect(store.unread()).toBe(2)
  expect(store.running()).toBe(0)
  store.toggle()
  expect(store.active()).toBe(b)
  expect(b.messages[0].answer).toBe("B")
  expect(store.unread()).toBe(1)
  store.select(a.id)
  expect(store.unread()).toBe(0)
  expect(a.draft).toBe("a2")
  expect(a.messages[0].answer).toBe("A")
})

test("missing terminal events fail closed; explicit retry replaces the failed answer without sending a new draft", async () => {
  using view = harness()
  const { store, attempts } = view
  store.open("selection")
  const thread = store.active()!
  store.draft("question")
  const first = store.send()
  expect(attempts[0].options.sseMaxRetryAttempts).toBe(1)
  attempts[0].push({ type: "delta", text: "interrupted" })
  attempts[0].close()
  await first
  expect(attempts).toHaveLength(1)
  expect(thread.messages[0]).toMatchObject({ status: "error", error: "failed", answer: "interrupted" })
  store.draft("pending")
  const stopped = store.retry()
  await Bun.sleep(0)
  store.stop()
  expect(attempts[1].options.signal.aborted).toBe(true)
  expect(thread.messages[0].status).toBe("stopped")
  const third = store.retry()
  expect(attempts[2].payload).toEqual(attempts[0].payload)
  attempts[1].finish("stale")
  await stopped
  expect(store.running()).toBe(1)
  attempts[2].finish("final")
  await third
  expect(thread.messages).toHaveLength(1)
  expect(thread.messages[0]).toMatchObject({ status: "done", answer: "final" })
  expect(thread.draft).toBe("pending")
  await store.retry()
  expect(attempts).toHaveLength(3)
})

test("provider failures, empty replies and oversized deltas are never included in history or raw errors", async () => {
  using view = harness()
  const { store, attempts } = view
  store.open()
  for (const [event, expected] of [
    [{ type: "error", code: "identity" }, "identity"],
    [{ type: "error", code: "sensitive upstream details" }, "failed"],
    [{ type: "done" }, "empty"],
    [{ type: "delta", text: "x".repeat(16_001) }, "limit"],
  ] as const) {
    store.draft("ask")
    const pending = store.send()
    const attempt = attempts.at(-1)!
    expect(attempt.payload.history).toEqual([])
    attempt.push(event)
    await pending
    expect(store.active()!.messages.at(-1)).toMatchObject({ status: "error", error: expected })
  }
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain("sensitive")
})

test("archive stops replies, restore keeps text and drafts, and blank threads and deleted history disappear", async () => {
  using view = harness()
  const { store, attempts } = view
  store.open()
  store.archive(store.active()!.id)
  expect(store.threads()).toHaveLength(0)
  store.open()
  const id = store.active()!.id
  store.draft("keep")
  const pending = store.send()
  attempts[0].push({ type: "delta", text: "partial" })
  await Bun.sleep(0)
  store.draft("next")
  store.archive(id)
  expect(attempts[0].options.signal.aborted).toBe(true)
  expect(store.active()).toBeUndefined()
  attempts[0].finish("stale")
  await pending
  using reopened = harness()
  expect(reopened.store.threads()[0].archived).toBe(true)
  reopened.store.restore(id)
  expect(reopened.store.active()!.draft).toBe("next")
  expect(reopened.store.active()!.messages[0]).toMatchObject({ answer: "partial", status: "stopped" })
  reopened.store.remove(id)
  expect(reopened.store.threads()).toHaveLength(0)
  expect(localStorage.length).toBe(0)
})

test("scope changes abort and ignore old chunks; reload never auto-resumes an interrupted request", async () => {
  const { store, attempts, dispose } = harness()
  store.open()
  store.draft("owned")
  const pending = store.send()
  attempts[0].push({ type: "delta", text: "before" })
  await Bun.sleep(0)
  window.dispatchEvent(new Event("pagehide"))
  for (const scope of [
    { mode: "chat" },
    { serverKey: "remote" },
    { directory: "D:/other" },
    { sessionID: "ses_2" },
  ] as const) {
    using other = harness(scope)
    expect(other.store.threads()).toHaveLength(0)
  }
  using restored = harness({ directory: "D:/repo/" })
  expect(restored.store.active()!.messages[0]).toMatchObject({ status: "stopped", answer: "before" })
  expect(restored.attempts).toHaveLength(0)
  dispose()
  expect(attempts[0].options.signal.aborted).toBe(true)
  attempts[0].finish("late")
  await pending
  expect(localStorage.getItem(localStorage.key(0)!)).not.toContain("late")
})

test("thread, turn and payload limits keep recent complete pairs and refuse to evict an existing conversation", async () => {
  using view = harness({ context: () => "c".repeat(20_000) })
  const { store, attempts } = view
  const long = "x".repeat(SIDE_TEXT_LIMIT + 1)
  store.open(long)
  store.draft(long)
  const pending = store.send()
  expect(attempts[0].payload.context).toHaveLength(12_000)
  expect(attempts[0].payload.question).toHaveLength(SIDE_TEXT_LIMIT)
  expect(attempts[0].payload.selection).toHaveLength(SIDE_TEXT_LIMIT)
  attempts[0].finish("a".repeat(16_000))
  await pending
  for (let i = 1; i <= 33; i++) {
    store.draft(String(i))
    const request = store.send()
    attempts[i].finish(i === 1 ? long : "a")
    await request
  }
  expect(attempts[2].payload.history?.map((item) => item.question)).toEqual(["1"])
  expect(attempts[33].payload.history?.map((item) => item.question)).toEqual([
    "25",
    "26",
    "27",
    "28",
    "29",
    "30",
    "31",
    "32",
  ])
  expect(store.active()!.messages).toHaveLength(32)
  for (let i = 1; i < SIDE_THREAD_LIMIT; i++) store.create("other")
  expect(store.open("over")).toBe(false)
  expect(store.threads().at(-1)!.messages.at(-1)!.question).toBe("33")
})

test("the archive browser does not mark a hidden completion as read", async () => {
  using view = harness()
  const { store, attempts } = view
  store.open()
  store.draft("question")
  const pending = store.send()
  store.history(true)
  attempts[0].finish("answer")
  await pending
  expect(store.unread()).toBe(1)
  store.history(false)
  expect(store.unread()).toBe(0)
  store.history(true)
  store.hide()
  expect(store.history()).toBe(false)
})

test("unsent drafts survive storage quota failure in the same window; removal frees that entry", () => {
  using view = harness()
  const { store } = view
  store.open()
  store.draft("review later")
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!
  const storage = localStorage
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.getItem(key),
      setItem() {
        throw new DOMException("quota", "QuotaExceededError")
      },
    },
  })
  try {
    store.hide()
    expect(store.saved()).toBe(false)
  } finally {
    Object.defineProperty(globalThis, "localStorage", original)
  }
  using restored = harness()
  const thread = restored.store.active()!
  expect(thread.draft).toBe("review later")
  restored.store.archive(thread.id)
  expect(thread.title).toBe("review later")
  expect(restored.store.saved()).toBe(true)
  restored.store.remove(thread.id)
  using after = harness()
  expect(after.store.threads()).toHaveLength(0)
})

test("malformed history and a missing model never block the reader or start a request", async () => {
  using view = harness()
  view.store.open("pick")
  const key = localStorage.key(0)!
  localStorage.setItem(key, "{")
  using restored = harness({ model: () => undefined })
  const { store, attempts } = restored
  expect(store.threads()).toHaveLength(0)
  store.open()
  store.draft("question")
  await store.send()
  expect(attempts).toHaveLength(0)
  expect(store.active()!.draft).toBe("question")
  store.setModel(other)
  const pending = store.send()
  attempts[0].finish("ok")
  await pending
  expect(store.active()!.messages[0].answer).toBe("ok")
})
