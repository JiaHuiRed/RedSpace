import { describe, expect, spyOn, test, vi } from "bun:test"
import type { Event, Message, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { createRoot, createSignal } from "solid-js"
import { clearMessageWindow } from "@/context/message-window"
import { createReaderFrame } from "./reader-frame"
import { createSessionFeed, type SessionFeed, type SessionFeedOptions } from "./session-feed"

type Row = { info: Message; parts: Part[] }
type MessagesQuery = {
  sessionID: string
  directory?: string
  limit?: number
  before?: string
  after?: string
  view?: "display"
  attachments?: "reference"
}
type ChangesQuery = { sessionID: string; after: string; until?: string; limit: string }
type StreamEvent = { directory: string; payload: Event }

const flushTick = () => new Promise((resolve) => setTimeout(resolve, 40))

test("one frame per burst, urgent events promote that batch and stale callbacks cannot flush another", async () => {
  const frames: Array<() => void> = []
  let renders = 0
  let cancelled = 0
  const frame = createReaderFrame(() => { renders++ }, (run) => {
    frames.push(run)
    return () => { cancelled++ }
  })
  for (let i = 0; i < 100; i++) frame.request(false)
  expect(frames).toHaveLength(1)
  frame.request(true)
  frame.request(true)
  expect(cancelled).toBe(1)
  await Promise.resolve()
  expect(renders).toBe(1)
  frame.request(false)
  frames[0]!()
  expect(renders).toBe(1)
  frames[1]!()
  frames[1]!()
  expect(renders).toBe(2)
  frame.request(true)
  frame.cancel()
  await Promise.resolve()
  expect(renders).toBe(2)
})

test("a suspended animation frame cannot hold a batch indefinitely", () => {
  vi.useFakeTimers()
  try {
    using stalled = spyOn(globalThis, "requestAnimationFrame").mockImplementation(() => 1)
    let count = 0
    const frame = createReaderFrame(() => { count++ })
    frame.request(false)
    expect(count).toBe(0)
    vi.advanceTimersByTime(48)
    expect(count).toBe(1)
    stalled.mock.calls[0]?.[0](0)
    expect(count).toBe(1)
  } finally {
    vi.useRealTimers()
  }
})

// 只推进微任务，普通增量仍在等绘制，终态和审批可提前提交。
const settleMicrotasks = async (turns = 32) => {
  for (let index = 0; index < turns; index++) await Promise.resolve()
}

// 模拟 fetch 的取消语义：真实 signal 一旦 abort，挂起的读取立即以 AbortError 结束。
function rejectOnAbort(signal: AbortSignal | undefined) {
  return new Promise<never>((_, reject) => {
    const abort = () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))
    if (signal?.aborted) {
      abort()
      return
    }
    signal?.addEventListener("abort", abort, { once: true })
  })
}

async function settled<T>(promise: Promise<T>): Promise<{ value?: T; error?: unknown }> {
  try {
    return { value: await promise }
  } catch (error) {
    return { error }
  }
}

async function waitFor(assertion: () => boolean, timeout = 3000) {
  const started = Date.now()
  while (Date.now() - started < timeout) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error("timed out waiting for condition")
}

function createStream(signal: AbortSignal) {
  const queue: (StreamEvent & { delivered?: () => void })[] = []
  let wake: (() => void) | undefined
  let closed = false
  let consumed = 0
  const notify = () => {
    wake?.()
    wake = undefined
  }
  signal.addEventListener("abort", () => {
    closed = true
    notify()
  })
  const stream = (async function* () {
    while (!closed && !signal.aborted) {
      if (queue.length > 0) {
        consumed++
        const event = queue.shift()!
        yield event
        // The SSE reader requests the next event only after dispatching this one.
        event.delivered?.()
        continue
      }
      await new Promise<void>((resolve) => {
        wake = resolve
      })
    }
  })()
  return {
    stream,
    get consumed() {
      return consumed
    },
    push(directory: string, payload: Event) {
      queue.push({ directory, payload })
      notify()
    },
    pushAndWait(directory: string, payload: Event) {
      return new Promise<void>((delivered) => {
        queue.push({ directory, payload, delivered })
        notify()
      })
    },
    close() {
      closed = true
      notify()
    },
  }
}

function createJournal(seq = 0) {
  let resetPending = false
  const pending: { seq: number; kind: "message"; messageID: string }[] = []
  return {
    advance(count = 1) {
      seq += count
    },
    push(messageID: string) {
      pending.push({ seq: ++seq, kind: "message", messageID })
    },
    resetOnNextPage() {
      resetPending = true
    },
    page(query: ChangesQuery) {
      if (query.after === "-1") {
        return { latest: seq, oldest: 0, cursor: seq, changes: [], hasMore: false, reset: false }
      }
      const after = Number(query.after)
      if (resetPending) {
        resetPending = false
        return { latest: after, oldest: 0, cursor: after, changes: [], hasMore: false, reset: true }
      }
      const next = pending.filter((change) => change.seq > after)
      if (next.length === 0) {
        return { latest: after, oldest: 0, cursor: after, changes: [], hasMore: false, reset: false }
      }
      const last = next.at(-1)!.seq
      return { latest: last, oldest: 0, cursor: last, changes: next, hasMore: false, reset: false }
    },
  }
}

function page(rows: Row[], cursor?: string) {
  return { data: rows, response: { headers: new Headers(cursor ? { "x-next-cursor": cursor } : undefined) } }
}

// Keep request start and response delivery independently controllable.
function pendingRead<T = ReturnType<typeof page>>() {
  const started = Promise.withResolvers<AbortSignal | undefined>()
  const result = Promise.withResolvers<T>()
  return {
    started: started.promise,
    read(signal?: AbortSignal) {
      started.resolve(signal)
      return result.promise
    },
    resolve: result.resolve,
  }
}

function abortableRead() {
  const started = Promise.withResolvers<AbortSignal | undefined>()
  return {
    started: started.promise,
    read(signal?: AbortSignal) {
      started.resolve(signal)
      return rejectOnAbort(signal)
    },
  }
}

function notFound() {
  return Object.assign(new Error("not found"), { cause: { status: 404 } })
}

function setup(
  options: {
    changes?: (query: ChangesQuery) => unknown
    messages: (
      query: MessagesQuery,
      request?: { signal?: AbortSignal },
    ) => Promise<{ data: Row[]; response: { headers: Headers } }>
    message?: (messageID: string, signal: AbortSignal) => Row | undefined | Promise<Row | undefined>
  },
  feedOptions?: SessionFeedOptions,
) {
  const directory = "/gui-v2/session-feed"
  const sessionID = "ses_feed"
  const calls = { changes: [] as ChangesQuery[], messages: [] as MessagesQuery[], single: [] as string[], events: [] as { signal?: AbortSignal }[] }
  const sources: ReturnType<typeof createStream>[] = []
  const client = {
    session: {
      changes: async (query: ChangesQuery) => {
        calls.changes.push(query)
        return { data: (options.changes ?? (() => ({ latest: 0, oldest: 0, cursor: 0, changes: [], hasMore: false, reset: false })))(query) }
      },
      messages: async (query: MessagesQuery, request?: { signal?: AbortSignal }) => {
        calls.messages.push(query)
        return options.messages(query, request)
      },
      message: async (params: { messageID: string }, request: { signal?: AbortSignal } = {}) => {
        calls.single.push(params.messageID)
        const row = await options.message?.(params.messageID, request.signal ?? new AbortController().signal)
        if (!row) throw notFound()
        return { data: { info: row.info, parts: row.parts } }
      },
    },
    global: {
      event: async (request: { signal?: AbortSignal } = {}) => {
        calls.events.push(request)
        const source = createStream(request.signal ?? new AbortController().signal)
        sources.push(source)
        return { stream: source.stream }
      },
    },
  } as unknown as OpencodeClient

  let feed!: SessionFeed
  const dispose = createRoot((unmount) => {
    feed = createSessionFeed(client, directory, sessionID, feedOptions)
    return unmount
  })
  return {
    client, feed, calls, sources,
    stream: () => sources.at(-1),
    dispose: () => {
      dispose()
      clearMessageWindow(directory, sessionID)
    },
  }
}

function message(sessionID: string, id: string, role: "user" | "assistant", created: number): Message {
  return { id, sessionID, role, time: { created } } as unknown as Message
}

function textPart(sessionID: string, messageID: string, id: string, text: string): Part {
  return { id, sessionID, messageID, type: "text", text } as unknown as Part
}

function historyOf(length: number, firstID = 1): Row[] {
  return Array.from({ length }, (_, index) => ({
    info: message(
      "ses_feed",
      `msg_${String(index + firstID).padStart(3, "0")}`,
      index % 2 === 0 ? "user" : "assistant",
      100 + index,
    ),
    parts: [],
  }))
}

function setupOlderPage() {
  const history = historyOf(100, 0)
  const older = pendingRead()
  const harness = setup({
    changes: createJournal().page,
    messages: async (query) => {
      if (query.before === "msg_060") return older.read()
      return page(history.slice(60), "older")
    },
  })
  return { harness, history, older }
}

function event(payload: unknown): Event {
  return payload as Event
}

function connected() {
  return event({ id: "evt_connected", type: "server.connected", properties: {} })
}

function messageUpdated(info: Message) {
  return event({ id: `evt_${info.id}`, type: "message.updated", properties: { sessionID: info.sessionID, info } })
}

function partUpdated(part: Part) {
  return event({
    id: `evt_${part.id}`, type: "message.part.updated",
    properties: { sessionID: part.sessionID, part, time: Date.now() },
  })
}

function partDelta(messageID: string, partID: string, delta: string) {
  return event({
    id: `evt_delta_${partID}`, type: "message.part.delta",
    properties: { sessionID: "ses_feed", messageID, partID, field: "text", delta },
  })
}

function messageRemoved(messageID: string) {
  return event({ id: `evt_${messageID}`, type: "message.removed", properties: { sessionID: "ses_feed", messageID } })
}

function partRemoved(messageID: string, partID: string) {
  return event({
    id: `evt_rm_${partID}`, type: "message.part.removed",
    properties: { sessionID: "ses_feed", messageID, partID },
  })
}

function sessionError(id: string, target: string, message: string) {
  return event({
    id, type: "session.error",
    properties: { sessionID: target, error: { name: "UnknownError", data: { message } } },
  })
}

describe("createSessionFeed", () => {
  test("bootstraps a saved history anchor after the watermark without first reading the tail", async () => {
    const history = historyOf(400)
    const harness = setup({
      messages: async (query) => {
        if (query.before === "msg_210") return page(history.slice(189, 209), "older")
        if (query.after === "msg_209") return page(history.slice(209, 229), "newer")
        throw new Error("the initial window must not read the tail")
      },
    }, { following: () => false, anchor: () => "msg_210" })
    try {
      await waitFor(() => harness.feed.status === "ready")
      expect(harness.calls.changes[0]).toMatchObject({ after: "-1", directory: "/gui-v2/session-feed" })
      expect(harness.calls.messages.map((query) => [query.before, query.after])).toEqual([
        ["msg_210", undefined], [undefined, "msg_209"],
      ])
      expect(harness.feed.rows.map((row) => row.info.id)).toEqual(history.slice(189, 229).map((row) => row.info.id))
      expect(harness.feed.more).toBe(true)
      expect(harness.feed.newer).toBe(true)
    } finally {
      harness.dispose()
    }
  })

  test("a deleted saved anchor falls back to the current branch's latest display page", async () => {
    const latest = historyOf(400).slice(-40)
    const harness = setup({
      messages: async (query) => {
        if (query.before === "msg_gone") throw notFound()
        return page(latest, "older")
      },
    }, { following: () => false, anchor: () => "msg_gone" })
    try {
      await waitFor(() => harness.feed.status === "ready")
      expect(harness.calls.messages).toHaveLength(2)
      expect(harness.feed.rows.map((row) => row.info.id)).toEqual(latest.map((row) => row.info.id))
      expect(harness.feed.newer).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  test("only the matching running tool receives progress, and terminal updates supersede it", async () => {
    const info = message("ses_feed", "m", "assistant", 1)
    const tool = { id: "p", sessionID: "ses_feed", messageID: "m", type: "tool", callID: "call", tool: "remote",
      state: { status: "running", input: {}, time: { start: 1 } } } as Part
    const h = setup({ messages: async () => page([{ info, parts: [tool] }]) })
    const push = (callID: string, completed: number) => h.stream()!.push("/gui-v2/session-feed",
      event({ id: "e", type: "mcp.tool.progress", properties: { sessionID: "ses_feed", messageID: "m", callID,
        completed, total: 10, updatedAt: 2, cancellable: true } }))
    try {
      await waitFor(() => h.feed.status === "ready")
      push("call", 3)
      push("other", 7)
      await flushTick()
      expect(h.feed.rows[0]?.parts[0]).toMatchObject({ state: { metadata: { mcpProgress: { completed: 3, total: 10 } } } })
      h.stream()!.push("/gui-v2/session-feed", partUpdated({ ...tool, state: { status: "completed",
        title: "done", output: "ok", metadata: {}, time: { start: 1, end: 3 }, input: {} } } as Part))
      push("call", 9)
      await flushTick()
      expect(JSON.stringify(h.feed.rows[0]?.parts)).not.toContain("mcpProgress")
    } finally { h.dispose() }
  })

  test("an unchanged idle latest window needs only a watermark, a new revision refetches", async () => {
    let revision = "one"
    const rows = historyOf(1)
    const diff = { file: "a.ts", patch: "x".repeat(256 * 1024), additions: 1, deletions: 0 }
    const stat = { file: "b.ts", additions: 0, deletions: 3 }
    Object.assign(rows[0]!.info, { summary: { diffs: [diff, stat] } })
    const options = { cache: { server: "local", revision: 1 } }
    const harness = setup({
      changes: () => ({ latest: 3, oldest: 0, cursor: 3, changes: [], hasMore: false, reset: false,
        window: { revision, tails: [] } }),
      messages: async () => page(rows),
    }, options)
    await waitFor(() => harness.feed.status === "ready")
    harness.feed.rememberVersions!([])
    harness.dispose()
    for (const rev of ["one", "two"]) {
      revision = rev
      let feed!: SessionFeed
      const dispose = createRoot(unmount => {
        feed = createSessionFeed(harness.client, "/gui-v2/session-feed", "ses_feed", options)
        return unmount
      })
      try {
        await waitFor(() => feed.status === "ready")
        expect(harness.calls.messages.length).toBe(rev === "one" ? 1 : 2)
        expect(feed.cachedVersions).toEqual(rev === "one" ? [] : undefined)
        const info = feed.rows[0]?.info
        expect(info?.id).toBe("msg_001")
        expect(info?.role === "user" && info.summary?.diffs).toEqual([{ ...diff, patch: "" }, { ...stat, patch: "" }])
      } finally { dispose() }
    }
  })

  test("overlap from the watermark, offline window and live stream is appended exactly once", async () => {
    const info = message("ses_feed", "m", "assistant", 1)
    const part = textPart("ses_feed", "m", "p", "A")
    const target = { messageID: "m", partID: "p", field: "text", version: "v1" }
    const pending = pendingRead()
    const harness = setup({
      changes: () => ({ latest: 2, oldest: 0, cursor: 2, changes: [], hasMore: false, reset: false,
        window: { tails: [{ ...target, value: "ABC", offset: 3 }] } }),
      messages: () => pending.read(),
    })
    try {
      await waitFor(() => harness.calls.messages.length === 1)
      const push = (offset: number, delta: string) => harness.stream()!.push("/gui-v2/session-feed", event({
        id: "evt_" + offset, type: "message.part.delta", properties: { ...target, sessionID: "ses_feed", offset, delta },
      }))
      push(2, "CD")
      await flushTick()
      pending.resolve(page([{ info, parts: [part] }]))
      await waitFor(() => harness.feed.status === "ready")
      expect(harness.feed.rows[0]?.parts[0]).toMatchObject({ text: "ABCD" })
      push(2, "CD")
      push(4, "E")
      await flushTick()
      expect(harness.feed.rows[0]?.parts[0]).toMatchObject({ text: "ABCDE" })
    } finally { harness.dispose() }
  })

  test("a gap on a long versioned stream recovers across a stale persisted page and overlapping live events", async () => {
    const info = message("ses_feed", "m", "assistant", 1)
    const part = textPart("ses_feed", "m", "p", "")
    const prefix = "界".repeat(35_000)
    const target = { messageID: "m", partID: "p", field: "text", version: "long" }
    let tails: Array<typeof target & { value: string; offset: number }> = []
    const h = setup({
      changes: () => ({ latest: 1, oldest: 0, cursor: 1, changes: [], hasMore: false, reset: false, window: { tails } }),
      messages: async () => page([{ info, parts: [{ ...part }] }]),
    })
    const push = (offset: number, delta: string) => h.stream()!.push("/gui-v2/session-feed", event({
      id: "evt_" + offset, type: "message.part.delta", properties: { ...target, sessionID: "ses_feed", offset, delta },
    }))
    const body = () => (h.feed.rows[0]?.parts[0] as { text?: string })?.text
    try {
      await waitFor(() => h.feed.status === "ready" && !!h.stream())
      push(0, prefix)
      await waitFor(() => body() === prefix)
      tails = [{ ...target, value: "界界🌱C", offset: prefix.length + 3 }]
      push(prefix.length + 2, "C")
      await waitFor(() => h.calls.messages.length === 2 && body() === prefix + "🌱C")
      push(prefix.length + 2, "CD")
      await waitFor(() => body() === prefix + "🌱CD")
      expect(h.calls.messages).toHaveLength(2)
    } finally { h.dispose() }
  })

  test("a long pending tool input recovers once and a terminal update wins over delayed raw bytes", async () => {
    const info = message("ses_feed", "m", "assistant", 1)
    const part = {
      id: "p", messageID: "m", sessionID: "ses_feed", type: "tool", tool: "edit", callID: "one",
      state: { status: "pending", input: {}, raw: "" },
    } as const
    const prefix = "{" + " ".repeat(35_000)
    const target = { messageID: "m", partID: "p", field: "raw", version: "tool" }
    let tails: Array<typeof target & { value: string; offset: number }> = []
    const h = setup({
      changes: () => ({ latest: 1, oldest: 0, cursor: 1, changes: [], hasMore: false, reset: false, window: { tails } }),
      messages: async () => page([{ info, parts: [{ ...part, state: { ...part.state } }] }]),
    })
    const push = (offset: number, delta: string) => h.stream()!.push("/gui-v2/session-feed", event({
      id: "evt_" + offset, type: "message.part.delta", properties: { ...target, sessionID: "ses_feed", offset, delta },
    }))
    const input = () => {
      const tool = h.feed.rows[0]?.parts[0]
      if (tool?.type === "tool" && tool.state.status === "pending") return tool.state.raw
    }
    try {
      await waitFor(() => h.feed.status === "ready" && !!h.stream())
      push(0, prefix)
      await waitFor(() => input() === prefix)
      tails = [{ ...target, value: '  "a":1}', offset: prefix.length + 6 }]
      push(prefix.length + 5, "}")
      await waitFor(() => input() === prefix + '"a":1}')
      expect(h.calls.messages).toHaveLength(2)
      h.stream()!.push("/gui-v2/session-feed", partUpdated({
        ...part, state: { status: "completed", input: { a: 1 }, title: "done", output: "ok",
          metadata: {}, time: { start: 1, end: 2 } },
      }))
      push(prefix.length + 6, "late")
      await flushTick()
      expect(h.feed.rows[0]?.parts[0]).toMatchObject({ state: { status: "completed", output: "ok" } })
      expect(input()).toBeUndefined()
      expect(h.calls.messages).toHaveLength(2)
    } finally { h.dispose() }
  })

  test("a partial replay cannot initialize a cold reader even with matching text and offset", async () => {
    const info = message("ses_feed", "m", "assistant", 1)
    const h = setup({
      changes: () => ({ latest: 1, oldest: 0, cursor: 1, changes: [], hasMore: false, reset: false,
        window: { tails: [{ messageID: "m", partID: "p", field: "text", version: "other", value: "BC", offset: 3 }] } }),
      messages: async () => page([{ info, parts: [textPart("ses_feed", "m", "p", "AB")] }]),
    })
    try {
      await waitFor(() => h.feed.status === "ready")
      expect(h.feed.rows[0]?.parts[0]).toMatchObject({ text: "AB" })
    } finally { h.dispose() }
  })

  test("a gap beyond the replay cap triggers one recovery, then waits for an authoritative part", async () => {
    const info = message("ses_feed", "m", "assistant", 1)
    const part = textPart("ses_feed", "m", "p", "A")
    const h = setup({
      changes: () => ({ latest: 2, oldest: 0, cursor: 2, changes: [], hasMore: false, reset: false,
        window: { tails: [] } }),
      messages: async () => page([{ info, parts: [part] }]),
    })
    const push = (offset: number) => h.stream()!.push("/gui-v2/session-feed", event({
      id: "evt_" + offset, type: "message.part.delta", properties: {
        sessionID: "ses_feed", messageID: "m", partID: "p", field: "text", version: "v", offset, delta: "X",
      },
    }))
    try {
      await waitFor(() => h.feed.status === "ready")
      push(33000)
      await waitFor(() => h.calls.messages.length === 2)
      await flushTick()
      push(33001)
      await flushTick()
      expect(h.calls.messages.length).toBe(2)
      expect(h.feed.rows[0]?.parts[0]).toMatchObject({ text: "A" })
      h.stream()!.push("/gui-v2/session-feed", partUpdated(textPart("ses_feed", "m", "p", "complete")))
      await flushTick()
      expect(h.feed.rows[0]?.parts[0]).toMatchObject({ text: "complete" })
    } finally { h.dispose() }
  })

  test("a warm revisit shows its cached window while taking a new watermark and rejects deltas without a fresh baseline", async () => {
    const diff = { file: "large.ts", additions: 1, deletions: 0, patch: "x".repeat(1024 * 1024) }
    const user: Message = {
      ...message("ses_feed", "msg_request", "user", 0),
      role: "user", agent: "build", model: { providerID: "test", modelID: "test" },
      summary: { title: "edit", diffs: [diff] },
    }
    const file: Part = {
      type: "file", id: "prt_image", sessionID: "ses_feed", messageID: user.id,
      mime: "image/png", filename: "frame.png", url: "data:image/png;base64," + "A".repeat(1200 * 1024),
    }
    const info = message("ses_feed", "msg_preview", "assistant", 1)
    const part = textPart("ses_feed", info.id, "prt_preview", "A")
    let reopened = false
    let release!: () => void
    const blocked = new Promise<void>((resolve) => { release = resolve })
    const options: SessionFeedOptions = { cache: { server: "local", revision: 1 }, networkGeneration: () => 1 }
    const journal = createJournal()
    const harness = setup({
      changes: journal.page,
      messages: async (_query, request) => {
        if (reopened) await Promise.race([blocked, rejectOnAbort(request?.signal)])
        return page([{ info: user, parts: [file] }, { info, parts: [reopened ? { ...part, text: "ABC" } as Part : part] }])
      },
    }, options)
    let dispose: (() => void) | undefined
    try {
      await waitFor(() => harness.feed.status === "ready")
      harness.dispose()
      journal.advance()
      reopened = true
      let feed!: SessionFeed
      dispose = createRoot((unmount) => {
        feed = createSessionFeed(harness.client, "/gui-v2/session-feed", "ses_feed", options)
        return unmount
      })
      expect(feed.rows[1]?.parts[0]).toMatchObject({ text: "A" })
      expect(feed.status).toBe("loading")
      expect(feed.preview).toBe(true)
      const preview = feed.rows[0]?.info
      if (preview?.role !== "user") throw new Error("Expected cached user message")
      expect(preview.summary?.title).toBe("edit")
      expect(feed.rows[0]?.parts[0]).toMatchObject({ filename: "frame.png", url: "" })
      expect(preview.summary?.diffs[0]).toMatchObject({ ...diff, patch: "" })
      expect(diff.patch.length).toBe(1024 * 1024)
      await waitFor(() => harness.calls.messages.length === 2)
      expect(harness.calls.changes.at(-1)?.after).toBe("-1")
      harness.stream()!.push("/gui-v2/session-feed", partDelta(info.id, part.id, "C"))
      await flushTick()
      // The B delta happened while this reader was unmounted. Applying C to the old
      // cached A would protect an incorrect AC value from the authoritative snapshot.
      expect(feed.rows[1]?.parts[0]).toMatchObject({ text: "A" })
      release()
      await waitFor(() => feed.status === "ready")
      expect(feed.rows[1]?.parts[0]).toMatchObject({ text: "ABC" })
      expect(feed.preview).toBe(false)
      const fresh = feed.rows[0]?.info
      if (fresh?.role !== "user") throw new Error("Expected refreshed user message")
      expect(fresh.summary?.diffs[0]).toEqual({ ...diff, patch: "" })
      expect(feed.rows[0]?.parts[0]).toMatchObject({ filename: "frame.png", url: file.url })
      harness.stream()!.push("/gui-v2/session-feed", partDelta(info.id, part.id, "D"))
      await waitFor(() => (feed.rows[1]?.parts[0] as { text?: string })?.text === "ABCD")
    } finally {
      release()
      dispose?.()
      harness.dispose()
    }
  })

  test("authoritative bootstrap removes a cached branch and caches no more than one 40-row display window", async () => {
    const history = historyOf(400)
    let reopened = false
    const fresh = [{ info: message("ses_feed", "msg_new_branch", "user", 500), parts: [] }]
    const options: SessionFeedOptions = { cache: { server: "local", revision: 1 } }
    const harness = setup({ messages: async () => page(reopened ? fresh : history) }, options)
    let dispose: (() => void) | undefined
    try {
      await waitFor(() => harness.feed.status === "ready")
      harness.dispose()
      reopened = true
      let feed!: SessionFeed
      dispose = createRoot((unmount) => {
        feed = createSessionFeed(harness.client, "/gui-v2/session-feed", "ses_feed", options)
        return unmount
      })
      expect(feed.rows).toHaveLength(40)
      expect(feed.rows.at(-1)?.info.id).toBe("msg_400")
      expect(feed.more).toBe(true)
      await waitFor(() => feed.status === "ready")
      expect(feed.rows.map((row) => row.info.id)).toEqual(["msg_new_branch"])
    } finally {
      dispose?.()
      harness.dispose()
    }
  })

  test("closing in the same task as a deletion never retains or redelivers the pending batch", async () => {
    let dispatch!: (value: Event) => void
    const options: SessionFeedOptions = {
      source: { listen: (_, listener) => { dispatch = listener; return () => {} } },
      cache: { server: "local", revision: 1 },
    }
    const harness = setup({ messages: async () => page(historyOf(1)) }, options)
    await waitFor(() => harness.feed.status === "ready")
    const delivered: string[] = []
    harness.feed.subscribe((message) => delivered.push(message.type))
    dispatch(event({ id: "delete", type: "message.removed", properties: { sessionID: "ses_feed", messageID: "msg_1" } }))
    harness.dispose()
    const unmount = createRoot((dispose) => {
      const next = createSessionFeed(harness.client, "/gui-v2/session-feed", "ses_feed", options)
      expect(next.preview).toBe(false)
      expect(next.rows).toHaveLength(0)
      return dispose
    })
    unmount()
    await settleMicrotasks()
    expect(delivered).toEqual([])
  })

  test("a deleted session leaves no cached display window behind", async () => {
    const options: SessionFeedOptions = { cache: { server: "local", revision: 1 } }
    const held = historyOf(400).slice(-40)
    const latest = pendingRead()
    const harness = setup({
      messages: (query, request) => query.limit === 40 ? Promise.resolve(page(held)) : latest.read(request?.signal),
    }, options)
    let dispose: (() => void) | undefined
    try {
      await waitFor(() => harness.feed.status === "ready")
      const reading = settled(harness.feed.loadLatest())
      const signal = await latest.started
      harness.stream()!.push("/gui-v2/session-feed", event({
        id: "deleted", type: "session.deleted", properties: { sessionID: "ses_feed" },
      }))
      await flushTick()
      latest.resolve(page(historyOf(10)))
      expect((await reading).error).toMatchObject({ name: "AbortError" })
      expect(signal?.aborted).toBe(true)
      expect(harness.feed.rows.at(-1)?.info.id).toBe("msg_400")
      harness.dispose()
      let feed!: SessionFeed
      dispose = createRoot((unmount) => {
        feed = createSessionFeed(harness.client, "/gui-v2/session-feed", "ses_feed", options)
        return unmount
      })
      expect(feed.rows).toHaveLength(0)
      expect(feed.preview).toBe(false)
    } finally {
      dispose?.()
      harness.dispose()
    }
  })

  test("a buffered burst for other directories gives queued tasks a turn before it drains", async () => {
    const info = message("ses_feed", "msg_burst", "assistant", 1)
    const part = textPart("ses_feed", info.id, "prt_burst", "before")
    const harness = setup({ messages: async () => page([{ info, parts: [part] }]) })
    try {
      await waitFor(() => harness.feed.status === "ready")
      const stream = harness.stream()!
      let time = performance.now()
      using clock = spyOn(performance, "now").mockImplementation(() => ++time)
      for (let i = 0; i < 100; i++) stream.push("/elsewhere", partDelta(info.id, part.id, "!"))
      stream.push("/gui-v2/session-feed", partUpdated({ ...part, text: "updated" } as Part))
      stream.push("/gui-v2/session-feed", partDelta(info.id, part.id, "+delta"))
      await new Promise((done) => setTimeout(done, 0))
      expect(stream.consumed).toBeGreaterThan(0)
      expect(stream.consumed).toBeLessThan(100)
      await waitFor(() => harness.feed.rows[0]?.parts.some((p) => p.type === "text" && p.text === "updated+delta") === true)
    } finally {
      harness.dispose()
    }
  })

  test("takes the watermark before the display window and applies the initial page in time order", async () => {
    const journal = createJournal(7)
    const harness = setup({
      changes: journal.page,
      messages: async () =>
        page(
          [
            { info: message("ses_feed", "msg_b", "assistant", 200), parts: [] },
            { info: message("ses_feed", "msg_a", "user", 100), parts: [] },
          ],
          "older",
        ),
    })

    await waitFor(() => harness.feed.status === "ready")

    expect(harness.calls.changes[0]).toMatchObject({ sessionID: "ses_feed", after: "-1", limit: "256" })
    expect(harness.calls.messages[0]).toMatchObject({
      sessionID: "ses_feed", directory: "/gui-v2/session-feed", limit: 40, view: "display",
      attachments: "reference",
    })
    expect(harness.calls.messages).toHaveLength(1)
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_a", "msg_b"])
    expect(harness.feed.more).toBe(true)

    harness.dispose()
  })

  test("the first server.connected catch-up applies a change that landed between snapshot and subscription", async () => {
    const journal = createJournal(1)
    const rows = new Map<string, Row>()
    rows.set("msg_1", { info: message("ses_feed", "msg_1", "user", 100), parts: [] })

    const harness = setup({
      changes: journal.page,
      messages: async () => page([rows.get("msg_1")!]),
      message: async (messageID) => rows.get(messageID),
    })

    await waitFor(() => harness.feed.status === "ready")
    expect(harness.feed.rows).toHaveLength(1)

    // Persisted change lands after the initial watermark/snapshot but before the subscription is live.
    rows.set("msg_2", { info: message("ses_feed", "msg_2", "assistant", 200), parts: [] })
    journal.push("msg_2")
    harness.stream()!.push("/gui-v2/session-feed", connected())

    await waitFor(() => harness.feed.rows.some((row) => row.info.id === "msg_2"))
    expect(harness.calls.changes.at(-1)).toMatchObject({ after: "1" })
    expect(harness.calls.single).toContain("msg_2")
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1", "msg_2"])

    harness.dispose()
  })

  test("a server.connected that arrives during the initial snapshot still queues a catch-up after the watermark", async () => {
    const journal = createJournal(1)
    const rows = new Map<string, Row>()
    rows.set("msg_1", { info: message("ses_feed", "msg_1", "user", 100), parts: [] })

    let resolveInitial!: (value: { data: Row[]; response: { headers: Headers } }) => void
    const harness = setup({
      changes: journal.page,
      messages: (query) => {
        if (query.before || query.after) return Promise.resolve(page([]))
        return new Promise((resolve) => {
          resolveInitial = resolve
        })
      },
      message: async (messageID) => rows.get(messageID),
    })

    await waitFor(() => harness.calls.messages.length === 1)
    harness.stream()!.push("/gui-v2/session-feed", connected())
    rows.set("msg_2", { info: message("ses_feed", "msg_2", "assistant", 200), parts: [] })
    journal.push("msg_2")
    resolveInitial(page([rows.get("msg_1")!]))

    await waitFor(
      () => harness.feed.status === "ready" && harness.feed.rows.some((row) => row.info.id === "msg_2"),
    )
    expect(harness.calls.changes.some((call) => call.after === "1")).toBe(true)
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1", "msg_2"])

    harness.dispose()
  })

  test("reconnect reuses the same journal and catches up after the stream is re-established", async () => {
    const journal = createJournal(1)
    const rows = new Map<string, Row>()
    rows.set("msg_1", { info: message("ses_feed", "msg_1", "user", 100), parts: [] })

    const harness = setup({
      changes: journal.page,
      messages: async () => page([rows.get("msg_1")!]),
      message: async (messageID) => rows.get(messageID),
    })

    await waitFor(() => harness.feed.status === "ready")
    const first = harness.stream()!
    first.close()

    await waitFor(() => harness.sources.length === 2)
    rows.set("msg_2", { info: message("ses_feed", "msg_2", "assistant", 200), parts: [] })
    journal.push("msg_2")
    harness.stream()!.push("/gui-v2/session-feed", connected())

    await waitFor(() => harness.feed.rows.some((row) => row.info.id === "msg_2"))
    expect(harness.calls.changes.at(-1)).toMatchObject({ after: "1" })
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1", "msg_2"])

    harness.dispose()
  })

  for (const failAt of ["changes", "message"] as const) {
    test(`reconnect retry after one 503 at ${failAt} reuses the last confirmed cursor without a new connection`, async () => {
      const journal = createJournal()
      journal.advance()
      const first = { info: message("ses_feed", "msg_1", "user", 100), parts: [] }
      const missed = { info: message("ses_feed", "msg_2", "assistant", 200), parts: [] }
      let failed = false
      function failOnce(at: string) {
        if (failed || at !== failAt) return
        failed = true
        throw new Error("unavailable", { cause: { status: 503 } })
      }
      const harness = setup({
        changes: (query) => {
          if (query.after !== "-1") failOnce("changes")
          return journal.page(query)
        },
        messages: async () => page([first]),
        message: () => {
          failOnce("message")
          return missed
        },
      })
      let connectedCount = 0
      harness.feed.subscribeConnected?.(() => connectedCount++)
      try {
        await waitFor(() => harness.feed.status === "ready")
        vi.useFakeTimers()
        journal.push("msg_2")
        harness.stream()!.push("global", connected())
        await settleMicrotasks()
        expect(failed).toBe(true)
        vi.advanceTimersByTime(499)
        await settleMicrotasks()
        expect(harness.calls.changes).toHaveLength(2)
        expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1"])
        vi.advanceTimersByTime(1)
        await settleMicrotasks()
        expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1", "msg_2"])
        vi.advanceTimersByTime(10_000)
        await settleMicrotasks()
        expect(harness.calls.changes.map((call) => call.after)).toEqual(["-1", "1", "1"])
        expect(harness.calls.single).toHaveLength(failAt === "message" ? 2 : 1)
        expect(harness.calls.messages).toHaveLength(1)
        expect(harness.calls.events).toHaveLength(1)
        expect(connectedCount).toBe(1)
      } finally {
        harness.dispose()
        vi.useRealTimers()
      }
    })
  }

  test("reconnect retry cancels sibling reads and preserves live edits while replaying the failed batch", async () => {
    const journal = createJournal()
    const first = {
      info: message("ses_feed", "msg_1", "assistant", 100),
      parts: [textPart("ses_feed", "msg_1", "prt_1", "A")],
    }
    const repeat = Promise.withResolvers<Row>()
    let sibling: AbortSignal | undefined
    const harness = setup({
      changes: journal.page,
      messages: async () => page([first]),
      message: (id, signal) => {
        if (id === "msg_2") {
          if (!sibling?.aborted) throw new Error("unavailable", { cause: { status: 503 } })
          return { info: message("ses_feed", "msg_2", "user", 200), parts: [] }
        }
        if (sibling) return repeat.promise
        sibling = signal
        return rejectOnAbort(signal)
      },
    })
    try {
      await waitFor(() => harness.feed.status === "ready")
      vi.useFakeTimers()
      journal.push("msg_1")
      journal.push("msg_2")
      harness.stream()!.push("global", connected())
      await settleMicrotasks()
      expect(sibling?.aborted).toBe(true)
      vi.advanceTimersByTime(500)
      await settleMicrotasks()
      expect(harness.calls.single).toEqual(["msg_1", "msg_2", "msg_1", "msg_2"])
      harness.stream()!.push("/gui-v2/session-feed", partDelta("msg_1", "prt_1", "B"))
      await settleMicrotasks()
      vi.advanceTimersByTime(1)
      await settleMicrotasks()
      repeat.resolve(first)
      await settleMicrotasks()
      expect(harness.feed.rows[0]?.parts[0]).toMatchObject({ text: "AB" })
      expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1", "msg_2"])
    } finally {
      harness.dispose()
      vi.useRealTimers()
    }
  })

  for (const status of [503, 403]) {
    test(`reconnect retry has a bounded budget for HTTP ${status} and preserves the previous snapshot`, async () => {
      const journal = createJournal()
      const harness = setup({
        changes: (query) => {
          if (query.after !== "-1") throw new Error("failed", { cause: { status } })
          return journal.page(query)
        },
        messages: async () => page([{ info: message("ses_feed", "msg_1", "user", 100), parts: [] }]),
      })
      try {
        await waitFor(() => harness.feed.status === "ready")
        vi.useFakeTimers()
        harness.stream()!.push("global", connected())
        await settleMicrotasks()
        for (const ms of [500, 1000, 2000, 10_000]) {
          vi.advanceTimersByTime(ms)
          await settleMicrotasks()
        }
        expect(harness.calls.changes.slice(1)).toHaveLength(status === 503 ? 3 : 1)
        expect(harness.feed.status).toBe("ready")
        expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1"])
      } finally {
        harness.dispose()
        vi.useRealTimers()
      }
    })
  }

  test("a fresh reconnect supersedes a delayed reconnect retry and disposal cancels the next retry", async () => {
    const journal = createJournal()
    let connect!: () => void
    const harness = setup({
      changes: (query) => {
        if (query.after !== "-1") throw new TypeError("Failed to fetch")
        return journal.page(query)
      },
      messages: async () => page([]),
    }, { source: { listen: (_, __, connected) => { connect = connected; return () => {} } } })
    try {
      await waitFor(() => harness.feed.status === "ready")
      vi.useFakeTimers()
      connect()
      await settleMicrotasks()
      vi.advanceTimersByTime(250)
      connect()
      await settleMicrotasks()
      expect(harness.calls.changes).toHaveLength(3)
      vi.advanceTimersByTime(250)
      await settleMicrotasks()
      expect(harness.calls.changes).toHaveLength(3)
      vi.advanceTimersByTime(250)
      await settleMicrotasks()
      expect(harness.calls.changes).toHaveLength(4)
      harness.dispose()
      vi.advanceTimersByTime(10_000)
      await settleMicrotasks()
      expect(harness.calls.changes).toHaveLength(4)
    } finally {
      harness.dispose()
      vi.useRealTimers()
    }
  })

  test("reconnect retry replaces a stalled message read from the previous connection", async () => {
    const journal = createJournal()
    let stalled: AbortSignal | undefined
    const harness = setup({
      changes: journal.page,
      messages: async () => page([]),
      message: (id, signal) => {
        if (stalled) return { info: message("ses_feed", id, "user", 100), parts: [] }
        stalled = signal
        return rejectOnAbort(signal)
      },
    })
    try {
      await waitFor(() => harness.feed.status === "ready")
      journal.push("msg_1")
      harness.stream()!.push("global", connected())
      await waitFor(() => !!stalled)
      harness.stream()!.push("global", connected())
      await waitFor(() => stalled?.aborted === true)
      await waitFor(() => harness.feed.rows.length === 1)
      expect(harness.calls.changes.map((query) => query.after)).toEqual(["-1", "0", "0"])
    } finally {
      harness.dispose()
    }
  })

  test("notifies connection subscribers on the first stream and every reconnect, and stops after unsubscribe", async () => {
    const harness = setup({ messages: async () => page([]) })

    await waitFor(() => harness.feed.status === "ready")
    let connections = 0
    const off = harness.feed.subscribeConnected?.(() => connections++)
    expect(connections).toBe(0)

    harness.stream()!.push("/gui-v2/session-feed", connected())
    await waitFor(() => connections === 1)

    const first = harness.stream()!
    first.close()
    await waitFor(() => harness.sources.length === 2)
    harness.stream()!.push("/gui-v2/session-feed", connected())
    await waitFor(() => connections === 2)

    off?.()
    harness.stream()!.close()
    await waitFor(() => harness.sources.length === 3)
    harness.stream()!.push("/gui-v2/session-feed", connected())
    await flushTick()
    expect(connections).toBe(2)

    harness.dispose()
  })

  test("a side reader shares its parent's stream, including events from an isolated child directory", async () => {
    const harness = setup({ messages: async () => page([]) })
    const isolated = "/gui-v2/child-worktree"
    let child!: SessionFeed
    const closeChild = createRoot((dispose) => {
      child = createSessionFeed(harness.client, isolated, "ses_child", { source: harness.feed.source })
      return dispose
    })
    try {
      await waitFor(() => harness.feed.status === "ready" && child.status === "ready")
      expect(harness.calls.events.length).toBe(1)
      const stream = harness.stream()!
      const add = (directory: string, session: string, id: string) =>
        stream.push(directory, messageUpdated(message(session, id, "assistant", 100)))
      add("/gui-v2/session-feed", "ses_feed", "root")
      add("/gui-v2/session-feed", "ses_child", "wrong-directory")
      add(isolated, "ses_child", "child")
      await waitFor(() => child.rows.length === 1 && harness.feed.rows.length === 1)
      expect(child.rows[0]?.info.id).toBe("child")
      expect(harness.feed.rows[0]?.info.id).toBe("root")
      let connections = 0
      child.subscribeConnected?.(() => connections++)
      stream.push("global", connected())
      await waitFor(() => connections === 1)
      closeChild()
      add(isolated, "ses_child", "late-child")
      add("/gui-v2/session-feed", "ses_feed", "next-root")
      await waitFor(() => harness.feed.rows.length === 2)
      expect(child.rows).toHaveLength(1)
      expect(harness.calls.events[0]?.signal?.aborted).toBe(false)
    } finally {
      closeChild()
      harness.dispose()
    }
  })

  test("keeps live parts addressable through a full-window append, removal and interleaved deltas", async () => {
    const rows = historyOf(400)
    const last = rows.at(-1)!
    last.parts = [textPart("ses_feed", last.info.id, "p1", "A"), textPart("ses_feed", last.info.id, "p2", "B")]
    const harness = setup({ messages: async () => page(rows) })
    const feed = harness.feed
    const push = (item: Event) => harness.stream()!.push("/gui-v2/session-feed", item)
    try {
      await waitFor(() => feed.status === "ready" && !!harness.stream())
      const retained = feed.rows.at(-1)!.parts[1]!
      push(messageUpdated(message("ses_feed", "msg_401", "assistant", 600)))
      push(partUpdated(textPart("ses_feed", "msg_401", "p3", "C")))
      push(partDelta(last.info.id, "p2", "1"))
      push(partDelta("msg_401", "p3", "2"))
      push(partRemoved(last.info.id, "p1"))
      push(partDelta(last.info.id, "p2", "3"))
      // Removal commits urgently. The following delta can arrive a frame later.
      await waitFor(() => feed.rows.at(-1)?.info.id === "msg_401" &&
        retained.type === "text" && retained.text.length >= 3)
      expect(feed.rows).toHaveLength(400)
      expect(feed.rows[0]?.info.id).toBe("msg_002")
      expect(feed.more).toBe(true)
      expect(feed.rows.at(-2)?.parts[0]).toBe(retained)
      expect(retained).toMatchObject({ text: "B13" })
      expect(feed.rows.at(-1)?.parts[0]).toMatchObject({ text: "C2" })
    } finally {
      harness.dispose()
    }
  })

  test("keeps live streaming text when the in-flight snapshot is older and preserves part identity", async () => {
    const snapshot = pendingRead()
    const harness = setup({ changes: createJournal().page, messages: () => snapshot.read() })
    await snapshot.started
    const info = message("ses_feed", "msg_1", "assistant", 100)
    harness.stream()!.push("/gui-v2/session-feed", messageUpdated(info))
    harness.stream()!.push("/gui-v2/session-feed", partUpdated(textPart("ses_feed", "msg_1", "prt_1", "AB")))
    harness.stream()!.push("/gui-v2/session-feed", partDelta("msg_1", "prt_1", "C"))
    await flushTick()

    expect(harness.feed.rows).toHaveLength(1)
    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "ABC" })
    const livePart = harness.feed.rows[0]!.parts[0]

    snapshot.resolve(page([{ info, parts: [textPart("ses_feed", "msg_1", "prt_1", "AB")] }]))
    await waitFor(() => harness.feed.status === "ready")

    expect(harness.feed.rows).toHaveLength(1)
    expect(harness.feed.rows[0]!.parts[0]).toBe(livePart!)
    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "ABC" })

    harness.dispose()
  })

  test("applies a part delta that arrives after a part snapshot in the same flush window", async () => {
    const journal = createJournal()
    const info = message("ses_feed", "msg_1", "assistant", 100)
    const harness = setup({
      changes: journal.page,
      messages: async () => page([{ info, parts: [textPart("ses_feed", "msg_1", "prt_1", "")] }]),
    })

    await waitFor(() => harness.feed.status === "ready")
    harness.stream()!.push("/gui-v2/session-feed", partUpdated(textPart("ses_feed", "msg_1", "prt_1", "A")))
    harness.stream()!.push("/gui-v2/session-feed", partDelta("msg_1", "prt_1", "X"))
    await flushTick()

    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "AX" })
    harness.dispose()
  })

  test("an older-page failure preserves the cursor and only successful retry prepends rows", async () => {
    const rows = historyOf(3)
    const cursors: string[] = []
    const harness = setup({
      messages: async (query) => {
        if (!query.before) return page(rows.slice(1), "older")
        cursors.push(query.before)
        if (cursors.length === 1) throw new Error("offline")
        return page(rows.slice(0, 1))
      },
    })
    try {
      await waitFor(() => harness.feed.status === "ready")
      await harness.feed.loadOlder()
      expect(harness.feed.olderFailed).toBe(true)
      expect(harness.feed.more).toBe(true)
      expect(harness.feed.rows[0]?.info.id).toBe("msg_002")
      await harness.feed.loadOlder()
      expect(cursors).toEqual(["msg_002", "msg_002"])
      expect(harness.feed.olderFailed).toBe(false)
      expect(harness.feed.rows[0]?.info.id).toBe("msg_001")
      expect(harness.feed.more).toBe(false)
    } finally { harness.dispose() }
  })

  test("loads older pages without duplicates and never resurrects a message removed while the page was in flight", async () => {
    const { harness, history, older } = setupOlderPage()

    await waitFor(() => harness.feed.status === "ready" && harness.feed.more)
    expect(harness.feed.rows).toHaveLength(40)

    const loading = harness.feed.loadOlder()
    await older.started
    expect(harness.feed.loadingOlder).toBe(true)
    harness.stream()!.push("/gui-v2/session-feed", messageRemoved("msg_040"))
    await flushTick()

    older.resolve(page(history.slice(20, 61), "older2"))
    await loading
    await waitFor(() => !harness.feed.loadingOlder)

    const ids = harness.feed.rows.map((row) => row.info.id)
    expect(ids).toHaveLength(79)
    expect(ids).toContain("msg_021")
    expect(ids).not.toContain("msg_040")
    expect(new Set(ids).size).toBe(ids.length)
    expect(ids).toEqual([...ids].sort((a, b) => a.localeCompare(b)))
    expect(harness.feed.more).toBe(true)

    harness.dispose()
  })

  test("filters a message removed in the queued batch from the in-flight latest page", async () => {
    const snapshot = pendingRead()
    const harness = setup({ changes: createJournal().page, messages: () => snapshot.read() })
    await snapshot.started
    const removed = { info: message("ses_feed", "msg_removed", "assistant", 100), parts: [] }
    const kept = { info: message("ses_feed", "msg_kept", "assistant", 200), parts: [] }
    await harness.stream()!.pushAndWait("/gui-v2/session-feed", messageRemoved("msg_removed"))
    snapshot.resolve(page([removed, kept]))
    await waitFor(() => harness.feed.status === "ready")

    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_kept"])
    harness.dispose()
  })

  test("filters a part removed in the queued batch from the in-flight latest page", async () => {
    const snapshot = pendingRead()
    const harness = setup({ changes: createJournal().page, messages: () => snapshot.read() })
    await snapshot.started
    const info = message("ses_feed", "msg_1", "assistant", 100)
    await harness.stream()!.pushAndWait("/gui-v2/session-feed", partRemoved("msg_1", "prt_gone"))
    snapshot.resolve(
      page([
        {
          info,
          parts: [textPart("ses_feed", "msg_1", "prt_gone", "gone"), textPart("ses_feed", "msg_1", "prt_kept", "kept")],
        },
      ]),
    )
    await waitFor(() => harness.feed.status === "ready")

    expect(harness.feed.rows[0]!.parts.map((part) => part.id)).toEqual(["prt_kept"])
    harness.dispose()
  })

  test("filters messages and parts removed in the queued batch from a new older row", async () => {
    const { harness, history, older } = setupOlderPage()

    await waitFor(() => harness.feed.status === "ready" && harness.feed.more)
    const loading = harness.feed.loadOlder()
    await older.started
    const gone = textPart("ses_feed", "msg_021", "prt_gone", "gone")
    const kept = textPart("ses_feed", "msg_021", "prt_kept", "kept")
    const olderRows = history
      .slice(20, 61)
      .map((row) => (row.info.id === "msg_021" ? { info: row.info, parts: [gone, kept] } : row))
    harness.stream()!.push("/gui-v2/session-feed", messageRemoved("msg_040"))
    await harness.stream()!.pushAndWait("/gui-v2/session-feed", partRemoved("msg_021", "prt_gone"))
    older.resolve(page(olderRows, "older2"))
    await loading

    const ids = harness.feed.rows.map((row) => row.info.id)
    expect(ids).not.toContain("msg_040")
    expect(ids).toContain("msg_021")
    const row = harness.feed.rows.find((entry) => entry.info.id === "msg_021")!
    expect(row.parts.map((part) => part.id)).toEqual(["prt_kept"])
    harness.dispose()
  })

  test("does not re-add a message removed in the queued batch when a retained snapshot lands", async () => {
    const journal = createJournal(1)
    const history = historyOf(502)
    const firstRead = pendingRead<Row | undefined>()
    const harness = setup({
      changes: journal.page,
      messages: async (query) => {
        if (query.before) return page(history.slice(40, 101), "older2")
        if (query.after) return page(history.slice(41, 151), "older2")
        return page(history.slice(100, 500), "older")
      },
      message: (messageID) => {
        if (messageID !== "msg_041") return undefined
        return firstRead.read()
      },
    })

    await waitFor(() => harness.feed.status === "ready")
    await harness.feed.loadOlder()
    await waitFor(() => harness.feed.newer)

    journal.resetOnNextPage()
    harness.stream()!.push("/gui-v2/session-feed", connected())
    await firstRead.started
    // The reader can yield to a timer before dispatch, even after consuming the event.
    await harness.stream()!.pushAndWait("/gui-v2/session-feed", messageRemoved("msg_150"))
    const anchor = history.find((row) => row.info.id === "msg_041")!
    firstRead.resolve({ info: anchor.info, parts: [textPart("ses_feed", anchor.info.id, "prt_fresh", "fresh")] })
    await waitFor(() => harness.feed.rows[0]?.parts[0]?.id === "prt_fresh")

    const ids = harness.feed.rows.map((row) => row.info.id)
    expect(ids).not.toContain("msg_150")
    expect(ids).toContain("msg_041")
    harness.dispose()
  })

  test("keeps a message and part whose valid update lands after the removal in the same batch", async () => {
    const snapshot = pendingRead()
    const harness = setup({ changes: createJournal().page, messages: () => snapshot.read() })
    await snapshot.started
    const info = message("ses_feed", "msg_1", "assistant", 100)
    const part = textPart("ses_feed", "msg_1", "prt_1", "fresh")
    harness.stream()!.push("/gui-v2/session-feed", messageRemoved("msg_1"))
    harness.stream()!.push("/gui-v2/session-feed", messageUpdated(info))
    harness.stream()!.push("/gui-v2/session-feed", partRemoved("msg_1", "prt_1"))
    await harness.stream()!.pushAndWait("/gui-v2/session-feed", partUpdated(part))
    snapshot.resolve(page([{ info, parts: [part] }]))
    await waitFor(() => harness.feed.status === "ready")

    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1"])
    expect(harness.feed.rows[0]!.parts.map((item) => item.id)).toEqual(["prt_1"])
    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "fresh" })
    harness.dispose()
  })

  test("jump to latest aborts an in-flight fallback snapshot and reads without the old response", async () => {
    const journal = createJournal(1)
    const initial = [
      { info: message("ses_feed", "msg_1", "user", 100), parts: [] },
      { info: message("ses_feed", "msg_2", "assistant", 200), parts: [] },
    ]
    const fresh = [{ info: message("ses_feed", "msg_3", "assistant", 300), parts: [] }]
    let phase: "catchup" | "latest" = "catchup"
    const catchup = abortableRead()
    const latest = pendingRead()
    const harness = setup({
      changes: journal.page,
      messages: (query, request) => {
        if (query.limit === 40) return Promise.resolve(page(initial))
        if (phase === "catchup") return catchup.read(request?.signal)
        return latest.read(request?.signal)
      },
    })

    await waitFor(() => harness.feed.status === "ready")
    journal.resetOnNextPage()
    harness.stream()!.push("/gui-v2/session-feed", connected())
    const catchupSignal = await catchup.started
    expect(catchupSignal?.aborted).toBe(false)

    const jump = harness.feed.loadLatest()
    expect(catchupSignal?.aborted).toBe(true)
    phase = "latest"
    const latestSignal = await latest.started
    expect(latestSignal?.aborted).toBe(false)

    latest.resolve(page(fresh))
    expect((await settled(jump)).error).toBeUndefined()
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_3"])
    expect(harness.feed.newer).toBe(false)
    harness.dispose()
  })

  test("jump to latest aborts an in-flight retained snapshot message read", async () => {
    const journal = createJournal(1)
    const history = historyOf(502)
    const retained = abortableRead()
    let latestCalls = 0
    const harness = setup({
      changes: journal.page,
      messages: (query) => {
        if (query.limit === 40) return Promise.resolve(page(history.slice(100, 500), "older"))
        if (query.before) return Promise.resolve(page(history.slice(40, 101), "older2"))
        latestCalls += 1
        return Promise.resolve(page(history.slice(500, 502)))
      },
      message: (_messageID, signal) => retained.read(signal),
    })

    await waitFor(() => harness.feed.status === "ready")
    await harness.feed.loadOlder()
    await waitFor(() => harness.feed.newer)

    journal.resetOnNextPage()
    harness.stream()!.push("/gui-v2/session-feed", connected())
    const retainedSignal = await retained.started
    expect(retainedSignal?.aborted).toBe(false)

    const jump = harness.feed.loadLatest()
    expect(retainedSignal?.aborted).toBe(true)
    expect((await settled(jump)).error).toBeUndefined()
    expect(latestCalls).toBe(1)
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_501", "msg_502"])
    harness.dispose()
  })

  test("a superseded latest read rejects and its late page cannot commit", async () => {
    const journal = createJournal()
    const initial = [
      { info: message("ses_feed", "msg_1", "user", 100), parts: [] },
      { info: message("ses_feed", "msg_2", "assistant", 200), parts: [] },
    ]
    let latestCalls = 0
    const firstRead = pendingRead()
    const secondRead = pendingRead()
    const harness = setup({
      changes: journal.page,
      messages: (query, request) => {
        if (query.limit === 40) return Promise.resolve(page(initial))
        latestCalls += 1
        return (latestCalls === 1 ? firstRead : secondRead).read(request?.signal)
      },
    })

    await waitFor(() => harness.feed.status === "ready")
    const first = harness.feed.loadLatest()
    const firstSignal = await firstRead.started
    const second = harness.feed.loadLatest()
    expect(firstSignal?.aborted).toBe(true)

    firstRead.resolve(page([{ info: message("ses_feed", "msg_late", "assistant", 900), parts: [] }]))
    expect(((await settled(first)).error as Error | undefined)?.name).toBe("AbortError")
    const secondSignal = await secondRead.started
    // 旧页没有提交：仍是最初的窗口，第二个读取还没返回。
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1", "msg_2"])
    expect(secondSignal?.aborted).toBe(false)

    secondRead.resolve(page([{ info: message("ses_feed", "msg_fresh", "assistant", 1000), parts: [] }]))
    expect((await settled(second)).error).toBeUndefined()
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_fresh"])
    harness.dispose()
  })

  test("repeated jump-to-latest requests respect the queued generation", async () => {
    const journal = createJournal()
    const history = historyOf(100, 0)
    const fresh = [{ info: message("ses_feed", "msg_500", "assistant", 900), parts: [] }]
    let latestCalls = 0
    const olderRead = abortableRead()
    const harness = setup({
      changes: journal.page,
      messages: (query, request) => {
        if (query.before) return olderRead.read(request?.signal)
        if (query.limit === 40) return Promise.resolve(page(history.slice(60), "older"))
        latestCalls += 1
        return Promise.resolve(page(fresh))
      },
    })

    await waitFor(() => harness.feed.status === "ready" && harness.feed.more)
    const older = harness.feed.loadOlder()
    await olderRead.started
    const first = harness.feed.loadLatest()
    const second = harness.feed.loadLatest()
    await older
    expect(harness.feed.olderFailed).toBe(false)
    const firstResult = await settled(first)
    const secondResult = await settled(second)

    // 被新意图取代的排队任务不能自行替换窗口。
    expect(latestCalls).toBe(1)
    expect((firstResult.error as Error | undefined)?.name).toBe("AbortError")
    expect(secondResult.error).toBeUndefined()
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_500"])
    harness.dispose()
  })

  test("a network change cancels a queued jump before it starts its display read", async () => {
    const [generation, switchNetwork] = createSignal(1)
    const harness = setup({
      messages: async (query) => page(query.limit === 40 ? historyOf(40) : historyOf(100)),
    }, { networkGeneration: generation })
    try {
      await waitFor(() => harness.feed.status === "ready")
      const jump = settled(harness.feed.loadLatest())
      switchNetwork(2)
      expect((await jump).error).toMatchObject({ name: "AbortError" })
      expect(harness.calls.messages.some((call) => call.limit === 200)).toBe(false)
      await harness.feed.loadLatest()
      expect(harness.feed.rows.at(-1)?.info.id).toBe("msg_100")
    } finally {
      harness.dispose()
    }
  })

  test("switching branches replaces a newer abandoned tail and skips its pending journal markers", async () => {
    const journal = createJournal()
    journal.advance()
    const row = (id: string, time: number): Row => ({ info: message("ses_feed", id, "user", time), parts: [] })
    const common = row("msg_common", 1)
    const selected = row("msg_selected", 2)
    const abandoned = row("msg_abandoned", 3)
    let visible = [common, abandoned]
    const harness = setup({
      changes: journal.page,
      messages: async () => page(visible),
      // Detached rows are still addressable by ID, even though the display page excludes them.
      message: () => abandoned,
    })
    try {
      await waitFor(() => harness.feed.status === "ready")
      visible = [common, selected]
      journal.push(abandoned.info.id)
      await harness.feed.loadLatest("branch")
      await waitFor(() => harness.calls.changes.some((query) => query.after === "2"))
      expect(harness.feed.rows.map((row) => row.info.id)).toEqual(visible.map((row) => row.info.id))
      expect(harness.calls.single).not.toContain(abandoned.info.id)
    } finally {
      harness.dispose()
    }
  })

  test("a failed latest read keeps the held window and newer, and can be retried", async () => {
    const journal = createJournal(1)
    const history = historyOf(502)
    let fail = false
    const harness = setup({
      changes: journal.page,
      messages: async (query) => {
        if (query.limit === 40) return page(history.slice(100, 500), "older")
        if (query.before) return page(history.slice(40, 101), "older2")
        if (fail) throw new Error("offline")
        return page(history.slice(500, 502))
      },
    })

    await waitFor(() => harness.feed.status === "ready")
    await harness.feed.loadOlder()
    await waitFor(() => harness.feed.newer)
    const before = harness.feed.rows.map((row) => row.info.id)
    expect(before[0]).toBe("msg_041")
    expect(before.at(-1)).toBe("msg_440")

    fail = true
    expect(((await settled(harness.feed.loadLatest())).error as Error | undefined)?.message).toBe("offline")
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(before)
    expect(harness.feed.newer).toBe(true)

    fail = false
    expect((await settled(harness.feed.loadLatest())).error).toBeUndefined()
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_501", "msg_502"])
    expect(harness.feed.newer).toBe(false)
    harness.dispose()
  })

  test("keeps deletions but refuses new insertions while the held window has a newer-side gap", async () => {
    const journal = createJournal(1)
    const history = historyOf(502)
    const rowsByID = new Map(history.map((row) => [row.info.id, row]))
    let phase: "initial" | "latest" = "initial"

    const harness = setup({
      changes: journal.page,
      messages: async (query) => {
        if (query.before) return page(history.slice(40, 101), "older2")
        if (phase === "latest") return page(history.slice(500, 502))
        // The held window starts 400 rows deep; loadOlder then forces the newest edge to be dropped.
        return page(history.slice(100, 500), "older")
      },
      message: async (messageID) => rowsByID.get(messageID),
    })

    await waitFor(() => harness.feed.status === "ready")
    expect(harness.feed.rows).toHaveLength(400)

    await harness.feed.loadOlder()
    await waitFor(() => harness.feed.newer)
    expect(harness.feed.rows[0]!.info.id).toBe("msg_041")
    expect(harness.feed.rows.at(-1)!.info.id).toBe("msg_440")

    // While the gap is open the journal still applies deletions inside the retained window,
    // but a brand-new message must not be appended after the retained tail.
    journal.push("msg_200")
    rowsByID.delete("msg_200")
    rowsByID.set("msg_501", { info: message("ses_feed", "msg_501", "user", 700), parts: [] })
    journal.push("msg_501")
    harness.stream()!.push("/gui-v2/session-feed", connected())

    await waitFor(() => !harness.feed.rows.some((row) => row.info.id === "msg_200"))
    expect(harness.feed.rows.some((row) => row.info.id === "msg_501")).toBe(false)
    expect(harness.feed.newer).toBe(true)

    phase = "latest"
    await harness.feed.loadLatest()
    await waitFor(() => !harness.feed.newer)
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_501", "msg_502"])

    harness.dispose()
  })

  test("a journal reset with a newer gap refreshes the retained window instead of splicing the latest page", async () => {
    const journal = createJournal(1)
    const history = historyOf(502)
    const rowsByID = new Map(history.map((row) => [row.info.id, row]))

    const harness = setup({
      changes: journal.page,
      messages: async (query) => {
        if (query.before) return page(history.slice(40, 101), "older2")
        if (query.after) {
          const anchor = Number(query.after.slice("msg_".length))
          return page(history.slice(anchor, anchor + (query.limit ?? 0)).filter((row) => rowsByID.has(row.info.id)))
        }
        return page(history.slice(100, 500), "older")
      },
      message: async (messageID) => rowsByID.get(messageID),
    })

    await waitFor(() => harness.feed.status === "ready")
    await harness.feed.loadOlder()
    await waitFor(() => harness.feed.newer)

    rowsByID.delete("msg_200")
    journal.resetOnNextPage()
    harness.stream()!.push("/gui-v2/session-feed", connected())

    await waitFor(() => !harness.feed.rows.some((row) => row.info.id === "msg_200"))
    expect(harness.feed.newer).toBe(false)
    expect(harness.feed.rows[0]!.info.id).toBe("msg_041")
    expect(harness.feed.rows.some((row) => row.info.id === "msg_501")).toBe(false)

    harness.dispose()
  })

  test("keeps a full held window stable and marks newer when a new message lands while reading history", async () => {
    const journal = createJournal(1)
    const history = historyOf(400)
    let latest: Row[] | undefined
    const harness = setup(
      {
        changes: journal.page,
        messages: async () => page(latest ?? history),
        message: async (messageID) => history.find((row) => row.info.id === messageID),
      },
      { following: () => false },
    )

    await waitFor(() => harness.feed.status === "ready")
    expect(harness.feed.rows).toHaveLength(400)
    const first = harness.feed.rows[0]!.info.id

    const fresh = message("ses_feed", "msg_new", "assistant", 900)
    harness.stream()!.push("/gui-v2/session-feed", messageUpdated(fresh))
    await waitFor(() => harness.feed.newer)

    expect(harness.feed.rows).toHaveLength(400)
    expect(harness.feed.rows[0]!.info.id).toBe(first)
    expect(harness.feed.rows.some((row) => row.info.id === "msg_new")).toBe(false)

    // 已有消息/工具仍可继续更新，窗口不是被冻结。
    harness.stream()!.push("/gui-v2/session-feed", partUpdated(textPart("ses_feed", first, "prt_live", "LIVE_UPDATE")))
    await waitFor(() => harness.feed.rows[0]?.parts[0]?.id === "prt_live")
    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "LIVE_UPDATE" })

    latest = [...history.slice(1), { info: fresh, parts: [] }]
    await harness.feed.loadLatest()
    await waitFor(() => !harness.feed.newer)
    expect(harness.feed.rows).toHaveLength(400)
    expect(harness.feed.rows.at(-1)!.info.id).toBe("msg_new")
    expect(harness.feed.rows[0]!.info.id).toBe("msg_002")

    harness.dispose()
  })

  test("journal changes update existing rows but do not insert or trim a full held window while reading history", async () => {
    const journal = createJournal(1)
    const history = historyOf(400)
    const rowsByID = new Map(history.map((row) => [row.info.id, row]))
    const harness = setup(
      {
        changes: journal.page,
        messages: async () => page(history),
        message: async (messageID) => rowsByID.get(messageID),
      },
      { following: () => false },
    )

    await waitFor(() => harness.feed.status === "ready")
    const first = harness.feed.rows[0]!.info.id

    rowsByID.set("msg_new", { info: message("ses_feed", "msg_new", "assistant", 900), parts: [] })
    journal.push("msg_new")
    rowsByID.set(first, {
      info: history[0]!.info, parts: [textPart("ses_feed", first, "prt_journal", "JOURNAL_UPDATE")],
    })
    journal.push(first)
    harness.stream()!.push("/gui-v2/session-feed", connected())

    await waitFor(() => harness.feed.newer)
    expect(harness.feed.rows).toHaveLength(400)
    expect(harness.feed.rows[0]!.info.id).toBe(first)
    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "JOURNAL_UPDATE" })
    expect(harness.feed.rows.some((row) => row.info.id === "msg_new")).toBe(false)

    harness.dispose()
  })

  for (const [count, following, deleted, first, last, newer] of [
    [398, false, false, "msg_001", "msg_402", false],
    [399, false, false, "msg_001", "msg_401", true],
    [400, false, false, "msg_001", "msg_400", true],
    [399, false, true, "msg_001", "msg_402", false],
    [399, true, false, "msg_002", "msg_402", false],
  ] as const) {
    test(`journal burst at ${count} rows, following=${following}, late deletion=${deleted}`, async () => {
      const journal = createJournal()
      const history = historyOf(400).slice(0, count)
      const rows = new Map(history.map((row) => [row.info.id, row]))
      const harness = setup({
        changes: journal.page,
        messages: async () => page(history),
        message: (id) => rows.get(id),
      }, { following: () => following })
      try {
        await waitFor(() => harness.feed.status === "ready")
        const anchor = harness.feed.rows[0]
        // Marker order is independent of message order. A late deletion frees a slot in this batch.
        for (const id of ["msg_402", "msg_401"]) {
          rows.set(id, { info: message("ses_feed", id, "assistant", 600), parts: [] })
          journal.push(id)
        }
        if (deleted) {
          rows.delete("msg_200")
          journal.push("msg_200")
        }
        harness.stream()!.push("/gui-v2/session-feed", connected())
        await waitFor(() => harness.calls.single.length === (deleted ? 3 : 2))
        await settleMicrotasks()
        expect(harness.feed.rows).toHaveLength(400)
        expect(harness.feed.rows[0]?.info.id).toBe(first)
        if (!following) expect(harness.feed.rows[0]).toBe(anchor)
        expect(harness.feed.rows.at(-1)?.info.id).toBe(last)
        expect(harness.feed.rows.some((row) => row.info.id === "msg_200")).toBe(!deleted)
        expect(harness.feed.newer).toBe(newer)
        expect(harness.feed.more).toBe(following)
        expect(harness.calls.messages).toHaveLength(1)
      } finally {
        harness.dispose()
      }
    })
  }

  test("journal reset near capacity keeps the reader anchor and exposes the deferred tail", async () => {
    const history = historyOf(400)
    const missing = history.pop()!
    const latest = [
      ...history,
      { info: message("ses_feed", "msg_401", "assistant", 600), parts: [] },
      { info: message("ses_feed", "msg_402", "assistant", 600), parts: [] },
    ]
    let reset = false
    const harness = setup({
      changes: (query) => ({ ...createJournal().page(query), reset }),
      message: (id) => latest.find((row) => row.info.id === id),
      messages: async (query) => {
        const rows = reset ? latest : history
        if (query.after) {
          const start = rows.findIndex((row) => row.info.id === query.after) + 1
          const end = start + query.limit!
          return page(rows.slice(start, end), end < rows.length ? "newer" : undefined)
        }
        const end = query.before ? rows.findIndex((row) => row.info.id === query.before) : rows.length
        const start = Math.max(0, end - query.limit!)
        return page(rows.slice(start, end), start ? "older" : undefined)
      },
    }, { following: () => false })
    try {
      await waitFor(() => harness.feed.status === "ready")
      for (let i = 0; i < 5 && harness.feed.more; i++) await harness.feed.loadOlder()
      expect(harness.feed.rows).toHaveLength(399)
      const anchor = harness.feed.rows[0]
      reset = true
      harness.stream()!.push("/gui-v2/session-feed", connected())
      await waitFor(() => harness.feed.rows.length === 400)
      expect(harness.feed.rows[0]).toBe(anchor)
      expect(harness.feed.rows.at(-1)?.info.id).toBe("msg_401")
      expect(harness.feed.newer).toBe(true)
      expect(harness.feed.more).toBe(false)

      // The next reset refills the retained window with a missing row before its former last row.
      latest.splice(399, 0, missing)
      harness.stream()!.push("/gui-v2/session-feed", connected())
      await waitFor(() => harness.feed.rows.some((row) => row.info.id === "msg_400"))
      expect(harness.feed.rows[0]).toBe(anchor)
      expect(harness.feed.rows.at(-1)?.info.id).toBe("msg_400")
      expect(harness.feed.newer).toBe(true)
      expect(harness.feed.more).toBe(false)
      await harness.feed.loadLatest()
      expect(harness.feed.rows.at(-1)?.info.id).toBe("msg_402")
      expect(harness.feed.newer).toBe(false)
    } finally {
      harness.dispose()
    }
  })

  test("a journal reset snapshot while reading history does not shift a full held window", async () => {
    const journal = createJournal(1)
    const history = historyOf(400)
    let pageRows = history
    const harness = setup(
      {
        changes: journal.page,
        messages: async () => page(pageRows),
        message: async (messageID) => history.find((row) => row.info.id === messageID),
      },
      { following: () => false },
    )

    await waitFor(() => harness.feed.status === "ready")
    const first = harness.feed.rows[0]!.info.id
    pageRows = [...history.slice(1), { info: message("ses_feed", "msg_401", "assistant", 500), parts: [] }]
    journal.resetOnNextPage()
    harness.stream()!.push("/gui-v2/session-feed", connected())

    await waitFor(() => harness.feed.newer)
    expect(harness.feed.rows).toHaveLength(400)
    expect(harness.feed.rows[0]!.info.id).toBe(first)
    expect(harness.feed.rows.some((row) => row.info.id === "msg_401")).toBe(false)

    harness.dispose()
  })

  test("a full held window still follows the tail and trims the oldest row when stuck to the bottom", async () => {
    const journal = createJournal(1)
    const history = historyOf(400)
    const harness = setup(
      {
        changes: journal.page,
        messages: async () => page(history),
        message: async (messageID) => history.find((row) => row.info.id === messageID),
      },
      { following: () => true },
    )

    await waitFor(() => harness.feed.status === "ready")
    expect(harness.feed.rows).toHaveLength(400)

    harness.stream()!.push("/gui-v2/session-feed", messageUpdated(message("ses_feed", "msg_new", "assistant", 900)))
    await flushTick()

    expect(harness.feed.rows).toHaveLength(400)
    expect(harness.feed.rows[0]!.info.id).toBe("msg_002")
    expect(harness.feed.rows.at(-1)!.info.id).toBe("msg_new")
    expect(harness.feed.newer).toBe(false)

    harness.dispose()
  })

  test("does not synthesize a part from an orphan delta that arrives before the snapshot baseline", async () => {
    const snapshot = pendingRead()
    const harness = setup({ changes: createJournal().page, messages: () => snapshot.read() })
    await snapshot.started
    const info = message("ses_feed", "msg_1", "assistant", 100)
    harness.stream()!.push("/gui-v2/session-feed", messageUpdated(info))
    harness.stream()!.push("/gui-v2/session-feed", partDelta("msg_1", "prt_1", "C"))
    await flushTick()

    // 没有 part 基线时孤立 delta 直接丢弃，不凭增量新建正文。
    expect(harness.feed.rows[0]!.parts).toHaveLength(0)

    snapshot.resolve(page([{ info, parts: [textPart("ses_feed", "msg_1", "prt_1", "AB")] }]))
    await waitFor(() => harness.feed.status === "ready")
    expect(harness.feed.rows[0]!.parts[0]).toMatchObject({ text: "AB" })

    harness.dispose()
  })

  test("ignores events from other directories or sessions", async () => {
    const journal = createJournal()
    const info = message("ses_feed", "msg_1", "user", 100)
    const harness = setup({ changes: journal.page, messages: async () => page([{ info, parts: [] }]) })

    await waitFor(() => harness.feed.status === "ready")
    harness.stream()!.push("/other/directory", messageUpdated(message("ses_feed", "msg_2", "assistant", 200)))
    harness.stream()!.push("/gui-v2/session-feed", messageUpdated(message("ses_other", "msg_3", "assistant", 300)))
    await flushTick()

    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1"])
    harness.dispose()
  })

  test("a transient first watermark failure recovers automatically without reading an unverified page", async () => {
    let reads = 0
    vi.useFakeTimers()
    const harness = setup({
      changes: () => {
        if (!reads++) throw new Error("unavailable", { cause: { status: 503 } })
        return { latest: 1, oldest: 0, cursor: 1, changes: [], hasMore: false, reset: false }
      },
      messages: async () => page(historyOf(1)),
    })
    try {
      await settleMicrotasks()
      expect(harness.feed.status).toBe("loading")
      expect(harness.calls.messages).toHaveLength(0)
      vi.advanceTimersByTime(500)
      await settleMicrotasks()
      expect(harness.feed.status).toBe("ready")
      expect(harness.calls.messages).toHaveLength(1)
    } finally {
      harness.dispose()
      vi.useRealTimers()
    }
  })

  test("retries the watermark/snapshot after the first catch-up fails", async () => {
    const journal = createJournal(2)
    let fail = true
    let messages = 0
    const info = message("ses_feed", "msg_1", "user", 100)
    const harness = setup({
      changes: (query) => {
        if (fail && query.after === "-1") throw new Error("offline")
        return journal.page(query)
      },
      messages: async () => {
        messages += 1
        return page([{ info, parts: [] }])
      },
    })

    await waitFor(() => harness.feed.status === "error")
    fail = false
    harness.feed.retry()
    await waitFor(() => harness.feed.status === "ready")

    expect(messages).toBe(1)
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1"])
    harness.dispose()
  })

  test("dispose aborts the feed's own stream and in-flight page read without touching session execution", async () => {
    const journal = createJournal()
    let pageSignal: AbortSignal | undefined
    const harness = setup({
      changes: journal.page,
      messages: async (_query, request) => {
        pageSignal = request?.signal
        return new Promise(() => undefined)
      },
    })

    await waitFor(() => harness.calls.messages.length === 1)
    const streamSignal = harness.calls.events[0]?.signal
    harness.dispose()

    expect(streamSignal?.aborted).toBe(true)
    expect(pageSignal?.aborted).toBe(true)
    // 运行中任务属于 core：feed 没有 abort/cancel 调用面，dispose 只撤销自己的读取。
    expect(harness.feed.status).toBe("loading")
  })

  test("session.error surfaces the last failure for this session on the existing stream", async () => {
    const harness = setup({
      messages: async () => page([{ info: message("ses_feed", "msg_1", "user", 100), parts: [] }]),
    })
    await waitFor(() => harness.feed.status === "ready")
    await waitFor(() => !!harness.stream())

    const seen: string[] = []
    const off = harness.feed.subscribe((payload) => seen.push(payload.type))
    harness.stream()!.push("/gui-v2/session-feed", event({
      id: "evt_err", type: "session.error",
      properties: { sessionID: "ses_feed", error: { name: "ProviderAuthError", data: { providerID: "test", message: "bad key" } } },
    }))
    await waitFor(() => harness.feed.lastError?.id === "evt_err")
    expect(harness.feed.lastError?.message).toMatch(/Sign in|登录/)
    expect(harness.feed.lastError?.message).not.toContain("bad key")
    // 错误不改消息窗口。
    expect(harness.feed.rows.map((row) => row.info.id)).toEqual(["msg_1"])

    // 其他会话的错误不能覆盖本会话状态。
    harness.stream()!.push("/gui-v2/session-feed", sessionError("evt_other", "ses_other", "other error"))
    await flushTick()
    expect(harness.feed.lastError?.id).toBe("evt_err")
    harness.stream()!.push("/gui-v2/session-feed", sessionError("evt_next", "ses_feed", "file not found"))
    await waitFor(() => harness.feed.lastError?.id === "evt_next")
    expect(harness.feed.lastError?.message).toBe("file not found")
    expect(harness.feed.lastError?.failure).toBeUndefined()
    expect(seen).toContain("session.error")
    off()
    harness.dispose()
  })

  test("a new run retires a prior abort, not the current run's error or the failed message", async () => {
    const sessionID = "ses_feed"
    const error = { name: "MessageAbortedError", data: { message: "Aborted" } } as const
    const previous = { ...message(sessionID, "msg_1", "assistant", 100), error }
    const harness = setup({ messages: async () => page([{ info: previous, parts: [] }]) })
    const push = (item: Event) => harness.stream()!.push("/gui-v2/session-feed", item)
    // Wait for the last event of each batch, including phases after a failure.
    const flushThrough = (item: Event) =>
      new Promise<void>((resolve) => {
        const off = harness.feed.subscribe((payload) => {
          if (payload !== item) return
          off()
          resolve()
        })
        push(item)
      })
    const status = (id: string, status: object) => event({ type: "session.status", properties: { sessionID: id, status } })
    try {
      await waitFor(() => harness.feed.status === "ready" && !!harness.stream())
      push(event({ id: "evt_abort", type: "session.error", properties: { sessionID, error } }))
      push(status(sessionID, { type: "idle" }))
      push(status("ses_other", { type: "busy", since: 200 }))
      await waitFor(() => harness.feed.lastError?.id === "evt_abort")
      await flushThrough(status(sessionID, { type: "busy", since: 200 }))
      expect(harness.feed.lastError).toBeUndefined()
      expect(harness.feed.rows[0]!.info).toMatchObject({ error })

      push(sessionError("evt_new", sessionID, "new failure"))
      push(status(sessionID, { type: "busy", since: 200, phase: "awaiting" }))
      await flushThrough(messageUpdated(previous))
      expect(harness.feed.lastError?.message).toBe("new failure")
      // The start event may have been missed on a reconnect; a new live reply is sufficient.
      await flushThrough(messageUpdated(message(sessionID, "msg_2", "assistant", 300)))
      expect(harness.feed.lastError).toBeUndefined()

      // A single SSE flush can contain the start, a failure and another phase of the same run.
      push(status(sessionID, { type: "busy", since: 400, phase: "preparing" }))
      push(sessionError("evt_current", sessionID, "current failure"))
      await flushThrough(status(sessionID, { type: "busy", since: 400, phase: "awaiting" }))
      expect(harness.feed.lastError?.id).toBe("evt_current")

      // Older servers without since still signal a run boundary via idle.
      push(status(sessionID, { type: "busy" }))
      await flushThrough(sessionError("evt_legacy", sessionID, "legacy failure"))
      expect(harness.feed.lastError?.id).toBe("evt_legacy")
      push(status(sessionID, { type: "idle" }))
      await flushThrough(status(sessionID, { type: "busy" }))
      expect(harness.feed.lastError).toBeUndefined()
    } finally {
      harness.dispose()
    }
  })

  describe("loadAround", () => {
    const idsOf = (feed: SessionFeed) => feed.rows.map((row) => row.info.id)

    test("loads one contiguous window around a target far outside the held window with bounded cursor reads", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const harness = setup({
        changes: journal.page,
        messages: async (query) => {
          if (query.before === "msg_210") return page(history.slice(189, 209), "older-more")
          if (query.after === "msg_209") return page(history.slice(209, 229), "newer-more")
          return page(history.slice(360), "older")
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        expect(idsOf(harness.feed)).toEqual(history.slice(360).map((row) => row.info.id))
        const seen = harness.calls.messages.length

        expect(await harness.feed.loadAround("msg_210", new AbortController().signal)).toBe(true)

        const ids = idsOf(harness.feed)
        expect(ids).toHaveLength(40)
        expect(ids[0]).toBe("msg_190")
        expect(ids.at(-1)).toBe("msg_229")
        expect(ids).toContain("msg_210")
        expect(harness.feed.more).toBe(true)
        expect(harness.feed.newer).toBe(true)
        expect(harness.feed.status).toBe("ready")

        // 只从目标游标读两段：前 20 条 + 目标及其后 19 条；不从最新页开始逐页扫。
        const reads = harness.calls.messages.slice(seen)
        expect(reads).toHaveLength(2)
        expect(reads[0]).toMatchObject({
          sessionID: "ses_feed", directory: "/gui-v2/session-feed", limit: 20, before: "msg_210",
          view: "display", attachments: "reference",
        })
        expect(reads[1]).toMatchObject({ sessionID: "ses_feed", limit: 20, after: "msg_209" })
        expect(reads.every((call) => call.before !== undefined || call.after !== undefined)).toBe(true)
        expect(reads.every((call) => (call.limit ?? 0) <= 21)).toBe(true)
        // 目标行取自显示分页（当前分支），不单独读可能命中 detached 兄弟行的 session.message。
        expect(harness.calls.single).toHaveLength(0)
      } finally {
        harness.dispose()
      }
    })

    test("returns true for an already loaded row without another read", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const harness = setup({ changes: journal.page, messages: async () => page(history.slice(360), "older") })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const seen = harness.calls.messages.length
        const rows = harness.feed.rows

        expect(await harness.feed.loadAround("msg_390", new AbortController().signal)).toBe(true)
        expect(harness.calls.messages).toHaveLength(seen)
        expect(harness.feed.rows).toBe(rows)
      } finally {
        harness.dispose()
      }
    })

    test("a deleted target resolves false and keeps the held window", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const harness = setup({
        changes: journal.page,
        messages: async (query) => {
          if (query.before === "msg_gone") throw Object.assign(new Error("bad request"), { cause: { status: 400 } })
          return page(history.slice(360), "older")
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const before = idsOf(harness.feed)

        expect(await harness.feed.loadAround("msg_gone", new AbortController().signal)).toBe(false)
        expect(idsOf(harness.feed)).toEqual(before)
        expect(harness.feed.more).toBe(true)
        expect(harness.feed.newer).toBe(false)
        expect(harness.feed.status).toBe("ready")
        // 定位驱逐了在途补拉：失败路径也要把 journal 水位重新推进。
        await waitFor(() => harness.calls.changes.some((call) => call.after === "0"))
      } finally {
        harness.dispose()
      }
    })

    test("does not splice a target removed while the locate read is in flight", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const forward = pendingRead()
      const harness = setup({
        changes: journal.page,
        messages: async (query) => {
          if (query.before === "msg_210") return page(history.slice(189, 209), "older-more")
          if (query.after === "msg_209") return forward.read()
          return page(history.slice(360), "older")
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const before = idsOf(harness.feed)
        const loading = harness.feed.loadAround("msg_210", new AbortController().signal)
        await forward.started

        await harness.stream()!.pushAndWait("/gui-v2/session-feed", messageRemoved("msg_210"))
        forward.resolve(page(history.slice(209, 229), "newer-more"))

        expect(await loading).toBe(false)
        expect(idsOf(harness.feed)).toEqual(before)
        expect(harness.feed.status).toBe("ready")
      } finally {
        harness.dispose()
      }
    })

    test("rejects a target that is no longer on the selected branch instead of splicing it", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const harness = setup({
        changes: journal.page,
        messages: async (query) => {
          if (query.before === "msg_210") return page(history.slice(189, 209), "older-more")
          // msg_210 已切走：显示分页的下一段从 msg_211 开始。
          if (query.after === "msg_209") return page(history.slice(210, 230), "newer-more")
          return page(history.slice(360), "older")
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const before = idsOf(harness.feed)

        expect(await harness.feed.loadAround("msg_210", new AbortController().signal)).toBe(false)
        expect(idsOf(harness.feed)).toEqual(before)
        expect(harness.feed.status).toBe("ready")
      } finally {
        harness.dispose()
      }
    })

    test("a newer locate replaces an in-flight locate and the stale page cannot commit", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const staleRead = abortableRead()
      const harness = setup({
        changes: journal.page,
        messages: (query, request) => {
          if (query.before === "msg_210") return staleRead.read(request?.signal)
          if (query.before === "msg_390") return Promise.resolve(page(history.slice(369, 389), "older-more"))
          if (query.after === "msg_389") return Promise.resolve(page(history.slice(389, 400)))
          return Promise.resolve(page(history.slice(0, 40), "older"))
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const stale = harness.feed.loadAround("msg_210", new AbortController().signal)
        const staleSignal = await staleRead.started
        expect(staleSignal?.aborted).toBe(false)

        const fresh = harness.feed.loadAround("msg_390", new AbortController().signal)
        expect(staleSignal?.aborted).toBe(true)

        expect(((await settled(stale)).error as Error | undefined)?.name).toBe("AbortError")
        expect(await fresh).toBe(true)

        const ids = idsOf(harness.feed)
        expect(ids).toHaveLength(31)
        expect(ids[0]).toBe("msg_370")
        expect(ids.at(-1)).toBe("msg_400")
        expect(ids).toContain("msg_390")
        expect(ids).not.toContain("msg_210")
        expect(harness.feed.more).toBe(true)
        expect(harness.feed.newer).toBe(false)
      } finally {
        harness.dispose()
      }
    })

    test("jump to latest evicts an in-flight locate without letting its window commit", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const locateRead = abortableRead()
      const harness = setup({
        changes: journal.page,
        messages: (query, request) => {
          if (query.before === "msg_100") return locateRead.read(request?.signal)
          if (query.limit === 40) return Promise.resolve(page(history.slice(0, 40), "older"))
          return Promise.resolve(page(history.slice(200)))
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const locate = harness.feed.loadAround("msg_100", new AbortController().signal)
        const locateSignal = await locateRead.started
        expect(locateSignal?.aborted).toBe(false)

        const latest = harness.feed.loadLatest()
        expect(locateSignal?.aborted).toBe(true)
        expect(((await settled(locate)).error as Error | undefined)?.name).toBe("AbortError")
        expect((await settled(latest)).error).toBeUndefined()

        const ids = idsOf(harness.feed)
        expect(ids).toHaveLength(200)
        expect(ids[0]).toBe("msg_201")
        expect(ids.at(-1)).toBe("msg_400")
        expect(ids).not.toContain("msg_100")
        expect(harness.feed.newer).toBe(false)
      } finally {
        harness.dispose()
      }
    })

    test("an external abort rejects the locate and keeps the held window", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const locateRead = abortableRead()
      const harness = setup({
        changes: journal.page,
        messages: (query, request) => {
          if (query.before === "msg_210") return locateRead.read(request?.signal)
          return Promise.resolve(page(history.slice(360), "older"))
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        const before = idsOf(harness.feed)
        const controller = new AbortController()
        const loading = harness.feed.loadAround("msg_210", controller.signal)
        const locateSignal = await locateRead.started
        expect(locateSignal?.aborted).toBe(false)

        controller.abort()
        expect(locateSignal?.aborted).toBe(true)
        expect(((await settled(loading)).error as Error | undefined)?.name).toBe("AbortError")
        expect(idsOf(harness.feed)).toEqual(before)
        expect(harness.feed.status).toBe("ready")
        // 取消路径也补 journal，水位不会停在旧值。
        await waitFor(() => harness.calls.changes.some((call) => call.after === "0"))
      } finally {
        harness.dispose()
      }
    })

    test("dispose aborts an in-flight locate without committing it", async () => {
      const journal = createJournal()
      const history = historyOf(400)
      const locateRead = abortableRead()
      const harness = setup({
        changes: journal.page,
        messages: (query, request) => {
          if (query.before === "msg_210") return locateRead.read(request?.signal)
          return Promise.resolve(page(history.slice(360), "older"))
        },
      })

      await waitFor(() => harness.feed.status === "ready")
      const before = idsOf(harness.feed)
      const loading = harness.feed.loadAround("msg_210", new AbortController().signal)
      const locateSignal = await locateRead.started
      harness.dispose()

      expect(locateSignal?.aborted).toBe(true)
      expect(((await settled(loading)).error as Error | undefined)?.name).toBe("AbortError")
      expect(idsOf(harness.feed)).toEqual(before)
    })

    test("locating the first visible message fills only the newer side, then the latest locate closes the newer gap", async () => {
      const journal = createJournal()
      const history = historyOf(300)
      const harness = setup({
        changes: journal.page,
        messages: async (query) => {
          if (query.before === "msg_001") return page([])
          if (query.after === "msg_001") return page(history.slice(1, 21), "newer-more")
          if (query.before === "msg_002") return page(history.slice(0, 1))
          if (query.before === "msg_300") return page(history.slice(279, 299), "older-more")
          if (query.after === "msg_299") return page(history.slice(299, 300))
          return page(history.slice(260), "older")
        },
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        expect(await harness.feed.loadAround("msg_001", new AbortController().signal)).toBe(true)

        let ids = idsOf(harness.feed)
        expect(ids).toHaveLength(21)
        expect(ids[0]).toBe("msg_001")
        expect(ids.at(-1)).toBe("msg_021")
        expect(harness.feed.more).toBe(false)
        expect(harness.feed.newer).toBe(true)

        expect(await harness.feed.loadAround("msg_300", new AbortController().signal)).toBe(true)

        ids = idsOf(harness.feed)
        expect(ids).toHaveLength(21)
        expect(ids[0]).toBe("msg_280")
        expect(ids.at(-1)).toBe("msg_300")
        expect(harness.feed.more).toBe(true)
        expect(harness.feed.newer).toBe(false)
      } finally {
        harness.dispose()
      }
    })

    test("a reconnect snapshot keeps the located anchor when it still has a newer gap", async () => {
      const journal = createJournal(1)
      const history = historyOf(500)
      const rowsByID = new Map(history.map((row) => [row.info.id, row]))
      const retained = Promise.withResolvers<void>()
      const harness = setup({
        changes: journal.page,
        messages: async (query) => {
          if (query.before === "msg_210") return page(history.slice(189, 209), "older-more")
          if (query.after === "msg_209") return page(history.slice(209, 229), "newer-more")
          if (query.after === "msg_190") {
            retained.resolve()
            return page(history.slice(190, 190 + (query.limit ?? 0)), "older-more")
          }
          return page(history.slice(460), "older")
        },
        message: async (messageID) => rowsByID.get(messageID),
      })

      try {
        await waitFor(() => harness.feed.status === "ready")
        expect(await harness.feed.loadAround("msg_210", new AbortController().signal)).toBe(true)
        expect(harness.feed.rows[0]!.info.id).toBe("msg_190")
        expect(harness.feed.newer).toBe(true)

        journal.resetOnNextPage()
        harness.stream()!.push("/gui-v2/session-feed", connected())
        await retained.promise
        await flushTick()

        expect(harness.calls.single).toContain("msg_190")
        expect(harness.feed.rows[0]!.info.id).toBe("msg_190")
        expect(harness.feed.rows.some((row) => row.info.id === "msg_210")).toBe(true)
        expect(harness.feed.rows.at(-1)!.info.id).toBe("msg_389")
        expect(harness.feed.newer).toBe(true)
        // 没有被最新页替换。
        expect(idsOf(harness.feed)).not.toContain("msg_461")
      } finally {
        harness.dispose()
      }
    })
  })
})
