import { subagentLabel } from "@redcode-ai/core/util/subagent-label"
import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionAnswer,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, useContext } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { Portal } from "solid-js/web"
import { SessionConfirm } from "./session-confirm"
import { readOnConnect } from "./session-error"
import type { SessionFeed } from "./session-feed"
import { ReaderActivityContext } from "./workspace-pet"
import type { SessionControlsKey } from "./session-controls.strings"
import { sessionControlsT } from "./session-controls.strings"
import type { QuestionDraftScope } from "./session-question-draft"
import {
  discardQuestionDraft,
  isBlankQuestionDraft,
  pruneQuestionDrafts,
  questionFingerprint,
  readQuestionDraft,
  writeQuestionDraft,
} from "./session-question-draft"
import { matchKeybind, parseKeybind } from "@/context/command"
import {
  approveKey, bindShortcut, canDispatch, focusRequestKey, matchesWorkspaceShortcut,
  overlayOpen, requestCardsFrom, shortcutAria, shortcutLabel, workspaceBinding,
} from "./workspace-shortcuts"
import "./session-controls.css"

// GUI V2 的运行控制面：只做权限/提问回写和显式停止，不拥有调度也不自动答复。
// - 首开与每次 SSE 建连都从 list 端点恢复 pending，覆盖断线期间错过的事件。
// - 请求必须归属当前会话：直接命中 sessionID，或沿 parentID 证明是当前会话的子代理。
//   无法证明归属的请求不显示，更不允许回复。
// - A→B 切换后在途结果只丢弃；只在用户点击时调用 reply/reject/abort，从不自动重发。
// - 停止以服务端 status 终态（idle）判定，abort 的 200 只算受理。
// 计划见 docs/plans/2026-12-04-gui-v2.md §四「后台队列、子代理、权限与问题」。

export type SessionControlsProps = {
  client: OpencodeClient
  serverKey: string
  directory: string
  sessionID: string
  feed: SessionFeed
  compactingSince?: number
  timingNow?: () => number
  // 跟停止按钮共用同一个 session.status 事实：busy/retry=true，idle=false。
  // 只在真实状态变化时通知（busy↔retry 不算变化）；组件卸载后不再回写旧 reader。
  onRunningChange?: (running: boolean) => void
  onAwaitingDecision?: (blocked: boolean) => void
  onSuggestionBlocked?: (blocked: boolean) => void
  onStoppingChange?: (stopping: boolean) => void
  // 只由本视图明确提交并确认的权限或提问答复触发，不由旁路 SSE 触发。
  onRequestResolved?: () => void
  interrupting?: boolean
  stopTarget?: HTMLElement
}

type Identity = { client: OpencodeClient; serverKey: string; directory: string; sessionID: string }
type Ownership = { label: string } | false
type RequestKind = "permission" | "question"
type PermissionReply = "once" | "always" | "reject"

const STOP_POLL_MS = 800
const STOP_CONFIRM_MS = 30_000
// 子代理链只走 parentID 直系；超过这个深度按无法证明处理，不显示。
const MAX_OWNER_DEPTH = 8
const SETTLED_LIMIT = 500
// 拟改 diff 只做有限预览；正文过大时提示用户，而不是把整份内容挂进 DOM。
const DIFF_MAX_LINES = 400

export function SessionControls(props: SessionControlsProps) {
  const [requests, setRequests] = createStore<{
    permissions: PermissionRequest[]
    questions: QuestionRequest[]
  }>({ permissions: [], questions: [] })
  const [status, setStatus] = createSignal<SessionStatus | undefined>()
  const activity = useContext(ReaderActivityContext)
  if (activity) {
    onCleanup(
      activity.bind(() => ({
        directory: props.directory,
        sessionID: props.sessionID,
        status: status(),
        permissions: requests.permissions,
        questions: requests.questions,
      })),
    )
  }
  const [listError, setListError] = createSignal(false)
  const [listsKnown, setListsKnown] = createSignal(false)
  const [stopping, setStopping] = createSignal(false)
  const [stopError, setStopError] = createSignal<string | undefined>()
  const [responding, setResponding] = createSignal<ReadonlySet<string>>(new Set())
  const [errors, setErrors] = createSignal<ReadonlyMap<string, string>>(new Map())

  let disposed = false
  // 事件与 list 快照的相对新旧：快照开始后到达的 ask 不能被旧快照抹掉。
  let revision = 0
  const addedAt = new Map<string, number>()
  // 已在本端完成（或服务端已广播完成）的 requestID：迟到的快照/事件不能再复活。
  const settled = new Set<string>()
  // 正在做归属核验的 requestID：核验期间收到 replied 也要能阻止后续入列。
  const accepting = new Set<string>()
  const ownership = new Map<string, Ownership>()
  const ownershipJobs = new Map<string, Promise<Ownership | undefined>>()
  let ownershipAbort = new AbortController()
  let refreshQueued: "manual" | "connected" | undefined
  let listController: AbortController | undefined
  let stopGeneration = 0
  let stopController: AbortController | undefined
  let lastRunning: boolean | undefined

  const capture = (): Identity => ({
    client: props.client,
    serverKey: props.serverKey,
    directory: props.directory,
    sessionID: props.sessionID,
  })
  const current = (identity: Identity) =>
    !disposed &&
    props.client === identity.client &&
    props.serverKey === identity.serverKey &&
    props.directory === identity.directory &&
    props.sessionID === identity.sessionID

  const isResponding = (requestID: string) => responding().has(requestID)
  function markResponding(requestID: string, active: boolean) {
    setResponding((previous) => {
      const next = new Set(previous)
      if (active) next.add(requestID)
      else next.delete(requestID)
      return next
    })
  }

  function requestError(requestID: string) {
    return errors().get(requestID)
  }
  function setRequestError(requestID: string, message: string | undefined) {
    setErrors((previous) => {
      const next = new Map(previous)
      if (message) next.set(requestID, message)
      else next.delete(requestID)
      return next
    })
  }

  function hasRequest(kind: RequestKind, requestID: string) {
    return kind === "permission"
      ? requests.permissions.some((item) => item.id === requestID)
      : requests.questions.some((item) => item.id === requestID)
  }

  function addRequest(kind: RequestKind, request: PermissionRequest | QuestionRequest) {
    addedAt.set(request.id, ++revision)
    if (kind === "permission") {
      const next = request as PermissionRequest
      setRequests("permissions", (items) => (items.some((item) => item.id === next.id) ? items : [...items, next]))
      return
    }
    const next = request as QuestionRequest
    setRequests("questions", (items) => (items.some((item) => item.id === next.id) ? items : [...items, next]))
  }

  function removeRequest(kind: RequestKind, requestID: string) {
    if (kind === "permission") {
      setRequests("permissions", (items) => items.filter((item) => item.id !== requestID))
      return
    }
    setRequests("questions", (items) => items.filter((item) => item.id !== requestID))
  }

  // 待答草稿按请求自身的会话分桶：同一请求从父会话或子代理入口看到都读写同一条。
  const questionDraftFor = (ownerSessionID: string, requestID: string): QuestionDraftScope => ({
    serverKey: props.serverKey,
    directory: props.directory,
    sessionID: ownerSessionID,
    requestID,
  })

  function settleRequest(kind: RequestKind, requestID: string, ownerSessionID?: string) {
    if (settled.size >= SETTLED_LIMIT) {
      const oldest = settled.values().next().value
      if (oldest !== undefined) settled.delete(oldest)
    }
    settled.add(requestID)
    if (kind === "question") {
      const owner = ownerSessionID ?? requests.questions.find((item) => item.id === requestID)?.sessionID
      // 完成、拒绝或确认已结束时只清理该请求的待答记录；其他请求的草稿保持不动。
      if (owner) discardQuestionDraft(questionDraftFor(owner, requestID))
    }
    removeRequest(kind, requestID)
  }

  // 状态是停止控制的唯一终态依据；idle 才能解除本次停止等待。
  function finishStop() {
    stopGeneration++
    stopController?.abort()
    stopController = undefined
    setStopping(false)
    setStopError(undefined)
  }

  // 状态有 SSE 事件与 GET 快照两条来源，都必须防旧值覆盖新值：
  // - 任一事件到达后，在它之前发起的 GET 不再有落盘权（idle 事件不会被旧 busy 复活）；
  // - 同一 identity 只认最新一次 GET，旧 GET 迟到不能覆盖新读取；
  // - 停止只由 idle 终态解除，任何迟到的 busy 快照都不会重新拉起停止态。
  let statusRevision = 0
  let statusRead = 0

  function applyStatus(next: SessionStatus) {
    setStatus(next)
    if (next.type === "idle") finishStop()
  }

  function updateStatus(next: SessionStatus) {
    statusRevision++
    applyStatus(next)
  }

  async function fetchStatus(identity: Identity, signal: AbortSignal, reconnect = false) {
    const read = ++statusRead
    const revision = statusRevision
    const result = await readOnConnect(signal, reconnect, () =>
      identity.client.session.status({ directory: identity.directory }, { signal, throwOnError: true }),
    )
    if (!current(identity) || signal.aborted) return
    if (read !== statusRead || revision !== statusRevision) return
    // 服务端只在非 idle 时保留条目；缺项即 idle。
    const next: SessionStatus = result.data?.[identity.sessionID] ?? { type: "idle" }
    applyStatus(next)
    return next
  }

  // 明确不是直系（false）可缓存；网络/404 等无法证明（undefined）不缓存。
  // 单个陌生请求的核验失败只跳过它自己，不能中断同批已确认请求的列表提交。
  async function verifyOwnership(target: string, identity: Identity): Promise<Ownership | undefined> {
    const signal = ownershipAbort.signal
    let source: Session | undefined
    let id = target
    const seen = new Set<string>()
    for (let depth = 0; depth < MAX_OWNER_DEPTH; depth++) {
      if (seen.has(id)) return false
      seen.add(id)
      try {
        const result = await identity.client.session.get(
          { directory: identity.directory, sessionID: id },
          { signal, throwOnError: true },
        )
        if (!current(identity) || signal.aborted || result.data?.id !== id) return undefined
        // 沿 parentID 核验整条链，展示信息只取发起请求的叶会话。
        source ??= result.data
        const parentID = result.data.parentID
        if (parentID === identity.sessionID) return { label: subagentLabel(source, identity.directory) }
        if (!parentID) return false
        id = parentID
      } catch {
        if (!current(identity)) return false
        return undefined
      }
    }
    return false
  }

  async function ownedBySession(target: string, identity: Identity): Promise<boolean> {
    if (target === identity.sessionID) return true
    const cached = ownership.get(target)
    if (cached !== undefined) return !!cached
    const running = ownershipJobs.get(target)
    if (running) return !!(await running)

    const job = verifyOwnership(target, identity)
    ownershipJobs.set(target, job)
    try {
      const owned = await job
      if (owned !== undefined && current(identity)) ownership.set(target, owned)
      return !!owned
    } finally {
      if (ownershipJobs.get(target) === job) ownershipJobs.delete(target)
    }
  }

  function requestSource(target: string) {
    const verified = ownership.get(target)
    return target !== props.sessionID && verified ? verified.label : undefined
  }

  function acceptAsked(
    kind: RequestKind,
    request: PermissionRequest | QuestionRequest,
    identity: Identity,
  ) {
    if (settled.has(request.id) || hasRequest(kind, request.id)) return
    if (request.sessionID === identity.sessionID) {
      addRequest(kind, request)
      return
    }
    if (accepting.has(request.id)) return
    accepting.add(request.id)
    void ownedBySession(request.sessionID, identity)
      .then((owned) => {
        accepting.delete(request.id)
        if (!owned || !current(identity) || settled.has(request.id)) return
        addRequest(kind, request)
      })
      .catch(() => {
        // 归属无法证明（网络失败、404、非直系）：宁可不显示，也不把别的会话的 ask 答出去。
        accepting.delete(request.id)
      })
  }

  function shouldSettle(sessionID: string, requestID: string, identity: Identity) {
    return sessionID === identity.sessionID || accepting.has(requestID) || hasRequest("permission", requestID) || hasRequest("question", requestID)
  }

  function onEvent(event: Event) {
    if (disposed) return
    const identity = capture()
    switch (event.type) {
      case "permission.asked":
        acceptAsked("permission", event.properties, identity)
        return
      case "question.asked":
        acceptAsked("question", event.properties, identity)
        return
      case "permission.replied":
        if (shouldSettle(event.properties.sessionID, event.properties.requestID, identity))
          settleRequest("permission", event.properties.requestID)
        return
      case "question.replied":
      case "question.rejected":
        if (shouldSettle(event.properties.sessionID, event.properties.requestID, identity))
          settleRequest("question", event.properties.requestID, event.properties.sessionID)
        return
      case "session.status":
        if (event.properties.sessionID !== identity.sessionID) return
        updateStatus(event.properties.status)
        return
      default:
        return
    }
  }

  function applySnapshot(kind: RequestKind, items: readonly (PermissionRequest | QuestionRequest)[], snapshotRevision: number) {
    const currentItems = kind === "permission" ? requests.permissions : requests.questions
    const incoming = new Set(items.map((item) => item.id))
    const kept = currentItems.filter((item) => {
      if (incoming.has(item.id) || settled.has(item.id)) return false
      return (addedAt.get(item.id) ?? 0) > snapshotRevision
    })
    const seen = new Set<string>()
    const merged = [...items, ...kept].filter((item) => {
      if (settled.has(item.id) || seen.has(item.id)) return false
      seen.add(item.id)
      return true
    })
    if (kind === "permission") {
      setRequests("permissions", reconcile(merged as PermissionRequest[], { key: "id" }))
      return
    }
    setRequests("questions", reconcile(merged as QuestionRequest[], { key: "id" }))
  }

  async function ownedItems<T extends { id: string; sessionID: string }>(
    items: readonly T[],
    identity: Identity,
    signal: AbortSignal,
  ): Promise<T[]> {
    const owned: T[] = []
    for (const item of items) {
      if (settled.has(item.id) || signal.aborted) continue
      if (await ownedBySession(item.sessionID, identity)) owned.push(item)
    }
    return owned
  }

  async function loadRequests(kind: RequestKind, identity: Identity, signal: AbortSignal, reconnect: boolean) {
    const snapshotRevision = revision
    const params = { directory: identity.directory }
    const options = { signal, throwOnError: true } as const
    const page = kind === "permission"
      ? await readOnConnect(signal, reconnect, () => identity.client.permission.list(params, options))
      : await readOnConnect(signal, reconnect, () => identity.client.question.list(params, options))
    if (!current(identity) || signal.aborted) return
    const items: (PermissionRequest | QuestionRequest)[] = page.data ?? []
    // 只有问题列表本身读取成功才清旧草稿。请求开始后到达的 ask 仍然有效。
    if (kind === "question") {
      const keep = new Set<string>()
      for (const [id, added] of addedAt) if (added > snapshotRevision) keep.add(id)
      pruneQuestionDrafts(identity.serverKey, identity.directory, new Set(items.map((item) => item.id)), keep)
    }
    const verified = await ownedItems(items, identity, signal)
    if (current(identity) && !signal.aborted) applySnapshot(kind, verified, snapshotRevision)
  }

  async function runRefresh(reconnect: boolean) {
    const identity = capture()
    const controller = new AbortController()
    listController = controller
    const { signal } = controller
    try {
      // 各自读取并应用，权限接口退避或失败不挡住提问。状态失败沿用已有状态。
      const lists = Promise.allSettled([
        loadRequests("permission", identity, signal, reconnect),
        loadRequests("question", identity, signal, reconnect),
      ]).then((results) => {
        if (current(identity) && !signal.aborted) {
          const failed = results.some((result) => result.status === "rejected")
          setListError(failed)
          setListsKnown(!failed)
        }
      })
      await Promise.all([lists, fetchStatus(identity, signal, reconnect).catch(() => undefined)])
    } finally {
      if (listController === controller) {
        listController = undefined
        const next = refreshQueued
        refreshQueued = undefined
        if (next) requestRefresh(next)
      }
    }
  }

  function requestRefresh(reason: "manual" | "connected" = "manual") {
    if (disposed) return
    if (listController) {
      // 同时只跑一批。新连接使旧快照失效，后续连续通知合为一次读取。
      if (reason === "connected") listController.abort()
      if (!refreshQueued || reason === "connected") refreshQueued = reason
      return
    }
    void runRefresh(reason === "connected")
  }

  function reset() {
    disposed = false
    refreshQueued = undefined
    listController?.abort()
    listController = undefined
    ownershipAbort.abort()
    ownershipAbort = new AbortController()
    stopGeneration++
    stopController?.abort()
    stopController = undefined
    revision = 0
    addedAt.clear()
    settled.clear()
    accepting.clear()
    ownership.clear()
    ownershipJobs.clear()
    statusRevision++
    statusRead++
    setRequests("permissions", reconcile([], { key: "id" }))
    setRequests("questions", reconcile([], { key: "id" }))
    setStatus(undefined)
    lastRunning = undefined
    setListError(false)
    setListsKnown(false)
    setStopError(undefined)
    setStopping(false)
    setResponding(new Set<string>())
    setErrors(new Map<string, string>())
    requestRefresh()
  }

  async function respond(
    kind: RequestKind,
    requestID: string,
    ownerSessionID: string,
    errorKey: SessionControlsKey,
    action: (identity: Identity) => Promise<unknown>,
  ) {
    if (disposed || isResponding(requestID)) return
    const identity = capture()
    setRequestError(requestID, undefined)
    markResponding(requestID, true)
    try {
      await action(identity)
      if (!current(identity)) return
      settleRequest(kind, requestID, ownerSessionID)
    } catch {
      if (!current(identity)) return
      // 事件已确认完成时，HTTP 失败只是响应丢失，不再把已结束的请求留在界面上。
      if (!settled.has(requestID)) {
        setRequestError(requestID, sessionControlsT(errorKey))
        return
      }
    } finally {
      if (!disposed) markResponding(requestID, false)
    }
    if (current(identity)) props.onRequestResolved?.()
  }

  function decidePermission(request: PermissionRequest, reply: PermissionReply) {
    void respond("permission", request.id, request.sessionID, "permission.error", (identity) =>
      identity.client.permission.reply(
        { requestID: request.id, directory: identity.directory, reply },
        { throwOnError: true },
      ),
    )
  }

  function replyQuestion(request: QuestionRequest, answers: QuestionAnswer[]) {
    void respond("question", request.id, request.sessionID, "question.error", (identity) =>
      identity.client.question.reply(
        { requestID: request.id, directory: identity.directory, answers },
        { throwOnError: true },
      ),
    )
  }

  function rejectQuestion(request: QuestionRequest) {
    void respond("question", request.id, request.sessionID, "question.error", (identity) =>
      identity.client.question.reject(
        { requestID: request.id, directory: identity.directory },
        { throwOnError: true },
      ),
    )
  }

  async function confirmStop(identity: Identity, generation: number) {
    const deadline = Date.now() + STOP_CONFIRM_MS
    const controller = new AbortController()
    stopController?.abort()
    stopController = controller
    try {
      while (current(identity) && generation === stopGeneration && Date.now() < deadline) {
        const next = await fetchStatus(identity, controller.signal).catch(() => undefined)
        if (!current(identity) || generation !== stopGeneration) return
        if (next?.type === "idle") return
        await new Promise<void>((resolve) => setTimeout(resolve, STOP_POLL_MS))
      }
      if (!current(identity) || generation !== stopGeneration) return
      setStopping(false)
      setStopError(sessionControlsT("stop.unconfirmed"))
    } finally {
      if (stopController === controller) stopController = undefined
    }
  }

  async function stop() {
    const identity = capture()
    const currentStatus = status()
    if (props.interrupting || stopping() || (currentStatus?.type !== "busy" && currentStatus?.type !== "retry")) return
    const generation = ++stopGeneration
    const controller = new AbortController()
    stopController?.abort()
    stopController = controller
    setStopError(undefined)
    setStopping(true)
    try {
      await identity.client.session.abort(
        { sessionID: identity.sessionID, directory: identity.directory },
        { signal: controller.signal, throwOnError: true },
      )
    } catch {
      if (!current(identity) || generation !== stopGeneration) return
      setStopping(false)
      setStopError(sessionControlsT("stop.error"))
      return
    }
    if (!current(identity) || generation !== stopGeneration) return
    // 202/200 只代表受理；等到服务端 status 真正 idle 才隐藏停止态。
    await confirmStop(identity, generation)
  }

  createEffect(
    on(
      () => props.feed,
      (feed) => {
        const offEvent = feed.subscribe(onEvent)
        const offConnected = feed.subscribeConnected?.(() => requestRefresh("connected"))
        onCleanup(() => {
          offEvent()
          offConnected?.()
        })
      },
    ),
  )

  createEffect(
    on(
      [() => props.client, () => props.serverKey, () => props.directory, () => props.sessionID],
      () => reset(),
      { defer: true },
    ),
  )

  // 父层只拿实际 session.status 的变更，不另开状态流；卸载后 effect 已销毁且不再回调。
  createEffect(() => {
    const next = status()
    if (disposed || !next) return
    const running = next.type === "busy" || next.type === "retry"
    if (lastRunning === running) return
    lastRunning = running
    props.onRunningChange?.(running)
  })

  createEffect(() => {
    const blocked = !listsKnown() || !!listError() || requests.permissions.length > 0 || requests.questions.length > 0
    props.onAwaitingDecision?.(blocked)
    props.onSuggestionBlocked?.(blocked || status()?.type !== "idle")
  })

  createEffect(on(stopping, (value) => props.onStoppingChange?.(value)))

  reset()
  onCleanup(() => {
    disposed = true
    refreshQueued = undefined
    listController?.abort()
    listController = undefined
    ownershipAbort.abort()
    stopGeneration++
    stopController?.abort()
    stopController = undefined
  })

  const showStop = () => status()?.type === "busy" || status()?.type === "retry" || stopping()
  const statusLabel = createMemo(() => {
    const current = status()
    if (!current || current.type === "idle" || !current.compaction)
      return sessionControlsT(current?.type === "retry" ? "stop.retrying" : "stop.running")
    const { modelID, timeoutMs, attempt } = current.compaction
    const seconds = timeoutMs && timeoutMs / 1000
    const now = props.timingNow?.() ?? Date.now()
    const parts = [sessionControlsT("compact.title")]
    if (current.type === "retry") {
      if (seconds) parts.push(sessionControlsT("compact.timeout", { seconds }))
      const wait = Math.ceil((current.next - now) / 1000)
      parts.push(wait > 0
        ? sessionControlsT("compact.retryIn", { attempt: current.attempt, seconds: wait })
        : sessionControlsT("compact.retry", { attempt: current.attempt }))
    } else {
      if (attempt > 1) parts.push(sessionControlsT("compact.retry", { attempt: attempt - 1 }))
      parts.push(sessionControlsT(`compact.${current.phase ?? "preparing"}`))
      if (seconds) parts.push(sessionControlsT("compact.limit", { seconds }))
    }
    if (props.compactingSince !== undefined) {
      const elapsed = Math.max(0, Math.floor((now - props.compactingSince) / 1000))
      parts.push(sessionControlsT("compact.elapsed", { seconds: elapsed }))
    }
    return [...parts, modelID].join(" · ")
  })
  const visible = () =>
    showStop() || requests.permissions.length > 0 || requests.questions.length > 0 || listError() || !!stopError()
  let controls: HTMLElement | undefined
  bindShortcut(focusRequestKey, () => {
    if (!controls?.getClientRects().length) return false
    const cards = requestCardsFrom(document.activeElement)
    if (!cards.length) return false
    const target = cards[(cards.findIndex((item) => item.contains(document.activeElement)) + 1) % cards.length]
    if (!target || !controls.contains(target)) return false
    const first = target.querySelector<HTMLElement>('[data-slot="question-option"]:enabled, [data-slot="question-custom"]:enabled')
    ;(first ?? target).focus()
  })

  const stopButton = () => (
    <button
      type="button"
      class="session-controls-button"
      data-action="stop-session"
      data-tone="danger"
      disabled={stopping() || props.interrupting}
      aria-busy={stopping()}
      onClick={() => void stop()}
    >
      {stopping() ? sessionControlsT("stop.stopping") : sessionControlsT("stop.stop")}
    </button>
  )

  return (
    <Show when={visible()}>
      <section ref={controls} data-component="session-controls"
        onKeyDown={(event) => {
          // Returning early from a shortcut still lets Enter activate the next native button.
          if (event.repeat && event.target instanceof HTMLButtonElement && (event.key === "Enter" || event.key === " "))
            event.preventDefault()
        }}>
        <Show when={showStop()}>
          <div class="session-controls-stop" data-slot="stop">
            <span class="session-controls-status" data-state={status()?.type}>
              {statusLabel()}
            </span>
            <Show when={props.stopTarget} keyed fallback={stopButton()}>
              {(target) => <Portal mount={target}>{stopButton()}</Portal>}
            </Show>
          </div>
        </Show>
        <Show when={listError()}>
          <div class="session-controls-error" data-slot="controls-error" role="alert">
            <span>{sessionControlsT("refresh.error")}</span>
            <button
              type="button"
              class="session-controls-button"
              data-action="refresh-controls"
              onClick={() => requestRefresh()}
            >
              {sessionControlsT("refresh.retry")}
            </button>
          </div>
        </Show>
        <Show when={stopError()}>
          {(message) => (
            <p class="session-controls-error" data-slot="stop-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
        <For each={requests.permissions}>
          {(request) => (
            <PermissionCard
              request={request}
              subagent={requestSource(request.sessionID)}
              busy={isResponding(request.id)}
              error={requestError(request.id)}
              onDecide={(reply) => decidePermission(request, reply)}
            />
          )}
        </For>
        <For each={requests.questions}>
          {(request) => (
            <QuestionCard
              request={request}
              draftScope={questionDraftFor(request.sessionID, request.id)}
              subagent={requestSource(request.sessionID)}
              busy={isResponding(request.id)}
              error={requestError(request.id)}
              onReply={(answers) => replyQuestion(request, answers)}
              onReject={() => rejectQuestion(request)}
            />
          )}
        </For>
      </section>
    </Show>
  )
}

function SubagentBadge(props: { label?: string }) {
  return (
    <Show when={props.label}>
      {(label) => (
        <span class="session-controls-source" data-slot="subagent">
          <span class="session-controls-badge">{sessionControlsT("subagent")}</span>
          <bdi>{label()}</bdi>
        </span>
      )}
    </Show>
  )
}

// Removing a card or advancing a question can put another action under the same pointer.
// Native keyboard/assistive clicks have detail 0, the first pointer click has detail 1.
function singleActivation(run: () => void) {
  return (event: MouseEvent) => {
    if (event.detail <= 1) run()
  }
}

function visibleRequest(card: HTMLElement) {
  if (!card.isConnected || card.closest("[hidden], [inert]")) return false
  const rect = card.getBoundingClientRect()
  if (!rect.width || !rect.height) return false
  const top = Math.max(0, rect.top)
  const bottom = Math.min(innerHeight, rect.bottom)
  return bottom > top && card.contains(document.elementFromPoint(rect.left + rect.width / 2, (top + bottom) / 2))
}

// A card may be scrollable or clipped by the composer even inside the viewport.
function fullyVisible(element: HTMLElement) {
  const r = element.getBoundingClientRect()
  if (!r.width || !r.height || r.top < 0 || r.bottom > innerHeight || r.left < 0 || r.right > innerWidth) return false
  const x = r.left + r.width / 2
  return [r.top + 1, r.top + r.height / 2, r.bottom - 1].every((y) => element.contains(document.elementFromPoint(x, y)))
}

function requestFocus(card: HTMLElement) {
  const reader = card.closest('[data-component="session-reader"]')
  const target = document.activeElement
  if (!target || (target !== document.body && !reader?.contains(target))) return false
  return !target.closest('[data-slot="terminal"], [data-composing], [data-slot="queue-editor"]') &&
    !reader?.querySelector('[data-slot="composer-completion"]')
}

const alwaysKey = "mod+shift+enter"
const alwaysKeys = parseKeybind(alwaysKey)
const rejectKeys = parseKeybind("escape")

function PermissionCard(props: {
  request: PermissionRequest
  subagent?: string
  busy: boolean
  error: string | undefined
  onDecide: (reply: PermissionReply) => void
}) {
  let card!: HTMLElement
  const onceKey = () => workspaceBinding(approveKey)
  const [review, setReview] = createSignal<string>()
  const scopeKey = () => JSON.stringify([props.request.id, props.request.sessionID, props.request.always])
  const always = () => {
    const scope = card.querySelector<HTMLElement>('[data-slot="always-patterns"]')
    const button = card.querySelector<HTMLElement>('[data-action="permission-always"]')
    if (!scope || !button || props.busy) return
    if (!fullyVisible(scope) || !fullyVisible(button)) return setReview(scopeKey())
    props.onDecide("always")
  }
  const keydown = (event: KeyboardEvent) => {
    if (!canDispatch(event)) return
    const reply = matchKeybind(rejectKeys, event) ? "reject" :
      matchKeybind(alwaysKeys, event) ? "always" :
      matchesWorkspaceShortcut(approveKey, event) ? "once" : undefined
    if (!reply || overlayOpen() || !requestFocus(card)) return
    const active = document.activeElement
    const focused = card.contains(active)
    if (!focused) {
      if (document.querySelector('[data-island-tab="approvals"][aria-expanded="true"]')) return
      if (document.activeElement !== document.body && !document.activeElement?.matches('textarea[data-slot="draft"]')) return
      const cards = document.querySelectorAll<HTMLElement>(".session-controls-card")
      if (Array.from(cards).filter((item) => item.getClientRects().length).length !== 1) return
    }
    if (!visibleRequest(card)) return
    event.preventDefault()
    if (props.busy) return
    if (focused && active !== card && !active?.matches('[data-action="permission-' + reply + '"]')) return
    if (reply === "always") return focused ? always() : undefined
    props.onDecide(reply)
  }
  window.addEventListener("keydown", keydown)
  onCleanup(() => window.removeEventListener("keydown", keydown))
  return (
    <article ref={card} tabIndex={-1} class="session-controls-card" data-slot="permission" data-request-id={props.request.id}>
      <header class="session-controls-head">
        <h3 class="session-controls-title">{sessionControlsT("permission.title")}</h3>
        <code class="session-controls-name">{props.request.permission}</code>
        <SubagentBadge label={props.subagent} />
      </header>
      <Show when={review() && review() === scopeKey()}>
        <SessionConfirm action="permission-scope" title={sessionControlsT("permission.alwaysScope")}
          confirm={sessionControlsT("permission.always")} busy={props.busy} onCancel={() => setReview(undefined)}
          onConfirm={() => {
            const confirmed = review() === scopeKey()
            setReview(undefined)
            if (confirmed && !props.busy) props.onDecide("always")
          }}>
          {props.request.permission}
          <code class="session-reader-confirm-path" tabIndex={0}>{props.request.always.join("\n")}</code>
        </SessionConfirm>
      </Show>
      <Show when={props.request.patterns.length > 0}>
        <div class="session-controls-patterns" data-slot="patterns">
          <span class="session-controls-patterns-label">{sessionControlsT("permission.requested")}</span>
          <For each={props.request.patterns}>
            {(pattern) => <code class="session-controls-pattern">{pattern}</code>}
          </For>
        </div>
      </Show>
      {/* 始终允许写入的是 always 里的通配范围，不是本次 patterns 的单一路径；必须让用户先看见这个范围。 */}
      <Show when={props.request.always.length > 0}>
        <div class="session-controls-patterns" data-slot="always-patterns" data-scope="always">
          <span class="session-controls-patterns-label">{sessionControlsT("permission.alwaysScope")}</span>
          <For each={props.request.always}>
            {(pattern) => <code class="session-controls-pattern">{pattern}</code>}
          </For>
        </div>
      </Show>
      {/* edit/write 的 ask metadata 明确带字符串 diff；只读这个字段，不 stringify 整份 metadata。 */}
      <Show when={proposedDiff(props.request.metadata)}>
        {(value) => <ProposedDiff diff={value()} />}
      </Show>
      <Show when={props.error}>
        {(message) => (
          <p class="session-controls-error" data-slot="request-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <div class="session-controls-actions">
        <button
          type="button"
          class="session-controls-button"
          data-action="permission-reject"
          aria-keyshortcuts="Escape"
          disabled={props.busy}
          onClick={singleActivation(() => props.onDecide("reject"))}
        >
          {sessionControlsT("permission.reject")}<kbd>Esc</kbd>
        </button>
        {/* 没有可持久化的 always 范围时不提供「始终允许」，避免用户误以为只放行本次路径。 */}
        <Show when={props.request.always.length > 0}>
          <button
            type="button"
            class="session-controls-button"
            data-action="permission-always"
            aria-keyshortcuts={shortcutAria(alwaysKey)}
            data-v2-tooltip={sessionControlsT("permission.focusAlways")}
            disabled={props.busy}
            onClick={singleActivation(() => props.onDecide("always"))}
          >
            {sessionControlsT("permission.always")}<kbd>{shortcutLabel(alwaysKey)}</kbd>
          </button>
        </Show>
        <button
          type="button"
          class="session-controls-button"
          data-action="permission-once"
          aria-keyshortcuts={shortcutAria(onceKey())}
          data-tone="primary"
          disabled={props.busy}
          onClick={singleActivation(() => props.onDecide("once"))}
        >
          {sessionControlsT("permission.once")}<kbd>{shortcutLabel(onceKey())}</kbd>
        </button>
      </div>
    </article>
  )
}

// edit/write 的 metadata.diff 是服务端产出的 unified diff 字符串；其余字段一律不展开。
function proposedDiff(metadata: PermissionRequest["metadata"]): string | undefined {
  const value = metadata?.diff
  return typeof value === "string" && value.trim().length > 0 ? value : undefined
}

function ProposedDiff(props: { diff: string }) {
  const [open, setOpen] = createSignal(false)
  return (
    <div class="session-controls-diff" data-slot="diff">
      <button
        type="button"
        class="session-controls-diff-toggle"
        data-slot="diff-toggle"
        aria-expanded={open()}
        onClick={() => setOpen((value) => !value)}
      >
        {open() ? sessionControlsT("permission.diffHide") : sessionControlsT("permission.diffShow")}
      </button>
      {/* 展开才切分并挂载正文；折叠状态不生成行数组，也不把整份 diff 塞进 DOM。 */}
      <Show when={open()}>
        <DiffBody diff={props.diff} />
      </Show>
    </div>
  )
}

function DiffBody(props: { diff: string }) {
  const lines = createMemo(() => props.diff.split("\n"))
  const shown = createMemo(() => lines().slice(0, DIFF_MAX_LINES))
  return (
    <>
      <pre class="session-controls-diff-body" data-slot="diff-body">
        {shown().join("\n")}
      </pre>
      <Show when={lines().length > DIFF_MAX_LINES}>
        <p class="session-controls-hint" data-slot="diff-limit">
          {sessionControlsT("permission.diffLimit", { lines: DIFF_MAX_LINES })}
        </p>
      </Show>
    </>
  )
}

type QuestionUi = { tab: number; answers: string[][]; custom: string[]; skipped: boolean[] }

function QuestionCard(props: {
  request: QuestionRequest
  draftScope: QuestionDraftScope
  subagent?: string
  busy: boolean
  error: string | undefined
  onReply: (answers: QuestionAnswer[]) => void
  onReject: () => void
}) {
  const blank = (): QuestionUi => {
    const count = props.request.questions.length
    return {
      tab: 0,
      answers: Array.from({ length: count }, () => [] as string[]),
      custom: Array.from({ length: count }, () => ""),
      skipped: Array.from({ length: count }, () => false),
    }
  }
  const fingerprint = createMemo(() => questionFingerprint(props.request.questions))
  const initial = readQuestionDraft(props.draftScope, fingerprint())
  const [ui, setUi] = createStore<QuestionUi>(
    initial
      ? { tab: initial.tab, answers: initial.answers, custom: initial.custom, skipped: initial.skipped }
      : blank(),
  )

  // 同一 requestID 的题目内容变化视为另一组问题：按新指纹重新装载，旧草稿读取时已失效。
  createEffect(
    on(
      fingerprint,
      (next, previous) => {
        if (previous === undefined || next === previous) return
        setUi(readQuestionDraft(props.draftScope, next) ?? blank())
      },
      { defer: true },
    ),
  )

  // 每次选择、自定义文字、切题或跳过都写同一份轻量记录；回到空白时删除。
  createEffect(() => {
    const draft = {
      fingerprint: fingerprint(),
      tab: ui.tab,
      answers: ui.answers.map((item) => [...item]),
      custom: ui.custom.map((item) => item),
      skipped: ui.skipped.map((item) => item === true),
    }
    if (isBlankQuestionDraft(draft)) discardQuestionDraft(props.draftScope)
    else writeQuestionDraft(props.draftScope, draft)
  })

  const questions = () => props.request.questions
  const question = () => questions()[ui.tab]
  const multi = () => question()?.multiple === true
  const picked = (label: string) => (ui.answers[ui.tab] ?? []).includes(label)
  const customValue = () => ui.custom[ui.tab] ?? ""
  const skipped = (index: number) => ui.skipped[index] === true
  const isLast = () => ui.tab >= questions().length - 1
  let questionBody: HTMLDivElement | undefined
  createEffect(on([() => ui.tab, fingerprint], () => {
    if (questionBody) questionBody.scrollTop = 0
  }, { defer: true }))

  function choose(label: string) {
    if (props.busy) return
    if (skipped(ui.tab)) setUi("skipped", ui.tab, false)
    if (multi()) {
      setUi("answers", ui.tab, (selected = []) =>
        selected.includes(label) ? selected.filter((item) => item !== label) : [...selected, label],
      )
      return
    }
    setUi("answers", ui.tab, [label])
    // 单选下选项与自定义回答互斥，避免把两个答案一起交给模型。
    setUi("custom", ui.tab, "")
    if (!isLast()) advance()
  }

  function advance() {
    const restore = questionBody?.closest("article")?.contains(document.activeElement)
    setUi("tab", Math.min(ui.tab + 1, questions().length - 1))
    if (restore) queueMicrotask(() => {
      if (!questionBody?.isConnected || (document.activeElement !== document.body &&
        !questionBody.closest("article")?.contains(document.activeElement))) return
      const option = questionBody.querySelector<HTMLElement>('[aria-checked="true"]') ??
        questionBody.querySelector<HTMLElement>('[data-slot="question-option"], textarea')
      ;(option ?? questionBody).focus({ preventScroll: true })
    })
  }

  function questionKey(event: KeyboardEvent) {
    if (!canDispatch(event) || props.busy || overlayOpen()) return
    const target = event.target
    if (!(target instanceof HTMLElement)) return
    if (matchKeybind(parseKeybind("mod+enter"), event)) {
      event.preventDefault()
      if (isLast()) submit()
      else advance()
      return
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || target.matches("textarea")) return
    if (event.key === "Escape") {
      event.preventDefault()
      props.onReject()
      return
    }
    const tabs = target.matches('[role="tab"]')
    if (!tabs && !target.matches('[data-slot="question-option"], [data-slot="question-body"]')) return
    const list = Array.from(questionBody?.querySelectorAll<HTMLElement>(tabs ? '[role="tab"]' : '[data-slot="question-option"]') ?? [])
    const current = list.indexOf(target)
    const key = event.key
    const index = key === "Home" ? 0 : key === "End" ? list.length - 1 :
      key === "ArrowDown" || key === "ArrowRight" ? current + 1 :
      key === "ArrowUp" || key === "ArrowLeft" ? current - 1 : undefined
    if (index === undefined || !list.length) return
    event.preventDefault()
    const next = list[(index + list.length) % list.length]!
    next.focus()
    if (tabs) next.click()
  }

  function editCustom(value: string) {
    if (skipped(ui.tab)) setUi("skipped", ui.tab, false)
    setUi("custom", ui.tab, value)
    if (!multi() && value.trim()) setUi("answers", ui.tab, [])
  }

  function toggleSkip() {
    if (props.busy) return
    const index = ui.tab
    if (ui.skipped[index]) {
      setUi("skipped", index, false)
      return
    }
    // 显式跳过会清掉这题的临时选择与文字，提交时只发送合法空答案。
    setUi("skipped", index, true)
    setUi("answers", index, [])
    setUi("custom", index, "")
  }

  function answerAt(index: number): QuestionAnswer {
    const item = questions()[index]
    if (!item || skipped(index)) return []
    const selected = ui.answers[index] ?? []
    const custom = item.custom === false ? "" : (ui.custom[index] ?? "").trim()
    if (item.multiple === true) {
      const answers = [...selected]
      if (custom && !answers.includes(custom)) answers.push(custom)
      return answers
    }
    const answer = selected[0] ?? custom
    return answer ? [answer] : []
  }

  const answered = (index: number) => answerAt(index).length > 0
  const unanswered = () => questions().filter((_, index) => !answered(index) && !skipped(index)).length

  function collect(): QuestionAnswer[] {
    return questions().map((_, index) => answerAt(index))
  }

  function submit() {
    // 未答且未显式跳过的题不能被静默当成空答案提交。
    if (props.busy || unanswered() > 0) return
    props.onReply(collect())
  }

  function statusLabel(index: number) {
    if (skipped(index)) return sessionControlsT("question.skipped")
    return answered(index) ? sessionControlsT("question.answered") : sessionControlsT("question.unanswered")
  }

  return (
    <article onKeyDown={questionKey} tabIndex={-1} class="session-controls-card" data-slot="question" data-request-id={props.request.id}>
      <header class="session-controls-head">
        <h3 class="session-controls-title">{sessionControlsT("question.title")}</h3>
        <SubagentBadge label={props.subagent} />
        <Show when={questions().length > 1}>
          <span class="session-controls-progress">
            {sessionControlsT("question.progress", { current: ui.tab + 1, total: questions().length })}
          </span>
        </Show>
      </header>
      <div
        class="session-controls-question-body"
        data-slot="question-body"
        role="region"
        aria-label={question()?.header || sessionControlsT("question.title")}
        tabIndex={0}
        ref={questionBody}
      >
        <Show when={questions().length > 1}>
          <div class="session-controls-tabs" role="tablist">
            <For each={questions()}>
              {(item, index) => (
                <button
                  type="button"
                  role="tab"
                  class="session-controls-tab"
                  data-slot="question-tab"
                  data-active={ui.tab === index()}
                  data-state={skipped(index()) ? "skipped" : answered(index()) ? "answered" : "unanswered"}
                  aria-selected={ui.tab === index()}
                  aria-label={`${item.header || String(index() + 1)} — ${statusLabel(index())}`}
                  data-v2-tooltip={statusLabel(index())}
                  onClick={() => setUi("tab", index())}
                >
                  {item.header || String(index() + 1)}
                </button>
              )}
            </For>
          </div>
        </Show>
        <Show when={question()}>
          {(item) => (
            <>
              <p class="session-controls-question">{item().question}</p>
              <Show when={item().multiple === true}>
                <p class="session-controls-hint">{sessionControlsT("question.multiple")}</p>
              </Show>
              <div class="session-controls-options" role="group">
                <For each={item().options}>
                  {(option) => (
                    <button
                      type="button"
                      class="session-controls-option"
                      data-slot="question-option"
                      data-picked={picked(option.label)}
                      role={item().multiple ? "checkbox" : "radio"}
                      aria-checked={picked(option.label)}
                      disabled={props.busy}
                      onClick={singleActivation(() => choose(option.label))}
                    >
                      <span class="session-controls-option-label">{option.label}</span>
                      <Show when={option.description}>
                        <span class="session-controls-option-detail">{option.description}</span>
                      </Show>
                    </button>
                  )}
                </For>
              </div>
              <Show when={item().custom !== false}>
                <label class="session-controls-custom">
                  <span class="session-controls-custom-label">{sessionControlsT("question.custom")}</span>
                  <textarea
                    class="session-controls-custom-input"
                    data-slot="question-custom"
                    rows={2}
                    placeholder={sessionControlsT("question.customPlaceholder")}
                    disabled={props.busy}
                    value={customValue()}
                    onInput={(event) => editCustom(event.currentTarget.value)}
                  />
                </label>
              </Show>
            </>
          )}
        </Show>
        <Show when={skipped(ui.tab)}>
          <p class="session-controls-hint" data-slot="question-skip-note">
            {sessionControlsT("question.skipHint")}
          </p>
        </Show>
        <Show when={props.error}>
          {(message) => (
            <p class="session-controls-error" data-slot="request-error" role="alert">
              {message()}
            </p>
          )}
        </Show>
      </div>
      <footer class="session-controls-question-footer" data-slot="question-footer">
        <Show when={questions().length > 1 && unanswered() > 0}>
          <p class="session-controls-hint" data-slot="question-pending">
            {sessionControlsT("question.pending", { count: unanswered() })}
          </p>
        </Show>
        <div class="session-controls-actions">
          <button
            type="button"
            class="session-controls-button"
            data-action="question-reject"
            disabled={props.busy}
            onClick={singleActivation(() => props.onReject())}
          >
            {sessionControlsT("question.reject")}
          </button>
          <button
            type="button"
            class="session-controls-button"
            data-action="question-skip"
            disabled={props.busy}
            onClick={singleActivation(() => toggleSkip())}
          >
            {skipped(ui.tab) ? sessionControlsT("question.unskip") : sessionControlsT("question.skip")}
          </button>
          <Show
            when={isLast()}
            fallback={
              <button
                type="button"
                class="session-controls-button"
                data-action="question-next"
                disabled={props.busy}
                onClick={singleActivation(advance)}
              >
                {sessionControlsT("question.next")}<kbd>{shortcutLabel("mod+enter")}</kbd>
              </button>
            }
          >
            <button
              type="button"
              class="session-controls-button"
              data-action="question-reply"
              data-tone="primary"
              disabled={props.busy || unanswered() > 0}
              onClick={singleActivation(() => submit())}
            >
              {questions().length > 1 ? sessionControlsT("question.submitAll") : sessionControlsT("question.reply")}<kbd>{shortcutLabel("mod+enter")}</kbd>
            </button>
          </Show>
        </div>
      </footer>
    </article>
  )
}
