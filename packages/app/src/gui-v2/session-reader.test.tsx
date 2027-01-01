import { beforeEach, expect, spyOn, test, vi } from "bun:test"
import type {
  Event,
  Message,
  MessageVersionGroup,
  OpencodeClient,
  Part,
  Session,
  TextPart,
} from "@redcode-ai/sdk/v2/client"
import { createSignal } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { render } from "solid-js/web"
import * as realFeed from "./session-feed"
import type { SessionFeed, SessionFeedError, SessionFeedRow } from "./session-feed"
import { describeTurnError } from "./turn-failure"
import { readerDraftKey, readerUnconfirmedKey, SessionReader, type SessionReaderProps } from "./session-reader"
import { SessionTurnRail } from "./session-turn-rail"
import { clearSessionViews, sessionView } from "./session-view"
import { assistantWorkspace, setWorkspaceAssistantResolver } from "./workspace-settings-profile"
import {
  newDraftAttemptKey,
  newDraftFilesKey,
  newDraftIdentityKey,
  newDraftKey,
  newDraftSessionKey,
  newDraftTextKey,
  newDraftWorktreeKey,
  readDraftFiles,
  readDraftWorktree,
  readStoredSend,
  writeDraftFiles,
  writeDraftIdentity,
  writeDraftSession,
  writeDraftText,
  writeStoredSend,
  type DraftSession,
} from "./session-draft"
import type { ComposerFile } from "./composer-files"
import { LocalDocumentReferenceContext, VoiceContext, type VoiceBridge } from "./desktop-bridge"
import { CODEX_VIDEO_REFERENCE_MIME, MEDIA_REFERENCE_MIME } from "@redcode-ai/core/util/media-reference"
import { createIslandClipboard, IslandClipboardContext, type IslandClipboard } from "./island-clipboard"

function readerClipboard() {
  return createIslandClipboard({ scope: "reader-clipboard-test", storage: {
    load: async () => [], put: async () => {}, remove: async () => {}, clear: async () => {}, close() {},
  } })
}

test("island clipboard appends a sourced text and file group to the current draft without sending", async () => {
  resetReaderStorage()
  const clipboard = readerClipboard()
  let sends = 0
  const client = { session: { promptAsync: async () => { sends++; return {} } } } as unknown as OpencodeClient
  const view = await mount(fakeFeed({ rows: [] }), client, {
    writeAttachment: async (folder, name) => folder + "/.attachments/" + name,
  }, clipboard)
  try {
    typeDraft(view.root, "Existing draft")
    await clipboard.add({ text: "Check this line", files: [new File(["details"], "note.txt", { type: "text/plain" })],
      source: { title: "Review", href: "#code/project/session", path: "src/main.ts", line: 12 },
    })
    expect(clipboard.canInsert()).toBe(true)
    expect(await clipboard.insert()).toBe(true)
    expect(draftField(view.root).value).toContain("Existing draft\n\n【Review · src/main.ts:12】\nCheck this line")
    expect(view.root.querySelectorAll('[data-slot="attachment"]')).toHaveLength(1)
    expect(clipboard.state.items).toHaveLength(2)
    expect(sends).toBe(0)
  } finally { view.dispose(); clipboard.dispose(); resetReaderStorage() }
})

test("island clipboard cannot append to a replacement draft after its attachment target unmounts", async () => {
  resetReaderStorage()
  const clipboard = readerClipboard()
  let finish: ((path: string) => void) | undefined
  let filename = ""
  const first = await mount(fakeFeed({ rows: [] }), {} as OpencodeClient, {
    writeAttachment: async (_folder, name) => { filename = name; return new Promise<string>((resolve) => { finish = resolve }) },
  }, clipboard)
  await clipboard.add({ text: "Old target only", files: [new File(["pending"], "note.txt", { type: "text/plain" })] })
  const inserting = clipboard.insert()
  await waitFor(() => !!finish, "pending clipboard attachment")
  first.dispose()
  const second = await mount(fakeFeed({ rows: [] }), {} as OpencodeClient, {}, clipboard)
  try {
    typeDraft(second.root, "Replacement draft")
    finish!(directory + "/.attachments/" + filename)
    expect(await inserting).toBe(false)
    expect(draftField(second.root).value).toBe("Replacement draft")
    expect(second.root.querySelectorAll('[data-slot="attachment"]')).toHaveLength(0)
    expect(clipboard.state.items).toHaveLength(2)
  } finally { second.dispose(); clipboard.dispose(); resetReaderStorage() }
})

const directory = "D:/gui-v2-reader-test"
const sessionID = "ses_reader_test"
const serverKey = "desktop:local"

type Row = SessionFeedRow

function message(id: string, role: "user" | "assistant", created = role === "user" ? 1 : 2): Message {
  return { id, sessionID, role, time: { created } } as unknown as Message
}

function row(id: string, role: "user" | "assistant", text: string, created?: number): Row {
  return {
    info: message(id, role, created),
    parts: [{ id: `${id}_text`, sessionID, messageID: id, type: "text", text }],
  }
}

const rows: Row[] = [
  row("msg_user", "user", "USER_TEXT"),
  {
    info: message("msg_assistant", "assistant"),
    parts: [
      {
        id: "part_reasoning", sessionID, messageID: "msg_assistant", type: "reasoning",
        text: "REASONING_BODY", time: { start: 1, end: 2 },
      },
      {
        id: "part_tool", sessionID, messageID: "msg_assistant", type: "tool",
        callID: "call_1", tool: "bash",
        state: {
          status: "completed", input: { command: "echo hi" }, output: "HEAVY_OUTPUT", title: "echo hi",
          metadata: {}, time: { start: 1, end: 2 },
        },
      },
      { id: "part_assistant_text", sessionID, messageID: "msg_assistant", type: "text", text: "ASSISTANT_TEXT" },
    ],
  },
]

type FeedControl = SessionFeed & {
  pushStatus(status: "loading" | "ready" | "error"): void
  pushNewer(newer: boolean): void
  pushEvent(event: Event): void
  pushRow(row: Row): void
  // 模拟 feed 处理完一条服务端事件后的行状态：message.updated / part.updated 与 message.removed。
  putRow(row: Row): void
  dropRow(messageID: string): void
}

function fakeFeed(seed: {
  rows: Row[]
  more?: boolean
  newer?: boolean
  status?: "loading" | "ready" | "error"
  older?: Row[]
}): FeedControl {
  const [rows, setRows] = createStore<Row[]>(seed.rows)
  const [status, setStatus] = createSignal(seed.status ?? "ready")
  const [more, setMore] = createSignal(seed.more ?? false)
  const [loadingOlder, setLoadingOlder] = createSignal(false)
  const [newer, setNewer] = createSignal(seed.newer ?? false)
  const [lastError, setLastError] = createSignal<SessionFeedError>()
  const subscribers = new Set<(event: Event) => void>()
  return {
    get rows() {
      return rows
    },
    get status() {
      return status()
    },
    get more() {
      return more()
    },
    get loadingOlder() {
      return loadingOlder()
    },
    get newer() {
      return newer()
    },
    get lastError() {
      return lastError()
    },
    async loadOlder() {
      if (loadingOlder() || !seed.older?.length) return
      setLoadingOlder(true)
      await Promise.resolve()
      setRows(reconcile([...seed.older, ...rows]))
      setMore(false)
      setLoadingOlder(false)
    },
    async loadLatest() {
      setNewer(false)
    },
    async loadAround(id, signal) {
      if (signal.aborted) return false
      if (rows.some((row) => row.info.id === id)) return true
      if (!seed.older?.some((row) => row.info.id === id)) return false
      setRows(reconcile([...seed.older, ...seed.rows]))
      setMore(false)
      return true
    },
    retry() {
      setStatus("ready")
    },
    subscribe(listener) {
      subscribers.add(listener)
      return () => {
        subscribers.delete(listener)
      }
    },
    pushStatus(next) {
      setStatus(next)
    },
    pushNewer(next) {
      setNewer(next)
    },
    pushEvent(event) {
      if (event.type === "session.error" && event.properties.sessionID === sessionID && event.properties.error) {
        setLastError({ id: event.id, ...describeTurnError(event.properties.error) })
      }
      for (const listener of [...subscribers]) listener(event)
    },
    pushRow(next) {
      setRows((rows) => [...rows, next])
    },
    putRow(next) {
      setRows((rows) => {
        const index = rows.findIndex((row) => row.info.id === next.info.id)
        if (index === -1) return [...rows, next]
        const copy = rows.slice()
        copy[index] = next
        return copy
      })
    },
    dropRow(messageID) {
      setRows((rows) => rows.filter((row) => row.info.id !== messageID))
    },
  }
}

let lastFeedOptions: { following?: () => boolean } | undefined

async function settle(root: HTMLElement) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (root.querySelector('[data-slot="row"]')) return
    if (root.querySelector('.session-reader-welcome[data-state="empty"]')) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`session reader did not render rows: ${root.textContent ?? ""}`)
}

async function waitForText(root: HTMLElement, text: string) {
  const deadline = Date.now() + 3000
  while (Date.now() < deadline) {
    if (root.textContent?.includes(text)) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`session reader did not render ${text}`)
}

async function mount(
  feed: FeedControl,
  client: OpencodeClient = {} as OpencodeClient,
  props: Partial<
    Pick<
      SessionReaderProps,
      "agent" | "model" | "variant" | "mode" | "compact" | "dailyHistory" | "titleRow" | "writeAttachment" | "desktop" | "registerHandoff" | "onOpenSession" | "session" | "soul"
    >
  > = {},
  clipboard?: IslandClipboard,
  localReferences?: () => boolean,
) {
  const root = document.createElement("div")
  document.body.append(root)
  // Only this mount consumes the substitute. A module-wide mock also replaces the
  // real journal in subsequently loaded suites, including through an ESM live binding.
  using feedFactory = spyOn(realFeed, "createSessionFeed").mockImplementationOnce((...args) => {
    lastFeedOptions = args[3]
    return feed
  })
  const scopedClient = Object.assign({}, client, {
    session: Object.assign({ status: async () => ({ data: {} }) }, client.session),
    permission: Object.assign({ list: async () => ({ data: [] }) }, client.permission),
    question: Object.assign({ list: async () => ({ data: [] }) }, client.question),
  })
  const dispose = render(
    () => (
      <LocalDocumentReferenceContext.Provider value={localReferences}>
      <IslandClipboardContext.Provider value={clipboard}><SessionReader
        client={scopedClient}
        directory={directory}
        sessionID={sessionID}
        serverKey={serverKey}
        {...props}
      /></IslandClipboardContext.Provider>
      </LocalDocumentReferenceContext.Provider>
    ),
    root,
  )
  await settle(root)
  return { root, dispose }
}

async function waitFor(assertion: () => boolean, label: string) {
  const deadline = Date.now() + 4000
  while (Date.now() < deadline) {
    if (assertion()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timed out waiting for ${label}`)
}

test("session metadata reads abort on branch change and reader disposal", async () => {
  const versions: AbortSignal[] = []
  const commands: AbortSignal[] = []
  const pending = Promise.withResolvers<{ data: [] }>()
  const read = (signals: AbortSignal[]) => (_params: unknown, options: { signal: AbortSignal }) => {
    signals.push(options.signal)
    return pending.promise
  }
  const client = {
    session: { messageVersions: read(versions) }, command: { list: read(commands) },
  } as unknown as OpencodeClient
  const feed = fakeFeed({ rows })
  const view = await mount(feed, client)
  try {
    feed.pushEvent({ type: "message.branches.switched", id: "switch", properties: { sessionID } })
    expect(versions).toHaveLength(2)
    expect(versions[0]?.aborted).toBe(true)
    expect(versions[1]?.aborted).toBe(false)
    expect(commands[0]?.aborted).toBe(false)
  } finally {
    view.dispose()
    pending.resolve({ data: [] })
  }
  expect(versions[1].aborted).toBe(true)
  expect(commands[0].aborted).toBe(true)
})

test("unbound Code bylines use the reader's own workspace and open profile settings", async () => {
  const view = await mount(fakeFeed({ rows: [row("msg_profile", "assistant", "reply")] }), undefined, { mode: "code" })
  const role = () => view.root.querySelector('[data-role="assistant"] .session-reader-role')?.textContent
  let section: string | undefined
  const listen: EventListener = (e) => { if (e instanceof CustomEvent) section = e.detail.section }
  window.addEventListener("gui-v2:settings", listen)
  try {
    expect(role()).toBe("RedSpace")
    setWorkspaceAssistantResolver((_id, _soul, key) => ({
      name: key === assistantWorkspace(serverKey, directory) ? "Whale" : "Other",
      src: "data:image/png;base64,YQ==",
    }))
    expect(role()).toBe("Whale")
    const avatar = view.root.querySelector<HTMLButtonElement>('[data-action="edit-assistant-profile"]')!
    expect(avatar.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,YQ==")
    avatar.click()
    expect(section).toBe("general")
  } finally {
    window.removeEventListener("gui-v2:settings", listen)
    view.dispose()
    setWorkspaceAssistantResolver(undefined)
  }
})

test("Code assistant bylines use the bound Soul's display name when its summary arrives", async () => {
  const client = {
    soul: { list: async () => ({ data: [
      { id: "another", displayName: "另一个伙伴" },
      { id: "deepseek_fatfish", name: "Fatfish", displayName: "大肥鱼" },
    ] }) },
  } as unknown as OpencodeClient
  const view = await mount(fakeFeed({ rows: [row("msg_fatfish", "assistant", "reply")] }), client, {
    mode: "code", soul: "deepseek_fatfish",
  })
  try {
    const byline = () => view.root.querySelector('[data-role="assistant"] .session-reader-role')?.textContent
    await waitFor(() => byline() === "大肥鱼", "bound Soul display name")
    expect(view.root.querySelector('[data-action="edit-assistant-profile"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

function draftField(root: HTMLElement) {
  return root.querySelector('[data-slot="draft"]') as HTMLTextAreaElement
}

function sendButton(root: HTMLElement) {
  return root.querySelector('[data-action="send-message"]') as HTMLButtonElement
}

// 真实键盘路径：改 DOM value 再派发 input，而不是直接调组件内部函数。
function typeDraft(root: HTMLElement, value: string) {
  const field = draftField(root)
  field.value = value
  field.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }))
  return field
}

// 模型选择器：打开弹层 → 选供应商（飞出层与面板视图共用 .mep-fly-row[data-provider-id]）
// → 点当前浏览供应商下的模型行。浏览供应商本身不提交，只有模型行会触发 onSelect。
async function chooseSessionModel(root: HTMLElement, providerID: string, modelID: string) {
  const details = root.querySelector("details.gui-v2-model") as HTMLDetailsElement
  details.open = true
  details.dispatchEvent(new Event("toggle"))
  await waitFor(() => !!root.querySelector('[data-component="model-effort-picker"]'), "model picker")
  root.querySelector<HTMLButtonElement>(".mep-provider-row")!.click()
  await waitFor(() => !!root.querySelector(`.mep-fly-row[data-provider-id="${providerID}"]`), "provider row")
  root.querySelector<HTMLButtonElement>(`.mep-fly-row[data-provider-id="${providerID}"]`)!.click()
  await waitFor(() => !!root.querySelector(`[data-model-id="${modelID}"]`), "model row")
  root.querySelector<HTMLButtonElement>(`[data-model-id="${modelID}"]`)!.click()
}

type PromptPayload = {
  directory?: string
  sessionID: string
  messageID?: string
  agent?: string
  model?: { providerID: string; modelID: string }
  variant?: string
  delivery?: string
  parts: Array<{ id?: string; type: string; text?: string; filename?: string; url?: string }>
}

function storedUser(payload: PromptPayload) {
  return {
    info: message(payload.messageID!, "user"),
    parts: payload.parts.map((part) => ({ ...part, sessionID, messageID: payload.messageID! })) as Part[],
  }
}

function sendClient(handlers: {
  prompt?: (payload: PromptPayload, options?: { signal?: AbortSignal }) => unknown | Promise<unknown>
  interrupt?: (payload: PromptPayload, options?: { signal?: AbortSignal }) => unknown | Promise<unknown>
  lookup?: (
    messageID: string,
  ) => { info: Message; parts: Part[] } | undefined | Promise<{ info: Message; parts: Part[] } | undefined>
  providers?: () => { data: { providers: unknown[] } }
}) {
  const prompts: PromptPayload[] = []
  const lookups: string[] = []
  const interruptions: PromptPayload[] = []
  const client = {
    session: {
      promptAsync: (payload: PromptPayload, options?: { signal?: AbortSignal }) => {
        prompts.push(payload)
        return handlers.prompt?.(payload, options)
      },
      interruptPrompt: (payload: PromptPayload, options?: { signal?: AbortSignal }) => {
        interruptions.push(payload)
        return handlers.interrupt?.(payload, options)
      },
      message: async (params: { messageID: string }) => {
        lookups.push(params.messageID)
        const found = await handlers.lookup?.(params.messageID)
        return found ? { data: found } : { response: { status: 404 } }
      },
    },
    config: { providers: async () => handlers.providers?.() ?? { data: { providers: [] } } },
    // 额度快照与真实 API 同形：选择器打开时会读一次，测试统一给空数组（缺数据不造）。
    provider: { quota: async () => ({ data: [] }) },
  }
  return { client: client as unknown as OpencodeClient, prompts, lookups, interruptions }
}

function resetReaderStorage() {
  localStorage.removeItem(readerDraftKey(serverKey, directory, sessionID))
  localStorage.removeItem(`${readerDraftKey(serverKey, directory, sessionID)}:files`)
  localStorage.removeItem(readerUnconfirmedKey(serverKey, directory, sessionID))
  localStorage.removeItem(readerDraftKey(serverKey, directory, sessionID) + ":parked")
}

// 视图状态按进程记忆，同一个会话键在整个文件里反复挂载；每例从干净的记忆开始，
// 需要跨挂载恢复的用例在一次测试里自己挂两次。
beforeEach(() => clearSessionViews())

// 阅读位置需要可量的几何：行矩形 = 内容坐标 - 视口滚动，视口固定内容高 1000、可视高 300。
// happy-dom 的布局全是 0，这里按 data-slot 临时接管这三个量，测完还原。
function mockGeometry(tops: Record<string, [top: number, height: number]>) {
  const proto = HTMLElement.prototype
  const original = (name: string) =>
    Object.getOwnPropertyDescriptor(proto, name) ?? Object.getOwnPropertyDescriptor(Element.prototype, name)!
  // 记下原定义是否就在 HTMLElement.prototype 上，还原时才不会把原型自己的访问器删掉。
  const local = (name: string) => !!Object.getOwnPropertyDescriptor(proto, name)
  const rect = original("getBoundingClientRect")
  const height = original("scrollHeight")
  const client = original("clientHeight")
  const heightHere = local("scrollHeight")
  const clientHere = local("clientHeight")
  const box = (top: number, px: number) =>
    ({ top, bottom: top + px, left: 0, right: 0, width: 0, height: px, x: 0, y: top }) as DOMRect
  const viewportOf = (element: HTMLElement) => element.closest('[data-slot="viewport"]') as HTMLElement | null
  Object.defineProperty(proto, "getBoundingClientRect", {
    configurable: true,
    value(this: HTMLElement) {
      const slot = this.dataset.slot
      if (slot === "viewport") return box(0, 300)
      const shape = slot === "row" ? tops[this.dataset.rowId!] : undefined
      if (!shape) return rect.value.call(this)
      return box(shape[0] - (viewportOf(this)?.scrollTop ?? 0), shape[1])
    },
  })
  const sized = (descriptor: PropertyDescriptor, px: number) => ({
    configurable: true,
    get(this: HTMLElement) {
      return this.dataset.slot === "viewport" ? px : descriptor.get!.call(this)
    },
  })
  Object.defineProperty(proto, "scrollHeight", sized(height, 1000))
  Object.defineProperty(proto, "clientHeight", sized(client, 300))
  const entry = proto as unknown as Record<string, unknown>
  return () => {
    if (heightHere) Object.defineProperty(proto, "scrollHeight", height)
    else delete entry.scrollHeight
    if (clientHere) Object.defineProperty(proto, "clientHeight", client)
    else delete entry.clientHeight
    Object.defineProperty(proto, "getBoundingClientRect", rect)
  }
}

const scroll = (viewport: HTMLElement, top: number) => {
  viewport.scrollTop = top
  viewport.dispatchEvent(new Event("scroll"))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

test("native display restoration keeps a historical row after its geometry changes while hidden", async () => {
  const tops: Record<string, [number, number]> = { msg_before: [0, 240], msg_here: [240, 760] }
  const restore = mockGeometry(tops)
  const [active, setActive] = createSignal(true)
  const view = await mount(
    fakeFeed({ rows: [row("msg_before", "user", "A"), row("msg_here", "user", "B")] }),
    undefined,
    {
      desktop: {
        get displayActive() {
          return active()
        },
      },
    },
  )
  try {
    const viewport = view.root.querySelector<HTMLElement>('[data-slot="viewport"]')!
    scroll(viewport, 260)
    setActive(false)
    tops.msg_before = [0, 360]
    tops.msg_here = [360, 640]
    setActive(true)
    await waitFor(() => viewport.scrollTop === 380, "same visible row and offset")
    expect(lastFeedOptions?.following?.()).toBe(false)
  } finally {
    view.dispose()
    restore()
  }
})

test("a settled reading row holds its offset during asynchronous content growth", async () => {
  const tops: Record<string, [number, number]> = { msg_before: [0, 240], msg_here: [240, 760] }
  const restore = mockGeometry(tops)
  const previousObserver = globalThis.ResizeObserver
  let resize: (() => void) | undefined
  globalThis.ResizeObserver = class {
    constructor(callback: () => void) {
      resize = callback
    }
    observe() {}
    disconnect() {}
    unobserve() {}
  } as unknown as typeof ResizeObserver
  const view = await mount(fakeFeed({ rows: [row("msg_before", "user", "A"), row("msg_here", "user", "B")] }))
  try {
    const viewport = view.root.querySelector<HTMLElement>('[data-slot="viewport"]')!
    scroll(viewport, 260)
    await sleep(170)
    tops.msg_before = [0, 360]
    tops.msg_here = [360, 760]
    resize?.()
    expect(viewport.scrollTop).toBe(380)
    expect(lastFeedOptions?.following?.()).toBe(false)
  } finally {
    view.dispose()
    restore()
    globalThis.ResizeObserver = previousObserver
  }
})

test("passes the viewport's stick intent to the feed", async () => {
  const view = await mount(fakeFeed({ rows }))
  try {
    const viewport = view.root.querySelector('[data-slot="viewport"]') as HTMLDivElement
    expect(viewport).not.toBeNull()
    expect(lastFeedOptions?.following?.()).toBe(true)

    Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 })
    Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 300 })
    viewport.scrollTop = 500
    viewport.dispatchEvent(new Event("scroll"))
    viewport.scrollTop = 200
    viewport.dispatchEvent(new Event("scroll"))
    expect(lastFeedOptions?.following?.()).toBe(false)

    viewport.scrollTop = 700
    viewport.dispatchEvent(new Event("scroll"))
    expect(lastFeedOptions?.following?.()).toBe(true)
  } finally {
    view.dispose()
  }
})

test("renders real text and keeps reasoning/tool bodies out of the DOM until expanded", async () => {
  const view = await mount(fakeFeed({ rows }))
  try {
    expect(view.root.textContent).toContain("USER_TEXT")
    expect(view.root.textContent).toContain("ASSISTANT_TEXT")
    expect(view.root.textContent).not.toContain("REASONING_BODY")
    expect(view.root.textContent).not.toContain("HEAVY_OUTPUT")

    const toolToggle = view.root.querySelector('[data-slot="tool"] .session-reader-toggle') as HTMLButtonElement
    toolToggle.click()
    await Promise.resolve()
    expect(view.root.querySelector('[data-slot="tool-output"]')?.textContent).toContain("HEAVY_OUTPUT")

    const reasoningToggle = view.root.querySelector(
      '[data-slot="reasoning"] .session-reader-toggle',
    ) as HTMLButtonElement
    reasoningToggle.click()
    await Promise.resolve()
    expect(view.root.querySelector('[data-slot="reasoning"]')?.textContent).toContain("REASONING_BODY")
  } finally {
    view.dispose()
  }
})

test("keeps loaded rows and reading context while a reconnect shows a status overlay", async () => {
  const feed = fakeFeed({ rows: [row("msg_one", "user", "KEPT_TEXT")] })
  const view = await mount(feed)
  try {
    feed.pushStatus("loading")
    await Promise.resolve()
    expect(view.root.textContent).toContain("KEPT_TEXT")
    expect(view.root.querySelector(".session-reader-overlay")?.textContent).toContain("Loading")
    expect(view.root.querySelector('[data-component="session-reader"]')?.getAttribute("aria-busy")).toBe("true")

    feed.pushStatus("error")
    await Promise.resolve()
    expect(view.root.textContent).toContain("KEPT_TEXT")
    const errorOverlay = view.root.querySelector(".session-reader-overlay-error") as HTMLElement
    expect(errorOverlay).not.toBeNull()
    ;(errorOverlay.querySelector("button") as HTMLButtonElement).click()
    await Promise.resolve()
    expect(view.root.querySelector(".session-reader-overlay-error")).toBeNull()
  } finally {
    view.dispose()
  }
})

test("older pages load through the explicit gap control", async () => {
  const feed = fakeFeed({
    rows: [row("msg_latest", "assistant", "LATEST_ONLY", 10)], more: true,
    older: [row("msg_older", "user", "OLDER_ONLY", 1)],
  })
  const view = await mount(feed)
  try {
    expect(view.root.textContent).toContain("LATEST_ONLY")
    const olderButton = view.root.querySelector('[data-slot="older"]') as HTMLButtonElement
    expect(olderButton).not.toBeNull()
    olderButton.click()
    await waitForText(view.root, "OLDER_ONLY")
    // 没有下一页后按钮消失，但固定高度的槽位仍在，正文不被二次推移。
    expect(view.root.querySelector('[data-slot="older"]')).toBeNull()
    expect(view.root.querySelector(".session-reader-older-slot")).not.toBeNull()
  } finally {
    view.dispose()
  }
})

test("the newer gap is explicit and clears through loadLatest", async () => {
  const feed = fakeFeed({ rows: [row("msg_current", "assistant", "CURRENT_TEXT")], newer: true })
  const view = await mount(feed)
  try {
    const gap = view.root.querySelector('[data-slot="newer"]') as HTMLButtonElement
    expect(gap).not.toBeNull()
    gap.click()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(view.root.querySelector('[data-slot="newer"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a failed jump keeps the current row and only a successful retry follows the tail", async () => {
  const restore = mockGeometry({ msg_here: [0, 1000] })
  const feed = fakeFeed({ rows: [row("msg_here", "user", "Reading here")], newer: true })
  const view = await mount(feed)
  try {
    const viewport = view.root.querySelector<HTMLElement>('[data-slot="viewport"]')!
    scroll(viewport, 250)
    using fail = spyOn(feed, "loadLatest").mockRejectedValueOnce(Error("unavailable"))
    view.root.querySelector<HTMLButtonElement>('[data-slot="newer"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="latest-error"]'), "latest retry")
    expect(viewport.scrollTop).toBe(250)
    expect(lastFeedOptions?.following?.()).toBe(false)
    view.root.querySelector<HTMLButtonElement>('[data-slot="latest-error"] button')!.click()
    await waitFor(() => lastFeedOptions?.following?.() === true, "a confirmed tail")
    expect(view.root.querySelector('[data-slot="latest-error"]')).toBeNull()
  } finally {
    view.dispose()
    restore()
  }
})

test("returning to latest while an older page is loading takes ownership of the window", async () => {
  const restore = mockGeometry({ msg_here: [0, 1000] })
  const feed = fakeFeed({ rows: [row("msg_here", "user", "Here")], more: true, older: [row("msg_old", "user", "Older")] })
  const view = await mount(feed)
  try {
    using latest = spyOn(feed, "loadLatest").mockRejectedValueOnce(Error("offline"))
    view.root.querySelector<HTMLButtonElement>('[data-slot="older"]')!.click()
    expect(feed.loadingOlder).toBe(true)
    view.root.querySelector<HTMLButtonElement>('[data-slot="latest"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="latest-error"]'), "a retryable jump")
    view.root.querySelector<HTMLButtonElement>('[data-slot="latest-error"] button')!.click()
    expect(latest).toHaveBeenCalledTimes(2)
    await waitFor(() => lastFeedOptions?.following?.() === true, "latest window ready")
  } finally {
    view.dispose()
    restore()
  }
})

test("fold state and reading intent survive leaving and reopening the session", async () => {
  const first = await mount(fakeFeed({ rows }))
  const reasoningToggle = first.root.querySelector(
    '[data-slot="reasoning"] .session-reader-toggle',
  ) as HTMLButtonElement
  reasoningToggle.click()
  await Promise.resolve()
  const viewport = first.root.querySelector('[data-slot="viewport"]') as HTMLDivElement
  Object.defineProperty(viewport, "scrollHeight", { configurable: true, value: 1000 })
  Object.defineProperty(viewport, "clientHeight", { configurable: true, value: 300 })
  scroll(viewport, 500)
  scroll(viewport, 200)
  expect(lastFeedOptions?.following?.()).toBe(false)
  first.dispose()

  const second = await mount(fakeFeed({ rows }))
  try {
    // 上翻读历史的意图被带回：新阅读器一开始就不追尾。
    expect(lastFeedOptions?.following?.()).toBe(false)
    expect(second.root.querySelector('[data-slot="reasoning"]')?.textContent).toContain("REASONING_BODY")
    // 没被动过的工具仍是默认收起。
    expect(second.root.querySelector('[data-slot="tool-output"]')).toBeNull()

    // 回到底部后离开，下一次再打开就恢复跟随。
    const secondViewport = second.root.querySelector('[data-slot="viewport"]') as HTMLDivElement
    Object.defineProperty(secondViewport, "scrollHeight", { configurable: true, value: 1000 })
    Object.defineProperty(secondViewport, "clientHeight", { configurable: true, value: 300 })
    scroll(secondViewport, 700)
    expect(lastFeedOptions?.following?.()).toBe(true)
    expect(sessionView(serverKey, directory, sessionID).follow).toBe(true)
  } finally {
    second.dispose()
  }
})

test("a failed tool the user collapsed stays collapsed after reopening", async () => {
  const failed: Row = {
    info: message("msg_failed", "assistant"),
    parts: [
      {
        id: "part_failed", sessionID, messageID: "msg_failed", type: "tool",
        callID: "call_2", tool: "bash",
        state: { status: "error", error: "FAILED_OUTPUT", input: {}, time: { start: 1, end: 2 } },
      } as unknown as Part,
    ],
  }
  const first = await mount(fakeFeed({ rows: [failed] }))
  // 失败的工具默认展开；用户收起是显式操作。
  expect(first.root.querySelector('[data-slot="tool-output"]')?.textContent).toContain("FAILED_OUTPUT")
  ;(first.root.querySelector('[data-slot="tool"] .session-reader-toggle') as HTMLButtonElement).click()
  await Promise.resolve()
  expect(first.root.querySelector('[data-slot="tool-output"]')).toBeNull()
  first.dispose()

  const second = await mount(fakeFeed({ rows: [failed] }))
  try {
    expect(second.root.querySelector('[data-slot="tool-output"]')).toBeNull()
    ;(second.root.querySelector('[data-slot="tool"] .session-reader-toggle') as HTMLButtonElement).click()
    await Promise.resolve()
    expect(second.root.querySelector('[data-slot="tool-output"]')?.textContent).toContain("FAILED_OUTPUT")
  } finally {
    second.dispose()
  }
})

test("reopening puts the first visible row back at its offset instead of jumping to the bottom", async () => {
  const geometry = mockGeometry({ msg_a: [0, 100], msg_b: [100, 100], msg_c: [200, 800] })
  const history = [row("msg_a", "user", "A_TEXT"), row("msg_b", "user", "B_TEXT"), row("msg_c", "assistant", "C_TEXT")]
  try {
    const first = await mount(fakeFeed({ rows: history }))
    scroll(first.root.querySelector('[data-slot="viewport"]') as HTMLDivElement, 600)
    expect(lastFeedOptions?.following?.()).toBe(false)
    // 滚动停下后记锚点：C 行的顶在视口上方 400px。
    await sleep(220)
    expect(sessionView(serverKey, directory, sessionID).anchor).toEqual({ id: "msg_c", offset: -400 })
    first.dispose()

    const second = await mount(fakeFeed({ rows: history }))
    try {
      expect(lastFeedOptions?.following?.()).toBe(false)
      await waitFor(
        () => (second.root.querySelector('[data-slot="viewport"]') as HTMLDivElement).scrollTop === 600,
        "the saved reading position",
      )
    } finally {
      second.dispose()
    }
  } finally {
    geometry()
  }
})

test("a cached preview restores the saved position before revalidation without cancelling its authoritative read", async () => {
  const geometry = mockGeometry({ msg_a: [0, 100], msg_b: [100, 100], msg_c: [200, 800] })
  const view = sessionView(serverKey, directory, sessionID)
  view.follow = false
  view.anchor = { id: "msg_c", offset: -400 }
  const feed = fakeFeed({ rows: [row("msg_a", "user", "A_TEXT"), row("msg_b", "user", "B_TEXT"), row("msg_c", "assistant", "C_TEXT")], status: "loading" })
  Object.defineProperty(feed, "preview", { get: () => feed.status !== "ready" })
  using around = spyOn(feed, "loadAround")
  const screen = await mount(feed)
  try {
    const viewport = screen.root.querySelector('[data-slot="viewport"]') as HTMLDivElement
    await waitFor(() => viewport.scrollTop === 600, "the cached preview anchor")
    expect(feed.status).toBe("loading")
    expect(around).not.toHaveBeenCalled()
    // Reading input supersedes the old restoration target while the fresh window loads.
    viewport.dispatchEvent(new WheelEvent("wheel", { bubbles: true }))
    scroll(viewport, 500)
    feed.pushStatus("ready")
    await sleep(40)
    expect(viewport.scrollTop).toBe(500)
    expect(around).not.toHaveBeenCalled()
  } finally {
    screen.dispose()
    geometry()
  }
})

test("reopening an off-window anchor reads its neighborhood without walking from the tail", async () => {
  const geometry = mockGeometry({ msg_old: [0, 100], msg_new: [100, 900] })
  const seed = () =>
    fakeFeed({
      rows: [row("msg_new", "user", "NEW_TEXT", 10)], more: true,
      older: [row("msg_old", "user", "OLD_TEXT", 1)],
    })
  try {
    const first = await mount(seed())
    ;(first.root.querySelector('[data-slot="older"]') as HTMLButtonElement).click()
    await waitForText(first.root, "OLD_TEXT")
    scroll(first.root.querySelector('[data-slot="viewport"]') as HTMLDivElement, 50)
    await sleep(220)
    expect(sessionView(serverKey, directory, sessionID).anchor).toEqual({ id: "msg_old", offset: -50 })
    first.dispose()

    const reopened = seed()
    using around = spyOn(reopened, "loadAround")
    using older = spyOn(reopened, "loadOlder")
    const second = await mount(reopened)
    try {
      expect(lastFeedOptions?.following?.()).toBe(false)
      await waitFor(
        () => (second.root.querySelector('[data-slot="viewport"]') as HTMLDivElement).scrollTop === 50,
        "the restored row inside the loaded older page",
      )
      expect(second.root.querySelector('[data-row-id="msg_old"]')).not.toBeNull()
      expect(around.mock.calls.map(([id]) => id)).toEqual(["msg_old"])
      expect(older).not.toHaveBeenCalled()
    } finally {
      second.dispose()
    }
  } finally {
    geometry()
  }
})

test("the hidden turn rail cancels stale reads and resumes only the latest unfinished revision", async () => {
  const [visible, show] = createSignal(false)
  const [revision, change] = createSignal("a")
  const calls: { signal: AbortSignal; finish: (label: string) => void }[] = []
  const client = {
    session: {
      outline: (_: unknown, { signal }: { signal: AbortSignal }) => new Promise((resolve) => {
        const finish = (label: string) => resolve({
          data: { sessionID, entries: [1, 2].map((turn) => ({ messageID: label + turn, turn, prompt: label })) },
        })
        calls.push({ signal, finish })
      }),
    },
  } as unknown as OpencodeClient
  const root = document.createElement("div")
  const dispose = render(() => (
    <SessionTurnRail client={client} directory={directory} sessionID={sessionID} visible={visible()} revision={revision()} onJump={async () => true} />
  ), root)
  try {
    change("b")
    expect(calls).toHaveLength(0)
    show(true)
    expect(calls).toHaveLength(1)
    show(false)
    expect(calls[0]!.signal.aborted).toBe(true)
    change("c")
    change("d")
    expect(calls).toHaveLength(1)
    show(true)
    expect(calls).toHaveLength(2)
    calls[1]!.finish("latest")
    await waitFor(() => !!root.querySelector('[data-message-id="latest1"]'), "latest outline")
    calls[0]!.finish("stale")
    await Promise.resolve()
    expect(root.querySelector('[data-message-id="stale1"]')).toBeNull()
    show(false)
    show(true)
    expect(calls).toHaveLength(2)
  } finally {
    dispose()
  }
})

test.each(["main", "daily"])("the %s turn navigator opens a message outside the loaded history window", async (mode) => {
  const geometry = mockGeometry({ msg_rail_old: [0, 160], msg_rail_new: [160, 840] })
  const feed = fakeFeed({
    rows: [row("msg_rail_new", "user", "Latest user message", 10)],
    older: [row("msg_rail_old", "user", "Older user message", 1)], more: true,
  })
  using around = spyOn(feed, "loadAround")
  using older = spyOn(feed, "loadOlder")
  const client = {
    session: {
      outline: async () => ({
        data: {
          sessionID,
          entries: [
            { messageID: "msg_rail_old", turn: 1, time: 1, prompt: "Older user message", response: "Earlier reply", promptClipped: false },
            { messageID: "msg_rail_new", turn: 2, time: 10, prompt: "Latest user message", promptClipped: false },
          ],
        },
      }),
    },
  } as unknown as OpencodeClient
  using reads = spyOn(client.session, "outline")
  const titleRow = document.createElement("div")
  document.body.append(titleRow)
  const view = await mount(feed, client, mode === "daily" ? { mode: "chat", compact: true, dailyHistory: () => null, titleRow } : {})
  try {
    const oldRow = () => view.root.querySelector('[data-row-id="msg_rail_old"]')
    const oldTick = () => view.root.querySelector<HTMLButtonElement>(
      '[data-component="session-turn-rail"] [data-message-id="msg_rail_old"]',
    )
    const toggle = titleRow.querySelector<HTMLButtonElement>('[data-action="toggle-session-turns"]')
    if (mode === "daily") {
      expect(reads).not.toHaveBeenCalled()
      toggle!.click()
      await waitForText(view.root, "Earlier reply")
    }
    await waitFor(() => !!oldTick(), "the whole-session outline")
    expect(oldRow()).toBeNull()
    oldTick()!.click()
    await waitFor(() => !!oldRow() && lastFeedOptions?.following?.() === false, "the older user message")
    expect(around.mock.calls.map(([id]) => id)).toEqual(["msg_rail_old"])
    expect(older).not.toHaveBeenCalled()
    if (mode === "daily") {
      expect(toggle!.getAttribute("aria-expanded")).toBe("false")
      toggle!.click()
      await waitFor(() => oldTick()?.getAttribute("aria-current") === "true", "the selected turn on reopen")
      expect(reads).toHaveBeenCalledTimes(1)
    }
  } finally {
    view.dispose()
    titleRow.remove()
    geometry()
  }
})

test("an anchor for a message that is gone falls back to following the latest", async () => {
  const geometry = mockGeometry({ msg_a: [0, 1000] })
  try {
    Object.assign(sessionView(serverKey, directory, sessionID), {
      follow: false, anchor: { id: "msg_gone", offset: 0 },
    })
    const view = await mount(fakeFeed({ rows: [row("msg_a", "user", "A_TEXT")] }))
    try {
      await waitFor(() => lastFeedOptions?.following?.() === true, "the fallback to the latest")
      await waitFor(
        () => (view.root.querySelector('[data-slot="viewport"]') as HTMLDivElement).scrollTop > 0,
        "the viewport at the tail",
      )
    } finally {
      view.dispose()
    }
  } finally {
    geometry()
  }
})

async function searchHit(root: HTMLElement, q: string) {
  root.querySelector<HTMLButtonElement>('[data-action="toggle-session-search"]')!.click()
  const input = root.querySelector<HTMLInputElement>('[data-slot="session-search-input"]')!
  input.value = q
  input.dispatchEvent(new Event("input", { bubbles: true }))
  input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))
  await waitFor(() => !!root.querySelector('[data-action="locate-search-hit"]'), "the server search hit")
  return root.querySelector<HTMLButtonElement>('[data-action="locate-search-hit"]')!
}

function historyClient(messageID: string, partID: string) {
  return {
    session: {
      query: async ({ q }: { q: string }) => ({
        data: {
          scannedParts: 12,
          results: [{ sessionID, messageID, partID, text: q, role: "assistant", createdAt: 1, offset: 0 }],
        },
      }),
    },
  } as unknown as OpencodeClient
}

test("going back to latest cancels a pending search navigation even with no newer gap", async () => {
  const geometry = mockGeometry({ msg_current: [0, 1000] })
  const feed = fakeFeed({ rows: [row("msg_current", "user", "current turn")] })
  const response = Promise.withResolvers<boolean>()
  using load = spyOn(feed, "loadAround").mockReturnValue(response.promise)
  const view = await mount(feed, historyClient("msg_far", "part_far"), { mode: "chat" })
  try {
    const draft = typeDraft(view.root, "keep the next draft")
    scroll(view.root.querySelector<HTMLDivElement>('[data-slot="viewport"]')!, 250)
    const hit = await searchHit(view.root, "old remark")
    hit.click()
    await waitFor(() => load.mock.calls.length === 1, "old window request")
    view.root.querySelector<HTMLButtonElement>('[data-slot="latest"]')!.click()
    expect(load.mock.calls[0]![1].aborted).toBe(true)
    response.resolve(true)
    await waitFor(() => hit.getAttribute("aria-busy") !== "true", "cancelled locate")
    expect(view.root.querySelector('[data-slot="search-error"], [data-search-target]')?.textContent).toBeUndefined()
    expect(lastFeedOptions?.following?.()).toBe(true)
    expect(draftField(view.root) === draft).toBe(true)
    expect(draft.value).toBe("keep the next draft")
  } finally {
    response.resolve(false)
    view.dispose()
    geometry()
  }
})

test("a disappeared hit isn't reported as located against different text in the same message", async () => {
  const feed = fakeFeed({ rows })
  const view = await mount(feed, historyClient("msg_assistant", "deleted_part"), { mode: "chat" })
  try {
    const hit = await searchHit(view.root, "ASSISTANT_TEXT")
    hit.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="search-error"]'), "unreachable part")
    expect(view.root.querySelector("[data-search-target]")?.textContent).toBeUndefined()
    expect(view.root.querySelector('[data-part-id="part_tool"] [aria-expanded]')?.getAttribute("aria-expanded")).toBe(
      "false",
    )
  } finally {
    view.dispose()
  }
})

test("a literal tool-name hit locates only its disclosure, not neighboring assistant text", async () => {
  const view = await mount(fakeFeed({ rows }), historyClient("msg_assistant", "part_tool"), { mode: "chat" })
  try {
    const hit = await searchHit(view.root, "bash")
    hit.click()
    await waitFor(() => !!view.root.querySelector("[data-search-target]"), "tool name on its disclosure")
    expect(view.root.querySelector<HTMLElement>("[data-search-target]")?.dataset.partId).toBe("part_tool")
    expect(view.root.querySelector('[data-part-id="part_tool"] [aria-expanded]')?.getAttribute("aria-expanded")).toBe(
      "true",
    )
    expect(view.root.querySelector('[data-slot="reasoning"] [aria-expanded]')?.getAttribute("aria-expanded")).toBe(
      "false",
    )
    if (!view.root.querySelector('[data-action="clear-session-search"]')) {
      view.root.querySelector<HTMLButtonElement>('[data-action="toggle-session-search"]')!.click()
    }
    view.root.querySelector<HTMLButtonElement>('[data-action="clear-session-search"]')!.click()
    expect(view.root.querySelector("[data-search-target]")?.textContent).toBeUndefined()
  } finally {
    view.dispose()
  }
})

test("draft restores by server/directory/session and an unedited window cannot clobber it", async () => {
  const key = readerDraftKey(serverKey, directory, sessionID)
  localStorage.removeItem(key)
  localStorage.setItem(key, "restored draft")

  const first = await mount(fakeFeed({ rows: [row("msg_draft", "user", "DRAFT_CONTEXT")] }))
  try {
    const textarea = first.root.querySelector('[data-slot="draft"]') as HTMLTextAreaElement
    expect(textarea.value).toBe("restored draft")

    textarea.value = "edited draft"
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(localStorage.getItem(key)).toBe("edited draft")

    const second = await mount(fakeFeed({ rows: [row("msg_draft", "user", "DRAFT_CONTEXT")] }))
    expect((second.root.querySelector('[data-slot="draft"]') as HTMLTextAreaElement).value).toBe("edited draft")
    // 另一个窗口写入更新内容；第二个窗口从未编辑，卸载时不得把它覆盖回旧值。
    localStorage.setItem(key, "newer from another window")
    second.dispose()
    expect(localStorage.getItem(key)).toBe("newer from another window")
  } finally {
    first.dispose()
  }
})

test("pagehide flushes a dirty draft before the debounce fires", async () => {
  const key = readerDraftKey(serverKey, directory, sessionID)
  localStorage.removeItem(key)
  const view = await mount(fakeFeed({ rows: [row("msg_pagehide", "user", "PAGEHIDE_CONTEXT")] }))
  try {
    const textarea = view.root.querySelector('[data-slot="draft"]') as HTMLTextAreaElement
    textarea.value = "quick refresh"
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
    window.dispatchEvent(new Event("pagehide"))
    expect(localStorage.getItem(key)).toBe("quick refresh")
  } finally {
    view.dispose()
  }
})

test("returning to a draft restores the selection without stealing focus or applying it to revised text", async () => {
  resetReaderStorage()
  const first = await mount(fakeFeed({ rows }))
  const field = typeDraft(first.root, "before/选中/after")
  field.setSelectionRange(7, 9, "backward")
  first.dispose()
  const other = document.createElement("button")
  document.body.append(other)
  other.focus()
  const second = await mount(fakeFeed({ rows }))
  try {
    const restored = draftField(second.root)
    expect(restored.value.slice(restored.selectionStart, restored.selectionEnd)).toBe("选中")
    expect(restored.selectionDirection).toBe("backward")
    expect(document.activeElement).toBe(other)
  } finally {
    second.dispose()
    other.remove()
  }
  writeDraftText(readerDraftKey(serverKey, directory, sessionID), "before/不同/after")
  const third = await mount(fakeFeed({ rows }))
  try {
    const changed = draftField(third.root)
    expect(changed.value).toBe("before/不同/after")
    expect(changed.selectionStart).toBe(changed.selectionEnd)
  } finally {
    third.dispose()
    resetReaderStorage()
  }
})

test("mixed paste replaces the selection once and persists the text independently of the attachment", async () => {
  resetReaderStorage()
  const view = await mount(fakeFeed({ rows }), undefined, {
    writeAttachment: async (folder, name) => `${folder}/.attachments/${name}`,
  })
  const field = typeDraft(view.root, "before/replaced/after")
  function paste(text: string, file?: File) {
    const event = new Event("paste", { bubbles: true, cancelable: true })
    Object.defineProperty(event, "clipboardData", {
      value: {
        files: file ? [file] : [],
        items: file ? [{ kind: "file", getAsFile: () => file }] : [],
        getData: (format: string) => (format === "text/plain" ? text : ""),
      },
    })
    field.dispatchEvent(event)
    return event.defaultPrevented
  }
  try {
    field.setSelectionRange(7, 15)
    expect(paste("图\r\n注", new File(["note"], "note.txt", { type: "text/plain" }))).toBe(true)
    expect(field.value).toBe("before/图\n注/after")
    expect(field.selectionStart).toBe(10)
    await waitFor(() => !!view.root.querySelector('[data-slot="attachment"]'), "pasted attachment")
    expect(paste("留字", new File(["zip"], "bad.zip", { type: "application/zip" }))).toBe(true)
    await waitFor(() => !!view.root.querySelector('[data-slot="attachment-error"]'), "separate attachment error")
    expect(field.value).toBe("before/图\n注留字/after")
    expect(paste("native")).toBe(false)
    const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
    expect(paste("", new File([png], "screen.png", { type: "image/png" }))).toBe(true)
    const thumbnail = () => view.root.querySelector<HTMLImageElement>('[data-action="preview-attachment"] img')
    await waitFor(() => !!thumbnail()?.getAttribute("src")?.startsWith("blob:"), "pasted image thumbnail")
    expect(field.value).toBe("before/图\n注留字/after")
    window.dispatchEvent(new Event("pagehide"))
    expect(localStorage.getItem(readerDraftKey(serverKey, directory, sessionID))).toBe(field.value)
  } finally {
    view.dispose()
    resetReaderStorage()
  }
})

test("draft keys are distinct per session and do not reuse the V1 prompt key", () => {
  const key = readerDraftKey(serverKey, directory, sessionID)
  expect(key).not.toBe(readerDraftKey(serverKey, directory, "ses_other"))
  expect(key).not.toContain(`session:${sessionID}:prompt`)
  expect(key.startsWith("RedCode.gui-v2.reader.draft.v1:")).toBe(true)
  expect(readerUnconfirmedKey(serverKey, directory, sessionID)).not.toBe(
    readerUnconfirmedKey(serverKey, directory, "ses_other"),
  )
})

test("send releases the first text immediately and a next draft survives the late confirmation", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const stored = new Map<string, PromptPayload>()
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const { client, prompts } = sendClient({
    prompt: async (payload) => {
      stored.set(payload.messageID!, payload)
      await gate
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "first sentence")
    sendButton(view.root).click()
    // 按下发送就交出原文，不等回执。
    expect(draftField(view.root).value).toBe("")
    expect(localStorage.getItem(sentKey)).toContain("first sentence")
    expect(sendButton(view.root).textContent).toContain("Confirming")

    // 确认往返期间从空白续写，迟到的回执不得吃掉这一份。
    typeDraft(view.root, "second sentence")
    const button = sendButton(view.root)
    expect(button.disabled).toBe(true)
    button.dispatchEvent(new MouseEvent("click", { bubbles: true }))
    expect(prompts).toHaveLength(1)
    release()
    await waitFor(() => !sendButton(view.root).disabled, "first send settled")
    expect(draftField(view.root).value).toBe("second sentence")
    expect(localStorage.getItem(sentKey)).toBeNull()
    await new Promise((resolve) => setTimeout(resolve, 250))
    expect(localStorage.getItem(readerDraftKey(serverKey, directory, sessionID))).toBe("second sentence")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.parts).toEqual([{ id: expect.stringMatching(/^prt/), type: "text", text: "first sentence" }])
  } finally {
    view.dispose()
  }
})

test("Enter sends while Shift+Enter and IME composition do not", async () => {
  resetReaderStorage()
  const stored = new Map<string, PromptPayload>()
  const { client, prompts } = sendClient({
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    const field = typeDraft(view.root, "keyboard message")
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", shiftKey: true, bubbles: true }))
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }))
    field.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    const plainEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    field.dispatchEvent(plainEnter)
    expect(plainEnter.defaultPrevented).toBe(true)
    const imeEnter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true })
    field.dispatchEvent(imeEnter)
    expect(imeEnter.defaultPrevented).toBe(false)
    field.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
    expect(prompts).toHaveLength(0)
    expect(draftField(view.root).value).toBe("keyboard message")

    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(draftField(view.root).value).toBe("")
    await waitFor(() => !view.root.querySelector('[data-slot="unconfirmed"]'), "send settled")
    expect(prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("an accepted HTTP response still waits for the exact user text part", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  let payload: PromptPayload | undefined
  let visible = false
  const { client } = sendClient({
    prompt: (next) => {
      payload = next
    },
    lookup: () => (visible && payload ? storedUser(payload) : undefined),
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "hold the part")
    sendButton(view.root).click()
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(sendButton(view.root).textContent).toContain("Confirming")
    expect(localStorage.getItem(sentKey)).toContain("hold the part")

    visible = true
    await waitFor(() => !view.root.querySelector('[data-slot="unconfirmed"]'), "confirmed")
    expect(localStorage.getItem(sentKey)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a rejected receipt lookup after a successful POST is unknown, not a rejected send", async () => {
  resetReaderStorage()
  const { client, prompts } = sendClient({
    lookup: () => {
      throw new Error("not authorized to read receipt", { cause: { status: 401 } })
    },
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "possibly running")
    sendButton(view.root).click()
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "receipt lookup rejected")
    expect(view.root.textContent).toContain("Delivery not confirmed")
    expect(draftField(view.root).value).toBe("")
    expect(view.root.querySelector('[data-slot="unconfirmed"]')?.textContent).toContain("possibly running")
    expect(prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

for (const status of [408, 409]) {
  test(`HTTP ${status} before acceptance ${status === 408 ? "keeps pending" : "restores the draft"} without retry`, async () => {
    resetReaderStorage()
    const { client, prompts } = sendClient({
      prompt: () => Promise.reject(new Error("send failed", { cause: { status } })),
      lookup: () => undefined,
    })
    const view = await mount(fakeFeed({ rows }), client)
    try {
      typeDraft(view.root, "original")
      sendButton(view.root).click()
      await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "send settled")
      expect(draftField(view.root).value).toBe(status === 408 ? "" : "original")
      expect(!!view.root.querySelector('[data-slot="unconfirmed"]')).toBe(status === 408)
      expect(prompts).toHaveLength(1)
    } finally {
      view.dispose()
    }
  })
}

test("a 4xx rejection restores the original only into an empty draft", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const rejection = () =>
    Object.assign(new Error("model not found"), { cause: { status: 400 }, data: { message: "model not found" } })
  const { client } = sendClient({ prompt: () => Promise.reject(rejection()), lookup: () => undefined })
  const first = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(first.root, "rejected one")
    sendButton(first.root).click()
    await waitFor(() => draftField(first.root).value === "rejected one", "draft restored")
    expect(first.root.textContent).toContain("model not found")
    expect(localStorage.getItem(sentKey)).toBeNull()
    expect(first.root.querySelector('[data-slot="unconfirmed"]')).toBeNull()
  } finally {
    first.dispose()
  }

  const second = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(second.root, "rejected again")
    sendButton(second.root).click()
    // 下一稿已经写下：恢复不能覆盖它，未确认项必须留在可见状态里等显式操作。
    typeDraft(second.root, "next draft")
    await waitFor(
      () => !!second.root.querySelector('[data-slot="unconfirmed"][data-state="failed"]'),
      "unconfirmed visible",
    )
    expect(draftField(second.root).value).toBe("next draft")
    expect(JSON.parse(localStorage.getItem(sentKey)!).status).toBe("failed")
    expect(sendButton(second.root).disabled).toBe(true)

    ;(second.root.querySelector('[data-action="discard-send"]') as HTMLButtonElement).click()
    expect(localStorage.getItem(sentKey)).toBeNull()
    expect(draftField(second.root).value).toBe("next draft")
    expect(sendButton(second.root).disabled).toBe(false)
  } finally {
    second.dispose()
  }
})

test("provider guidance does not imply an unconfirmed send was rejected or retry it", async () => {
  resetReaderStorage()
  const error = { name: "ProviderAuthError", data: { providerID: "test", message: "private diagnostic" } }
  const { client, prompts } = sendClient({ prompt: () => Promise.reject(error), lookup: () => undefined })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "keep until confirmed")
    sendButton(view.root).click()
    const warning = () => view.root.querySelector('[data-slot="send-error"]')?.textContent
    await waitFor(() => !!warning(), "delivery status")
    expect(warning()).toMatch(/Delivery not confirmed.*Sign in/)
    expect(view.root.textContent).not.toContain("private diagnostic")
    expect(view.root.querySelector('[data-slot="unconfirmed"]')?.textContent).toContain("keep until confirmed")
    expect(prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("a transport failure keeps the text unconfirmed and does not refill the draft", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const { client } = sendClient({
    prompt: () => Promise.reject(new TypeError("network down")),
    lookup: () => undefined,
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "maybe sent")
    sendButton(view.root).click()
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "unconfirmed visible")
    expect(view.root.textContent).toContain("Delivery not confirmed")
    expect(view.root.textContent).toContain("network down")
    expect(draftField(view.root).value).toBe("")
    expect(JSON.parse(localStorage.getItem(sentKey)!).status).toBe("pending")
    expect(sendButton(view.root).disabled).toBe(true)

    // 取回是显式操作；取回后可以再编辑/发送。
    ;(view.root.querySelector('[data-action="recover-send"]') as HTMLButtonElement).click()
    expect(draftField(view.root).value).toBe("maybe sent")
    expect(localStorage.getItem(sentKey)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("an unresolved send blocks the next draft until the user recovers or discards it", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const stored = new Map<string, PromptPayload>()
  const { client, prompts } = sendClient({
    prompt: (payload) => {
      // 第一条断线未确认；第二条正常受理。
      if (prompts.length === 1) return Promise.reject(new TypeError("network down"))
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "first unconfirmed")
    sendButton(view.root).click()
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "first unresolved")

    typeDraft(view.root, "second draft")
    // 即使绕过 disabled 直接触发，也不得用 B 覆盖 A 的唯一未确认槽。
    sendButton(view.root).dispatchEvent(new MouseEvent("click", { bubbles: true }))
    expect(prompts).toHaveLength(1)
    expect(draftField(view.root).value).toBe("second draft")
    expect(JSON.parse(localStorage.getItem(sentKey)!).text).toBe("first unconfirmed")
    view.root.querySelector<HTMLButtonElement>('[data-action="recover-send"]')!.click()
    expect(draftField(view.root).value).toBe("first unconfirmed")
    expect(view.root.querySelector('[data-slot="parked-draft"]')?.textContent).toContain("second draft")
    expect(localStorage.getItem(sentKey)).toBeNull()
    view.root.querySelector<HTMLButtonElement>('[data-action="restore-parked"]')!.click()
    expect(draftField(view.root).value).toBe("second draft")
    expect(prompts).toHaveLength(1)
    sendButton(view.root).click()
    await waitFor(() => prompts.length === 2, "second send")
    expect(prompts[1]!.parts[0]!.text).toBe("second draft")
  } finally {
    view.dispose()
  }
})

test("a failed unconfirmed send is visible on the next reader and never overwrites a draft", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const storedKey = readerDraftKey(serverKey, directory, sessionID)
  const slot = { text: "recover me", messageID: "msg_recover", partID: "prt_recover", status: "failed" }
  localStorage.setItem(sentKey, JSON.stringify(slot))
  const first = await mount(fakeFeed({ rows: [row("msg_recover_context", "user", "CONTEXT")] }))
  try {
    expect(draftField(first.root).value).toBe("")
    expect(first.root.querySelector('[data-slot="unconfirmed"]')?.textContent).toContain("recover me")
    expect(first.root.textContent).toContain("Message not sent")
    ;(first.root.querySelector('[data-action="recover-send"]') as HTMLButtonElement).click()
    expect(draftField(first.root).value).toBe("recover me")
    expect(localStorage.getItem(sentKey)).toBeNull()
  } finally {
    first.dispose()
  }

  localStorage.setItem(sentKey, JSON.stringify(slot))
  localStorage.setItem(storedKey, "next draft")
  const second = await mount(fakeFeed({ rows: [row("msg_recover_context", "user", "CONTEXT")] }))
  try {
    expect(draftField(second.root).value).toBe("next draft")
    const recover = second.root.querySelector('[data-action="recover-send"]') as HTMLButtonElement
    expect(recover.disabled).toBe(false)
    expect(JSON.parse(localStorage.getItem(sentKey)!).status).toBe("failed")
    ;(second.root.querySelector('[data-action="discard-send"]') as HTMLButtonElement).click()
    expect(localStorage.getItem(sentKey)).toBeNull()
    expect(draftField(second.root).value).toBe("next draft")
  } finally {
    second.dispose()
  }
})

test("a pending send from before a refresh is reconciled by its stable part ID", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const slot = { text: "already sent", messageID: "msg_pending", partID: "prt_pending", status: "pending" }
  localStorage.setItem(sentKey, JSON.stringify(slot))
  let includePart = true
  const { client } = sendClient({
    lookup: (id) =>
      id === "msg_pending"
        ? {
            info: message("msg_pending", "user"),
            parts: includePart
              ? [
                  {
                    id: "prt_pending", sessionID, messageID: "msg_pending", type: "text",
                    text: "already sent",
                  } as Part,
                ]
              : [{ id: "prt_other", sessionID, messageID: "msg_pending", type: "text", text: "already sent" } as Part],
          }
        : undefined,
  })
  const first = await mount(fakeFeed({ rows: [row("msg_pending_context", "user", "CONTEXT")] }), client)
  try {
    await waitFor(() => localStorage.getItem(sentKey) === null, "reconciled")
    expect(draftField(first.root).value).toBe("")
    expect(first.root.querySelector('[data-slot="send-error"]')).toBeNull()
  } finally {
    first.dispose()
  }

  // 同正文但不同 part ID 不算本次发送；保持未确认，等显式取回。
  includePart = false
  localStorage.setItem(sentKey, JSON.stringify(slot))
  const second = await mount(fakeFeed({ rows: [row("msg_pending_context", "user", "CONTEXT")] }), client)
  try {
    await waitFor(() => !!second.root.querySelector('[data-slot="send-error"]'), "still unconfirmed")
    expect(second.root.textContent).toContain("Delivery not confirmed")
    expect(localStorage.getItem(sentKey)).not.toBeNull()
    ;(second.root.querySelector('[data-action="recover-send"]') as HTMLButtonElement).click()
    expect(draftField(second.root).value).toBe("already sent")
    expect(localStorage.getItem(sentKey)).toBeNull()
  } finally {
    second.dispose()
  }
})

test("the unconfirmed slot stores a safe status, not the remote error text", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const { client } = sendClient({
    prompt: () =>
      Promise.reject(
        Object.assign(new Error("secret remote detail"), {
          cause: { status: 400 }, data: { message: "secret remote detail" },
        }),
      ),
    lookup: () => undefined,
  })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    typeDraft(view.root, "failed text")
    sendButton(view.root).click()
    typeDraft(view.root, "next draft")
    await waitFor(
      () => !!view.root.querySelector('[data-slot="unconfirmed"][data-state="failed"]'),
      "unconfirmed visible",
    )
    const raw = localStorage.getItem(sentKey)!
    expect(raw).not.toContain("secret remote detail")
    expect(JSON.parse(raw).status).toBe("failed")
    expect(JSON.parse(raw).text).toBe("failed text")
    // 本次会话仍能看到真实错误，只是不落盘。
    expect(view.root.textContent).toContain("secret remote detail")
  } finally {
    view.dispose()
  }
})

test("an old reader's late failure does not write back into the new draft", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const storedKey = readerDraftKey(serverKey, directory, sessionID)
  let reject!: (error: unknown) => void
  const gate = new Promise<never>((_, fail) => {
    reject = fail
  })
  const { client } = sendClient({ prompt: () => gate, lookup: () => undefined })
  const view = await mount(fakeFeed({ rows }), client)
  typeDraft(view.root, "sent before leaving")
  sendButton(view.root).click()
  view.dispose()

  localStorage.setItem(storedKey, "new reader draft")
  reject(Object.assign(new Error("bad model"), { cause: { status: 400 }, data: { message: "bad model" } }))
  await waitFor(() => {
    const raw = localStorage.getItem(sentKey)
    return !!raw && JSON.parse(raw).status === "failed"
  }, "failed slot recorded")
  expect(localStorage.getItem(storedKey)).toBe("new reader draft")
})

test("a late acknowledgment from an unmounted reader cannot erase a newer draft", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const storedKey = readerDraftKey(serverKey, directory, sessionID)
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  const stored = new Map<string, PromptPayload>()
  const { client } = sendClient({
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
      return gate
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mount(fakeFeed({ rows }), client)
  typeDraft(view.root, "sent before leaving")
  sendButton(view.root).click()
  view.dispose()

  localStorage.setItem(storedKey, "new reader draft")
  release()
  await waitFor(() => localStorage.getItem(sentKey) === null, "late acknowledgment")
  expect(localStorage.getItem(storedKey)).toBe("new reader draft")
})

test("a second mounted reader unlocks when its own feed confirms a pending part after storage was cleared", async () => {
  resetReaderStorage()
  const sentKey = readerUnconfirmedKey(serverKey, directory, sessionID)
  const slot = { text: "already sent", messageID: "msg_late", partID: "prt_late", status: "pending" }
  localStorage.setItem(sentKey, JSON.stringify(slot))
  // hydrate GET 在落库前返回 404（旧 reader 稍后才确认）。
  const { client } = sendClient({ lookup: () => undefined })
  const feed = fakeFeed({ rows: [] })
  const view = await mount(feed, client)
  try {
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "hydrate unknown")
    expect(view.root.querySelector('[data-slot="unconfirmed"]')).not.toBeNull()
    expect(sendButton(view.root).disabled).toBe(true)

    // 旧实例已经清掉磁盘槽，但本实例还持有同 ID 的内存锁。
    localStorage.removeItem(sentKey)
    feed.pushRow({
      info: message("msg_late", "user"),
      parts: [{ id: "prt_late", sessionID, messageID: "msg_late", type: "text", text: "already sent" } as Part],
    })
    typeDraft(view.root, "next message")
    await waitFor(() => !view.root.querySelector('[data-slot="unconfirmed"]'), "lock released")
    expect(localStorage.getItem(sentKey)).toBeNull()
    expect(sendButton(view.root).disabled).toBe(false)
  } finally {
    view.dispose()
  }
})

test("an empty ready session focuses the draft only when the page has no focus", async () => {
  resetReaderStorage()
  ;(document.activeElement as HTMLElement | null)?.blur?.()
  const empty = await mount(fakeFeed({ rows: [] }))
  try {
    expect(document.activeElement).toBe(draftField(empty.root))
  } finally {
    empty.dispose()
  }

  ;(document.activeElement as HTMLElement | null)?.blur?.()
  const filled = await mount(fakeFeed({ rows: [row("msg_focus", "user", "FOCUS_CONTEXT")] }))
  try {
    expect(document.activeElement).not.toBe(draftField(filled.root))
  } finally {
    filled.dispose()
  }
})

for (const [mode, agent, expected] of [
  ["chat", "plan", "redmind"],
  ["chat", "custom", "redmind"],
  ["chat", "auto", "auto"],
  ["code", "custom", "custom"],
] as const) {
  test(`${mode} restores ${agent} as ${expected} for both the picker and prompt`, async () => {
    resetReaderStorage()
    const { client, prompts } = sendClient({ lookup: () => storedUser(prompts[0]!) })
    const view = await mount(fakeFeed({ rows }), client, { mode, agent })
    try {
      expect(view.root.querySelector('[data-action="choose-agent"]')?.textContent?.toLowerCase()).toContain(expected)
      typeDraft(view.root, "send with restored role")
      sendButton(view.root).click()
      await waitFor(() => prompts.length === 1, "sent")
      expect(prompts[0]!.agent).toBe(expected)
    } finally {
      view.dispose()
    }
  })
}

test("compact daily Chat navigates only RedMind and Auto and sends the chosen role", async () => {
  resetReaderStorage()
  const { client, prompts } = sendClient({ lookup: () => storedUser(prompts[0]!) })
  Object.assign(client, { app: { agents: async () => ({
    data: ["redmind", "plan", "custom", "auto"].map((name) => ({ name, mode: "primary" })),
  }) } })
  const view = await mount(fakeFeed({ rows }), client, { mode: "chat", compact: true, agent: "plan" })
  try {
    const details = view.root.querySelector<HTMLDetailsElement>(".gui-v2-agent-picker")!
    details.open = true
    details.dispatchEvent(new Event("toggle"))
    await waitFor(() => !!details.querySelector("[data-agent-id]"), "chat agent options")
    const choices = [...details.querySelectorAll<HTMLButtonElement>("[data-agent-id]")]
    expect(choices.map((item) => item.dataset.agentId)).toEqual(["redmind", "auto"])
    expect(choices[0]!.getAttribute("aria-pressed")).toBe("true")
    choices[0]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
    expect(document.activeElement).toBe(choices[1]!)
    choices[1]!.click()
    typeDraft(view.root, "send with Auto")
    sendButton(view.root).click()
    await waitFor(() => prompts.length === 1, "sent")
    expect(prompts[0]!.agent).toBe("auto")
  } finally {
    view.dispose()
  }
})

test("an explicit model pick overrides the session model and drops its variant", async () => {
  resetReaderStorage()
  const stored = new Map<string, PromptPayload>()
  const { client, prompts } = sendClient({
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
    providers: () => ({
      data: { providers: [{ id: "prov", name: "Provider", models: { m1: { id: "m1", name: "Model One" } } }] },
    }),
  })
  const view = await mount(fakeFeed({ rows }), client, {
    mode: "code", agent: "plan", model: { providerID: "session-prov", modelID: "session-model" }, variant: "high",
  })
  try {
    await chooseSessionModel(view.root, "prov", "m1")
    typeDraft(view.root, "picked model")
    sendButton(view.root).click()
    await waitFor(() => prompts.length === 1, "sent")
    expect(prompts[0]!.agent).toBe("plan")
    expect(prompts[0]!.model).toEqual({ providerID: "prov", modelID: "m1" })
    expect(prompts[0]!.variant).toBeUndefined()
  } finally {
    view.dispose()
  }
})

test("manual compaction uses the unsent model and effort without sending or consuming the draft", async () => {
  resetReaderStorage()
  const previous = { providerID: "old", modelID: "slow" }
  const answer = row("msg_answer", "assistant", "Previous answer")
  Object.assign(answer.info, {
    ...previous, variant: "high", parentID: "msg_user", finish: "stop", time: { created: 2, completed: 3 },
    tokens: { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0,
  })
  const { client, prompts } = sendClient({ providers: () => ({ data: { providers: [draftProvider] } }) })
  const summaries: unknown[] = []
  Object.assign(client.session, { summarize: async (params: unknown) => { summaries.push(params); return { data: true } } })
  const view = await mount(fakeFeed({ rows: [rows[0]!, answer] }), client, {
    session: rewindSession(), model: previous, variant: "high", mode: "code",
  })
  try {
    typeDraft(view.root, "Keep this draft")
    await chooseSessionModel(view.root, "prov", "m1")
    await chooseDraftEffort(view.root, "End")
    const click = (action: string) => view.root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click()
    click("open-context-usage")
    click("compact-context")
    expect(view.root.querySelector(".reader-context-confirm")?.textContent).toContain("prov/m1 · max")
    expect(view.root.querySelector(".reader-context-popover")?.textContent).not.toContain("slow")
    click("confirm-compact-context")
    await waitFor(() => summaries.length === 1, "manual compaction")
    expect(summaries).toEqual([{ sessionID, directory, providerID: "prov", modelID: "m1", variant: "max", background: true }])
    expect(prompts).toHaveLength(0)
    expect(draftField(view.root).value).toBe("Keep this draft")
  } finally {
    view.dispose()
    resetReaderStorage()
  }
})

test("restored media submits an encoded file URL only while the local Code guard is active", async () => {
  resetReaderStorage()
  const filename = "录音 #1%.wav"
  const file = { id: "prt_audio", filename, mime: MEDIA_REFERENCE_MIME, path: `E:\\clips\\${filename}`, size: 0, source: "selected" }
  localStorage.setItem(`${readerDraftKey(serverKey, directory, sessionID)}:files`, JSON.stringify([file]))
  const [local, setLocal] = createSignal(true)
  let accepted: PromptPayload | undefined
  const { client, prompts } = sendClient({
    prompt: (payload) => { accepted = payload },
    lookup: (id) => accepted?.messageID === id ? storedUser(accepted) : undefined,
  })
  const view = await mount(fakeFeed({ rows }), client, {
    mode: "code", writeAttachment: async () => { throw Error("unexpected write") },
  }, undefined, local)
  try {
    expect(view.root.querySelector<HTMLInputElement>('[data-slot="attachment-picker"]')?.accept).toContain(".mp4")
    expect(view.root.querySelector('[data-slot="media-reference"]')?.textContent).toMatch(/音频|Audio/)
    setLocal(false)
    sendButton(view.root).click()
    expect(prompts).toHaveLength(0)
    expect(view.root.querySelector('[data-slot="attachment-error"]')?.textContent).toContain("Code")
    setLocal(true)
    sendButton(view.root).click()
    expect(prompts[0]?.parts).toHaveLength(1)
    expect(prompts[0]?.parts[0]).toMatchObject({
      type: "file", filename, mime: MEDIA_REFERENCE_MIME, url: `file:///E:/clips/${encodeURIComponent(filename)}`,
    })
    await waitFor(() => !view.root.querySelector('[data-slot="unconfirmed"]'), "media receipt")
  } finally { view.dispose(); resetReaderStorage() }
})

test("a restored Codex video needs the selected OpenAI Astra model and remains reversible", async () => {
  resetReaderStorage()
  const filename = "clip.mp4"
  const file = { id: "prt_clip", filename, mime: CODEX_VIDEO_REFERENCE_MIME, path: `E:\\clips\\${filename}`, size: 0, source: "selected" }
  localStorage.setItem(`${readerDraftKey(serverKey, directory, sessionID)}:files`, JSON.stringify([file]))
  const modelID = "gpt-6.3-astra"
  const { client, prompts } = sendClient({
    providers: () => ({ data: { providers: [{ id: "openai", name: "OpenAI", models: { [modelID]: { id: modelID, name: "Astra" } } }] } }),
  })
  const history = row("msg_video", "user", "Watch")
  history.parts.push({
    type: "file", id: file.id, sessionID, messageID: history.info.id, filename, mime: file.mime, url: "file:///E:/clips/clip.mp4",
  })
  const view = await mount(fakeFeed({ rows: [history] }), client, {
    mode: "code", model: { providerID: "other", modelID }, writeAttachment: async () => { throw Error("unexpected write") },
  }, undefined, () => true)
  try {
    expect(view.root.querySelector('[data-slot="file"]')?.textContent).toContain("Codex")
    const cloud = () => view.root.querySelector<HTMLButtonElement>('[data-action="video-codex"]')!
    expect(cloud().disabled).toBe(true)
    expect(sendButton(view.root).disabled).toBe(true)
    sendButton(view.root).click()
    expect(prompts).toHaveLength(0)
    view.root.querySelector<HTMLButtonElement>('[data-action="video-local"]')!.click()
    expect(cloud().getAttribute("aria-pressed")).toBe("false")
    expect(sendButton(view.root).disabled).toBe(false)
    await chooseSessionModel(view.root, "openai", modelID)
    expect(cloud().disabled).toBe(false)
    cloud().click()
    expect(cloud().getAttribute("aria-pressed")).toBe("true")
  } finally { view.dispose(); resetReaderStorage() }
})

test("a file-only draft keeps a separate next draft while waiting for its exact attachment receipt", async () => {
  resetReaderStorage()
  const file = {
    id: "prt_example1", path: `${directory}/.attachments/fixture.txt`, filename: "note.txt",
    mime: "text/plain", size: 4,
  }
  const fileKey = `${readerDraftKey(serverKey, directory, sessionID)}:files`
  localStorage.setItem(fileKey, JSON.stringify([file]))
  const gate = Promise.withResolvers<void>()
  let accepted: PromptPayload | undefined
  const { client, prompts } = sendClient({
    prompt: async (payload) => {
      await gate.promise
      accepted = payload
    },
    lookup: (id) => (accepted?.messageID === id ? storedUser(accepted) : undefined),
  })
  const view = await mount(fakeFeed({ rows }), client, {
    writeAttachment: async () => {
      throw Error("no new upload")
    },
  })
  try {
    expect(view.root.textContent).toContain("note.txt")
    expect(sendButton(view.root).disabled).toBe(false)
    sendButton(view.root).click()
    expect(prompts[0]?.parts).toHaveLength(1)
    expect(prompts[0]?.parts[0]).toMatchObject({
      type: "file", filename: "note.txt",
      url: "file:///D:/gui-v2-reader-test/.attachments/fixture.txt",
    })
    expect(prompts[0]?.parts[0]?.id).not.toBe(file.id)
    expect(localStorage.getItem(fileKey)).toBeNull()
    typeDraft(view.root, "next note")
    gate.resolve()
    await waitFor(() => !view.root.querySelector('[data-slot="unconfirmed"]'), "exact attachment persisted")
    expect(draftField(view.root).value).toBe("next note")
    expect(prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("the empty running composer replaces Send with Stop and restores it after idle", async () => {
  resetReaderStorage()
  const feed = fakeFeed({ rows })
  const aborts: Array<{ sessionID: string; directory: string }> = []
  const client = {
    session: {
      status: async () => ({ data: {} }),
      abort: async (params: { sessionID: string; directory: string }) => {
        aborts.push(params)
        feed.pushEvent({ id: "evt_stop_idle", type: "session.status", properties: { sessionID, status: { type: "idle" } } })
        return { data: true }
      },
    },
  } as unknown as OpencodeClient
  const view = await mount(feed, client)
  try {
    const stop = () => view.root.querySelector<HTMLButtonElement>('.session-reader-compose-actions [data-action="stop-session"]')
    expect(sendButton(view.root).disabled).toBe(true)
    expect(stop()).toBeNull()
    feed.pushEvent({ id: "evt_stop_busy", type: "session.status", properties: { sessionID, status: { type: "busy" } } })
    await waitFor(() => !!stop(), "composer Stop button")
    expect(sendButton(view.root)).toBeNull()
    expect(view.root.querySelectorAll('[data-action="stop-session"]').length).toBe(1)

    typeDraft(view.root, "follow-up")
    expect(sendButton(view.root).disabled).toBe(false)
    expect(stop()).toBeNull()
    typeDraft(view.root, "")
    await waitFor(() => !!stop(), "restored composer Stop button")
    stop()!.click()
    await waitFor(() => !!sendButton(view.root) && !stop(), "Send after server idle")
    expect(aborts).toEqual([{ sessionID, directory }])
    expect(sendButton(view.root).disabled).toBe(true)
  } finally {
    view.dispose()
  }
})

test("busy Enter uses the next safe step; interrupt and send uses the single restart endpoint", async () => {
  resetReaderStorage()
  const feed = fakeFeed({ rows })
  let sent: PromptPayload | undefined
  let replacement: PromptPayload | undefined
  const gate = Promise.withResolvers<void>()
  const { client, prompts, interruptions } = sendClient({
    prompt: (p) => { sent = p },
    interrupt: (p) => {
      replacement = p
      return gate.promise
    },
    lookup: (id) => {
      const match = [sent, replacement].find((item) => item?.messageID === id)
      return match && storedUser(match)
    },
  })
  const identity = { agent: "plan", model: { providerID: "test", modelID: "same" }, variant: "high" }
  const view = await mount(feed, client, identity)
  const interrupt = () => view.root.querySelector<HTMLButtonElement>('[data-action="interrupt-and-send"]')
  try {
    expect(interrupt()).toBeNull()
    feed.pushEvent({ id: "evt_busy", type: "session.status", properties: { sessionID, status: { type: "busy" } } })
    await waitFor(() => !!interrupt(), "busy composer")
    expect(interrupt()?.disabled).toBe(true)
    typeDraft(view.root, "A useful detail").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    await waitFor(() => prompts.length === 1 && !view.root.querySelector('[data-slot="unconfirmed"]'), "follow-up receipt")
    expect(prompts[0]).toMatchObject({ sessionID, directory, delivery: "steer", ...identity })
    expect(interruptions).toHaveLength(0)

    typeDraft(view.root, "Change direction")
    interrupt()!.click()
    await waitFor(() => interruptions.length === 1, "single interrupt post")
    expect(interrupt()?.disabled).toBe(true)
    interrupt()!.click()
    expect(interruptions).toHaveLength(1)
    expect(prompts).toHaveLength(1)
    expect(interruptions[0]).toMatchObject({ sessionID, directory, ...identity, parts: [{ type: "text", text: "Change direction" }] })
    expect(interruptions[0]?.delivery).toBeUndefined()
    typeDraft(view.root, "Do not overwrite my next draft")
    gate.resolve()
    await waitFor(() => !view.root.querySelector('[data-slot="unconfirmed"]'), "replacement message receipt")
    expect(draftField(view.root).value).toBe("Do not overwrite my next draft")
    feed.pushEvent({ id: "evt_idle", type: "session.status", properties: { sessionID, status: { type: "idle" } } })
    expect(interrupt()).toBeNull()
  } finally {
    gate.resolve()
    view.dispose()
  }
})

test("a rejected upload is restored with its original label without rereading or reposting the file", async () => {
  resetReaderStorage()
  const fileKey = `${readerDraftKey(serverKey, directory, sessionID)}:files`
  localStorage.setItem(
    fileKey,
    JSON.stringify([
      {
        id: "prt_example2", path: `${directory}/.attachments/example.txt`, filename: "说明.txt",
        mime: "text/plain", size: 6,
      },
    ]),
  )
  const { client, prompts } = sendClient({
    prompt: () => Promise.reject(new Error("file validation", { cause: { status: 400 } })),
  })
  const view = await mount(fakeFeed({ rows }), client, {
    writeAttachment: async () => {
      throw Error("no new upload")
    },
  })
  try {
    typeDraft(view.root, "review")
    sendButton(view.root).click()
    await waitFor(() => draftField(view.root).value === "review", "text and staged file restored")
    expect(JSON.parse(localStorage.getItem(fileKey)!)[0].filename).toBe("说明.txt")
    expect(prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("cache detail uses this step's read, miss and write counts; absent usage is not a 0% hit", async () => {
  const recorded = row("msg_usage", "assistant", "reply")
  Object.assign(recorded.info, {
    modelID: "m", providerID: "p", variant: "high",
    time: { created: 1000, completed: 38563, firstOutput: 36348, generationMs: 6 },
    tokens: { input: 200, output: 186, reasoning: 0, cache: { read: 800, miss: 200, write: 100 } },
  })
  const unknown = row("msg_missing_usage", "assistant", "no metrics")
  Object.assign(unknown.info, { modelID: "m", providerID: "p", tokens: { input: 0, cache: { read: 0, write: 0 } } })
  const legacy = row("msg_legacy", "assistant", "no cache read reported")
  const missed = row("msg_cold", "assistant", "cold")
  for (const entry of [legacy, missed]) {
    Object.assign(entry.info, {
      modelID: "m", providerID: "p",
      tokens: { input: 150, cache: { read: 0, miss: 150, write: 0, covered: entry === missed ? 150 : undefined } },
    })
  }
  const view = await mount(fakeFeed({ rows: [recorded, unknown, legacy, missed] }))
  try {
    const [first, second, third, fourth] = view.root.querySelectorAll('[data-slot="turn-usage"]')
    expect(first?.textContent).toContain("72.73%")
    expect(first?.textContent).toContain("high")
    expect(first?.querySelector("summary")?.textContent).toContain("72.73% · Step rate: 5 tok/s")
    expect(second?.textContent).not.toContain("tok/s")
    expect(second?.textContent).not.toContain("0%")
    expect(third?.textContent).toContain("missing or incomplete")
    expect(fourth?.textContent).toContain("0%")
  } finally {
    view.dispose()
  }
})

const draftDirectory = "D:/gui-v2-draft-test"
const draftOwner = "proj_draft_test"
const draftCompanion = "companion_draft_test"

const draftSoul = { id: "soul_draft", name: "Soul One", displayName: "Soul One", commitPrefix: "[S1]" }
const draftProvider = {
  id: "prov", name: "Provider",
  models: { m1: { id: "m1", name: "Model One", variants: { high: {}, max: {} } } },
}

type DraftCreatePayload = {
  directory?: string
  mode?: "code" | "chat"
  companionID?: string
  agent?: string
  soul?: string
  model?: { id: string; providerID: string; variant?: string }
}

function draftBucket(owner = draftOwner, mode: "code" | "chat" = "code") {
  return newDraftKey(serverKey, mode, owner, draftDirectory)
}

function resetDraftBucket(owner = draftOwner, mode: "code" | "chat" = "code") {
  const bucket = draftBucket(owner, mode)
  for (const key of [
    newDraftTextKey(bucket),
    newDraftFilesKey(bucket),
    newDraftAttemptKey(bucket),
    newDraftSessionKey(bucket),
    newDraftIdentityKey(bucket),
    newDraftWorktreeKey(bucket),
    `${bucket}:soul`,
  ])
    localStorage.removeItem(key)
}

function draftAttachment(): ComposerFile {
  return {
    id: "prt_draftfile", filename: "note.txt", mime: "text/plain",
    path: `${draftDirectory}/.attachments/note.txt`, size: 4,
  }
}

// storedUser 钉在文件顶部的固定 sessionID；草稿首发用的是新建会话 ID。
function storedDraftUser(payload: PromptPayload) {
  return {
    info: message(payload.messageID!, "user"),
    parts: payload.parts.map((part) => ({
      ...part,
      sessionID: payload.sessionID, messageID: payload.messageID!,
    })) as Part[],
  }
}

function makeDraftSession(id: string, input: DraftCreatePayload = {}): Session {
  return {
    id, slug: id, projectID: draftOwner, directory: draftDirectory,
    mode: input.mode ?? "code",
    ...(input.companionID ? { companionID: input.companionID } : {}),
    ...(input.soul ? { soul: input.soul } : {}),
    title: "New session - 2026-12-05T00:00:00.000Z", version: "dev", time: { created: 1, updated: 1 },
  } as unknown as Session
}

type DraftLookup = { info: Message; parts: Part[] } | undefined

function makeDraftClient(handlers: {
  create?: (
    payload: DraftCreatePayload,
    options?: { signal?: AbortSignal },
  ) => Session | undefined | Promise<Session | undefined>
  get?: (sessionID: string) => Session | undefined | Promise<Session | undefined>
  prompt?: (payload: PromptPayload, headers?: Record<string, string>) => unknown | Promise<unknown>
  lookup?: (messageID: string, directory: string) => DraftLookup | Promise<DraftLookup>
  history?: () => Promise<{ data: Session[] }>
  providers?: () => { data: { providers: unknown[] } }
  souls?: () => { data: unknown[] }
  companions?: () => { data: unknown[] }
  defaultSoul?: () => { data?: { id: string } }
  agents?: () => { data: unknown[] }
  worktree?: (directory: string | undefined) => { data: { directory: string } }
}) {
  const creates: DraftCreatePayload[] = []
  const gets: string[] = []
  const prompts: PromptPayload[] = []
  const worktrees: Array<string | undefined> = []
  const sessions = new Map<string, Session>()
  let sequence = 0
  const client = {
    session: {
      create: async (payload: DraftCreatePayload, options?: { signal?: AbortSignal }) => {
        creates.push(payload)
        const custom = await handlers.create?.(payload, options)
        if (custom) {
          sessions.set(custom.id, custom)
          return { data: custom }
        }
        sequence += 1
        const created = makeDraftSession(`ses_draft_${sequence}`, payload)
        sessions.set(created.id, created)
        return { data: created }
      },
      get: async (params: { sessionID: string }) => {
        gets.push(params.sessionID)
        const custom = await handlers.get?.(params.sessionID)
        const found = custom ?? sessions.get(params.sessionID)
        return found ? { data: found } : { response: { status: 404 } }
      },
      promptAsync: async (payload: PromptPayload, options?: { headers?: Record<string, string> }) => {
        prompts.push(payload)
        return handlers.prompt?.(payload, options?.headers)
      },
      message: async (params: { messageID: string; directory: string }) => {
        const found = await handlers.lookup?.(params.messageID, params.directory)
        return found ? { data: found } : { response: { status: 404 } }
      },
    },
    experimental: { session: { list: handlers.history } },
    config: { providers: async () => handlers.providers?.() ?? { data: { providers: [] } } },
    provider: { quota: async () => ({ data: [] }) },
    app: { agents: async () => handlers.agents?.() ?? { data: [] } },
    soul: {
      list: async () => handlers.souls?.() ?? { data: [] },
      default: async () => handlers.defaultSoul?.() ?? { data: undefined },
    },
    companion: { list: async () => handlers.companions?.() ?? { data: [] } },
    worktree: {
      create: async (params: { directory?: string }) => {
        worktrees.push(params.directory)
        return handlers.worktree?.(params.directory) ?? { data: { directory: draftDirectory } }
      },
    },
  }
  return { client: client as unknown as OpencodeClient, creates, gets, prompts, sessions, worktrees }
}

async function mountDraft(
  client: OpencodeClient,
  options: {
    mode?: "code" | "chat"
    ownerID?: string
    onCreated?: (session: DraftSession) => void
    isCurrent?: () => boolean
    voice?: VoiceBridge
    createWorktree?: boolean
    writeAttachment?: (directory: string, filename: string, data: Uint8Array) => Promise<string>
  } = {},
) {
  const root = document.createElement("div")
  document.body.append(root)
  const mode = options.mode ?? "code"
  const created: DraftSession[] = []
  // 草稿没有会话数据面；如果误建 feed，测试直接失败而不是挂 SSE。
  using feedFactory = spyOn(realFeed, "createSessionFeed").mockImplementation(() => {
    throw new Error("a new-session draft must not create a session feed")
  })
  const scopedClient = Object.assign({}, client, {
    session: Object.assign({ status: async () => ({ data: {} }) }, client.session),
    permission: Object.assign({ list: async () => ({ data: [] }) }, client.permission),
    question: Object.assign({ list: async () => ({ data: [] }) }, client.question),
  })
  const reader = () => (
    <SessionReader
      client={scopedClient}
      directory={draftDirectory}
      serverKey={serverKey}
      mode={mode}
      writeAttachment={options.writeAttachment}
      draft={{
        mode, ownerID: options.ownerID ?? draftOwner, directory: draftDirectory,
        createWorktree: options.createWorktree,
        onCreated: options.onCreated ?? ((session) => created.push(session)),
        isCurrent: options.isCurrent ?? (() => true),
      }}
    />
  )
  const dispose = render(
    () => options.voice ? <VoiceContext.Provider value={options.voice}>{reader()}</VoiceContext.Provider> : reader(),
    root,
  )
  await settle(root)
  return { root, dispose, created }
}

for (const reason of [
  "close", "lock", "offline", "error", "account", "model", "catalog", "leave", "partner", "dispose", "posted", "refresh",
] as const) {
  test(`confirmed WAV during Chat preparation: ${reason}`, async () => {
    const ownerID = `voice_${reason}`
    const bucket = draftBucket(ownerID, "chat")
    resetDraftBucket(ownerID, "chat")
    const model = {
      id: "astra", providerID: "openai", name: "Astra", api: { npm: "@ai-sdk/openai", id: "gpt-6.3-astra" },
      options: { redspaceVoiceRoute: reason === "refresh" ? "" : "route-a" },
      capabilities: { input: { audio: true, image: true } },
    }
    writeDraftIdentity(bucket, { model: { providerID: model.providerID, modelID: model.id } })
    const session = makeDraftSession(`ses_${reason}`, { mode: "chat", companionID: ownerID })
    const reuse = reason === "account"
    if (reuse) writeDraftSession(bucket, {
      id: session.id, directory: draftDirectory, mode: "chat", companionID: ownerID, projectID: draftOwner,
    })
    const pending = Promise.withResolvers<Session>()
    const receipt = Promise.withResolvers<DraftLookup>()
    let headers: Record<string, string> | undefined
    const draft = makeDraftClient({
      providers: () => {
        const models = structuredClone({ astra: model, other: { ...model, id: "other" } })
        return { data: { providers: [{ id: "openai", name: "OpenAI", models }] } }
      },
      create: () => pending.promise, get: () => pending.promise, lookup: () => receipt.promise,
      prompt: (_, value) => { headers = value },
    })
    let lock!: () => void
    const [current, setCurrent] = createSignal(true)
    const [partner, setPartner] = createSignal(ownerID)
    const view = await mountDraft(draft.client, {
      mode: "chat", get ownerID() { return partner() }, isCurrent: current,
      voice: {
        record: async (_, __, phase, audio) => {
          phase("processing")
          audio?.("data:audio/wav;base64,UklGRg==")
          return { text: "transcript" }
        },
        finish() {}, cancel() {}, onSuspend(fn) { lock = fn; return () => {} },
      },
    })
    const click = (action: string) => view.root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!.click()
    try {
      await new Promise(resolve => setTimeout(resolve, 0))
      typeDraft(view.root, "keep typing")
      if (reason === "refresh") {
        click("voice")
        expect(!!view.root.querySelector('[data-action="voice-send-audio"]')).toBe(false)
        model.options.redspaceVoiceRoute = "route-b"
        window.dispatchEvent(new Event("gui-v2:identity-changed"))
        await new Promise(resolve => setTimeout(resolve, 0))
      }
      click("voice")
      click("voice-send-audio")
      expect(reuse ? draft.gets : draft.creates).toHaveLength(1)
      if (reason === "posted" || reason === "refresh") {
        pending.resolve(session)
        await waitFor(() => draft.prompts.length === 1, "confirmed WAV")
        expect(headers).toEqual({ "x-redspace-input": "desktop", "x-redspace-voice": model.options.redspaceVoiceRoute })
        click("voice-close")
        expect(sendButton(view.root).disabled).toBe(true)
        receipt.resolve(storedDraftUser(draft.prompts[0]!))
        await waitFor(() => view.created.length === 1, "receipt after close")
        expect(draft.prompts).toHaveLength(1)
        return
      }
      if (reason === "close") click("voice-close")
      if (reason === "lock") lock()
      if (reason === "offline") window.dispatchEvent(new Event("offline"))
      if (reason === "error") pending.reject(new Error("network error"))
      if (reason === "account") {
        model.options.redspaceVoiceRoute = "route-b"
        window.dispatchEvent(new Event("gui-v2:identity-changed"))
        model.options.redspaceVoiceRoute = "route-a"
        window.dispatchEvent(new Event("gui-v2:identity-changed"))
      }
      if (reason === "catalog") {
        model.options.redspaceVoiceRoute = "route-b"
        window.dispatchEvent(new Event("gui-v2:catalog-changed"))
      }
      if (reason === "model") {
        await chooseDraftModel(view.root, "openai", "other")
        await chooseDraftModel(view.root, "openai", "astra")
      }
      if (reason === "leave") { setCurrent(false); setCurrent(true) }
      if (reason === "partner") { setPartner("someone_else"); setPartner(ownerID) }
      if (reason === "dispose") view.dispose()
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(localStorage.getItem(newDraftAttemptKey(bucket))).toBeNull()
      if (reason !== "dispose") {
        expect(sendButton(view.root).disabled).toBe(false)
        expect(draftField(view.root).value).toBe("keep typing")
      }
      pending.resolve(session)
      await new Promise(resolve => setTimeout(resolve, 0))
      expect(draft.prompts).toHaveLength(0)
      expect(view.created).toHaveLength(0)
    } finally {
      pending.resolve(session)
      receipt.resolve(undefined)
      view.dispose()
      view.root.remove()
      resetDraftBucket(ownerID, "chat")
    }
  })
}

async function chooseDraftModel(root: HTMLElement, providerID: string, modelID: string) {
  await chooseSessionModel(root, providerID, modelID)
}

async function chooseDraftAgent(root: HTMLElement, name: string) {
  const summary = root.querySelector('[data-action="choose-agent"]') as HTMLElement
  const details = summary.closest("details") as HTMLDetailsElement
  details.open = true
  details.dispatchEvent(new Event("toggle"))
  await waitFor(() => !!root.querySelector(`[data-agent-id="${name}"]`), "draft agent option")
  ;(root.querySelector(`[data-agent-id="${name}"]`) as HTMLButtonElement).click()
}

async function chooseDraftEffort(root: HTMLElement, key: "End") {
  await waitFor(() => !!root.querySelector('[data-slot="effort-slider-v2"]'), "draft effort slider")
  ;(root.querySelector('[data-slot="effort-slider-v2"]') as HTMLElement).dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true }),
  )
}

test("a new draft keeps changed model/effort/agent across leaving and uses them on the first send", async () => {
  resetDraftBucket()
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    providers: () => ({ data: { providers: [draftProvider] } }),
    agents: () => ({ data: [{ name: "plan", displayName: "Plan", hidden: false, mode: "primary" }] }),
    souls: () => ({ data: [draftSoul] }),
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const first = await mountDraft(draft.client)
  try {
    await chooseDraftModel(first.root, "prov", "m1")
    await chooseDraftEffort(first.root, "End")
    await chooseDraftAgent(first.root, "plan")
    expect(JSON.parse(localStorage.getItem(newDraftIdentityKey(draftBucket()))!)).toMatchObject({
      model: { providerID: "prov", modelID: "m1" }, variant: "max", agent: "plan",
    })
    typeDraft(first.root, "restored identity")
  } finally {
    first.dispose()
  }

  const second = await mountDraft(draft.client)
  try {
    // 恢复时同时喂给 picker 与首次 send。
    expect(second.root.querySelector('[data-action="choose-model"]')?.textContent).toContain("m1")
    expect(second.root.querySelector('[data-action="choose-agent"]')?.textContent).toContain("plan")
    expect(draftField(second.root).value).toBe("restored identity")

    sendButton(second.root).click()
    sendButton(second.root).dispatchEvent(new MouseEvent("click", { bubbles: true }))
    await waitFor(() => second.created.length === 1, "draft first send created")
    expect(draft.creates).toHaveLength(1)
    expect(draft.creates[0]).toMatchObject({
      directory: draftDirectory, mode: "code", agent: "plan",
      model: { id: "m1", providerID: "prov", variant: "max" },
    })
    expect(draft.prompts).toHaveLength(1)
    expect(draft.prompts[0]).toMatchObject({
      agent: "plan", model: { providerID: "prov", modelID: "m1" }, variant: "max",
    })
    expect(second.created[0]!.id).toBe("ses_draft_1")
    // 首发完成后新草稿只沿用工作区的执行模式，模型与推理强度仍按新草稿重新选择。
    expect(JSON.parse(localStorage.getItem(newDraftIdentityKey(draftBucket()))!)).toEqual({ agent: "plan" })
  } finally {
    second.dispose()
  }
})

test("a first send that asks for a new worktree creates it once and starts the session inside it", async () => {
  resetDraftBucket()
  const worktreeDirectory = `${draftDirectory}-wt`
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    worktree: () => ({ data: { directory: worktreeDirectory } }),
    // 服务端把会话建在请求的目录里；夹具默认钉死草稿目录，这里按请求回。
    create: (payload) => ({ ...makeDraftSession("ses_in_worktree", payload), directory: payload.directory! }),
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mountDraft(draft.client, { createWorktree: true })
  try {
    typeDraft(view.root, "start in a new worktree")
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "worktree first send created")
    expect(draft.worktrees).toEqual([draftDirectory])
    expect(draft.creates).toHaveLength(1)
    expect(draft.creates[0]?.directory).toBe(worktreeDirectory)
    expect(draft.prompts[0]).toMatchObject({ directory: worktreeDirectory, sessionID: "ses_in_worktree" })
    expect(view.created[0]?.directory).toBe(worktreeDirectory)
    // 确认后整桶清空，下次新建不会复用这个工作树。
    expect(localStorage.getItem(newDraftWorktreeKey(draftBucket()))).toBeNull()
  } finally {
    view.dispose()
  }
})

for (const [destination, attachment] of [
  ["sibling worktree", "image"],
  ["sibling worktree", "@file"],
  ["sibling worktree", "pending image"],
  ["file write fails", "image"],
  ["upload fails", "image"],
  ["same directory", "image"],
  ["same directory", "@file"],
  ["existing text", "image"],
  ["existing file", "@file"],
  ["existing comment", "image"],
] as const) {
  test(`first receipt keeps the next draft together with its ${attachment} (${destination})`, async () => {
    resetDraftBucket()
    const bucket = draftBucket()
    const createWorktree = destination === "sibling worktree"
    const directory = createWorktree ? `${draftDirectory}-wt` : draftDirectory
    const id = "ses_next_draft"
    const target = readerDraftKey(serverKey, directory, id)
    const targetFiles = `${target}:files`
    const comments = `${target}:comments`
    const receipt = Promise.withResolvers<DraftLookup>()
    const upload = Promise.withResolvers<void>()
    const draft = makeDraftClient({
      worktree: () => ({ data: { directory } }),
      create: (payload) => ({ ...makeDraftSession(id, payload), directory: payload.directory! }),
      lookup: () => receipt.promise,
    })
    Object.assign(draft.client, { find: { files: async () => ({ data: ["src/app.ts"] }) } })
    const view = await mountDraft(draft.client, {
      createWorktree,
      writeAttachment: async (folder, name) => {
        if (destination === "upload fails") throw new Error("upload failed")
        if (attachment === "pending image") await upload.promise
        return `${folder}/.attachments/${name}`
      },
    })
    const confirm = async () => {
      receipt.resolve(storedDraftUser(draft.prompts[0]!))
      await waitFor(() => sendButton(view.root).dataset.state !== "sending", "first receipt confirmed")
    }
    const kept = () => view.root.querySelector('[data-slot="next-draft-kept"]')
    try {
      typeDraft(view.root, "first")
      sendButton(view.root).click()
      await waitFor(() => draft.prompts.length === 1, "first prompt awaiting receipt")
      const previous = {
        text: destination === "existing text" ? "already here" : "",
        files: destination === "existing file" ? [draftAttachment()] : [],
      }
      writeDraftText(target, previous.text)
      writeDraftFiles(targetFiles, previous.files)
      if (destination === "existing comment") {
        localStorage.setItem(comments, JSON.stringify([{
          id: "note", path: "app.ts", source: "session", side: "additions", start: 1, end: 1, preview: "", comment: "keep",
        }]))
      }
      const savedComments = localStorage.getItem(comments)
      const image = attachment !== "@file"
      const field = typeDraft(view.root, image ? "review this image" : "review @sr")
      if (image) {
        const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "screen.png", { type: "image/png" })
        const drop = new Event("drop", { bubbles: true, cancelable: true })
        Object.defineProperty(drop, "dataTransfer", { value: { files: [file], types: ["Files"] } })
        field.dispatchEvent(drop)
      } else {
        await waitFor(() => !!view.root.querySelector('[data-item-id="src/app.ts"]'), "file candidate")
        field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
        expect(field.value).toBe("review @src/app.ts")
      }
      const text = field.value
      if (attachment === "pending image") {
        await confirm()
        expect(view.created).toHaveLength(0)
        expect(kept()).toBeNull()
        expect(localStorage.getItem(target)).toBeNull()
        upload.resolve()
      }
      const failed = destination === "upload fails"
      const attachmentSlot = failed ? '[data-slot="attachment-error"]' : '[data-slot="attachment"]'
      await waitFor(() => !!view.root.querySelector(attachmentSlot) || !!view.created.length, "next draft attachment")
      const next = { text, files: readDraftFiles(newDraftFilesKey(bucket), draftDirectory) }
      expect(next.files.map((file) => file.filename)).toEqual(failed ? [] : [image ? "screen.png" : "app.ts"])
      if (createWorktree) expect(readDraftFiles(newDraftFilesKey(bucket), directory)).toEqual([])
      if (destination === "file write fails") {
        using writes = rejectStorageWrites(targetFiles)
        await confirm()
        expect(writes.rejected).toContain(targetFiles)
        expect(localStorage.getItem(target)).toBeNull()
      } else if (attachment !== "pending image") await confirm()
      const moved = destination === "same directory"
      if (moved) expect(kept()).toBeNull()
      else {
        expect(view.created).toHaveLength(0)
        expect(kept()).not.toBeNull()
        expect(draftField(view.root).value).toBe(next.text)
        if (failed) expect(view.root.querySelector(attachmentSlot)).not.toBeNull()
        else expect(view.root.querySelector(attachmentSlot)?.getAttribute("data-id")).toBe(next.files[0]!.id)
        view.root.querySelector<HTMLButtonElement>('[data-action="open-created-session"]')!.click()
      }
      expect(view.created.map((session) => session.id)).toEqual([id])
      expect(draft.creates).toHaveLength(1)
      expect(draft.prompts).toHaveLength(1)
      expect(localStorage.getItem(newDraftAttemptKey(bucket))).toBeNull()
      expect(localStorage.getItem(comments)).toBe(savedComments)
      window.dispatchEvent(new Event("pagehide"))
      // 直接检查原始记录，避免目录校验把错放的附件过滤掉，误判为目标为空。
      const stored = (text: string, files: string) => ({
        text: localStorage.getItem(text) ?? "", files: JSON.parse(localStorage.getItem(files) ?? "[]"),
      })
      expect({
        source: stored(newDraftTextKey(bucket), newDraftFilesKey(bucket)), target: stored(target, targetFiles),
      }).toEqual({ source: moved ? { text: "", files: [] } : next, target: moved ? next : previous })
    } finally {
      upload.resolve()
      receipt.resolve(undefined)
      view.dispose()
      localStorage.removeItem(target)
      localStorage.removeItem(targetFiles)
      localStorage.removeItem(comments)
      resetDraftBucket()
    }
  })
}

test("a remounted draft looks up the receipt in the prepared worktree without resending", async () => {
  resetDraftBucket()
  const directory = `${draftDirectory}-wt`
  let sent: PromptPayload | undefined
  const draft = makeDraftClient({
    worktree: () => ({ data: { directory } }),
    create: (payload) => ({ ...makeDraftSession("ses_wt", payload), directory }),
    prompt: (payload) => {
      sent = payload
      throw new Error("offline")
    },
  })
  const first = await mountDraft(draft.client, { createWorktree: true })
  try {
    typeDraft(first.root, "lost receipt")
    sendButton(first.root).click()
    await waitFor(() => !!first.root.querySelector('[data-slot="send-error"]'), "pending")
  } finally {
    first.dispose()
  }
  const resumed = makeDraftClient({ lookup: (_, path) => path === directory ? storedDraftUser(sent!) : undefined })
  const second = await mountDraft(resumed.client, { createWorktree: true })
  try {
    await waitFor(() => second.created.length === 1, "receipt recovered")
    expect(resumed.prompts).toHaveLength(0)
  } finally {
    second.dispose()
  }
})

test("a late worktree result cannot overwrite a replacement or create a session after discard", async () => {
  resetDraftBucket()
  const key = newDraftWorktreeKey(draftBucket())
  const draft = makeDraftClient({
    worktree: () => {
      localStorage.removeItem(newDraftAttemptKey(draftBucket()))
      localStorage.setItem(key, `${draftDirectory}-new`)
      return { data: { directory: `${draftDirectory}-old` } }
    },
  })
  const view = await mountDraft(draft.client, { createWorktree: true })
  try {
    typeDraft(view.root, "discarded")
    sendButton(view.root).click()
    await waitFor(() => draft.worktrees.length === 1, "worktree requested")
    await sleep(0)
    expect(localStorage.getItem(key)).toBe(`${draftDirectory}-new`)
    expect(draft.creates).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

test("a draft that already created its worktree reuses it and never creates a second one", async () => {
  resetDraftBucket()
  const worktreeDirectory = `${draftDirectory}-wt`
  const bucket = draftBucket()
  // 上一次首发已经建好工作树和会话，只是消息没确认：重试只对账，不建目录也不建会话。
  const prepared: DraftSession = { id: "ses_in_worktree", directory: worktreeDirectory, projectID: draftOwner, mode: "code" }
  writeDraftSession(bucket, prepared)
  localStorage.setItem(newDraftWorktreeKey(bucket), worktreeDirectory)
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  draft.sessions.set(prepared.id, { ...makeDraftSession(prepared.id), directory: worktreeDirectory })
  const view = await mountDraft(draft.client, { createWorktree: true })
  try {
    typeDraft(view.root, "retry inside the same worktree")
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "retry reused the prepared session")
    expect(draft.worktrees).toHaveLength(0)
    expect(draft.creates).toHaveLength(0)
    expect(draft.gets).toContain("ses_in_worktree")
    expect(draft.prompts[0]).toMatchObject({ directory: worktreeDirectory, sessionID: "ses_in_worktree" })
    expect(view.created[0]?.directory).toBe(worktreeDirectory)
  } finally {
    view.dispose()
  }
})

test("a failed session create keeps the new worktree for the retry instead of creating another", async () => {
  resetDraftBucket()
  const worktreeDirectory = `${draftDirectory}-wt`
  const bucket = draftBucket()
  let available = false
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    worktree: () => ({ data: { directory: worktreeDirectory } }),
    create: async (payload) => {
      if (!available) throw Object.assign(new Error("create unavailable"), { response: { status: 503 } })
      return { ...makeDraftSession("ses_in_worktree", payload), directory: payload.directory! }
    },
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mountDraft(draft.client, { createWorktree: true })
  try {
    typeDraft(view.root, "first try")
    sendButton(view.root).click()
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "first try unconfirmed")
    // 目录已经建好并记进草稿桶；会话没建成不能算成功，也不能把目录丢了。
    expect(draft.worktrees).toEqual([draftDirectory])
    expect(readDraftWorktree(bucket)).toBe(worktreeDirectory)

    // 取回原文后重发：复用同一个工作树，不再调 worktree.create。
    available = true
    ;(view.root.querySelector('[data-action="recover-send"]') as HTMLButtonElement).click()
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "retry created")
    expect(draft.worktrees).toEqual([draftDirectory])
    expect(draft.creates.map((payload) => payload.directory)).toEqual([worktreeDirectory, worktreeDirectory])
    expect(draft.prompts[0]).toMatchObject({ directory: worktreeDirectory, sessionID: "ses_in_worktree" })
  } finally {
    view.dispose()
  }
})

test("an attachment-only first send creates once and prompts with the exact file", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  localStorage.setItem(newDraftFilesKey(bucket), JSON.stringify([draftAttachment()]))
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mountDraft(draft.client, {
    writeAttachment: async () => {
      throw Error("no new upload")
    },
  })
  try {
    expect(view.root.textContent).toContain("note.txt")
    expect(sendButton(view.root).disabled).toBe(false)
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "attachment first send created")
    expect(draft.creates).toHaveLength(1)
    expect(draft.prompts[0]?.parts).toHaveLength(1)
    expect(draft.prompts[0]?.parts[0]).toMatchObject({
      type: "file", filename: "note.txt",
      url: "file:///D:/gui-v2-draft-test/.attachments/note.txt",
    })
    expect(localStorage.getItem(newDraftFilesKey(bucket))).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a rejected first prompt keeps the prepared session and the retry reuses it", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const accepted = new Map<string, PromptPayload>()
  let rejectPrompt = true
  const draft = makeDraftClient({
    prompt: async (payload) => {
      if (rejectPrompt)
        throw Object.assign(new Error("bad request"), { cause: { status: 400 }, data: { message: "bad model" } })
      accepted.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = accepted.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mountDraft(draft.client)
  try {
    typeDraft(view.root, "first attempt")
    sendButton(view.root).click()
    await waitFor(() => draftField(view.root).value === "first attempt", "first rejection restored")
    expect(view.root.textContent).toContain("bad model")
    expect(draft.creates).toHaveLength(1)
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_draft_1")

    rejectPrompt = false
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "retry first send created")
    expect(draft.creates).toHaveLength(1)
    expect(draft.gets).toContain("ses_draft_1")
    expect(draft.prompts).toHaveLength(2)
    expect(draft.prompts[1]!.sessionID).toBe("ses_draft_1")
    expect(draft.prompts[1]!.messageID).not.toBe(draft.prompts[0]!.messageID)
    expect(view.created[0]!.id).toBe("ses_draft_1")
  } finally {
    view.dispose()
  }
})

test("an unknown first send is not auto-resent and recover then retry reuses the prepared session", async () => {
  resetDraftBucket()
  const accepted = new Map<string, PromptPayload>()
  let failPrompt = true
  const draft = makeDraftClient({
    prompt: async (payload) => {
      if (failPrompt) throw new TypeError("network down")
      accepted.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = accepted.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mountDraft(draft.client)
  try {
    typeDraft(view.root, "maybe sent")
    sendButton(view.root).click()
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "unknown send settled")
    expect(view.root.textContent).toContain("Delivery not confirmed")
    expect(draft.prompts).toHaveLength(1)
    expect(sendButton(view.root).disabled).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 60))
    expect(draft.prompts).toHaveLength(1)

    ;(view.root.querySelector('[data-action="recover-send"]') as HTMLButtonElement).click()
    expect(draftField(view.root).value).toBe("maybe sent")
    expect(view.root.querySelector('[data-slot="unconfirmed"]')).toBeNull()

    failPrompt = false
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "user-initiated retry created")
    expect(draft.creates).toHaveLength(1)
    expect(draft.prompts).toHaveLength(2)
    expect(draft.prompts[1]!.sessionID).toBe(draft.prompts[0]!.sessionID)
    expect(view.created[0]!.id).toBe("ses_draft_1")
  } finally {
    view.dispose()
  }
})

test("a refresh that finds the exact first part completes the draft instead of leaving a lock", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  writeDraftSession(bucket, { id: "ses_pre", directory: draftDirectory, projectID: draftOwner, mode: "code" })
  writeStoredSend(newDraftAttemptKey(bucket), {
    text: "already sent", messageID: "msg_pre", partID: "prt_pre", status: "pending",
  })
  const draft = makeDraftClient({
    get: (id) => (id === "ses_pre" ? makeDraftSession("ses_pre") : undefined),
    lookup: (id) =>
      id === "msg_pre"
        ? {
            info: message("msg_pre", "user"),
            parts: [
              { id: "prt_pre", sessionID: "ses_pre", messageID: "msg_pre", type: "text", text: "already sent" } as Part,
            ],
          }
        : undefined,
  })
  const view = await mountDraft(draft.client)
  try {
    await waitFor(() => view.created.length === 1, "refresh completion")
    expect(view.created[0]!.id).toBe("ses_pre")
    expect(draft.creates).toHaveLength(0)
    expect(localStorage.getItem(newDraftAttemptKey(bucket))).toBeNull()
    expect(localStorage.getItem(newDraftSessionKey(bucket))).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a non-404 failure reading the prepared session must not create a duplicate", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  writeDraftSession(bucket, { id: "ses_uncertain", directory: draftDirectory, projectID: draftOwner, mode: "code" })
  writeDraftText(newDraftTextKey(bucket), "do not duplicate")
  const draft = makeDraftClient({ lookup: () => undefined })
  ;(draft.client.session as unknown as { get: () => Promise<unknown> }).get = async () => ({
    error: new Error("server busy"), response: { status: 500 },
  })
  const view = await mountDraft(draft.client)
  try {
    sendButton(view.root).click()
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "unknown after 500")
    expect(draft.creates).toHaveLength(0)
    expect(draft.prompts).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

const chatModel = { id: "m1", providerID: "prov" }

function chatDraft(history: () => Promise<{ data: Session[] }>) {
  resetDraftBucket(draftCompanion, "chat")
  let sent: PromptPayload | undefined
  return makeDraftClient({
    history,
    providers: () => ({ data: { providers: [draftProvider] } }),
    prompt: (payload) => { sent = payload },
    lookup: () => sent && storedDraftUser(sent),
  })
}

test("a Chat first send uses the available model without waiting for companion history", async () => {
  const pending = Promise.withResolvers<{ data: Session[] }>()
  const draft = chatDraft(() => pending.promise)
  const view = await mountDraft(draft.client, { mode: "chat", ownerID: draftCompanion })
  try {
    typeDraft(view.root, "send now")
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "first send while history is pending")
    expect(draft.creates[0]?.model).toEqual(chatModel)
    expect(draft.prompts[0]?.model).toEqual({ providerID: "prov", modelID: "m1" })
    pending.resolve({ data: [{
      ...makeDraftSession("ses_older", { mode: "chat", companionID: draftCompanion }),
      model: { ...chatModel, variant: "max" },
    }] })
    await pending.promise
    expect(view.root.querySelector(".gui-v2-model-variant")).toBeNull()
    expect(draft.prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("a Chat draft can pick a model and effort while history is pending and keeps them when it arrives", async () => {
  const pending = Promise.withResolvers<{ data: Session[] }>()
  const draft = chatDraft(() => pending.promise)
  const view = await mountDraft(draft.client, { mode: "chat", ownerID: draftCompanion })
  try {
    await chooseDraftModel(view.root, "prov", "m1")
    await chooseDraftEffort(view.root, "End")
    pending.resolve({ data: [{
      ...makeDraftSession("ses_older", { mode: "chat", companionID: draftCompanion }),
      model: { ...chatModel, variant: "high" },
    }] })
    typeDraft(view.root, "use my pick")
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "manual Chat selection")
    expect(draft.creates[0]?.model).toEqual({ ...chatModel, variant: "max" })
    expect(draft.prompts[0]?.variant).toBe("max")
    expect(view.root.querySelector(".gui-v2-model-variant")?.textContent).toBe("max")
  } finally {
    view.dispose()
  }
})

for (const variant of [undefined, "retired", "high", "default"]) {
  test(`Chat restores the companion's ${variant ?? "unset"} effort without inheriting Code's max`, async () => {
    const key = `RedCode.gui-v2.models.effort.v1:${serverKey}`
    const previous = localStorage.getItem(key)
    localStorage.setItem(key, JSON.stringify([[JSON.stringify(["prov", "m1"]), "max"]]))
    const draft = chatDraft(async () => ({ data: [{
      ...makeDraftSession("ses_older", { mode: "chat", companionID: draftCompanion }),
      model: { ...chatModel, variant },
    }] }))
    const view = await mountDraft(draft.client, { mode: "chat", ownerID: draftCompanion })
    try {
      await waitFor(() => !!view.root.querySelector(".gui-v2-model-name")?.textContent?.includes("Model One"), "Chat model")
      typeDraft(view.root, "use this companion")
      sendButton(view.root).click()
      await waitFor(() => view.created.length === 1, "Chat model and effort")
      const expected = variant === "retired" ? undefined : variant
      expect(draft.creates[0]?.model?.variant).toBe(expected)
      expect(draft.prompts[0]?.variant).toBe(expected)
    } finally {
      view.dispose()
      if (previous === null) localStorage.removeItem(key)
      else localStorage.setItem(key, previous)
    }
  })
}

test("a Chat draft creates with the companion and never passes a Soul", async () => {
  resetDraftBucket(draftCompanion, "chat")
  writeDraftIdentity(draftBucket(draftCompanion, "chat"), { agent: "plan" })
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const view = await mountDraft(draft.client, { mode: "chat", ownerID: draftCompanion })
  try {
    typeDraft(view.root, "chat first")
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "chat draft created")
    expect(draft.creates).toHaveLength(1)
    expect(draft.creates[0]).toMatchObject({ directory: draftDirectory, mode: "chat", companionID: draftCompanion, agent: "redmind" })
    expect(draft.prompts[0]!.agent).toBe("redmind")
    expect(draft.creates[0]!.soul).toBeUndefined()
    expect(view.created[0]!.mode).toBe("chat")
  } finally {
    view.dispose()
  }
})

function rejectStorageWrites(onlyKey?: string) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage")!
  const storage = localStorage
  const rejected: string[] = []
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => storage.getItem(key),
      removeItem: (key: string) => storage.removeItem(key),
      setItem(key: string, value: string) {
        if (onlyKey !== undefined && onlyKey !== key) return storage.setItem(key, value)
        rejected.push(key)
        throw new DOMException("full", "QuotaExceededError")
      },
    },
  })
  return { rejected, [Symbol.dispose]: () => Object.defineProperty(globalThis, "localStorage", original) }
}

test("a mounted draft can still finish its authorized send when storage rejects writes", async () => {
  resetDraftBucket()
  const accepted = new Map<string, PromptPayload>()
  const client = makeDraftClient({
    prompt: (value) => accepted.set(value.messageID!, value),
    lookup: (id) => (accepted.has(id) ? storedDraftUser(accepted.get(id)!) : undefined),
  })
  const view = await mountDraft(client.client)
  try {
    using noStorage = rejectStorageWrites()
    typeDraft(view.root, "confirm in memory")
    sendButton(view.root).click()
    await waitFor(() => view.created.length === 1, "in-memory first send")
    expect(client.creates).toHaveLength(1)
    expect(client.prompts).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("a late first-send confirmation cannot clear a newer draft's prepared session or Soul", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const gate = Promise.withResolvers<void>()
  const stored = new Map<string, PromptPayload>()
  const draft = makeDraftClient({
    prompt: async (payload) => {
      stored.set(payload.messageID!, payload)
      await gate.promise
    },
    lookup: (id) => {
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const first = await mountDraft(draft.client)
  typeDraft(first.root, "old first send")
  sendButton(first.root).click()
  // 创建已完成、prompt 还在途：此时桶里已经有 A 的 prepared。
  await waitFor(() => localStorage.getItem(newDraftSessionKey(bucket)) !== null, "prepared A")
  first.dispose()

  // 同桶的新一轮 B 已有自己的 prepared/Soul；A 的迟到确认不能清掉它们。
  writeDraftSession(bucket, {
    id: "ses_b", directory: draftDirectory, projectID: draftOwner, mode: "code",
    soul: "soul_b",
  })
  localStorage.setItem(`${bucket}:soul`, "soul_b")
  writeDraftIdentity(bucket, { model: { providerID: "prov", modelID: "m1" }, agent: "plan" })
  gate.resolve()
  await waitFor(() => localStorage.getItem(newDraftAttemptKey(bucket)) === null, "A attempt settled")
  expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_b")
  expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).soul).toBe("soul_b")
  expect(JSON.parse(localStorage.getItem(newDraftIdentityKey(bucket))!)).toMatchObject({
    model: { providerID: "prov", modelID: "m1" }, agent: "plan",
  })
})

test("a late create from an abandoned first send cannot take over the same bucket's next send", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const creates: Array<(session: Session) => void> = []
  const stored = new Map<string, PromptPayload>()
  let confirmB = false
  const draft = makeDraftClient({
    create: () => new Promise<Session>((resolve) => creates.push(resolve)),
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      if (!confirmB) return undefined
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const first = await mountDraft(draft.client)
  typeDraft(first.root, "send A")
  sendButton(first.root).click()
  await waitFor(() => draft.creates.length === 1, "A create started")
  first.dispose()

  const second = await mountDraft(draft.client)
  try {
    // A 离页后同桶重挂：磁盘槽仍是 A 的 pending。
    await waitFor(() => !!second.root.querySelector('[data-slot="unconfirmed"]'), "A pending after remount")
    ;(second.root.querySelector('[data-action="discard-send"]') as HTMLButtonElement).click()
    await waitFor(() => localStorage.getItem(newDraftAttemptKey(bucket)) === null, "A discarded")

    typeDraft(second.root, "send B")
    sendButton(second.root).click()
    await waitFor(() => draft.creates.length === 2, "B create started")
    creates[1]!(makeDraftSession("ses_b", { soul: "soul_b" }))
    await waitFor(() => draft.prompts.length === 1, "B prompted with its confirmation pending")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_b")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).soul).toBe("soul_b")

    // A 的原请求在 30 秒期限内返回：桶仍归 B 的未确认尝试，不得改写或交 A 的 prompt。
    creates[0]!(makeDraftSession("ses_a", { soul: "soul_a" }))
    await sleep(80)
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_b")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).soul).toBe("soul_b")
    expect(draft.prompts).toHaveLength(1)
    expect(draft.prompts[0]!.sessionID).toBe("ses_b")
    expect(second.created).toHaveLength(0)

    confirmB = true
    await waitFor(() => second.created.length === 1, "B completed normally")
    expect(second.created[0]!.id).toBe("ses_b")
    expect(draft.creates).toHaveLength(2)
    expect(draft.prompts).toHaveLength(1)
  } finally {
    second.dispose()
  }
})

test("an explicitly discarded first send cannot record its late create or prompt", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const creates: Array<(session: Session) => void> = []
  const draft = makeDraftClient({
    create: () => new Promise<Session>((resolve) => creates.push(resolve)),
    lookup: () => undefined,
  })
  const first = await mountDraft(draft.client)
  typeDraft(first.root, "abandoned")
  sendButton(first.root).click()
  await waitFor(() => draft.creates.length === 1, "create started")
  first.dispose()

  const second = await mountDraft(draft.client)
  try {
    await waitFor(() => !!second.root.querySelector('[data-slot="unconfirmed"]'), "pending after remount")
    ;(second.root.querySelector('[data-action="discard-send"]') as HTMLButtonElement).click()
    await waitFor(() => localStorage.getItem(newDraftAttemptKey(bucket)) === null, "discarded")

    creates[0]!(makeDraftSession("ses_a", { soul: "soul_a" }))
    await sleep(80)
    expect(draft.prompts).toHaveLength(0)
    expect(localStorage.getItem(newDraftSessionKey(bucket))).toBeNull()
    expect(localStorage.getItem(`${bucket}:soul`)).toBeNull()
    expect(second.created).toHaveLength(0)
    expect(draft.creates).toHaveLength(1)
  } finally {
    second.dispose()
  }
})

test("an undiscarded late first send still records its prepared session and unlocks a remounted reader", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const creates: Array<(session: Session) => void> = []
  const stored = new Map<string, PromptPayload>()
  let confirm = false
  const draft = makeDraftClient({
    create: () => new Promise<Session>((resolve) => creates.push(resolve)),
    prompt: (payload) => {
      stored.set(payload.messageID!, payload)
    },
    lookup: (id) => {
      if (!confirm) return undefined
      const payload = stored.get(id)
      return payload ? storedDraftUser(payload) : undefined
    },
  })
  const first = await mountDraft(draft.client)
  typeDraft(first.root, "slow first send")
  sendButton(first.root).click()
  await waitFor(() => draft.creates.length === 1, "create started")
  first.dispose()

  const second = await mountDraft(draft.client)
  try {
    await waitFor(() => !!second.root.querySelector('[data-slot="unconfirmed"]'), "pending after remount")
    creates[0]!(makeDraftSession("ses_a", { soul: "soul_a" }))
    await waitFor(() => draft.prompts.length === 1, "prompt submitted")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_a")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).soul).toBe("soul_a")
    expect(second.created).toHaveLength(0)

    confirm = true
    // 磁盘槽由旧实例清掉后，同桶重挂的读者只跟存储解锁，不重新取数或重发。
    await waitFor(() => !second.root.querySelector('[data-slot="unconfirmed"]'), "remounted lock released")
    expect(draft.creates).toHaveLength(1)
    expect(draft.prompts).toHaveLength(1)
    expect(second.created).toHaveLength(0)
  } finally {
    second.dispose()
  }
})

async function startPreparedSessionRetries() {
  resetDraftBucket()
  const bucket = draftBucket()
  writeDraftSession(bucket, {
    id: "ses_pre", directory: draftDirectory, projectID: draftOwner, mode: "code",
    soul: "soul_pre",
  })
  const gets: Array<(session: Session | undefined) => void> = []
  const draft = makeDraftClient({ get: () => new Promise<Session | undefined>((resolve) => gets.push(resolve)) })
  const first = await mountDraft(draft.client)
  try {
    typeDraft(first.root, "retry A")
    sendButton(first.root).click()
    await waitFor(() => draft.gets.length === 1, "A get started")
  } finally {
    first.dispose()
  }

  const second = await mountDraft(draft.client)
  try {
    await waitFor(() => !!second.root.querySelector('[data-slot="unconfirmed"]'), "A pending after remount")
    ;(second.root.querySelector('[data-action="discard-send"]') as HTMLButtonElement).click()
    await waitFor(() => localStorage.getItem(newDraftAttemptKey(bucket)) === null, "A discarded")

    typeDraft(second.root, "retry B")
    sendButton(second.root).click()
    await waitFor(() => draft.gets.length === 2, "B get started")
    return { bucket, draft, resolveA: gets[0]!, resolveB: gets[1]!, dispose: second.dispose }
  } catch (error) {
    second.dispose()
    throw error
  }
}

test("a late session.get retry cannot overwrite a newer first send's prepared session", async () => {
  const { bucket, draft, resolveA, resolveB, dispose } = await startPreparedSessionRetries()
  try {
    resolveB(makeDraftSession("ses_pre", { soul: "soul_b" }))
    await waitFor(() => draft.prompts.length === 1, "B prompted")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).soul).toBe("soul_b")

    resolveA(makeDraftSession("ses_pre", { soul: "soul_a" }))
    await sleep(80)
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).soul).toBe("soul_b")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_pre")
    expect(draft.prompts).toHaveLength(1)
    expect(draft.prompts[0]!.sessionID).toBe("ses_pre")
  } finally {
    dispose()
  }
})

test("a late 404 for a prepared session cannot clear a newer first send's prepared session", async () => {
  const { bucket, draft, resolveA, resolveB, dispose } = await startPreparedSessionRetries()
  try {
    resolveB(undefined)
    await waitFor(() => draft.prompts.length === 1, "B created instead of reusing the missing session")
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_draft_1")

    resolveA(undefined)
    await sleep(80)
    expect(JSON.parse(localStorage.getItem(newDraftSessionKey(bucket))!).id).toBe("ses_draft_1")
    expect(draft.creates).toHaveLength(1)
    expect(draft.prompts).toHaveLength(1)
  } finally {
    dispose()
  }
})

test("an unanswered first create is aborted at the 30 second deadline", async () => {
  resetDraftBucket()
  let signal: AbortSignal | undefined
  const draft = makeDraftClient({
    create: (_payload, options) => {
      signal = options?.signal
      return new Promise<never>(() => {})
    },
    lookup: () => undefined,
  })
  const view = await mountDraft(draft.client)
  try {
    vi.useFakeTimers()
    typeDraft(view.root, "slow create")
    sendButton(view.root).click()
    expect(draft.creates).toHaveLength(1)
    expect(signal).toBeDefined()
    vi.advanceTimersByTime(30_000)
    expect(signal!.aborted).toBe(true)
  } finally {
    vi.useRealTimers()
    view.dispose()
  }
})

test("a comment-only send survives a rejection, remount and exact-part acknowledgement", async () => {
  resetReaderStorage()
  const key = `${readerDraftKey(serverKey, directory, sessionID)}:comments`
  const note = {
    id: "draft", path: "removed.ts", source: "session", side: "deletions",
    start: 42, end: 43, preview: "old first\nold second", comment: "Keep the normalization",
  }
  localStorage.setItem(key, JSON.stringify([note]))
  const failed = sendClient({ prompt: () => Promise.reject(new Error("rejected", { cause: { status: 400 } })) })
  const first = await mount(fakeFeed({ rows }), failed.client, { mode: "code" })
  try {
    sendButton(first.root).click()
    await waitFor(
      () => !sendButton(first.root).disabled && !!first.root.querySelector('[data-slot="send-error"]'),
      "review restored",
    )
    expect(JSON.parse(localStorage.getItem(key)!)[0]).toMatchObject({ comment: note.comment, preview: note.preview })
    expect(failed.prompts).toHaveLength(1)
  } finally {
    first.dispose()
  }
  const { client, prompts } = sendClient({ lookup: () => storedUser(prompts[0]!) })
  const second = await mount(fakeFeed({ rows }), client, { mode: "code" })
  try {
    sendButton(second.root).click()
    await waitFor(() => !second.root.querySelector('[data-slot="unconfirmed"]'), "comment confirmed")
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.parts).toHaveLength(1)
    expect(prompts[0]!.parts[0]).toMatchObject({
      type: "text", synthetic: true,
      metadata: {
        RedCodeComment: { path: note.path, preview: note.preview, revision: { source: "session", side: "deletions" } },
      },
    })
    expect(prompts[0]!.parts[0]!.text).toContain("old first\nold second")
    expect(localStorage.getItem(key)).toBeNull()
  } finally {
    second.dispose()
    localStorage.removeItem(key)
  }
})

test("opening a prepared session retains its failed send until the destination can persist it", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const id = "ses_handoff_retry"
  const target = readerUnconfirmedKey(serverKey, draftDirectory, id)
  localStorage.removeItem(target)
  const attempt = { text: "please retry", messageID: "msg_move", partID: "prt_move", status: "failed" as const }
  writeDraftSession(bucket, { id, directory: draftDirectory, projectID: draftOwner, mode: "code" })
  writeStoredSend(newDraftAttemptKey(bucket), attempt)
  const view = await mountDraft(makeDraftClient({}).client)
  try {
    const open = view.root.querySelector<HTMLButtonElement>('[data-action="open-draft-session"]')!
    {
      using denyWrites = rejectStorageWrites()
      open.click()
      expect(view.created).toHaveLength(0)
      expect(JSON.parse(localStorage.getItem(newDraftAttemptKey(bucket))!)).toEqual(attempt)
      expect(localStorage.getItem(target)).toBeNull()
    }
    open.click()
    expect(view.created.map((session) => session.id)).toEqual([id])
    expect(JSON.parse(localStorage.getItem(target)!)).toEqual(attempt)
    expect(localStorage.getItem(newDraftAttemptKey(bucket))).toBeNull()
  } finally {
    view.dispose()
    localStorage.removeItem(target)
    resetDraftBucket()
  }
})

// ---- 等待队列：投出后仍可立即发送、编辑、撤回 ----

type QueueDelivery = "queued" | "pending_steer" | "steer" | "delivered"

function queuedRow(id: string, text: string, delivery: QueueDelivery, parts?: Part[]): Row {
  const base = row(id, "user", text, 10)
  return { info: { ...base.info, delivery } as Message, parts: parts ?? base.parts }
}

function filePart(messageID: string, id: string, filename: string): Part {
  return {
    id, sessionID, messageID, type: "file",
    mime: "text/plain", filename,
    url: `file://${directory}/${filename}`,
  }
}

type QueueReply = { status?: number; error?: string; wait?: Promise<void>; throw?: unknown }
type QueueCall = "edit" | "cancel"

// 队列编辑和撤回端点的应答与 SDK 同形（{ data, error, response }）；reply() 可在测试中途换下一次应答。
function queueClient() {
  const calls: Record<QueueCall, Record<string, unknown>[]> = { edit: [], cancel: [] }
  const handlers: Record<QueueCall, QueueReply | undefined> = { edit: undefined, cancel: undefined }
  async function respond(kind: QueueCall, params: Record<string, unknown>) {
    calls[kind].push(params)
    const reply = handlers[kind]
    if (reply?.wait) await reply.wait
    if (reply?.throw) throw reply.throw
    const status = reply?.status ?? 200
    return {
      data: status < 300 ? true : undefined, error: status >= 400 ? (reply?.error ?? "HTTP error") : undefined,
      response: { status },
    }
  }
  const base = sendClient({}).client as unknown as { session: Record<string, unknown> }
  const client = {
    ...base,
    session: {
      ...base.session,
      editQueuedMessage: (params: Record<string, unknown>) => respond("edit", params),
      cancelQueuedMessage: (params: Record<string, unknown>) => respond("cancel", params),
    },
  } as unknown as OpencodeClient
  return { client, calls, reply: (kind: QueueCall, value: QueueReply | undefined) => (handlers[kind] = value) }
}

const queueItems = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>('[data-slot="queue-item"]')]
const queueButton = (root: HTMLElement, action: string) =>
  root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)
const queueEditor = (root: HTMLElement) => root.querySelector<HTMLTextAreaElement>('[data-slot="queue-editor"]')
const queueText = (root: HTMLElement) => root.querySelector('[data-slot="queue-text"]')?.textContent ?? null

function typeQueue(root: HTMLElement, value: string) {
  const editor = queueEditor(root)
  if (!editor) throw new Error("queue editor is not open")
  editor.value = value
  editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }))
}

test("waiting messages are listed above the editor and marked in the transcript until the server moves them on", async () => {
  resetReaderStorage()
  const feed = fakeFeed({
    rows: [
      ...rows,
      queuedRow("msg_queued", "  \nfirst line\nsecond line", "queued"),
      queuedRow("msg_steering", "guide the task", "pending_steer"),
    ],
  })
  const view = await mount(feed, queueClient().client)
  try {
    const composer = view.root.querySelector<HTMLElement>(".session-reader-composer")!
    const list = composer.querySelector('[data-slot="queue"]')!
    expect(composer.firstElementChild === list).toBe(true)
    expect(list.nextElementSibling?.contains(draftField(composer))).toBe(true)
    const [queued, steering] = queueItems(view.root)
    expect(queueItems(view.root).map((item) => item.dataset.messageId)).toEqual(["msg_queued", "msg_steering"])
    expect(queued!.querySelector('[data-slot="queue-text"]')?.textContent).toBe("first line")
    expect(queued!.querySelector(".session-reader-queue-state")?.textContent).toBe("After this turn")
    expect(steering!.querySelector(".session-reader-queue-state")?.textContent).toBe("At the next step")
    const marked = view.root.querySelector('[data-slot="row"][data-row-id="msg_queued"]')!
    expect(marked.getAttribute("data-delivery")).toBe("queued")
    expect(marked.querySelector('[data-slot="delivery"]')?.textContent).toBe("After this turn")
    expect(view.root.querySelector('[data-row-id="msg_steering"]')?.getAttribute("data-delivery")).toBe("steer")
    // 普通与已送达的用户消息不带未送达标记。
    expect(view.root.querySelector('[data-row-id="msg_user"]')?.hasAttribute("data-delivery")).toBe(false)
    feed.putRow(queuedRow("msg_steering", "guide the task", "delivered"))
    await waitFor(
      () => !view.root.querySelector('[data-row-id="msg_steering"][data-delivery]'),
      "delivered row unmarked",
    )
    expect(queueItems(view.root).map((item) => item.dataset.messageId)).toEqual(["msg_queued"])
  } finally {
    view.dispose()
  }
})

test("the queue has no redundant send-now action and locks edit while a withdrawal is pending", async () => {
  resetReaderStorage()
  const gate = Promise.withResolvers<void>()
  const { client, calls, reply } = queueClient()
  reply("cancel", { wait: gate.promise })
  const feed = fakeFeed({ rows: [...rows, queuedRow("msg_queued", "after this", "queued")] })
  const view = await mount(feed, client)
  try {
    expect(queueButton(view.root, "queue-send")).toBeNull()
    queueButton(view.root, "queue-withdraw")!.click()
    await waitFor(() => calls.cancel.length === 1, "withdraw request")
    expect(queueButton(view.root, "queue-edit")?.getAttribute("aria-disabled")).toBe("true")
    expect(queueText(view.root)).toBe("Updating…")
    queueButton(view.root, "queue-withdraw")!.click()
    expect(calls.cancel).toHaveLength(1)
    gate.resolve()
    await waitFor(() => queueItems(view.root).length === 0, "entry retired")
    expect(calls.cancel).toEqual([{ sessionID, messageID: "msg_queued", directory }])
  } finally {
    gate.resolve()
    view.dispose()
  }
})

test("editing saves through the server and the preview follows the part event", async () => {
  resetReaderStorage()
  const { client, calls } = queueClient()
  const text = {
    id: "msg_queued_text", sessionID, messageID: "msg_queued", type: "text",
    text: "original\nsecond",
  } as TextPart
  const file = filePart("msg_queued", "msg_queued_file", "notes.txt")
  const feed = fakeFeed({ rows: [...rows, queuedRow("msg_queued", "", "queued", [file, text])] })
  const view = await mount(feed, client)
  try {
    expect(queueText(view.root)).toBe("original")
    queueButton(view.root, "queue-edit")!.click()
    await waitFor(() => !!queueEditor(view.root), "queue editor")
    expect(queueEditor(view.root)!.value).toBe("original\nsecond")
    // 编辑只改正文：随消息排队的附件原样保留，并点名。
    expect(view.root.querySelector('[data-slot="queue-files"]')?.textContent).toBe("notes.txt")
    // 空白正文不能保存：服务端会把消息改成空串。
    typeQueue(view.root, "   ")
    expect(queueButton(view.root, "queue-save")!.disabled).toBe(true)
    typeQueue(view.root, "revised wording")
    await waitFor(() => queueButton(view.root, "queue-save")?.disabled === false, "save enabled")
    queueButton(view.root, "queue-save")!.click()
    await waitFor(() => calls.edit.length === 1, "edit request")
    expect(calls.edit[0]).toEqual({ sessionID, messageID: "msg_queued", directory, text: "revised wording" })
    await waitFor(() => !queueEditor(view.root), "editor closed")
    // 新正文来自服务端的 part 事件，界面不自己改写预览。
    expect(queueText(view.root)).toBe("original")
    feed.putRow(queuedRow("msg_queued", "", "queued", [file, { ...text, text: "revised wording" }]))
    await waitFor(() => queueText(view.root) === "revised wording", "preview after the event")

    // Ctrl+Enter 保存，Escape 放弃；组词里的 Enter 不属于保存。
    queueButton(view.root, "queue-edit")!.click()
    await waitFor(() => !!queueEditor(view.root), "queue editor reopened")
    typeQueue(view.root, "via keyboard")
    queueEditor(view.root)!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true, isComposing: true }),
    )
    const editor = queueEditor(view.root)!
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }))
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }))
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }))
    expect(calls.edit).toHaveLength(1)
    expect(queueEditor(view.root)).toBe(editor)
    queueEditor(view.root)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, bubbles: true }))
    await waitFor(() => calls.edit.length === 2, "keyboard save")
    expect(calls.edit[1]).toMatchObject({ text: "via keyboard" })
    await waitFor(() => !queueEditor(view.root), "editor closed again")
    feed.putRow(queuedRow("msg_queued", "", "queued", [file, { ...text, text: "via keyboard" }]))
    queueButton(view.root, "queue-edit")!.click()
    await waitFor(() => !!queueEditor(view.root), "queue editor for escape")
    typeQueue(view.root, "throwaway")
    queueEditor(view.root)!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await waitFor(() => !queueEditor(view.root), "editor dismissed")
    expect(calls.edit).toHaveLength(2)
    expect(queueText(view.root)).toBe("via keyboard")
  } finally {
    view.dispose()
  }
})

test("withdrawing removes the entry, forgets the matching unconfirmed copy and leaves the transcript row to the feed", async () => {
  resetReaderStorage()
  const key = readerUnconfirmedKey(serverKey, directory, sessionID)
  const { client, calls } = queueClient()
  const feed = fakeFeed({ rows: [...rows, queuedRow("msg_queued", "never mind", "queued")] })
  const view = await mount(feed, client)
  try {
    // 这条消息若还留着本地未确认副本，撤回后不该再对账：它永远对不上，只会误报未送达。
    writeStoredSend(key, { text: "never mind", messageID: "msg_queued", partID: "msg_queued_text", status: "pending" })
    queueButton(view.root, "queue-withdraw")!.click()
    await waitFor(() => calls.cancel.length === 1, "cancel request")
    expect(calls.cancel[0]).toEqual({ sessionID, messageID: "msg_queued", directory })
    await waitFor(() => queueItems(view.root).length === 0, "entry retired")
    expect(readStoredSend(key, directory)).toBeUndefined()
    expect(view.root.querySelector('[data-slot="unconfirmed"]')).toBeNull()
    expect(view.root.querySelector('[data-slot="send-error"]')).toBeNull()
    // 正文行归 feed：message.removed 回流后才消失。
    expect(view.root.querySelector('[data-row-id="msg_queued"]')).not.toBeNull()
    feed.dropRow("msg_queued")
    await waitFor(() => !view.root.querySelector('[data-row-id="msg_queued"]'), "row removed by the feed")
  } finally {
    view.dispose()
    localStorage.removeItem(key)
  }
})

test("network failures and transient queue reservations keep the edit for an explicit retry", async () => {
  resetReaderStorage()
  const { client, calls, reply } = queueClient()
  reply("edit", { status: 500 })
  const feed = fakeFeed({ rows: [...rows, queuedRow("msg_queued", "keep me", "queued")] })
  const view = await mount(feed, client)
  try {
    queueButton(view.root, "queue-edit")!.click()
    await waitFor(() => !!queueEditor(view.root), "queue editor")
    typeQueue(view.root, "new text")
    queueButton(view.root, "queue-save")!.click()
    await waitFor(() => !!view.root.querySelector(".session-reader-queue-error"), "item error")
    expect(view.root.querySelector(".session-reader-queue-error")?.textContent).toBe(
      "Couldn't update this waiting message. Try again.",
    )
    expect(queueEditor(view.root)?.value).toBe("new text")
    expect(view.root.querySelector('[data-slot="send-error"]')).toBeNull()
    await waitFor(() => !queueButton(view.root, "queue-save")?.hasAttribute("aria-disabled"), "unlocked")
    // 网络抛错同样保留条目与输入，不猜服务端结果。
    reply("edit", { throw: new TypeError("network") })
    queueButton(view.root, "queue-save")!.click()
    await waitFor(() => calls.edit.length === 2, "second edit request")
    await waitFor(() => !queueButton(view.root, "queue-save")?.hasAttribute("aria-disabled"), "unlocked again")
    expect(queueEditor(view.root)?.value).toBe("new text")
    expect(queueItems(view.root)).toHaveLength(1)
    reply("edit", { status: 409 })
    queueButton(view.root, "queue-save")!.click()
    await waitForText(view.root, "If the message stays here, you can try again.")
    expect(queueEditor(view.root)?.value).toBe("new text")
    // A released reservation leaves delivery=queued and doesn't publish an event.
    reply("edit", undefined)
    queueButton(view.root, "queue-save")!.click()
    await waitFor(() => !queueEditor(view.root), "same edit accepted after release")
    expect(calls.edit).toHaveLength(4)
    expect(calls.edit[3]).toEqual({ sessionID, messageID: "msg_queued", directory, text: "new text" })
    expect(queueItems(view.root)).toHaveLength(1)
  } finally {
    view.dispose()
  }
})

test("a missing queue target does not discard an unconfirmed send or replace its warning", async () => {
  resetReaderStorage()
  const key = readerUnconfirmedKey(serverKey, directory, sessionID)
  const copy = { text: "saved original", messageID: "msg_queued", partID: "prt_original", status: "pending" as const }
  writeStoredSend(key, copy)
  const { client, reply } = queueClient()
  reply("cancel", { status: 404 })
  const view = await mount(fakeFeed({ rows: [queuedRow("msg_queued", "different part", "queued")] }), client)
  try {
    await waitFor(() => !!view.root.querySelector('[data-slot="send-error"]'), "unconfirmed warning")
    const warning = view.root.querySelector('[data-slot="send-error"]')!.textContent
    queueButton(view.root, "queue-withdraw")!.click()
    await waitFor(() => queueItems(view.root).length === 0, "missing target retired")
    expect(readStoredSend(key, directory)).toEqual(copy)
    expect(view.root.querySelector('[data-slot="send-error"]')?.textContent).toBe(warning)
    expect(view.root.querySelector('[data-slot="queue-notice"]')?.textContent).toBe(
      "This message is no longer in the waiting list.",
    )
  } finally {
    view.dispose()
    resetReaderStorage()
  }
})

test("a waiting message without editable text cannot be edited but can still be withdrawn", async () => {
  resetReaderStorage()
  const { client, calls } = queueClient()
  // 行评是合成正文：服务端编辑只认非合成正文，这里同样不能把它当作可改的文字。
  const note = {
    id: "msg_notes_text", sessionID, messageID: "msg_notes", type: "text",
    synthetic: true,
    text: "The user made the following comment regarding this file of src/a.ts: looks odd",
    metadata: { RedCodeComment: { path: "src/a.ts", comment: "looks odd" } },
  } as Part
  const feed = fakeFeed({
    rows: [
      ...rows,
      queuedRow("msg_files", "", "queued", [filePart("msg_files", "msg_files_part", "spec.md")]),
      queuedRow("msg_notes", "", "queued", [note]),
    ],
  })
  const view = await mount(feed, client)
  try {
    const [file, comment] = queueItems(view.root)
    expect(file!.querySelector('[data-slot="queue-text"]')?.textContent).toBe("spec.md")
    expect(comment!.querySelector('[data-slot="queue-text"]')?.textContent).toBe("Line comments")
    for (const item of [file!, comment!]) {
      const edit = item.querySelector<HTMLButtonElement>('[data-action="queue-edit"]')!
      expect(edit.disabled).toBe(true)
      expect(edit.dataset.v2Tooltip).toBe("Only the text of a waiting message can be edited.")
      edit.click()
      expect(item.querySelector('[data-slot="queue-editor"]')).toBeNull()
    }
    expect(calls.edit).toHaveLength(0)
    expect(queueButton(view.root, "queue-send")).toBeNull()
    expect(queueButton(view.root, "queue-withdraw")!.disabled).toBe(false)
    queueButton(view.root, "queue-withdraw")!.click()
    await waitFor(() => calls.cancel.length === 1, "cancel request")
    await waitFor(() => queueItems(view.root).length === 1, "entry retired")
  } finally {
    view.dispose()
  }
})

test("saving one queued edit leaves other messages editable and preserves both drafts", async () => {
  resetReaderStorage()
  const gate = Promise.withResolvers<void>()
  const { client, reply, calls } = queueClient()
  reply("edit", { wait: gate.promise })
  const view = await mount(fakeFeed({ rows: [queuedRow("msg_a", "one", "queued"), queuedRow("msg_b", "two", "queued")] }), client)
  try {
    const [a, b] = queueItems(view.root)
    queueButton(a!, "queue-edit")!.click()
    typeQueue(a!, "changed A")
    queueButton(b!, "queue-edit")!.click()
    typeQueue(b!, "changed B")
    expect(queueEditor(a!)!.value).toBe("changed A")
    queueButton(a!, "queue-save")!.click()
    expect(queueEditor(b!)!.readOnly).toBe(false)
    typeQueue(b!, "still writing B")
    gate.resolve()
    await waitFor(() => !queueEditor(a!), "A saved")
    expect(queueEditor(b!)!.value).toBe("still writing B")
    expect(calls.edit).toHaveLength(1)
  } finally {
    gate.resolve()
    view.dispose()
  }
})

test("claiming a queued message leaves its edit available for copying without resending", async () => {
  resetReaderStorage()
  const { client, calls } = queueClient()
  const feed = fakeFeed({ rows: [...rows, queuedRow("msg_queued", "original", "queued")] })
  const view = await mount(feed, client)
  try {
    queueButton(view.root, "queue-edit")!.click()
    await waitFor(() => !!queueEditor(view.root), "queue editor")
    typeQueue(view.root, "unsaved changes")
    feed.putRow(queuedRow("msg_queued", "original", "steer"))
    await waitFor(() => !queueEditor(view.root), "editor dropped")
    expect(view.root.querySelector('[data-slot="queue-notice"]')?.textContent).toBe(
      "This message is no longer in the waiting list.",
    )
    expect(queueItems(view.root)).toHaveLength(0)
    expect(view.root.querySelector<HTMLTextAreaElement>('[data-slot="queue-copy"]')?.value).toBe("unsaved changes")
    expect(calls.edit).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

test("focus moves to the next waiting message when the focused entry is withdrawn", async () => {
  resetReaderStorage()
  const { client, calls } = queueClient()
  const feed = fakeFeed({
    rows: [...rows, queuedRow("msg_first", "first", "queued"), queuedRow("msg_second", "second", "queued")],
  })
  const view = await mount(feed, client)
  try {
    const withdraw = queueItems(view.root)[0]!.querySelector<HTMLButtonElement>('[data-action="queue-withdraw"]')!
    withdraw.focus()
    expect(document.activeElement === withdraw).toBe(true)
    withdraw.click()
    await waitFor(() => calls.cancel.length === 1 && queueItems(view.root).length === 1, "first entry retired")
    const nextEdit = queueButton(view.root, "queue-edit")!
    expect(document.activeElement === nextEdit).toBe(true)
    const nextWithdraw = queueButton(view.root, "queue-withdraw")!
    nextWithdraw.focus()
    nextWithdraw.click()
    await waitFor(() => calls.cancel.length === 2 && document.activeElement === draftField(view.root), "back to draft")
  } finally {
    view.dispose()
  }
})

// ── 回滚、恢复与兄弟版本 ────────────────────────────────────────────────

type SessionCall =
  | { kind: "revise"; params: { sessionID: string; messageID: string; directory: string; body: unknown } }
  | { kind: "revert"; params: { sessionID: string; messageID: string; directory: string } }
  | { kind: "unrevert"; params: { sessionID: string; directory: string } }
  | { kind: "select"; params: { sessionID: string; messageID: string; directory: string } }

function rewindSession(revert?: { messageID: string }) {
  return {
    id: sessionID, slug: "rewind", title: "Rewind", time: { created: 1, updated: 2 },
    ...(revert ? { revert } : {}),
  } as unknown as Session
}

function rewindClient(options: {
  calls: SessionCall[]
  groups?: () => MessageVersionGroup[]
  conflict?: "revert" | "unrevert" | "select"
  snapshot?: { kind: string; field?: string }
}) {
  const respond = (kind: SessionCall["kind"], params: Record<string, unknown>, value: Session) => {
    options.calls.push({ kind, params } as SessionCall)
    if (options.snapshot) return Promise.reject(new Error("restore failed", { cause: { status: 400, body: options.snapshot } }))
    if (options.conflict === kind)
      return Promise.reject(Object.assign(new Error("conflict"), { cause: { status: 409 } }))
    return Promise.resolve({ data: value })
  }
  return {
    session: {
      revise: (params: Record<string, unknown>) => respond("revise", params, rewindSession()),
      revert: (params: { messageID: string }) =>
        respond("revert", params as never, rewindSession({ messageID: params.messageID })),
      unrevert: (params: Record<string, unknown>) => respond("unrevert", params, rewindSession()),
      selectVersion: (params: { messageID: string }) => respond("select", params as never, rewindSession()),
      messageVersions: async () => ({ data: options.groups?.() ?? [] }),
      abort: async () => ({ data: true }),
    },
  } as unknown as OpencodeClient
}

const revertButtons = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLButtonElement>('[data-action="revert-message"]'),
]
const revertDock = (root: HTMLElement) => root.querySelector<HTMLElement>('[data-slot="revert-dock"]')
const restoreButtons = (root: HTMLElement) => [
  ...root.querySelectorAll<HTMLButtonElement>('[data-slot="revert-dock"] [data-action="restore-message"]'),
]
const openDock = async (root: HTMLElement) => {
  const toggle = revertDock(root)?.querySelector<HTMLButtonElement>('[data-action="toggle-revert-dock"]')
  if (toggle?.getAttribute("aria-expanded") !== "true") toggle?.click()
  await waitFor(() => restoreButtons(root).length > 0, "restore buttons")
}

test("editing is scoped to the latest submitted user; cancelling and resending preserve the draft", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const view = await mount(fakeFeed({ rows: [
    row("msg_one", "user", "First", 1), row("msg_a", "assistant", "Reply", 2),
    row("msg_two", "user", "Last", 3), row("msg_b", "assistant", "Reply", 4),
  ] }), rewindClient({ calls }))
  try {
    const button = (action: string) => view.root.querySelector<HTMLButtonElement>(`[data-action="${action}"]`)!
    typeDraft(view.root, "my draft")
    expect(view.root.querySelectorAll('[data-action="edit-message"]')).toHaveLength(1)
    button("edit-message").click()
    const edit = () => view.root.querySelector<HTMLTextAreaElement>('[data-slot="revision-text"]')!
    expect(edit().value).toBe("Last")
    button("cancel-revise").click()
    expect(calls).toHaveLength(0)
    expect(draftField(view.root).value).toBe("my draft")
    button("edit-message").click()
    edit().value = "try again"
    edit().dispatchEvent(new InputEvent("input", { bubbles: true }))
    button("confirm-revise").click()
    await waitFor(() => !edit(), "revision accepted")
    expect(calls).toEqual([{ kind: "revise", params: {
      sessionID, directory, messageID: "msg_two", body: { action: "edit", text: "try again" },
    } }])
    expect(draftField(view.root).value).toBe("my draft")
    expect(revertDock(view.root)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("file-only undo reports a conflict without rewinding messages or overwriting the draft", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const reply = row("msg_a", "assistant", "Reply", 2)
  if (reply.info.role === "assistant") reply.info.parentID = "msg_one"
  reply.parts.push({
    type: "tool", tool: "write", callID: "write", messageID: "msg_a", sessionID, id: "prt_write",
    state: {
      status: "completed", title: "one.ts", input: {}, output: "ok", time: { start: 0, end: 1 },
      metadata: { filepath: "one.ts" },
    },
  })
  const view = await mount(fakeFeed({ rows: [row("msg_one", "user", "First", 1), reply] }),
    rewindClient({ calls, snapshot: { kind: "snapshot", field: "one.ts" } }))
  try {
    typeDraft(view.root, "mine")
    view.root.querySelector<HTMLButtonElement>('[data-action="undo-files"]')!.click()
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-revise"]')!.click()
    await waitFor(() => !!view.root.querySelector('dialog [role="alert"]'), "file conflict")
    expect(view.root.querySelector("dialog")?.textContent).toContain("one.ts")
    expect(calls).toEqual([{ kind: "revise", params: {
      sessionID, directory, messageID: "msg_one", body: { action: "undo-files" },
    } }])
    expect(draftField(view.root).value).toBe("mine")
    expect(revertDock(view.root)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("rewinding a turn returns its text to the editor and lists every rolled user turn", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const client = rewindClient({ calls })
  const feed = fakeFeed({
    rows: [
      row("msg_one", "user", "FIRST_BODY", 1),
      row("msg_a", "assistant", "ANSWER", 2),
      row("msg_two", "user", "SECOND_BODY", 3),
    ],
  })
  const view = await mount(feed, client)
  try {
    // 只有用户轮次带入口；助手答复和空态都不是回滚点。
    expect(
      revertButtons(view.root).map((button) => button.closest("[data-row-id]")?.getAttribute("data-row-id")),
    ).toEqual(["msg_one", "msg_two"])
    revertButtons(view.root)[0]!.click()
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-rewind"]')!.click()
    await waitFor(() => calls.length === 1, "revert request")
    expect(calls[0]).toEqual({ kind: "revert", params: { sessionID, messageID: "msg_one", directory } })
    await waitFor(() => draftField(view.root).value === "FIRST_BODY", "rewound text in the editor")
    // 后缀消息仍在正文里（服务端要等下一次发送才分岛），恢复栏负责说明它们可恢复。
    expect(revertDock(view.root)).not.toBeNull()
    await openDock(view.root)
    expect(
      restoreButtons(view.root).map((button) => button.closest("[data-message-id]")?.getAttribute("data-message-id")),
    ).toEqual(["msg_one", "msg_two"])
  } finally {
    view.dispose()
  }
})

test("editing a draft while a clipboard file is pending cancels the late text append", async () => {
  resetReaderStorage()
  const clipboard = readerClipboard()
  const calls: SessionCall[] = []
  let finish: ((path: string) => void) | undefined
  let filename = ""
  const view = await mount(fakeFeed({ rows: [row("msg_one", "user", "ORIGINAL_TURN", 1), row("msg_a", "assistant", "ANSWER", 2)] }),
    rewindClient({ calls }), { writeAttachment: async (_folder, name) => {
      filename = name
      return new Promise<string>((resolve) => { finish = resolve })
    } }, clipboard)
  try {
    await clipboard.add({ text: "Late clipboard text", files: [new File(["pending"], "note.txt", { type: "text/plain" })] })
    const inserting = clipboard.insert()
    await waitFor(() => !!finish, "pending clipboard write")
    typeDraft(view.root, "Revised draft")
    finish!(directory + "/.attachments/" + filename)
    expect(await inserting).toBe(false)
    expect(draftField(view.root).value).toBe("Revised draft")
    expect(view.root.querySelectorAll('[data-slot="attachment"]')).toHaveLength(1)
    expect(clipboard.state.items).toHaveLength(2)
  } finally { view.dispose(); clipboard.dispose(); resetReaderStorage() }
})

test("restoring moves the boundary to the next user turn and the last restore unreverts everything", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const client = rewindClient({ calls })
  const feed = fakeFeed({
    rows: [
      row("msg_one", "user", "FIRST_BODY", 1),
      row("msg_a", "assistant", "ANSWER", 2),
      row("msg_two", "user", "SECOND_BODY", 3),
    ],
  })
  const view = await mount(feed, client)
  try {
    revertButtons(view.root)[0]!.click()
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-rewind"]')!.click()
    await waitFor(() => !!revertDock(view.root), "dock after rewind")
    await openDock(view.root)

    // 恢复第一条 = 把边界推到下一条用户消息；它的正文随之回到编辑框。
    restoreButtons(view.root)[0]!.click()
    await waitFor(() => calls.length === 2, "restore request")
    expect(calls[1]).toEqual({ kind: "revert", params: { sessionID, messageID: "msg_two", directory } })
    await waitFor(() => draftField(view.root).value === "SECOND_BODY", "next turn in the editor")
    await openDock(view.root)
    expect(
      restoreButtons(view.root).map((button) => button.closest("[data-message-id]")?.getAttribute("data-message-id")),
    ).toEqual(["msg_two"])

    // 最后一条没有后继：全部恢复。
    restoreButtons(view.root)[0]!.click()
    await waitFor(() => calls.length === 3, "unrevert request")
    expect(calls[2]).toEqual({ kind: "unrevert", params: { sessionID, directory } })
    await waitFor(() => !revertDock(view.root), "dock cleared")
    expect(draftField(view.root).value).toBe("")
  } finally {
    view.dispose()
  }
})

test("a conflicted rewind reports it and leaves the transcript and draft untouched", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const client = rewindClient({ calls, conflict: "revert" })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1), row("msg_a", "assistant", "ANSWER", 2)] })
  const view = await mount(feed, client)
  try {
    typeDraft(view.root, "next draft")
    revertButtons(view.root)[0]!.click()
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-rewind"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="rewind-error"]'), "conflict notice")
    expect(view.root.querySelector('[data-slot="rewind-error"]')?.textContent).toBe(
      "Stop the current reply before rewinding.",
    )
    // 失败不能把用户正在写的下一稿换掉，也不该凭空出现恢复栏。
    expect(draftField(view.root).value).toBe("next draft")
    expect(revertDock(view.root)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a snapshot conflict identifies the local file and keeps the draft", async () => {
  resetReaderStorage()
  const client = rewindClient({ calls: [], snapshot: { kind: "snapshot", field: "src/app.ts" } })
  const view = await mount(fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] }), client)
  try {
    typeDraft(view.root, "local draft")
    revertButtons(view.root)[0]!.click()
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-rewind"]')!.click()
    const notice = () => view.root.querySelector('[data-slot="rewind-error"]')
    await waitFor(() => !!notice(), "snapshot notice")
    expect(notice()?.textContent).toContain("src/app.ts")
    expect(draftField(view.root).value).toBe("local draft")
    expect(revertDock(view.root)).toBeNull()
  } finally {
    view.dispose()
  }
})

test("waiting messages and steering receipts are not rewind points", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const client = rewindClient({ calls })
  const steerRecord: Row = {
    info: message("msg_steer", "user", 3),
    parts: [
      {
        id: "part_steer", sessionID, messageID: "msg_steer", type: "text",
        text: "steered", metadata: { task_steer_record: { at: 1 } },
      } as TextPart,
    ],
  }
  const queued: Row = {
    info: { ...message("msg_queued", "user", 4), delivery: "queued" } as Message,
    parts: [{ id: "part_queued", sessionID, messageID: "msg_queued", type: "text", text: "later" } as TextPart],
  }
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1), steerRecord, queued] })
  const view = await mount(feed, client)
  try {
    expect(
      revertButtons(view.root).map((button) => button.closest("[data-row-id]")?.getAttribute("data-row-id")),
    ).toEqual(["msg_one"])
  } finally {
    view.dispose()
  }
})

test("sibling versions switch from the user row and re-read the window", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  const groups: MessageVersionGroup[] = [
    {
      versions: [
        { messageID: "msg_one", timeCreated: 1 },
        { messageID: "msg_alt", timeCreated: 2 },
      ],
      current: "msg_one",
    },
  ]
  const client = rewindClient({ calls, groups: () => groups })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1), row("msg_a", "assistant", "ANSWER", 2)] })
  const view = await mount(feed, client)
  try {
    await waitFor(() => !!view.root.querySelector('[data-slot="versions"]'), "version navigation")
    const versions = view.root.querySelector('[data-slot="versions"]')!
    expect(versions.textContent).toContain("1/2")
    const previous = versions.querySelector<HTMLButtonElement>('[data-action="version-prev"]')!
    const next = versions.querySelector<HTMLButtonElement>('[data-action="version-next"]')!
    // 已在第一个版本：往前的方向不可用，往后的可切。
    expect(previous.disabled).toBe(true)
    expect(next.disabled).toBe(false)
    next.click()
    await waitFor(() => calls.length === 1, "select request")
    expect(calls[0]).toEqual({ kind: "select", params: { sessionID, messageID: "msg_alt", directory } })
  } finally {
    view.dispose()
  }
})

test("a branch switched elsewhere re-reads the window and the version groups", async () => {
  resetReaderStorage()
  const calls: SessionCall[] = []
  let loads = 0
  let selected = "msg_one"
  const listeners = new Set<() => void>()
  const reconnect = () => listeners.forEach((listener) => listener())
  const client = rewindClient({
    calls,
    groups: () => {
      loads++
      return [{
        current: selected,
        versions: [{ messageID: "msg_one", timeCreated: 1 }, { messageID: "msg_alt", timeCreated: 2 }],
      }]
    },
  })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1), row("msg_a", "assistant", "ANSWER", 2)] })
  feed.subscribeConnected = (fn) => {
    listeners.add(fn)
    return () => listeners.delete(fn)
  }
  using latest = spyOn(feed, "loadLatest")
  const view = await mount(feed, client)
  try {
    await waitFor(() => loads >= 1, "initial version load")
    const before = loads
    feed.pushEvent({
      id: "evt_branches", type: "message.branches.switched", properties: { sessionID },
    } as unknown as Event)
    await waitFor(() => loads > before, "version groups reloaded")
    expect(latest.mock.calls).toEqual([["branch"]])
    reconnect()
    await settle(view.root)
    expect(latest).toHaveBeenCalledTimes(1)
    selected = "msg_alt"
    reconnect()
    await waitFor(() => latest.mock.calls.length === 2, "branch changed while offline")
    expect(latest.mock.calls[1]).toEqual(["branch"])
  } finally {
    view.dispose()
  }
})

// ── ! 直接执行与 / 命令 ────────────────────────────────────────────────

type DirectCall =
  | { kind: "shell"; params: Record<string, unknown> }
  | { kind: "command"; params: Record<string, unknown> }
  | { kind: "prompt"; params: PromptPayload }

function directClient(options: {
  calls: DirectCall[]
  commands?: Array<{ name: string; description?: string }>
  fail?: "shell" | "command"
  files?: (query: string) => string[] | Promise<string[]>
  searches?: string[]
}) {
  const reject = () => Promise.reject(Object.assign(new Error("server rejected"), { cause: { status: 500 } }))
  // 命令表在 onMount 异步读取，加载完成前保留命令草稿。
  let markReady!: () => void
  const ready = new Promise<void>((resolve) => (markReady = resolve))
  const client = {
    session: {
      status: async () => ({ data: {} }),
      shell: (params: Record<string, unknown>) => {
        options.calls.push({ kind: "shell", params })
        return options.fail === "shell" ? reject() : Promise.resolve({ data: {} })
      },
      command: (params: Record<string, unknown>) => {
        options.calls.push({ kind: "command", params })
        return options.fail === "command" ? reject() : Promise.resolve({ data: {} })
      },
      promptAsync: (params: PromptPayload) => {
        options.calls.push({ kind: "prompt", params })
        return Promise.resolve({ data: {} })
      },
    },
    command: {
      list: async () => {
        markReady()
        return { data: options.commands ?? [] }
      },
    },
    find: {
      files: async (params: { query: string }) => {
        options.searches?.push(params.query)
        return { data: (await options.files?.(params.query)) ?? [] }
      },
    },
    config: { providers: async () => ({ data: { providers: [] } }) },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  return { client, ready }
}

test("a leading ! requires confirmation and leaves no message attempt", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "!rg --files -g *.ts")
    sendButton(view.root).click()
    expect(calls).toHaveLength(0)
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-shell"]')!.click()
    await waitFor(() => calls.length === 1, "shell request")
    expect(calls[0]).toMatchObject({ kind: "shell", params: { command: "rg --files -g *.ts", sessionID, directory } })
    await waitFor(() => calls.length === 1 && draftField(view.root).value === "", "editor cleared")
    // 命令不是一条可确认的消息：不能落未确认槽，也不能再走 promptAsync。
    expect(calls.some((call) => call.kind === "prompt")).toBe(false)
    expect(view.root.querySelector('[data-slot="unconfirmed"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test("a known slash command goes through the command endpoint with its arguments", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls, commands: [{ name: "init", description: "Create AGENTS.md" }] })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "/init --minimal")
    sendButton(view.root).click()
    await waitFor(() => calls.length === 1, "command request")
    expect(calls[0]).toMatchObject({
      kind: "command",
      params: { command: "init", arguments: "--minimal", sessionID, directory },
    })
    expect(calls.some((call) => call.kind === "prompt")).toBe(false)
  } finally {
    view.dispose()
  }
})

test("an unknown slash command needs explicit consent to send as text", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls, commands: [{ name: "init" }] })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "/definitely-not-a-command")
    expect(sendButton(view.root).disabled).toBe(true)
    expect(calls).toHaveLength(0)
    view.root.querySelector<HTMLButtonElement>('[data-action="send-as-text"]')!.click()
    sendButton(view.root).click()
    await waitFor(() => calls.length === 1, "prompt request")
    expect(calls[0]!.kind).toBe("prompt")
  } finally {
    view.dispose()
  }
})

test("Markdown images and leading Chinese exclamations are sent as text", async () => {
  for (const text of ["![demo](demo.png)", "!这条不该执行！", "!! one more change"]) {
    resetReaderStorage()
    const calls: DirectCall[] = []
    const { client, ready } = directClient({ calls })
    const view = await mount(fakeFeed({ rows: [row("msg_one", "user", "First", 1)] }), client)
    await ready
    try {
      typeDraft(view.root, text)
      sendButton(view.root).click()
      await waitFor(() => calls.length === 1, "sent as text")
      expect(calls[0]?.kind).toBe("prompt")
      expect(view.root.querySelector('[data-action="confirm-shell"]')).toBeNull()
    } finally {
      view.dispose()
    }
  }
})

test("click completes a partial command and a catalog change refreshes the same editor", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const commands = [{ name: "check-page" }]
  const { client, ready } = directClient({ calls, commands })
  const view = await mount(fakeFeed({ rows: [row("msg_one", "user", "First", 1)] }), client)
  await ready
  try {
    typeDraft(view.root, "/che")
    await waitFor(() => !!view.root.querySelector('[data-item-id="check-page"]'), "command completion")
    sendButton(view.root).click()
    expect(draftField(view.root).value).toBe("/check-page ")
    expect(calls).toHaveLength(0)
    commands.push({ name: "audit-ui" })
    window.dispatchEvent(new Event("gui-v2:commands-changed"))
    typeDraft(view.root, "/audit-ui panel")
    await waitFor(() => !sendButton(view.root).disabled, "new command available")
    sendButton(view.root).click()
    await waitFor(() => calls.length === 1, "one command")
    expect(calls[0]).toMatchObject({ kind: "command", params: { command: "audit-ui", arguments: "panel" } })
  } finally {
    view.dispose()
  }
})

test("a rejected shell command returns the exact text to the editor", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls, fail: "shell" })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "!git status")
    sendButton(view.root).click()
    expect(calls).toHaveLength(0)
    view.root.querySelector<HTMLButtonElement>('[data-action="confirm-shell"]')!.click()
    await waitFor(() => calls.length === 1, "shell request")
    await waitFor(() => draftField(view.root).value === "!git status", "text restored")
    expect(view.root.querySelector('[data-slot="send-error"]')?.textContent).toContain("may have run")
  } finally {
    view.dispose()
  }
})

test("Code only offers a fresh failed-test next step and Tab fills the draft without sending", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client } = directClient({ calls, commands: [{ name: "init" }] })
  const user = row("msg_user_next", "user", "Check only the picker")
  const answer = row("msg_answer_next", "assistant", "The picker test failed")
  if (answer.info.role !== "assistant") throw new Error("fixture")
  answer.info = { ...answer.info, parentID: user.info.id, finish: "stop", time: { created: 2, completed: 3 },
    tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, cost: 0 }
  const tool = rows[1]!.parts.find((part) => part.type === "tool")!
  if (tool.type !== "tool" || tool.state.status !== "completed") throw new Error("fixture")
  answer.parts.push({ ...tool, messageID: answer.info.id,
    state: { ...tool.state, input: { command: "bun test" }, metadata: { exit: 1 },
      output: "bun test v1.4.5\nsrc/picker.test.ts:\n(fail) picker opens\n1 fail" },
  })
  const feed = fakeFeed({ rows: [user] })
  const scopedClient = {
    ...client,
    session: { ...client.session, status: async () => ({ data: { [sessionID]: { type: "idle" } } }) },
    global: { config: { get: async () => ({ data: {} }) } },
  } as unknown as OpencodeClient
  const view = await mount(feed, scopedClient, { mode: "code",
    session: { id: sessionID, directory, mode: "code", time: { created: 1, updated: 1 } } as Session })
  try {
    const editor = draftField(view.root)
    editor.focus()
    const suggestion = () => view.root.querySelector('[data-slot="composer-next-step"]')
    feed.putRow(answer)
    expect(suggestion()).toBeNull()
    feed.pushEvent({ id: "evt_suggest", type: "message.updated", properties: { sessionID, info: answer.info } })
    await waitFor(() => !!suggestion(), "next step")
    expect(suggestion()?.textContent).toContain("src/picker.test.ts")
    expect(editor.value).toBe("")
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }))
    expect(editor.value).toContain("src/picker.test.ts")
    expect(suggestion()).toBeNull()
    expect(calls).toHaveLength(0)
    typeDraft(view.root, "")
    feed.pushEvent({ id: "evt_duplicate", type: "message.updated", properties: { sessionID, info: answer.info } })
    expect(suggestion()).toBeNull()
  } finally {
    view.dispose()
    resetReaderStorage()
  }
})

test("slash opens the command list and Enter completes it without sending", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls, commands: [{ name: "init", description: "Create AGENTS.md" }] })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "/in")
    await waitFor(() => !!view.root.querySelector('[data-slot="composer-completion"]'), "completion list")
    const items = () =>
      [...view.root.querySelectorAll("[data-item-id]")].map((item) => item.getAttribute("data-item-id"))
    expect(items()).toEqual(["init"])
    const textarea = draftField(view.root)
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await waitFor(() => textarea.value === "/init ", "command inserted")
    // 补全里的 Enter 只选候选，绝不发送。
    expect(calls).toHaveLength(0)
    expect(view.root.querySelector('[data-slot="composer-completion"]')).toBeNull()
  } finally {
    view.dispose()
  }
})

test("completion keeps the selected command on keyup and tracks a moved caret", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client } = directClient({ calls, commands: [{ name: "init" }, { name: "index" }] })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    const field = typeDraft(view.root, "/in")
    for (const type of ["keydown", "keyup"]) field.dispatchEvent(new KeyboardEvent(type, { key: "ArrowDown", bubbles: true }))
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(field.value).toBe("/index ")
    typeDraft(view.root, "/init")
    field.setSelectionRange(3, 3)
    field.dispatchEvent(new KeyboardEvent("keyup", { key: "ArrowLeft", bubbles: true }))
    expect(view.root.querySelectorAll("[data-item-id]")).toHaveLength(2)
    expect(calls).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

test("completion does not repeat a file lookup when moving between results", async () => {
  resetReaderStorage()
  const searches: string[] = []
  const { client } = directClient({ calls: [], searches, files: () => ["a.ts", "b.ts"] })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    const field = typeDraft(view.root, "@src")
    await waitFor(() => !!view.root.querySelector("[data-item-id]"), "suggestions")
    vi.useFakeTimers()
    for (const type of ["keydown", "keyup"]) field.dispatchEvent(new KeyboardEvent(type, { key: "ArrowDown", bubbles: true }))
    vi.advanceTimersByTime(200)
    expect(searches).toEqual(["src"])
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }))
    expect(field.value).toBe("@b.ts")
  } finally {
    vi.useRealTimers()
    view.dispose()
  }
})

test("completion never picks an old file while a new query is pending", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client } = directClient({ calls, files: (query) => [query + ".ts"] })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    const field = typeDraft(view.root, "@old")
    await waitFor(() => !!view.root.querySelector("[data-item-id]"), "old file")
    typeDraft(view.root, "@new")
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    expect(field.value).toBe("@new")
    expect(view.root.querySelector('[data-slot="attachment"]')).toBeNull()
    expect(calls).toHaveLength(0)
    await waitFor(() => !!view.root.querySelector('[data-item-id="new.ts"]'), "new file")
  } finally {
    view.dispose()
  }
})

test("completion consumes Enter during a search and ignores its late reply after switching to commands", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const searches: string[] = []
  const gate = Promise.withResolvers<string[]>()
  const { client } = directClient({ calls, searches, commands: [{ name: "init" }], files: () => gate.promise })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    const field = typeDraft(view.root, "@src")
    await waitFor(() => searches.length === 1, "pending query")
    const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })
    field.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(true)
    expect(field.value).toBe("@src")
    typeDraft(view.root, "/in")
    gate.resolve(["late.ts"])
    await Bun.sleep(0)
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(field.value).toBe("/init ")
    expect(calls).toHaveLength(0)
  } finally {
    gate.resolve([])
    view.dispose()
  }
})

test("completion waits for the command list before treating a slash as plain text", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client } = directClient({ calls })
  const gate = Promise.withResolvers<void>()
  Object.assign(client, { command: { list: async () => { await gate.promise; return { data: [{ name: "init" }] } } } })
  const view = await mount(fakeFeed({ rows }), client)
  try {
    const field = typeDraft(view.root, "/in")
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }))
    expect(field.value).toBe("/in")
    gate.resolve()
    await waitFor(() => !!view.root.querySelector('[data-item-id="init"]'), "command ready")
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    expect(field.value).toBe("/init ")
    expect(calls).toHaveLength(0)
  } finally {
    gate.resolve()
    view.dispose()
  }
})

test("at-sign searches files and inserts the chosen path", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const searches: string[] = []
  const { client, ready } = directClient({
    calls,
    files: (query) => (query.startsWith("sr") ? ["src/app.ts", "src/main.ts"] : []),
    searches,
  })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "@sr")
    await waitFor(() => view.root.querySelectorAll("[data-item-id]").length === 2, "file list")
    const textarea = draftField(view.root)
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await waitFor(() => textarea.value === "@src/app.ts", "path inserted")
    expect(searches[0]).toBe("sr")
    expect(calls).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

test("a picked @file is sent as a file part next to the mention text", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls, files: (query) => (query.startsWith("sr") ? ["src/app.ts"] : []) })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "@sr")
    await waitFor(() => view.root.querySelectorAll("[data-item-id]").length === 1, "file list")
    const textarea = draftField(view.root)
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await waitFor(() => textarea.value === "@src/app.ts", "path inserted")
    textarea.value = "@src/app.ts 看一下"
    textarea.dispatchEvent(new Event("input", { bubbles: true }))
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
    await waitFor(() => calls.some((call) => call.kind === "prompt"), "prompt sent")
    const sent = calls.find((call) => call.kind === "prompt")
    const parts = (sent as { kind: "prompt"; params: PromptPayload }).params.parts as Array<Record<string, unknown>>
    const file = parts.find((part) => part.type === "file")
    expect(file).toBeTruthy()
    expect(String(file!.url)).toContain("src/app.ts")
    expect(file!.mime).toBe("text/plain")
    // 正文仍保留 @path，模型能看到引用来源。
    const text = parts.find((part) => part.type === "text")
    expect(String(text!.text)).toContain("@src/app.ts")
  } finally {
    view.dispose()
  }
})

test("Escape closes the list and keeps what was typed", async () => {
  resetReaderStorage()
  const calls: DirectCall[] = []
  const { client, ready } = directClient({ calls, files: () => ["src/app.ts"] })
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client)
  await ready
  try {
    typeDraft(view.root, "@sr")
    await waitFor(() => !!view.root.querySelector('[data-slot="composer-completion"]'), "list open")
    const textarea = draftField(view.root)
    textarea.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))
    await waitFor(() => !view.root.querySelector('[data-slot="composer-completion"]'), "list closed")
    expect(textarea.value).toBe("@sr")
  } finally {
    view.dispose()
  }
})

test("forking a user turn opens the new session with its text as the draft", async () => {
  resetReaderStorage()
  const forks: Array<{ sessionID: string; messageID: string; directory?: string }> = []
  const opened: Session[] = []
  const forked = {
    id: "ses_forked", slug: "fork", title: "Fork", time: { created: 9, updated: 9 },
  } as unknown as Session
  const client = {
    session: {
      status: async () => ({ data: {} }),
      fork: async (params: { sessionID: string; messageID: string; directory?: string }) => {
        forks.push(params)
        return { data: forked }
      },
    },
    config: { providers: async () => ({ data: { providers: [] } }) },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1), row("msg_a", "assistant", "ANSWER", 2)] })
  const view = await mount(feed, client, { onOpenSession: (session) => opened.push(session) })
  try {
    const button = view.root.querySelector<HTMLButtonElement>('[data-action="fork-message"]')
    expect(button).not.toBeNull()
    button!.click()
    await waitFor(() => opened.length === 1, "host navigation")
    expect(forks).toEqual([{ sessionID, messageID: "msg_one", directory }])
    expect(opened[0]!.id).toBe("ses_forked")
    // 目标消息正文成为新会话草稿；原会话内容不动。
    expect(localStorage.getItem(readerDraftKey(serverKey, directory, "ses_forked")) ?? "").toContain("FIRST_BODY")
  } finally {
    view.dispose()
  }
})

test("a failed fork reports it and stays in the current session", async () => {
  resetReaderStorage()
  const opened: Session[] = []
  const client = {
    session: {
      status: async () => ({ data: {} }),
      fork: async () => Promise.reject(Object.assign(new Error("no"), { cause: { status: 500 } })),
    },
    config: { providers: async () => ({ data: { providers: [] } }) },
    provider: { quota: async () => ({ data: [] }) },
  } as unknown as OpencodeClient
  const feed = fakeFeed({ rows: [row("msg_one", "user", "FIRST_BODY", 1)] })
  const view = await mount(feed, client, { onOpenSession: (session) => opened.push(session) })
  try {
    view.root.querySelector<HTMLButtonElement>('[data-action="fork-message"]')!.click()
    await waitFor(() => !!view.root.querySelector('[data-slot="rewind-error"]'), "fork error")
    expect(opened).toHaveLength(0)
  } finally {
    view.dispose()
  }
})

// Web 没有 writeAttachment：粘贴的图片/PDF 以 data URL 记录，小附件可换实例恢复并原样进请求。
test("web paste restores small image and PDF attachments and sends them as data URLs", async () => {
  resetReaderStorage()
  const { client, prompts } = sendClient({})
  const filesKey = `${readerDraftKey(serverKey, directory, sessionID)}:files`
  const pasted = [
    new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "screen.png", { type: "image/png" }),
    new File([new Uint8Array([37, 80, 68, 70])], "doc.pdf", { type: "application/pdf" }),
  ]
  const paste = new Event("paste", { bubbles: true, cancelable: true })
  Object.defineProperty(paste, "clipboardData", {
    value: { files: pasted, items: pasted.map((file) => ({ kind: "file", getAsFile: () => file })), getData: () => "" },
  })

  const first = await mount(fakeFeed({ rows }), client)
  try {
    draftField(first.root).dispatchEvent(paste)
    await waitFor(() => first.root.querySelectorAll('[data-slot="attachment"]').length === 2, "web attachments")
  } finally {
    first.dispose()
  }

  const second = await mount(fakeFeed({ rows }), client)
  try {
    expect(second.root.textContent).toContain("screen.png")
    expect(second.root.textContent).toContain("doc.pdf")
    await waitFor(
      () => !!second.root.querySelector('[data-action="preview-attachment"] img[src]'),
      "web image thumbnail",
    )
    typeDraft(second.root, "see attachments")
    sendButton(second.root).click()
    await waitFor(() => prompts.length === 1, "web files sent")
    const parts = prompts[0]!.parts
    expect(parts.find((part) => part.type === "text")?.text).toBe("see attachments")
    const files = parts.filter((part) => part.type === "file")
    expect(files.map((part) => part.filename)).toEqual(["screen.png", "doc.pdf"])
    expect(files[0]!.url).toStartWith("data:image/png;base64,")
    expect(files[1]!.url).toStartWith("data:application/pdf;base64,")
    // 发送即清附件槽，未确认槽由 service 契约另行覆盖。
    expect(localStorage.getItem(filesKey)).toBeNull()
  } finally {
    second.dispose()
    resetReaderStorage()
  }
})

for (const discard of [false, true]) {
  test(`window-only first send survives remount before create (${discard ? "discard" : "confirm"})`, async () => {
    resetDraftBucket()
    const bucket = draftBucket()
    const key = newDraftAttemptKey(bucket)
    const create = Promise.withResolvers<Session>()
    let accepted: PromptPayload | undefined
    const draft = makeDraftClient({
      create: () => create.promise,
      prompt: (payload) => { accepted = payload },
      lookup: (id) => accepted?.messageID === id ? storedDraftUser(accepted) : undefined,
    })
    using deny = rejectStorageWrites()
    const first = await mountDraft(draft.client)
    typeDraft(first.root, "before create")
    sendButton(first.root).click()
    await waitFor(() => draft.creates.length === 1, "creation in progress")
    first.dispose()
    const second = await mountDraft(draft.client)
    try {
      const copy = second.root.querySelector('[data-slot="unconfirmed"]')?.textContent
      const warning = !!second.root.querySelector('[data-slot="send-window-only"]')
      expect(localStorage.getItem(key)).toBeNull()
      if (discard) second.root.querySelector<HTMLButtonElement>('[data-action="discard-send"]')?.click()
      typeDraft(second.root, "next sentence")
      create.resolve(makeDraftSession("ses_window", {}))
      await sleep(50)
      expect(draft.prompts).toHaveLength(discard ? 0 : 1)
      expect(copy).toContain("before create")
      expect(warning).toBe(true)
      expect(second.root.querySelector('[data-slot="unconfirmed"], [data-slot="send-error"]')).toBeNull()
      expect(draftField(second.root).value).toBe("next sentence")
      expect(second.created).toHaveLength(0)
      expect(draft.creates).toHaveLength(1)
    } finally {
      second.dispose()
      writeStoredSend(key, undefined)
      writeDraftSession(bucket, undefined)
      writeDraftText(newDraftTextKey(bucket), "")
    }
  })
}

for (const reject of [false, true]) {
  test(`window-only existing send updates its remounted reader without feed (${reject ? "reject" : "confirm"})`, async () => {
    resetReaderStorage()
    const key = readerUnconfirmedKey(serverKey, directory, sessionID)
    const gate = Promise.withResolvers<void>()
    let accepted: PromptPayload | undefined
    const { client, prompts } = sendClient({
      prompt: async (payload) => {
        await gate.promise
        if (reject) throw new Error("rejected", { cause: { status: 400 } })
        accepted = payload
      },
      lookup: (id) => accepted?.messageID === id ? storedDraftUser(accepted) : undefined,
    })
    using deny = rejectStorageWrites()
    const first = await mount(fakeFeed({ rows: [] }), client)
    typeDraft(first.root, "sent once")
    sendButton(first.root).click()
    await waitFor(() => prompts.length === 1, "submitted")
    first.dispose()
    const second = await mount(fakeFeed({ rows: [] }), client)
    try {
      typeDraft(second.root, "keep me")
      expect(localStorage.getItem(key)).toBeNull()
      expect(second.root.querySelector('[data-slot="unconfirmed"]')?.textContent).toContain("sent once")
      expect(sendButton(second.root).disabled).toBe(true)
      gate.resolve()
      await waitFor(() => !second.root.querySelector('[data-state="pending"][data-slot="unconfirmed"]'), "settled")
      expect(draftField(second.root).value).toBe("keep me")
      if (reject) {
        expect(second.root.querySelector('[data-state="failed"][data-slot="unconfirmed"]')?.textContent).toContain("sent once")
        typeDraft(second.root, "")
        second.root.querySelector<HTMLButtonElement>('[data-action="recover-send"]')!.click()
        expect(draftField(second.root).value).toBe("sent once")
      } else {
        expect(second.root.querySelector('[data-slot="unconfirmed"], [data-slot="send-error"]')).toBeNull()
        expect(sendButton(second.root).disabled).toBe(false)
      }
      expect(prompts).toHaveLength(1)
    } finally {
      gate.resolve()
      second.dispose()
      writeStoredSend(key, undefined)
      writeDraftText(readerDraftKey(serverKey, directory, sessionID), "")
    }
  })
}

test("a full recovery window keeps the editor and does not dispatch or evict an earlier send", async () => {
  resetReaderStorage()
  const keys = Array.from({ length: 32 }, (_, i) => readerUnconfirmedKey(serverKey, directory, "ses_full_" + i))
  const { client, prompts } = sendClient({})
  const view = await mount(fakeFeed({ rows: [] }), client)
  try {
    using deny = rejectStorageWrites()
    for (const [i, key] of keys.entries()) {
      const send = { text: "original", messageID: "msg_" + i, partID: "prt_" + i, status: "pending" as const }
      expect(writeStoredSend(key, send, true)).toBe(true)
    }
    typeDraft(view.root, "do not lose")
    sendButton(view.root).click()
    expect(draftField(view.root).value).toBe("do not lose")
    expect(view.root.querySelector('[data-slot="send-error"]')?.textContent).toContain("Nothing was sent")
    expect(prompts).toHaveLength(0)
    expect(keys.every((key) => readStoredSend(key, directory)?.text === "original")).toBe(true)
  } finally {
    view.dispose()
    for (const key of keys) writeStoredSend(key, undefined)
    writeStoredSend(readerUnconfirmedKey(serverKey, directory, sessionID), undefined)
    writeDraftText(readerDraftKey(serverKey, directory, sessionID), "")
  }
})

test("a window-only first send reuses its worktree and prepared session after an explicit retry", async () => {
  resetDraftBucket()
  const bucket = draftBucket()
  const folder = draftDirectory + "-window"
  let accepted: PromptPayload | undefined
  const draft = makeDraftClient({
    worktree: () => ({ data: { directory: folder } }),
    create: (payload) => ({ ...makeDraftSession("ses_window_retry", payload), directory: folder }),
    prompt: (payload) => {
      if (draft.prompts.length === 1) throw new Error("rejected", { cause: { status: 400 } })
      accepted = payload
    },
    lookup: (id) => accepted?.messageID === id ? storedDraftUser(accepted) : undefined,
  })
  using deny = rejectStorageWrites()
  const first = await mountDraft(draft.client, { createWorktree: true })
  try {
    typeDraft(first.root, "retry by hand")
    sendButton(first.root).click()
    await waitFor(() => !!first.root.querySelector('[data-slot="send-error"]'), "rejected")
    expect(draftField(first.root).value).toBe("retry by hand")
  } finally {
    first.dispose()
  }
  const second = await mountDraft(draft.client, { createWorktree: true })
  try {
    expect(draftField(second.root).value).toBe("retry by hand")
    expect(draft.prompts).toHaveLength(1)
    sendButton(second.root).click()
    await waitFor(() => second.created.length === 1, "retry confirmed")
    expect(draft.prompts).toHaveLength(2)
    expect(draft.prompts[1]!.messageID).not.toBe(draft.prompts[0]!.messageID)
    expect(draft.gets).toEqual(["ses_window_retry"])
    expect(draft.creates).toHaveLength(1)
    expect(draft.worktrees).toHaveLength(1)
    expect(readDraftWorktree(bucket)).toBeUndefined()
  } finally {
    second.dispose()
    writeStoredSend(newDraftAttemptKey(bucket), undefined)
    writeDraftSession(bucket, undefined)
    writeDraftText(newDraftTextKey(bucket), "")
  }
})
