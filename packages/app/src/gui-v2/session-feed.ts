import { messageForDisplay } from "@redcode-ai/core/util/message-display"
import { displaySuffix, replayDelta, retainStreamPrefix, type DisplayWindow, type DisplayDelta } from "./stream-replay"
import { partForDisplay } from "@redcode-ai/core/util/tool-diagnostics"
import type { Event, EventSessionError, Message, MessageVersionGroup, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { batch, createEffect, createMemo, on, onCleanup } from "solid-js"
import { createStore, produce, reconcile, unwrap } from "solid-js/store"
import { createEventBatch } from "@/context/global-sync/event-batch"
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
  type SessionChangesPage,
} from "@/context/session-changes"
import { appendPartDelta, partIndex, SKIP_PARTS, sortParts, upsertPart } from "@/context/message-parts"
import { message as normalizeMessage } from "@/utils/diffs"
import { compareTime } from "@/utils/id"
import { pathKey } from "@/utils/path-key"
import { createReaderFrame } from "./reader-frame"
import { createReadSlot, type ReadLease } from "./reader-requests"
import { createEventSource, type SessionEventSource } from "./session-event-source"
import { responseStatus, retryableRead } from "./session-error"
import { sessionWindowCache } from "./session-window-cache"
export type { SessionEventSource } from "./session-event-source"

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
const CATCH_UP_RETRY_MS = [500, 1000]

export type SessionFeedStatus = "loading" | "ready" | "error"
export type SessionFeedRow = { info: Message; parts: Part[] }
// session.error 是当前执行的临时提示，历史失败仍由对应的消息行展示。
export type SessionFeedError = { id: string; message: string }

// 视口读取意图的最小投影：following=true 表示用户还贴着尾部（可以丢最旧边），
// false 表示用户已上翻读历史（满窗时必须保住已有行，标 newer 等显式回底）。
export type SessionFeedOptions = {
  following?: () => boolean
  anchor?: () => string | undefined
  networkGeneration?: () => number | undefined
  source?: SessionEventSource
  // The shell has already revalidated the session identity before mounting this reader.
  cache?: { server: string; revision?: number }
}

export type SessionFeed = {
  readonly source?: SessionEventSource
  readonly rows: readonly SessionFeedRow[]
  readonly status: SessionFeedStatus
  readonly preview?: boolean
  readonly cachedVersions?: MessageVersionGroup[]
  rememberVersions?(groups: MessageVersionGroup[] | undefined): void
  readonly more: boolean
  readonly loadingOlder: boolean
  readonly olderFailed?: boolean
  readonly newer: boolean
  readonly lastError: SessionFeedError | undefined
  loadOlder(): Promise<void>
  loadLatest(reason?: "branch"): Promise<void>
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
  failedBefore?: string
  newer: boolean
  lastError: SessionFeedError | undefined
}

type Page = { rows: SessionFeedRow[]; cursor?: string }
// 原始页：归一化统一放到最终 flush 之后，删除集合此时才是完整的（F07）。
type RawPage = { data: { info: Message; parts: Part[] }[]; cursor?: string }

const isAbortError = (error: unknown) =>
  error !== null && typeof error === "object" && "name" in error && error.name === "AbortError"

const abortError = () => new DOMException("superseded", "AbortError")

// before/after 接受原始消息 id，服务端先把它解析成游标；目标删除后解析失败是 400，
// 会话/消息行彻底不存在是 404。SDK 的 throwOnError 把 HTTP 状态放在 error.cause.status；
// 定位只需要保持原窗口，不把「目标没了」当网络故障上抛。
const isMissingMessageError = (error: unknown) => {
  const status = responseStatus(error)
  return status === 400 || status === 404
}

function sessionErrorMessage(error: NonNullable<EventSessionError["properties"]["error"]>) {
  const data = "data" in error ? error.data : undefined
  const message =
    data && typeof data === "object" && "message" in data && typeof data.message === "string" ? data.message.trim() : ""
  return message || error.name
}

const byRowTime = (a: SessionFeedRow, b: SessionFeedRow) => compareTime(a.info, b.info)

export function createSessionFeed(
  client: OpencodeClient,
  directory: string,
  sessionID: string,
  options?: SessionFeedOptions,
): SessionFeed {
  const following = options?.following ?? (() => true)
  const cacheScope = options?.cache && {
    client,
    server: options.cache.server,
    directory: pathKey(directory),
    sessionID,
    revision: options.cache.revision,
    generation: options.networkGeneration?.(),
  }
  const cached = cacheScope && sessionWindowCache.take(cacheScope)
  const hadPreview = !!cached
  // Offline deltas have no reliable baseline in a preview. Only a fresh full part or
  // the authoritative window can make those cached parts eligible for delta updates.
  const unvalidatedParts = new Set(cached?.rows.flatMap((row) => row.parts.map((part) => part.id)))
  const [state, setState] = createStore<FeedState>({
    rows: cached?.rows ?? [],
    status: "loading",
    more: cached?.more ?? false,
    loadingOlder: false,
    newer: cached?.newer ?? false,
    lastError: undefined,
  })

  let disposed = false
  let hasSnapshot = false
  let cacheValid = false
  let deleted = false
  let initialWindow = true
  let revisionKey: string | undefined
  let versions: MessageVersionGroup[] | undefined
  let pendingWindow: DisplayWindow | undefined
  let modified = false
  let reloadGap = false
  const replaced = new Set<string>()
  const pendingDeltas = new Map<string, DisplayDelta>()
  const streams = new Map<string, string>()
  // A body beyond the server replay limit can remain incomplete until
  // the authoritative part arrives. Do not refetch it on every token.
  const gaps = new Map<string, string>()
  let busySince: number | undefined
  let olderPromise: Promise<void> | undefined
  let catchUpRun: AbortController | undefined
  let catchUpTimer: ReturnType<typeof setTimeout> | undefined
  let catchUpQueued = false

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
  const windowReads = createReadSlot()
  const olderReads = createReadSlot()
  const eventBatch = createEventBatch(true)
  let staged = new Map<string, { message: Message; parts: Part[] } | undefined>()
  let journalSignal: AbortSignal | undefined
  const subscribers = new Set<(event: Event) => void>()
  const connectionSubscribers = new Set<() => void>()

  const capLimit = () => messageWindowLimit(directory, sessionID, INACTIVE_MESSAGES_PER_SESSION)
  const rowIndexes = createMemo(() => new Map(state.rows.map((row, index) => [row.info.id, index])))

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

  const capWindow = (rows: readonly SessionFeedRow[], direction: "older" | "newer") => {
    const capped = capMessageWindow(rows, capLimit(), direction)
    return { rows: capped.messages, removed: capped.removed.length }
  }

  const frame = createReaderFrame(flush)
  function flush() {
    frame.cancel()
    const pulled = eventBatch.pull()
    if (!pulled) return
    try {
      batch(() => {
        for (const event of pulled) applyPayload(event.payload)
      })
    } finally {
      eventBatch.done()
    }
  }

  // 处理事件本身也可能删除会话或触发换窗。读页前、提交前都要让旧请求及时退出。
  const flushCurrent = (current: () => boolean) => {
    if (!current()) throw abortError()
    flush()
    if (!current()) throw abortError()
  }

  const normalizeParts = (raw: readonly Part[] | undefined, messageID: string) => {
    if (!raw) return []
    const seen = new Set<string>()
    const parts: Part[] = []
    for (const candidate of raw) {
      if (!candidate?.id || candidate.messageID !== messageID) continue
      if (seen.has(candidate.id) || removedParts.has(candidate.id)) continue
      if (SKIP_PARTS.has(candidate.type)) continue
      seen.add(candidate.id)
      parts.push(partForDisplay(candidate))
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
      rows.push({ info: normalizeMessage(messageForDisplay(info)), parts: normalizeParts(item.parts, info.id) })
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
    const tails = pendingWindow?.tails
    if (liveParts.size === 0 && !tails?.length) return [...fetched]
    const existingByID = new Map(existing.map((part) => [part.id, part]))
    const next = fetched.map((part) => {
      const live = existingByID.get(part.id)
      if (!live) return part
      if (liveParts.has(part.id)) return live
      const version = streams.get(part.id)
      if (!version || replaced.has(part.id)) return part
      const tail = tails?.find((item) => item.partID === part.id && item.messageID === part.messageID)
      const delta = tail && replayDelta(tail, version)
      return delta && delta.offset > 0 ? retainStreamPrefix(part, live, delta) : part
    })
    const present = new Set(next.map((part) => part.id))
    for (const part of existing) {
      if (present.has(part.id) || !liveParts.has(part.id)) continue
      next.push(part)
    }
    return sortParts(next)
  }

  // 把权威行并回内存：已有行保留对象身份，逐字段 reconcile；新增/删除/重排只改数组结构。
  const commitRows = (next: SessionFeedRow[]) => batch(() => {
    const indexes = rowIndexes()
    const final = next.map((row) => {
      const index = indexes.get(row.info.id)
      if (index === undefined) return row
      const existing = state.rows[index]!
      if (existing === row) return existing
      if (!dirtyMessages.has(row.info.id) && row.info !== existing.info)
        setState("rows", index, "info", reconcile(row.info))
      setState("rows", index, "parts", reconcile(mergeSnapshotParts(existing.parts, row.parts), { key: "id" }))
      return existing
    })
    setState("rows", final)
  })

  const insertIndex = (rows: readonly SessionFeedRow[], info: Message) => {
    const at = rows.findIndex((row) => compareTime(row.info, info) > 0)
    return at === -1 ? rows.length : at
  }

  const upsertMessage = (info: Message) => {
    const index = rowIndexes().get(info.id)
    if (index !== undefined) {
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
    const at = newerTail ? state.rows.length : insertIndex(state.rows, info)
    // Keep existing row proxies so Solid can unwrap each in O(1) without walking old tool payloads.
    const next = state.rows.slice()
    next.splice(at, 0, { info, parts: [] })
    const overflow = next.length > capLimit()
    setState("rows", overflow ? capWindow(next, "newer").rows : next)
    if (overflow) setState("more", true)
  }

  const removeMessage = (messageID: string) => {
    if (authoritative > 0) removedMessages.add(messageID)
    if (!rowIndexes().has(messageID)) return
    setState("rows", state.rows.filter((row) => row.info.id !== messageID))
  }

  // Deltas crossing a reconnect may arrive before the journal response or
  // after it. A full replacement always supersedes replay for that part.
  const recoverGap = (delta: DisplayDelta) => {
    if (gaps.get(delta.partID) === delta.version) return
    if (gaps.size >= 64) gaps.delete(gaps.keys().next().value!)
    gaps.set(delta.partID, delta.version)
    if (reloadGap) return
    reloadGap = true
    void requestCatchUp()
  }

  const mergeDelta = (delta: DisplayDelta, replay = false) => {
    const rowIndex = rowIndexes().get(delta.messageID)
    if (rowIndex === undefined || unvalidatedParts.has(delta.partID)) return
    const row = state.rows[rowIndex]!
    if (row.info.role !== "assistant" || row.info.time.completed) return
    const index = partIndex(row.parts, delta.partID)
    if (index < 0) return
    const current = streams.get(delta.partID)
    if (current && current !== delta.version && !replay) return
    const suffix = displaySuffix(row.parts[index]!, delta)
    if (suffix === undefined) {
      if (!replay) recoverGap(delta)
      return
    }
    if (!current && streams.size >= 64) streams.delete(streams.keys().next().value!)
    streams.set(delta.partID, delta.version)
    if (suffix) gaps.delete(delta.partID)
    if (suffix) {
      touchPart(delta.messageID, delta.partID)
      setState("rows", rowIndex, "parts", index, appendPartDelta(delta.field, suffix))
    }
  }

  const finishWindow = () => {
    for (const tail of pendingWindow?.tails ?? []) {
      if (replaced.has(tail.partID)) continue
      const delta = replayDelta(tail, streams.get(tail.partID))
      if (delta) mergeDelta(delta, true)
    }
    for (const delta of pendingDeltas.values()) mergeDelta(delta)
  }

  const applyPayload = (payload: Event) => {
    // 观察者只拿已进入本 feed 目录流的事件；会话归属仍由观察者自己判断。
    for (const listener of [...subscribers]) listener(payload)
    switch (payload.type) {
      case "mcp.tool.progress": {
        const { sessionID: owner, messageID, callID, completed, total, updatedAt, cancellable } = payload.properties
        if (owner !== sessionID) return
        const row = rowIndexes().get(messageID)
        if (row === undefined) return
        const index = state.rows[row]!.parts.findIndex(part => part.type === "tool" && part.callID === callID)
        if (index < 0) return
        const part = state.rows[row]!.parts[index]!
        if (part.type !== "tool" || part.state.status !== "running" || unvalidatedParts.has(part.id)) return
        const mcpProgress = { completed, total, updatedAt, cancellable }
        setState("rows", row, "parts", index, { ...part,
          state: { ...part.state, metadata: { ...part.state.metadata, mcpProgress } } })
        return
      }
      case "message.updated": {
        const { info } = payload.properties
        if (info.sessionID !== sessionID) return
        modified = true
        revisionKey = undefined
        // 重连可能漏掉 busy。仅新开且在窗口末尾之后的回复能替代上轮提示，
        // 旧消息收尾、历史补拉和正在流式更新的同一条消息都不能抹掉新错误。
        if (state.lastError && !state.newer && info.role === "assistant" && !info.error && !info.time.completed) {
          const tail = state.rows.at(-1)?.info
          if (!tail || (info.id !== tail.id && compareTime(info, tail) > 0)) setState("lastError", undefined)
        }
        removedMessages.delete(info.id)
        touchMessage(info.id)
        upsertMessage(normalizeMessage(messageForDisplay(info)))
        return
      }
      case "message.removed": {
        if (payload.properties.sessionID !== sessionID) return
        modified = true
        revisionKey = undefined
        removeMessage(payload.properties.messageID)
        return
      }
      case "message.part.updated": {
        const updated = payload.properties.part
        if (updated.sessionID !== sessionID) return
        modified = true
        revisionKey = undefined
        removedParts.delete(updated.id)
        streams.delete(updated.id)
        gaps.delete(updated.id)
        if (journalSignal) {
          replaced.add(updated.id)
          pendingDeltas.delete(updated.id)
        }
        if (SKIP_PARTS.has(updated.type)) return
        const rowIndex = rowIndexes().get(updated.messageID)
        if (rowIndex === undefined) return
        const part = partForDisplay(updated)
        unvalidatedParts.delete(part.id)
        touchPart(part.messageID, part.id)
        setState("rows", rowIndex, "parts", upsertPart(part))
        return
      }
      case "message.part.removed": {
        if (payload.properties.sessionID !== sessionID) return
        modified = true
        revisionKey = undefined
        if (authoritative > 0) removedParts.add(payload.properties.partID)
        streams.delete(payload.properties.partID)
        gaps.delete(payload.properties.partID)
        pendingDeltas.delete(payload.properties.partID)
        if (journalSignal) replaced.add(payload.properties.partID)
        const rowIndex = rowIndexes().get(payload.properties.messageID)
        if (rowIndex === undefined) return
        const index = partIndex(state.rows[rowIndex]!.parts, payload.properties.partID)
        if (index >= 0) setState("rows", rowIndex, "parts", produce((parts) => parts.splice(index, 1)))
        return
      }
      case "message.part.delta": {
        const props = payload.properties
        if (props.sessionID !== sessionID) return
        modified = true
        revisionKey = undefined
        if (props.version && props.offset !== undefined) {
          const delta = { ...props, version: props.version, offset: props.offset }
          if (!journalSignal) return mergeDelta(delta)
          const prior = pendingDeltas.get(props.partID)
          if (!prior && pendingDeltas.size < 32 && delta.delta.length <= 32768)
            pendingDeltas.set(props.partID, delta)
          else if (prior && prior.version === delta.version && prior.offset + prior.delta.length === delta.offset &&
            prior.delta.length + delta.delta.length <= 32768) prior.delta += delta.delta
          else recoverGap(delta)
          return
        }
        if (unvalidatedParts.has(props.partID)) return
        const rowIndex = rowIndexes().get(props.messageID)
        if (rowIndex === undefined) return
        const index = partIndex(state.rows[rowIndex]!.parts, props.partID)
        // 孤立 delta（消息行或 part 基线尚未到手）直接丢弃，不据此新建 part/正文；
        // 初开在途的这段正文只能以下一次 part 快照或分页为准，feed 不负责无基线恢复。
        if (index === -1) return
        touchPart(props.messageID, props.partID)
        setState("rows", rowIndex, "parts", index, appendPartDelta(props.field, props.delta))
        return
      }
      case "session.status": {
        if (payload.properties.sessionID !== sessionID) return
        const status = payload.properties.status
        // 同次请求的准备、上传、等待响应共用 since；旧服务无 since 时按状态切换判断。
        const since = status.type === "busy" ? (status.since ?? 0) : undefined
        if (since !== undefined && since !== busySince && state.lastError) setState("lastError", undefined)
        busySince = since
        return
      }
      case "session.error": {
        if (payload.properties.sessionID !== sessionID || !payload.properties.error) return
        setState("lastError", { id: payload.id, message: sessionErrorMessage(payload.properties.error) })
        return
      }
      case "session.deleted": {
        if (payload.properties.sessionID !== sessionID) return
        deleted = true
        invalidateWindow()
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

  const fetchAround = async (messageID: string, signal: AbortSignal) => {
    const read = (bounds: { before?: string; after?: string }, limit = AROUND_SIDE) =>
      fetchPage({ ...bounds, limit, signal })
    const older = await read({ before: messageID })
    const previous = older.data.at(-1)?.info.id
    signal.throwIfAborted()
    const forward = await read({ after: previous ?? messageID })
    let data = [...older.data, ...forward.data]
    if (!previous) {
      signal.throwIfAborted()
      const first = await read({ before: forward.data[0]?.info.id }, 1)
      data = [...first.data, ...forward.data]
    }
    return { data, older: !!older.cursor, newer: !!forward.cursor }
  }

  const ready = () => {
    hasSnapshot = true
    cacheValid = true
    unvalidatedParts.clear()
    setState("status", "ready")
  }

  const commitAround = (page: Awaited<ReturnType<typeof fetchAround>>, messageID: string) => {
    const rows = normalizePage(page.data)
    const tail = rows.at(-1)?.info
    if (!page.newer && tail) {
      for (const row of state.rows) {
        if (dirtyMessages.has(row.info.id) && compareTime(row.info, tail) > 0) rows.push(row)
      }
    }
    const capped = capWindow(rows, "newer")
    if (!capped.rows.some((row) => row.info.id === messageID)) return false
    batch(() => {
      commitRows(capped.rows)
      setState("more", page.older || capped.removed > 0)
      setState("newer", page.newer)
      ready()
    })
    return true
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
            { directory, sessionID, messageID, view: "display", attachments: "reference" },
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
      if (mode === "merge" && last && compareTime(row.info, last) > 0) {
        next.push(row)
        continue
      }
      if (mode === "merge" && first && compareTime(row.info, first) < 0) next.push(row)
    }
    next.sort(byRowTime)
    // 上翻窗口未满时，一次快照仍可能超过剩余容量。只裁尾部，原来的更早页游标不变。
    const reading = mode === "merge" && !following()
    const capped = capWindow(next, reading ? "older" : "newer")
    batch(() => {
      commitRows(capped.rows)
      if (reading && capped.removed) setState("newer", true)
      else setState("more", !!page.cursor || capped.removed > 0)
      if (mode === "replace") setState("newer", false)
    })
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
    // 保留页从首条存活消息向后读。并入活动行超出上限时，仍应保住这个锚点。
    const capped = capWindow(next, "older")
    batch(() => {
      commitRows(capped.rows)
      setState("newer", !retained.complete || capped.removed > 0)
    })
  }

  // 所有权威窗口读取共用一个读槽；journal 快照和显式回底部互相驱逐，旧响应不能落盘。
  const snapshotWindow = async (mode: "replace" | "merge", active: () => boolean, shared?: ReadLease) => {
    const lease = shared ?? windowReads.begin(journalSignal)
    const current = () => active() && lease.isCurrent() && !disposed
    beginAuthoritative()
    try {
      flushCurrent(current)
      resetLive()
      const retained = mode === "merge" && state.newer && state.rows.length > 0
      const limit = hasSnapshot
        ? Math.min(capLimit(), Math.max(state.rows.length, LATEST_LIMIT))
        : INITIAL_LIMIT
      // Revalidate only a complete, unmodified latest window against the
      // same service epoch, workspace, projection and persisted sequence.
      const latest = !hasSnapshot && initialWindow && following() && !modified && !reloadGap
      const revision = latest ? pendingWindow?.revision : undefined
      if (revision && revision === cached?.revisionKey && !cached.newer) {
        revisionKey = revision
        versions = cached.versions
        ready()
        return
      }
      const anchor = initialWindow && !hasSnapshot && !following() ? options?.anchor?.() : undefined
      if (anchor) {
        try {
          const around = await fetchAround(anchor, lease.signal)
          flushCurrent(current)
          if (commitAround(around, anchor)) return
        } catch (error) {
          if (!isMissingMessageError(error)) throw error
        }
      }
      const load = async () => {
        if (retained) {
          const kept = await fetchRetained(limit, current, lease.signal)
          if (!current()) throw abortError()
          if (kept) return { retained: true as const, kept }
        }
        const latest = await fetchPage({ limit, signal: lease.signal })
        return { retained: false as const, latest }
      }
      const loaded = await load()
      flushCurrent(current)
      if (loaded.retained) commitRetained(loaded.kept)
      else
        commitLatest(
          { rows: normalizePage(loaded.latest.data), cursor: loaded.latest.cursor },
          retained ? "replace" : mode,
        )
      ready()
      revisionKey = !modified && !loaded.retained ? revision : undefined
    } finally {
      resetLive()
      endAuthoritative()
      if (!shared) lease.end()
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
          directory,
          sessionID,
          after: String(query.after),
          ...(query.until === undefined ? { window: "display-v1" as const } : {}),
          limit: String(query.limit),
          ...(query.until === undefined ? {} : { until: String(query.until) }),
        },
        { signal, throwOnError: true },
      )
      if (!signal.aborted && query.until === undefined) pendingWindow = result.data.window
      return result.data
    },
    refreshSnapshot: (isCurrent) => snapshotWindow(hasSnapshot ? "merge" : "replace", isCurrent),
    fetchMessage: async (messageID, isCurrent) => {
      const signal = journalSignal ?? lifetime.signal
      try {
        const result = await client.session.message(
          { directory, sessionID, messageID, view: "display", attachments: "reference" },
          { signal, throwOnError: true },
        )
        if (!isCurrent()) return
        staged.set(messageID, {
          message: normalizeMessage(messageForDisplay(result.data.info)),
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
      if (!isCurrent() || messageIDs.length === 0) return
      flush()
      if (!isCurrent()) return
      const effective = new Map(staged)
      for (const id of effective.keys()) if (removedMessages.has(id)) effective.set(id, undefined)
      const current = state.rows
      const updated = reconcileChangedMessages({
        current: current.map((row) => row.info),
        ids: messageIDs,
        staged: effective,
        limit: capLimit(),
        allowInsert: !state.newer,
        preserveCurrent: !following(),
      })
      if (!isCurrent()) return
      const indexes = rowIndexes()
      const next = updated.messages.map((info) => {
        const index = indexes.get(info.id)
        if (!updated.parts.has(info.id) && index !== undefined) return current[index]!
        const fetched = updated.parts.get(info.id)
        return { info, parts: fetched ? normalizeParts(fetched, info.id) : [] }
      })
      batch(() => {
        commitRows(next)
        if (updated.newer) setState("newer", true)
        if (updated.older) setState("more", true)
      })
      resetLive()
    },
  })

  const clearCatchUpTimer = () => {
    if (catchUpTimer !== undefined) clearTimeout(catchUpTimer)
    catchUpTimer = undefined
  }

  const cancelCatchUp = () => {
    clearCatchUpTimer()
    catchUpRun?.abort()
  }

  const cancelReads = () => {
    olderReads.abort()
    windowReads.abort()
    cancelCatchUp()
  }

  const forgetPreview = () => {
    cacheValid = false
    versions = undefined
    if (cacheScope) sessionWindowCache.forget(cacheScope)
  }

  const invalidateWindow = () => {
    forgetPreview()
    cancelReads()
  }

  // 退避不占用串行读槽。重连、手动刷新或新窗口意图优先，仍从最后成功的水位开始。
  const requestCatchUp = async (attempt = 0) => {
    if (disposed || deleted) return
    clearCatchUpTimer()
    if (catchUpRun) {
      catchUpQueued = true
      return
    }
    const controller = new AbortController()
    catchUpRun = controller
    const active = () => catchUpRun === controller && !controller.signal.aborted
    try {
      await exclusive(async () => {
        if (!active()) return
        beginAuthoritative()
        journalSignal = controller.signal
        try {
          const reload = reloadGap
          reloadGap = false
          const result = await journal.catchup(active, reload ? current => snapshotWindow("replace", current) : undefined)
          if (result.status !== "cancelled" && active()) {
            flushCurrent(active)
            batch(finishWindow)
            cacheValid = true
          }
        } finally {
          pendingWindow = undefined
          pendingDeltas.clear()
          replaced.clear()
          journalSignal = undefined
          endAuthoritative()
        }
      })
    } catch (error) {
      if (!active() || isAbortError(error)) return
      // 一条消息读取失败时取消同批仍在途的读取，不能把迟到结果写入下一轮。
      controller.abort()
      // Retry the watermark and snapshot together. A fresh connection already queued a read.
      if (catchUpQueued) return
      const budget = hasSnapshot ? CATCH_UP_RETRY_MS.length : 1
      if (attempt < budget && retryableRead(error)) {
        catchUpTimer = setTimeout(() => requestCatchUp(attempt + 1), CATCH_UP_RETRY_MS[attempt])
      } else if (!hasSnapshot) setState("status", "error")
    } finally {
      catchUpRun = undefined
      if (catchUpQueued) {
        catchUpQueued = false
        requestCatchUp()
      }
    }
  }

  const canLoadOlder = () => !disposed && !deleted && hasSnapshot && state.status === "ready" && state.more

  const loadOlder = (): Promise<void> => {
    if (olderPromise) return olderPromise
    if (!canLoadOlder()) return Promise.resolve()

    const lease = olderReads.begin()
    olderPromise = exclusive(async () => {
      // 排队期间窗口可能已经替换。读取之前重新检查所有权，并从当前首行取游标。
      const before = state.rows[0]?.info.id
      if (!lease.isCurrent() || !canLoadOlder() || !before) return
      beginAuthoritative()
      try {
        flushCurrent(lease.isCurrent)
        resetLive()
        const page = await fetchPage({ limit: OLDER_LIMIT, before, signal: lease.signal })
        flushCurrent(lease.isCurrent)
        // 归一化放在第二次 flush 之后：删除事件可能是在页面读取期间才进入批次的（F07）。
        const rows = normalizePage(page.data)
        const existing = new Set(state.rows.map((row) => row.info.id))
        const next = [...state.rows]
        for (const row of rows) if (!existing.has(row.info.id)) next.push(row)
        next.sort(byRowTime)
        const capped = capWindow(next, "older")
        commitRows(capped.rows)
        if (capped.removed > 0) setState("newer", true)
        setState("more", !!page.cursor)
      } catch (error) {
        // Keep the same cursor and rows. A replacement navigation owns its own status.
        if (lease.isCurrent() && !isAbortError(error)) setState("failedBefore", before)
      } finally {
        resetLive()
        endAuthoritative()
      }
    }).finally(() => {
      lease.end()
      olderPromise = undefined
      setState("loadingOlder", false)
    })
    setState({ loadingOlder: true, failedBefore: undefined })
    return olderPromise
  }

  // 搜索定位和回到最新都在入队前抢占旧页与补拉。迟到的响应不能覆盖新窗口。
  const replaceWindow = <T>(read: (lease: ReadLease) => Promise<T>, signal?: AbortSignal) => {
    olderReads.abort()
    setState("failedBefore", undefined)
    cancelCatchUp()
    const lease = windowReads.begin(signal)
    return exclusive(async () => {
      try {
        if (!lease.isCurrent()) throw abortError()
        const result = await read(lease)
        if (!lease.isCurrent()) throw abortError()
        return result
      } catch (error) {
        if (!lease.isCurrent()) throw abortError()
        throw error
      } finally {
        lease.end()
      }
    })
  }

  // 定位到指定消息。已加载直接成功；否则以目标 id 作游标，一次装一段连续窗口：
  // 目标前 20 条 + 目标 + 其后 19 条，与首屏同量级，不随会话长度增长，也不从最新逐页回溯。
  // 邻页只含当前分支；session.message 仍可能读到已分离的版本，不能用来拼接历史。
  const loadAround = (messageID: string, signal: AbortSignal): Promise<boolean> => {
    if (disposed || deleted || signal.aborted) return Promise.reject(abortError())
    initialWindow = false
    flush()
    if (deleted) return Promise.reject(abortError())
    if (rowIndexes().has(messageID) && (hasSnapshot || !hadPreview)) {
      // 已加载的行不用重读；但这次定位比在途窗口读取更新，旧读取不能再替换窗口。
      olderReads.abort()
      windowReads.abort()
      return Promise.resolve(true)
    }

    return replaceWindow(async (lease) => {
      beginAuthoritative()
      try {
        flushCurrent(lease.isCurrent)
        resetLive()
        const page = await fetchAround(messageID, lease.signal)
        flushCurrent(lease.isCurrent)
        return commitAround(page, messageID)
      } catch (error) {
        if (isMissingMessageError(error)) return false
        throw error
      } finally {
        resetLive()
        endAuthoritative()
      }
    }, signal).finally(() => {
      // 定位会取消在途补拉，即使没找到目标也要恢复同步。
      void requestCatchUp()
    })
  }

  const loadLatest = (reason?: "branch"): Promise<void> => {
    if (disposed || deleted) return Promise.reject(abortError())
    if (!hasSnapshot && !hadPreview && reason !== "branch") return Promise.resolve()
    initialWindow = false
    if (reason === "branch") forgetPreview()
    return replaceWindow(async (lease) => {
      if (reason === "branch") {
        // 先取新分支水位，再读展示页，避免回放旧分支的变更。
        journalSignal = lease.signal
        try {
          await journal.catchup(lease.isCurrent, (current) => snapshotWindow("replace", current, lease))
          if (!lease.isCurrent()) throw abortError()
        } finally {
          journalSignal = undefined
        }
      } else {
        await snapshotWindow("replace", lease.isCurrent, lease)
      }
      requestCatchUp()
    })
  }

  const retry = () => {
    if (disposed || deleted) return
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
  let connected = false
  const unlisten = source.listen(directory, (event) => {
    if (disposed) return
    frame.request(eventBatch.push(directory, event))
  }, () => {
    // Keep the first watermark and window together. Later connections supersede stalled reads.
    if (connected) cancelCatchUp()
    connected = true
    requestCatchUp()
    for (const listener of [...connectionSubscribers]) listener()
  })

  const release = () => {
    if (disposed) return
    // A view may close in the same turn as a deletion, before the urgent
    // microtask runs. Never make the deleted body a preview on reopening.
    const removing = eventBatch.pending(({ payload }) =>
      (payload.type === "message.removed" || payload.type === "message.part.removed" || payload.type === "session.deleted") &&
      payload.properties.sessionID === sessionID,
    )
    if (cacheScope && cacheValid && hasSnapshot && !deleted && !removing) {
      const anchor = following() ? undefined : options?.anchor?.()
      const at = anchor ? state.rows.findIndex((row) => row.info.id === anchor) : -1
      const start = at >= 0 ? Math.max(0, at - AROUND_SIDE) : following() ? Math.max(0, state.rows.length - INITIAL_LIMIT) : 0
      const end = Math.min(state.rows.length, start + INITIAL_LIMIT)
      sessionWindowCache.put({ ...cacheScope, generation: options?.networkGeneration?.() }, {
        rows: unwrap(state.rows.slice(start, end)),
        versions: revisionKey && !modified ? versions : undefined,
        revisionKey: following() && initialWindow && !state.newer && !modified && !journalSignal &&
          state.rows.every(row => row.info.role !== "assistant" || !!row.info.time.completed)
          ? revisionKey : undefined,
        more: state.more || start > 0,
        newer: state.newer || end < state.rows.length,
      })
    }
    disposed = true
    frame.cancel()
    lifetime.abort()
    unlisten()
    cancelReads()
    eventBatch.clear()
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
      if (disposed || deleted) return
      invalidateWindow()
      retry()
    }, { defer: true }))
  }

  return {
    source,
    get cachedVersions() {
      return revisionKey && !modified ? versions : undefined
    },
    rememberVersions(groups) {
      versions = groups
    },
    get rows() {
      return state.rows
    },
    get status() {
      return state.status
    },
    get preview() {
      return hadPreview && !hasSnapshot
    },
    get more() {
      return state.more
    },
    get olderFailed() {
      return !!state.failedBefore && state.failedBefore === state.rows[0]?.info.id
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
