import { partForDisplay } from "@redcode-ai/core/util/tool-diagnostics"
import type { Event, EventSessionError, Message, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { batch, createEffect, on, onCleanup } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { createEventBatch, processBatch } from "@/context/global-sync/event-batch"
import {
  INACTIVE_MESSAGES_PER_SESSION,
  capMessageWindow,
  holdMessageWindow,
  messageWindowLimit,
} from "@/context/message-window"
import {
  createSessionChangeJournal,
  fetchRetainedMessageWindow,
  isSessionChangeNotFound,
  reconcileChangedMessages,
  removedMessageIDs,
  type SessionChangesPage,
} from "@/context/session-changes"
import { message as cleanMessage } from "@/utils/diffs"
import { compareTime } from "@/utils/id"
import { pathKey } from "@/utils/path-key"
import { SSE_MAX_RETRY_ATTEMPTS } from "@/utils/sse-log"

// GUI V2 会话数据面（M2 · G04 的一部分）：
// - 一个有界 reader，只服务当前所选会话；首拉、旧页、重连都走同一条 display 读取。
// - 同步契约沿用 session-changes 的 journal：先取水位，再拉权威窗口，成功后确认水位；
//   每次 SSE 订阅（含首个 server.connected）都补一次，重连复用同一个 journal。
//   这样快照响应与订阅实际建立之间的持久更新不会漏。
// - 快照/补拉在途时收到 part.delta/part.updated，按 part ID 保留活动版本并复用对象身份，
//   既不让旧快照丢字，也不会把同一段文字叠两次。
// - 旧窗口保留时，journal 只更新/删除已有行（allowInsert=false），新消息不跨缺口拼接；
//   需要回底部时由 loadLatest() 按权威窗口替换。
// - 搜索定位（loadAround）把目标消息 id 当 before/after 游标，一次装一段包含目标的连续
//   窗口；目标行取自当前分支的显示分页，而不是会读到 detached 兄弟行的 session.message。
//   页首对不上目标就拒绝定位，不把非当前分支的历史拼进窗口。
// 计划见 docs/plans/2026-12-04-gui-v2.md §三「同步和命令是两份契约」。

const INITIAL_LIMIT = 40
const OLDER_LIMIT = 80
const LATEST_LIMIT = 200
// 定位窗口与首屏同量级：目标前 20 条 + 目标 + 其后 19 条（共 40 条）。
const AROUND_SIDE = INITIAL_LIMIT / 2
const FLUSH_MS = 16
const STREAM_YIELD_MS = 8
const RECONNECT_BASE_MS = 256
const RECONNECT_MAX_MS = 2000

// 与 directory-sync 的 display store 保持同一份可见内容契约：patch/step 标记不进行。
const SKIP_PARTS = new Set(["patch", "step-start", "step-finish"])

export type SessionFeedStatus = "loading" | "ready" | "error"
export type SessionFeedRow = { info: Message; parts: Part[] }
// session.error 不挂消息行，单独保留最后一条；阅读器与发送确认都靠它看到真实失败。
export type SessionFeedError = { id: string; message: string }

// 视口读取意图的最小投影：following=true 表示用户还贴着尾部（可以丢最旧边），
// false 表示用户已上翻读历史（满窗时必须保住已有行，标 newer 等显式回底）。
export type SessionFeedOptions = {
  following?: () => boolean
  networkGeneration?: () => number | undefined
  source?: SessionEventSource
}

export type SessionEventSource = {
  listen(directory: string, event: (value: Event) => void, connected: () => void): () => void
}

export type SessionFeed = {
  readonly source?: SessionEventSource
  readonly rows: readonly SessionFeedRow[]
  readonly status: SessionFeedStatus
  readonly more: boolean
  readonly loadingOlder: boolean
  readonly newer: boolean
  readonly lastError: SessionFeedError | undefined
  loadOlder(): Promise<void>
  loadLatest(): Promise<void>
  // 定位到指定消息：已加载直接 true；否则装一段包含目标的连续窗口。
  // 目标不存在/已不在当前分支时 false，读取失败或读取代次被取代时 reject；原窗口保持不变。
  loadAround(messageID: string, signal: AbortSignal): Promise<boolean>
  retry(): void
  // 复用现有 SSE 流：发送确认不另开订阅，只观察已经过目录过滤的事件。
  subscribe(listener: (event: Event) => void): () => void
  // 复用同一条 SSE 的建连通知（含首个 server.connected）。控件据此重取权威 pending
  // 列表，覆盖断线期间错过的事件；没有控制需求时可以不实现。
  subscribeConnected?(listener: () => void): () => void
}

type FeedState = {
  rows: SessionFeedRow[]
  status: SessionFeedStatus
  more: boolean
  loadingOlder: boolean
  newer: boolean
  lastError: SessionFeedError | undefined
}

type Page = { rows: SessionFeedRow[]; cursor?: string }
// 原始页：归一化统一放到最终 flush 之后，删除集合此时才是完整的（F07）。
type RawPage = { data: { info: Message; parts: Part[] }[]; cursor?: string }

type ReadLease = { signal: AbortSignal; isCurrent(): boolean; end(): void }

// 单一读槽：同一类读取只有一个所有者；新读取 abort 旧读取，迟到响应没有提交权。
function createReadSlot() {
  let current: { id: number; controller: AbortController } | undefined
  let sequence = 0
  return {
    begin(external?: AbortSignal): ReadLease {
      current?.controller.abort()
      const controller = new AbortController()
      const id = ++sequence
      current = { id, controller }
      const signal = external ? AbortSignal.any([controller.signal, external]) : controller.signal
      return {
        signal,
        isCurrent: () => current?.id === id && !signal.aborted,
        end: () => {
          if (current?.id === id) current = undefined
        },
      }
    },
    abort() {
      current?.controller.abort()
      current = undefined
    },
  }
}

const isAbortError = (error: unknown) =>
  error !== null && typeof error === "object" && "name" in error && error.name === "AbortError"

const abortError = () => new DOMException("superseded", "AbortError")

// before/after 接受原始消息 id，服务端先把它解析成游标；目标删除后解析失败是 400，
// 会话/消息行彻底不存在是 404。SDK 的 throwOnError 把 HTTP 状态放在 error.cause.status；
// 定位只需要保持原窗口，不把「目标没了」当网络故障上抛。
const isMissingMessageError = (error: unknown) => {
  if (typeof error !== "object" || error === null) return false
  const cause = (error as { cause?: { status?: unknown } }).cause
  return cause?.status === 400 || cause?.status === 404
}

function sessionErrorMessage(error: NonNullable<EventSessionError["properties"]["error"]>) {
  const data = "data" in error ? error.data : undefined
  const message =
    data && typeof data === "object" && "message" in data && typeof data.message === "string" ? data.message.trim() : ""
  return message || error.name
}

const byRowTime = (a: SessionFeedRow, b: SessionFeedRow) => compareTime(a.info, b.info)

// 260831 的语义序：reasoning 恒最前，段内按 id（=落库时间序）。与 directory-sync 一致。
function sortParts(parts: Iterable<Part>): Part[] {
  const sorted = [...parts].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const reasoning = sorted.filter((part) => part.type === "reasoning")
  if (reasoning.length === 0 || reasoning.length === sorted.length) return sorted
  return [...reasoning, ...sorted.filter((part) => part.type !== "reasoning")]
}

// A split reader owns a separate journal/window, but observes the parent's transport.
// Select the directory before batching: a child can run in an isolated worktree.
function createEventSource(client: OpencodeClient, generation?: () => number | undefined): SessionEventSource {
  type Observer = { event(value: Event): void; connected(): void }
  const directories = new Map<string, Set<Observer>>()
  let transport = new AbortController()
  async function run(signal: AbortSignal) {
    let delay = RECONNECT_BASE_MS
    while (!signal.aborted) {
      const attempt = new AbortController()
      const abort = () => attempt.abort()
      signal.addEventListener("abort", abort)
      try {
        const events = await client.global.event({
          headers: { Accept: "text/event-stream; attachments=reference; sync=omit" },
          signal: attempt.signal,
          sseMaxRetryAttempts: SSE_MAX_RETRY_ATTEMPTS,
        })
        let sliceStart: number | undefined
        for await (const event of events.stream) {
          if (signal.aborted) break
          const now = performance.now()
          sliceStart ??= now
          if (now - sliceStart >= STREAM_YIELD_MS) {
            await new Promise<void>((resume) => setTimeout(resume, 0))
            if (signal.aborted) break
            sliceStart = performance.now()
          }
          if (event.payload.type === "server.connected") {
            for (const group of directories.values()) for (const listener of group) listener.connected()
            continue
          }
          const group = directories.get(pathKey(event.directory ?? "global"))
          if (!group) continue
          delay = RECONNECT_BASE_MS
          for (const listener of group) listener.event(event.payload as Event)
        }
      } catch {
        // A failed SSE iterator retries unless the owner disposed or replaced this transport.
        if (signal.aborted) break
      } finally {
        signal.removeEventListener("abort", abort)
        attempt.abort()
      }
      if (signal.aborted) break
      await new Promise<void>((resume) => setTimeout(resume, delay))
      delay = Math.min(delay * 2, RECONNECT_MAX_MS)
    }
  }
  void run(transport.signal)
  if (generation) {
    createEffect(on(generation, () => {
      transport.abort()
      transport = new AbortController()
      void run(transport.signal)
    }, { defer: true }))
  }
  onCleanup(() => {
    transport.abort()
    directories.clear()
  })
  return {
    listen(directory, event, connected) {
      const key = pathKey(directory)
      const group = directories.get(key) ?? new Set<Observer>()
      const observer = { event, connected }
      directories.set(key, group)
      group.add(observer)
      return () => {
        group.delete(observer)
        if (!group.size) directories.delete(key)
      }
    },
  }
}

export function createSessionFeed(
  client: OpencodeClient,
  directory: string,
  sessionID: string,
  options?: SessionFeedOptions,
): SessionFeed {
  const following = options?.following ?? (() => true)
  const [state, setState] = createStore<FeedState>({
    rows: [],
    status: "loading",
    more: false,
    loadingOlder: false,
    newer: false,
    lastError: undefined,
  })

  let disposed = false
  let hasSnapshot = false
  let flushTimer: ReturnType<typeof setTimeout> | undefined
  let olderPromise: Promise<void> | undefined
  let catchUpRun: { controller: AbortController } | undefined
  let catchUpQueued = false
  // 整窗意图代次（回最新/定位共用）：排队中的旧意图被后一次点击取代后必须作废，
  // 不能自行替换窗口。
  let windowIntent = 0

  // 串行读所有权：补拉（changes→快照→逐条→apply）和分页/回底部互斥，
  // 权威写入永不交错，避免一次旧页提交清掉另一次读取的活动正文保护。
  let authoritativeTail: Promise<void> = Promise.resolve()
  const exclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const result = authoritativeTail.then(task, task)
    authoritativeTail = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  // 以下集合只在有权威读取在途时持有，最后一个读取结束即清空，不随长会话累积。
  let authoritative = 0
  const liveParts = new Set<string>()
  const dirtyMessages = new Set<string>()
  const removedMessages = new Set<string>()
  const removedParts = new Set<string>()

  const releaseWindow = holdMessageWindow(directory, sessionID)
  const lifetime = new AbortController()
  const readControllers = new Set<AbortController>()
  const windowReads = createReadSlot()
  const olderReads = createReadSlot()
  const eventBatch = createEventBatch()
  let staged = new Map<string, { message: Message; parts: Part[] } | undefined>()
  let journalSignal: AbortSignal | undefined
  const subscribers = new Set<(event: Event) => void>()
  const connectionSubscribers = new Set<() => void>()

  const capLimit = () => messageWindowLimit(directory, sessionID, INACTIVE_MESSAGES_PER_SESSION)

  const trackRead = (controller: AbortController) => {
    readControllers.add(controller)
    return controller
  }
  const untrackRead = (controller: AbortController) => {
    readControllers.delete(controller)
  }

  const beginAuthoritative = () => {
    authoritative++
  }
  const endAuthoritative = () => {
    if (--authoritative > 0) return
    resetLive()
    removedMessages.clear()
    removedParts.clear()
  }
  // 活动正文的保护范围按单次权威读取划分：读取开始前清空，提交后清空；
  // 只保护这次读取在途期间到达的 part 事件，避免用旧快照覆盖更新的本地正文。
  const resetLive = () => {
    liveParts.clear()
    dirtyMessages.clear()
  }

  // 用现有 capMessageWindow 的边界（升序数组、older 留最旧 / newer 留最新），只做 row→id 适配。
  const capWindow = (rows: readonly SessionFeedRow[], direction: "older" | "newer") => {
    const capped = capMessageWindow(
      rows.map((row) => ({ id: row.info.id, row })),
      capLimit(),
      direction,
    )
    return { rows: capped.messages.map((item) => item.row), removed: capped.removed.length }
  }

  const flush = () => {
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    const pulled = eventBatch.pull()
    if (!pulled) return
    batch(() => processBatch(pulled, (queued) => applyPayload(queued.payload), false))
    eventBatch.done()
  }

  const schedule = () => {
    if (flushTimer !== undefined) return
    flushTimer = setTimeout(flush, FLUSH_MS)
  }

  const displayPart = (part: Part) => partForDisplay(part)

  const normalizeParts = (raw: readonly Part[] | undefined, messageID: string) => {
    if (!raw) return []
    const seen = new Set<string>()
    const parts: Part[] = []
    for (const candidate of raw) {
      if (!candidate?.id || candidate.messageID !== messageID) continue
      if (seen.has(candidate.id) || removedParts.has(candidate.id)) continue
      if (SKIP_PARTS.has(candidate.type)) continue
      seen.add(candidate.id)
      parts.push(displayPart(candidate))
    }
    return sortParts(parts)
  }

  const normalizePage = (data: readonly { info: Message; parts: Part[] }[] | undefined): SessionFeedRow[] => {
    if (!data) return []
    const seen = new Set<string>()
    const rows: SessionFeedRow[] = []
    for (const item of data) {
      const info = item?.info
      if (!info?.id || info.sessionID !== sessionID) continue
      if (seen.has(info.id) || removedMessages.has(info.id)) continue
      seen.add(info.id)
      rows.push({ info: cleanMessage(info), parts: normalizeParts(item.parts, info.id) })
    }
    return rows.sort(byRowTime)
  }

  const touchMessage = (messageID: string) => {
    if (authoritative === 0) return
    dirtyMessages.add(messageID)
  }
  const touchPart = (messageID: string, partID: string) => {
    if (authoritative === 0) return
    dirtyMessages.add(messageID)
    liveParts.add(partID)
  }

  // 快照/补拉在途时，活动 part 以本地版本为准；其他 part 用权威版本，但都按 ID reconcile，
  // 让工具展开状态、DOM 身份跨快照复用。无在途事件时直接采用权威数组。
  const mergeSnapshotParts = (existing: readonly Part[], fetched: readonly Part[]): Part[] => {
    if (liveParts.size === 0) return [...fetched]
    const existingByID = new Map(existing.map((part) => [part.id, part]))
    const next = fetched.map((part) => (liveParts.has(part.id) ? (existingByID.get(part.id) ?? part) : part))
    const present = new Set(next.map((part) => part.id))
    for (const part of existing) {
      if (present.has(part.id) || !liveParts.has(part.id)) continue
      next.push(part)
    }
    return sortParts(next)
  }

  // 把权威行并回内存：已有行保留对象身份，逐字段 reconcile；新增/删除/重排只改数组结构。
  const commitRows = (next: SessionFeedRow[]) => {
    const currentByID = new Map(state.rows.map((row) => [row.info.id, row]))
    for (const row of next) {
      const existing = currentByID.get(row.info.id)
      if (!existing || existing === row) continue
      const index = state.rows.findIndex((item) => item.info.id === row.info.id)
      if (index === -1) continue
      const info = dirtyMessages.has(row.info.id) ? existing.info : row.info
      if (info !== existing.info) setState("rows", index, "info", reconcile(info))
      setState("rows", index, "parts", reconcile(mergeSnapshotParts(existing.parts, row.parts), { key: "id" }))
    }
    const final = next.map((row) => currentByID.get(row.info.id) ?? row)
    setState("rows", final)
  }

  const insertIndex = (rows: readonly SessionFeedRow[], info: Message) => {
    const at = rows.findIndex((row) => compareTime(row.info, info) > 0)
    return at === -1 ? rows.length : at
  }

  const upsertMessage = (info: Message) => {
    const index = state.rows.findIndex((row) => row.info.id === info.id)
    if (index !== -1) {
      setState("rows", index, "info", reconcile(info))
      return
    }
    const last = state.rows.at(-1)
    const newerTail = last ? compareTime(info, last.info) > 0 : false
    // 与更新侧有缺口时，新消息不能直接接在最后一行后面。
    if (state.newer && newerTail) return
    // 满窗且用户已上翻：视口关掉了 overflow-anchor，丢最旧行会把眼前的正文抽走。
    // 保住已有行，标 newer，等用户显式回最新再换尾窗。
    if (state.rows.length >= capLimit() && !following()) {
      if (newerTail) setState("newer", true)
      return
    }
    const at = insertIndex(state.rows, info)
    setState("rows", (rows) => {
      const next = rows.slice()
      next.splice(at, 0, { info, parts: [] })
      return next
    })
    const capped = capWindow(state.rows, "newer")
    if (capped.removed > 0) {
      setState("rows", capped.rows)
      setState("more", true)
    }
  }

  const removeMessage = (messageID: string) => {
    if (authoritative > 0) removedMessages.add(messageID)
    if (!state.rows.some((row) => row.info.id === messageID)) return
    setState("rows", (rows) => rows.filter((row) => row.info.id !== messageID))
  }

  const applyPayload = (payload: Event) => {
    // 观察者只拿已进入本 feed 目录流的事件；会话归属仍由观察者自己判断。
    for (const listener of [...subscribers]) listener(payload)
    switch (payload.type) {
      case "message.updated": {
        const info = cleanMessage(payload.properties.info)
        if (info.sessionID !== sessionID) return
        removedMessages.delete(info.id)
        touchMessage(info.id)
        upsertMessage(info)
        return
      }
      case "message.removed": {
        if (payload.properties.sessionID !== sessionID) return
        removeMessage(payload.properties.messageID)
        return
      }
      case "message.part.updated": {
        const part = displayPart(payload.properties.part)
        if (part.sessionID !== sessionID) return
        removedParts.delete(part.id)
        if (SKIP_PARTS.has(part.type)) return
        const rowIndex = state.rows.findIndex((row) => row.info.id === part.messageID)
        if (rowIndex === -1) return
        touchPart(part.messageID, part.id)
        setState(
          "rows",
          rowIndex,
          "parts",
          reconcile(sortParts([...state.rows[rowIndex]!.parts.filter((item) => item.id !== part.id), part]), {
            key: "id",
          }),
        )
        return
      }
      case "message.part.removed": {
        if (payload.properties.sessionID !== sessionID) return
        if (authoritative > 0) removedParts.add(payload.properties.partID)
        const rowIndex = state.rows.findIndex((row) => row.info.id === payload.properties.messageID)
        if (rowIndex === -1) return
        const parts = state.rows[rowIndex]!.parts.filter((part) => part.id !== payload.properties.partID)
        setState("rows", rowIndex, "parts", reconcile(parts, { key: "id" }))
        return
      }
      case "message.part.delta": {
        const props = payload.properties
        if (props.sessionID !== sessionID) return
        const rowIndex = state.rows.findIndex((row) => row.info.id === props.messageID)
        if (rowIndex === -1) return
        const partIndex = state.rows[rowIndex]!.parts.findIndex((part) => part.id === props.partID)
        // 孤立 delta（消息行或 part 基线尚未到手）直接丢弃，不据此新建 part/正文；
        // 初开在途的这段正文只能以下一次 part 快照或分页为准，feed 不负责无基线恢复。
        if (partIndex === -1) return
        touchPart(props.messageID, props.partID)
        setState(
          produce((draft) => {
            const part = draft.rows[rowIndex]?.parts[partIndex]
            if (!part) return
            if (props.field === "raw") {
              // 261101 Red 长文档进度走 tool.state.raw（与 event-reducer 同语义）。
              if (part.type === "tool" && part.state.status === "pending") part.state.raw += props.delta
              return
            }
            const value = (part as Record<string, unknown>)[props.field]
            if (typeof value !== "string") return
            ;(part as Record<string, unknown>)[props.field] = value + props.delta
          }),
        )
        return
      }
      case "session.error": {
        if (payload.properties.sessionID !== sessionID || !payload.properties.error) return
        setState("lastError", { id: payload.id, message: sessionErrorMessage(payload.properties.error) })
        return
      }
      default:
        return
    }
  }

  const fetchPage = async (input: {
    limit: number
    before?: string
    after?: string
    signal: AbortSignal
  }): Promise<RawPage> => {
    const result = await client.session.messages(
      {
        sessionID,
        directory,
        limit: input.limit,
        ...(input.before ? { before: input.before } : {}),
        ...(input.after ? { after: input.after } : {}),
        view: "display",
        attachments: "reference",
      },
      { signal: input.signal, throwOnError: true },
    )
    return {
      data: result.data ?? [],
      cursor: result.response.headers.get("x-next-cursor") ?? undefined,
    }
  }

  const fetchRetained = async (
    limit: number,
    active: () => boolean,
    signal: AbortSignal,
  ): Promise<{
    session: Message[]
    part: { id: string; part: Part[] }[]
    cursor?: string
    complete: boolean
  } | undefined> => {
    return fetchRetainedMessageWindow({
      ids: state.rows.map((row) => row.info.id),
      limit,
      active: () => active() && !signal.aborted,
      message: async (messageID) => {
        try {
          const result = await client.session.message(
            { sessionID, messageID, view: "display", attachments: "reference" },
            { signal, throwOnError: true },
          )
          return { info: result.data.info, parts: result.data.parts }
        } catch (error) {
          if (isSessionChangeNotFound(error)) return
          throw error
        }
      },
      after: async (after, pageLimit) => {
        const page = await fetchPage({ limit: pageLimit, after, signal })
        return {
          session: page.data.map((item) => item.info),
          part: page.data.map((item) => ({ id: item.info.id, part: item.parts })),
          cursor: page.cursor,
          complete: !page.cursor,
        }
      },
    })
  }

  // 非保留窗口的权威快照：replace 用于首拉/显式回底部，merge 用于补拉；两者都保护活动正文。
  const commitLatest = (page: Page, mode: "replace" | "merge") => {
    // 满窗 + 用户已上翻：权威补拉也不得靠插新行/裁旧行改变阅读位置。
    // 只更新仍在最新页范围内的已有行（删除仍生效），范围外保留；最新页越过末行即标 newer。
    if (mode === "merge" && state.rows.length >= capLimit() && !following()) {
      const fetchedByID = new Map(page.rows.map((row) => [row.info.id, row]))
      const first = page.rows[0]?.info
      const lastFetched = page.rows.at(-1)?.info
      const lastLive = state.rows.at(-1)?.info
      const next: SessionFeedRow[] = []
      for (const row of state.rows) {
        const fetched = fetchedByID.get(row.info.id)
        if (fetched) {
          next.push(fetched)
          continue
        }
        if (first && lastFetched && compareTime(row.info, first) >= 0 && compareTime(row.info, lastFetched) <= 0) {
          // 最新页覆盖范围内缺失 = 服务端已删除；范围外（更老或本轮事件更新）保留。
          continue
        }
        next.push(row)
      }
      if (lastFetched && lastLive && compareTime(lastFetched, lastLive) > 0) setState("newer", true)
      commitRows(next)
      return
    }
    if (mode === "merge" && state.rows.length > 0) {
      const first = page.rows[0]?.info
      const last = state.rows.at(-1)?.info
      // 最新页整段落在旧窗口之后（reset/长断线）：不拼接，按权威窗口恢复；
      // 旧窗口里可能已被删除的行不能借着缺口继续留着。
      if (first && last && compareTime(first, last) > 0) {
        const capped = capWindow(page.rows, "newer")
        commitRows(capped.rows)
        setState("more", !!page.cursor || capped.removed > 0)
        setState("newer", false)
        return
      }
    }
    const fetchedByID = new Map(page.rows.map((row) => [row.info.id, row]))
    const liveByID = new Map(state.rows.map((row) => [row.info.id, row]))
    const last = page.rows.at(-1)?.info
    const first = page.rows[0]?.info
    const next: SessionFeedRow[] = [...page.rows]
    for (const [id, row] of liveByID) {
      if (fetchedByID.has(id)) continue
      if (dirtyMessages.has(id)) {
        next.push(row)
        continue
      }
      if (last && compareTime(row.info, last) > 0) {
        next.push(row)
        continue
      }
      if (mode === "merge" && first && compareTime(row.info, first) < 0) next.push(row)
    }
    next.sort(byRowTime)
    const capped = capWindow(next, "newer")
    commitRows(capped.rows)
    setState("more", !!page.cursor || capped.removed > 0)
    if (mode === "replace") setState("newer", false)
  }

  // 保留窗口快照：从现窗口里仍存活的第一条往后读，避免把最新页跨缺口拼进来。
  const commitRetained = (retained: NonNullable<Awaited<ReturnType<typeof fetchRetained>>>) => {
    const partsByID = new Map(retained.part.map((item) => [item.id, item.part]))
    // 复用 normalizePage 的最终边界：sessionID、去重、删除集合与 part 归一化都只过一次。
    const fetched = normalizePage(retained.session.map((info) => ({ info, parts: partsByID.get(info.id) ?? [] })))
    const fetchedByID = new Set(fetched.map((row) => row.info.id))
    const last = fetched.at(-1)?.info
    const next = [...fetched]
    for (const row of state.rows) {
      if (fetchedByID.has(row.info.id)) continue
      if (dirtyMessages.has(row.info.id)) {
        next.push(row)
        continue
      }
      if (last && compareTime(row.info, last) > 0) next.push(row)
      // 比存活锚点更老的行在服务端已不存在（保留窗口向后收缩），不能留下。
    }
    next.sort(byRowTime)
    const capped = capWindow(next, "newer")
    commitRows(capped.rows)
    if (capped.removed > 0) setState("more", true)
    setState("newer", !retained.complete)
  }

  // 所有权威窗口读取共用一个读槽；journal 快照和显式回底部互相驱逐，旧响应不能落盘。
  const snapshotWindow = async (mode: "replace" | "merge", active: () => boolean) => {
    const lease = windowReads.begin()
    beginAuthoritative()
    try {
      flush()
      resetLive()
      const retained = mode === "merge" && state.newer && state.rows.length > 0
      const limit = hasSnapshot
        ? Math.min(capLimit(), Math.max(state.rows.length, LATEST_LIMIT))
        : INITIAL_LIMIT
      const load = async () => {
        if (retained) {
          const kept = await fetchRetained(limit, active, lease.signal)
          if (!active() || !lease.isCurrent() || disposed) throw abortError()
          if (kept) return { retained: true as const, kept }
        }
        const latest = await fetchPage({ limit, signal: lease.signal })
        return { retained: false as const, latest }
      }
      const loaded = await load()
      if (!active() || !lease.isCurrent() || disposed) throw abortError()
      flush()
      if (!active() || !lease.isCurrent() || disposed) throw abortError()
      if (loaded.retained) commitRetained(loaded.kept)
      else
        commitLatest(
          { rows: normalizePage(loaded.latest.data), cursor: loaded.latest.cursor },
          retained ? "replace" : mode,
        )
      hasSnapshot = true
      setState("status", "ready")
    } finally {
      resetLive()
      endAuthoritative()
      lease.end()
    }
  }

  // journal 的每条命令都经这套所有权：fetch/快照/消息读取共享同一次 catchup 的 signal。
  const journal = createSessionChangeJournal({
    fetch: async (query: { after: number; until?: number; limit: number }): Promise<SessionChangesPage> => {
      if (query.until === undefined) {
        staged = new Map()
        resetLive()
      }
      const signal = journalSignal ?? lifetime.signal
      const result = await client.session.changes(
        {
          sessionID,
          after: String(query.after),
          limit: String(query.limit),
          ...(query.until === undefined ? {} : { until: String(query.until) }),
        },
        { signal, throwOnError: true },
      )
      return result.data
    },
    refreshSnapshot: (isCurrent) => snapshotWindow(hasSnapshot ? "merge" : "replace", isCurrent),
    fetchMessage: async (messageID, isCurrent) => {
      const signal = journalSignal ?? lifetime.signal
      try {
        const result = await client.session.message(
          { sessionID, messageID, view: "display", attachments: "reference" },
          { signal, throwOnError: true },
        )
        if (!isCurrent()) return
        staged.set(messageID, {
          message: cleanMessage(result.data.info),
          parts: normalizeParts(result.data.parts, messageID),
        })
      } catch (error) {
        if (!isCurrent()) return
        if (isSessionChangeNotFound(error)) {
          staged.set(messageID, undefined)
          return
        }
        throw error
      }
    },
    apply: async (messageIDs, isCurrent) => {
      if (!isCurrent()) return
      flush()
      if (!isCurrent()) return
      const effective = new Map(staged)
      for (const id of effective.keys()) if (removedMessages.has(id)) effective.set(id, undefined)
      const current = state.rows
      const last = current.at(-1)
      // 满窗 + 用户已上翻：权威补拉也不能靠 shift 最旧行来插新尾部消息。
      // 只更新/删除已有行，新尾部消息标 newer，等显式回底再换尾窗。
      const reading = current.length >= capLimit() && !following()
      const currentIDs = new Set(current.map((row) => row.info.id))
      const tailInsert =
        reading &&
        messageIDs.some((id) => {
          if (currentIDs.has(id)) return false
          const fresh = effective.get(id)
          return fresh !== undefined && (!last || compareTime(fresh.message, last.info) > 0)
        })
      const updated = reconcileChangedMessages({
        current: current.map((row) => row.info),
        ids: messageIDs,
        staged: effective,
        limit: capLimit(),
        allowInsert: !state.newer && !reading,
      })
      if (!isCurrent()) return
      const currentByID = new Map(current.map((row) => [row.info.id, row]))
      const next = updated.messages.map((info) => {
        const existing = currentByID.get(info.id)
        if (!updated.parts.has(info.id)) return existing ?? { info, parts: [] }
        const fetched = updated.parts.get(info.id)
        return { info, parts: fetched ? normalizeParts(fetched, info.id) : [] }
      })
      const removed = removedMessageIDs(
        current.map((row) => row.info),
        next.map((row) => row.info),
      )
      commitRows(next)
      if (tailInsert) setState("newer", true)
      resetLive()
      if (removed.length > 0 && next[0]) {
        const before = new Map(current.map((row) => [row.info.id, row]))
        const trimmedOlder = removed.some((id) => {
          const row = before.get(id)
          return row !== undefined && compareTime(row.info, next[0]!.info) < 0
        })
        if (trimmedOlder) setState("more", true)
      }
    },
  })

  const requestCatchUp = () => {
    if (disposed) return
    if (catchUpRun) {
      catchUpQueued = true
      return
    }
    void pumpCatchUp()
  }

  const pumpCatchUp = async () => {
    while (!disposed) {
      const controller = trackRead(new AbortController())
      const run = { controller }
      catchUpRun = run
      try {
        await exclusive(async () => {
          if (disposed) return
          beginAuthoritative()
          journalSignal = controller.signal
          try {
            await journal.catchup(() => !disposed && catchUpRun === run && !controller.signal.aborted)
          } finally {
            journalSignal = undefined
            endAuthoritative()
          }
        })
      } catch (error) {
        if (!disposed && !isAbortError(error) && !hasSnapshot) setState("status", "error")
      } finally {
        untrackRead(controller)
        if (catchUpRun === run) catchUpRun = undefined
      }
      if (!catchUpQueued || disposed) return
      catchUpQueued = false
    }
  }

  const loadOlder = (): Promise<void> => {
    if (olderPromise) return olderPromise
    if (disposed || !hasSnapshot || state.status !== "ready" || !state.more) return Promise.resolve()

    const lease = olderReads.begin()
    setState("loadingOlder", true)
    const token = { promise: Promise.resolve() as Promise<void> }
    const promise = exclusive(async () => {
      // 锚点在串行任务里取：排队的窗口替换（回最新/定位）可能已经换了首行，
      // 不能拿旧窗口的首条去读再拼进新窗口。
      const before = state.rows[0]?.info.id
      if (disposed || !hasSnapshot || state.status !== "ready" || !state.more || !before) {
        if (olderPromise === token.promise) {
          olderPromise = undefined
          setState("loadingOlder", false)
        }
        return
      }
      beginAuthoritative()
      try {
        flush()
        resetLive()
        const page = await fetchPage({ limit: OLDER_LIMIT, before, signal: lease.signal })
        if (!lease.isCurrent() || disposed) return
        flush()
        if (!lease.isCurrent() || disposed) return
        // 归一化放在第二次 flush 之后：删除事件可能是在页面读取期间才进入批次的（F07）。
        const rows = normalizePage(page.data)
        const existing = new Set(state.rows.map((row) => row.info.id))
        const next = [...state.rows]
        for (const row of rows) if (!existing.has(row.info.id)) next.push(row)
        next.sort(byRowTime)
        const capped = capWindow(next, "older")
        commitRows(capped.rows)
        resetLive()
        // 留最旧边意味着最新一侧被裁掉，实时消息不再直接接在末行。
        if (capped.removed > 0) setState("newer", true)
        setState("more", !!page.cursor)
      } catch {
        // 旧页失败保留现有窗口；more 不变，下次仍可重试。
      } finally {
        resetLive()
        endAuthoritative()
        lease.end()
        if (olderPromise === token.promise) {
          olderPromise = undefined
          setState("loadingOlder", false)
        }
      }
    })
    token.promise = promise
    olderPromise = promise
    return promise
  }

  // 定位到指定消息。已加载直接成功；否则以目标 id 作游标，一次装一段连续窗口：
  // 目标前 20 条 + 目标 + 其后 19 条，与首屏同量级，不随会话长度增长，也不从最新逐页回溯。
  // 邻页只含当前分支；session.message 仍可能读到已分离的版本，不能用来拼接历史。
  const loadAround = (messageID: string, signal: AbortSignal): Promise<boolean> => {
    if (disposed || signal.aborted) return Promise.reject(abortError())
    flush()
    if (state.rows.some((row) => row.info.id === messageID)) {
      // 已加载的行不用重读；但这次定位比在途窗口读取更新，旧读取不能再替换窗口。
      windowIntent++
      olderReads.abort()
      windowReads.abort()
      return Promise.resolve(true)
    }

    const intent = ++windowIntent
    olderReads.abort()
    catchUpRun?.controller.abort()
    windowReads.abort()
    const lease = windowReads.begin(signal)

    return exclusive(async () => {
      let reading = false
      try {
        if (disposed || intent !== windowIntent || !lease.isCurrent()) throw abortError()
        beginAuthoritative()
        reading = true
        flush()
        resetLive()

        const read = (bounds: { before?: string; after?: string }, limit = AROUND_SIDE) =>
          fetchPage({ ...bounds, limit, signal: lease.signal })
        const older = await read({ before: messageID })
        const previous = older.data.at(-1)?.info.id
        lease.signal.throwIfAborted()
        const forward = await read({ after: previous ?? messageID })
        let raw = [...older.data, ...forward.data]
        if (!previous) {
          // No predecessor: fetch the selected branch's first row from its successor (or sole tail row).
          lease.signal.throwIfAborted()
          const first = await read({ before: forward.data[0]?.info.id }, 1)
          raw = [...first.data, ...forward.data]
        }
        flush()
        if (!lease.isCurrent() || disposed || intent !== windowIntent) throw abortError()
        const rows = normalizePage(raw)
        const tail = rows.at(-1)?.info
        if (!forward.cursor && tail) {
          // Keep newer live rows received after the authoritative tail was read.
          for (const row of state.rows) {
            if (dirtyMessages.has(row.info.id) && compareTime(row.info, tail) > 0) rows.push(row)
          }
        }
        const capped = capWindow(rows, "newer")
        if (!capped.rows.some((row) => row.info.id === messageID)) return false
        batch(() => {
          commitRows(capped.rows)
          setState("more", !!older.cursor || capped.removed > 0)
          setState("newer", !!forward.cursor)
          hasSnapshot = true
          setState("status", "ready")
        })
        return true
      } catch (error) {
        if (disposed || !lease.isCurrent() || intent !== windowIntent) throw abortError()
        if (isMissingMessageError(error)) return false
        throw error
      } finally {
        if (reading) {
          resetLive()
          endAuthoritative()
        }
        lease.end()
        // 定位驱逐了在途补拉；成功、失败或取消都要补一次 journal，避免水位停在旧值。
        // 被更新的意图取代时它的任务排在补拉前，仍会先按新意图换窗。
        if (!disposed) requestCatchUp()
      }
    })
  }

  const loadLatest = (): Promise<void> => {
    if (disposed) return Promise.reject(abortError())
    if (!hasSnapshot) return Promise.resolve()
    // 显式回到底部优先：驱逐在途旧页/补拉/窗口读取（含 catchup 的快照 HTTP），
    // 迟到的响应不能越过这次意图；只有成功替换当前意图的窗口才 resolve。
    const intent = ++windowIntent
    olderReads.abort()
    catchUpRun?.controller.abort()
    windowReads.abort()
    return exclusive(async () => {
      // 同一批排队里的旧意图已被后一次“回最新/定位”取代，不能再替换窗口。
      if (disposed || intent !== windowIntent) throw abortError()
      await snapshotWindow("replace", () => !disposed && intent === windowIntent)
      requestCatchUp()
    })
  }

  const retry = () => {
    if (disposed) return
    if (!hasSnapshot) setState("status", "loading")
    requestCatchUp()
  }

  const subscribe = (listener: (event: Event) => void) => {
    if (disposed) return () => {}
    subscribers.add(listener)
    return () => {
      subscribers.delete(listener)
    }
  }

  const subscribeConnected = (listener: () => void) => {
    if (disposed) return () => {}
    connectionSubscribers.add(listener)
    return () => {
      connectionSubscribers.delete(listener)
    }
  }

  const source = options?.source ?? createEventSource(client, options?.networkGeneration)
  const unlisten = source.listen(directory, (event) => {
    eventBatch.push(directory, event)
    schedule()
  }, () => {
    requestCatchUp()
    for (const listener of [...connectionSubscribers]) listener()
  })

  const release = () => {
    if (disposed) return
    disposed = true
    if (flushTimer !== undefined) {
      clearTimeout(flushTimer)
      flushTimer = undefined
    }
    lifetime.abort()
    unlisten()
    olderReads.abort()
    windowReads.abort()
    catchUpRun?.controller.abort()
    for (const controller of readControllers) controller.abort()
    readControllers.clear()
    eventBatch.done()
    subscribers.clear()
    connectionSubscribers.clear()
    // 只撤销本 feed 的观察；运行中的任务属于 core，不在这里取消。
    releaseWindow()
  }
  onCleanup(release)

  // 先订阅再取水位/快照：首个 connected 也会补一次，封闭订阅建立窗口。
  requestCatchUp()
  if (options?.networkGeneration) {
    createEffect(on(options.networkGeneration, () => {
      if (disposed) return
      windowReads.abort()
      olderReads.abort()
      catchUpRun?.controller.abort()
      retry()
    }, { defer: true }))
  }

  return {
    source,
    get rows() {
      return state.rows
    },
    get status() {
      return state.status
    },
    get more() {
      return state.more
    },
    get loadingOlder() {
      return state.loadingOlder
    },
    get newer() {
      return state.newer
    },
    get lastError() {
      return state.lastError
    },
    loadOlder,
    loadLatest,
    loadAround,
    retry,
    subscribe,
    subscribeConnected,
  }
}
