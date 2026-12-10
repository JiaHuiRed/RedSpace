import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { MarkedProvider } from "@redcode-ai/ui/context/marked"
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import { errorMessage } from "@/utils/session-helpers"
import { createSessionFeed, type SessionEventSource } from "./session-feed"
import { SessionMessageContent } from "./session-content"
import { createSoulAssistant } from "./session-soul-assistant"
import { guiV2Locale, t } from "./strings"
import { matchesSendShortcut, shortcutAria, workspaceSendBinding } from "./workspace-shortcuts"
import "./session-content.css"
import "./child-session.css"

export { childSessionID } from "./child-session-id"

// GUI V2 右栏的真实子代理会话：
// - 打开前先用 session.get / children 证明这是当前父会话、同项目、真实登记的子会话；
//   isolated 子代理的目录只取 session.get 返回值，不从工具输出或 worktree 元数据拼路径。
// - 阅读复用 createSessionFeed（宿主提供的单条 SSE）和 SessionMessageContent；翻旧页按需。
// - 子任务输入只走 V1 的 background.steer 合同：仅运行中的后台任务可补充；已结束、
//   Explore 或前台任务不会被当成自由 prompt 重启。结果未知时保留 requestID、不自动重发。
// 计划见 docs/plans/2026-12-04-gui-v2.md 与离线稿 gui-v2-workbench-session.html 的右栏。

export type ChildSessionPaneProps = {
  client: OpencodeClient
  serverKey: string
  // 父会话所在目录：用于校验父子归属与查询后台任务，不作为子会话目录使用。
  directory: string
  parentID: string
  childID: string
  source: SessionEventSource
  networkGeneration?: number
}

const STEER_MESSAGE_MAX_BYTES = 16_384
const JOB_POLL_MS = 2000
const AT_BOTTOM_PX = 24
const DRAFT_PREFIX = "RedCode.gui-v2.child-session.draft.v1"

const local = {
  en: {
    invalid: "This task doesn't belong to the current conversation.",
    verifyError: "Couldn't verify this task session.",
    runRunning: "Running",
    runIdle: "Not running",
    runChecking: "Checking task state…",
    runUnknown: "Task state unavailable",
    runEndedCompleted: "Ended · completed",
    runEndedError: "Ended · failed",
    runEndedCancelled: "Ended · cancelled",
    runEnded: "Ended",
    refresh: "Refresh",
    empty: "No messages in this task yet.",
    steerTitle: "Guidance for this task",
    steerPlaceholder: "Add guidance for the next safe step…",
    steerHint: "Applied at the next safe step; it doesn't interrupt a running tool.",
    steerSend: "Send guidance",
    steerRetry: "Retry send",
    steerSending: "Sending…",
    steerBlank: "Write something first.",
    steerTooLong: "Guidance is limited to 16,384 bytes.",
    steerEnded: "This task isn't running, so the guidance wasn't sent. It won't be restarted automatically.",
    exploreEnded: "Explore can't be resumed. Dispatch a new task instead.",
    steerBackgroundOnly:
      "Guidance is only accepted while this task runs as a background task. This task won't be restarted.",
    steerCheckingHint: "Checking whether this task can accept guidance…",
    steerUnknownHint: "Couldn't confirm the task state; the server will check when you send.",
    steerQueued: "Queued: delivered at the next safe step without interrupting a running tool.",
    steerDelivered: "Delivered: this only confirms delivery, not that the model understood or finished it.",
    steerNotDelivered: "Not delivered: the task stopped before this guidance reached it.",
    steerUnknownResult:
      "The send result is unknown. Nothing was resent automatically. Check the task history before retrying; retry reuses the same request id.",
    steerError: "Couldn't send guidance.",
    dismissUnknown: "Dismiss",
    restoreGuidance: "Put back in the editor",
    sentLabel: "Last guidance",
  },
  zh: {
    invalid: "这条任务不属于当前对话。",
    verifyError: "无法确认这条任务会话。",
    runRunning: "运行中",
    runIdle: "未运行",
    runChecking: "正在确认任务状态…",
    runUnknown: "任务状态不可用",
    runEndedCompleted: "已结束 · 完成",
    runEndedError: "已结束 · 失败",
    runEndedCancelled: "已结束 · 已取消",
    runEnded: "已结束",
    refresh: "刷新",
    empty: "这条任务还没有消息。",
    steerTitle: "补充给这条任务",
    steerPlaceholder: "在下一个安全执行点补充要求…",
    steerHint: "在下一个安全执行点生效，不会打断正在运行的工具。",
    steerSend: "发送补充",
    steerRetry: "重试发送",
    steerSending: "发送中…",
    steerBlank: "先写点内容。",
    steerTooLong: "补充要求最多 16,384 字节。",
    steerEnded: "任务已不在运行，补充没有发出；不会自动重启或续跑。",
    exploreEnded: "Explore 任务不能续跑，需要重新派发一个任务。",
    steerBackgroundOnly: "只有运行中的后台任务能接收补充；这里的输入不会重启任务。",
    steerCheckingHint: "正在确认任务能否接收补充…",
    steerUnknownHint: "暂时无法确认任务状态；发送时由服务端最终判定。",
    steerQueued: "已排队：在下一个安全执行点送达，不会打断正在运行的工具。",
    steerDelivered: "已送达：只代表投递成功，不代表模型已理解或执行完成。",
    steerNotDelivered: "未送达：任务在这条补充送达前已停止。",
    steerUnknownResult: "发送结果未知，没有自动重发。请先核对任务记录；重试会沿用同一个 request id。",
    steerError: "补充发送失败。",
    dismissUnknown: "知道了",
    restoreGuidance: "放回编辑框",
    sentLabel: "上次补充",
  },
  ja: {
    invalid: "このタスクは現在の会話の子セッションではありません。",
    verifyError: "このタスクのセッションを確認できませんでした。",
    runRunning: "実行中",
    runIdle: "停止中",
    runChecking: "タスク状態を確認中…",
    runUnknown: "タスク状態を取得できません",
    runEndedCompleted: "終了 · 完了",
    runEndedError: "終了 · 失敗",
    runEndedCancelled: "終了 · キャンセル",
    runEnded: "終了",
    refresh: "更新",
    empty: "このタスクにはまだメッセージがありません。",
    steerTitle: "このタスクへの補足",
    steerPlaceholder: "次の安全な実行点で補足する…",
    steerHint: "次の安全な実行点で反映され、実行中のツールは中断しません。",
    steerSend: "補足を送信",
    steerRetry: "再送信",
    steerSending: "送信中…",
    steerBlank: "内容を入力してください。",
    steerTooLong: "補足は 16,384 バイトまでです。",
    steerEnded: "タスクは実行中ではないため、補足は送信されません。自動で再開・再実行はしません。",
    exploreEnded: "Explore タスクは再開できません。新しいタスクを出してください。",
    steerBackgroundOnly: "補足できるのは実行中のバックグラウンドタスクだけです。このタスクは再実行しません。",
    steerCheckingHint: "このタスクが補足を受け付けられるか確認中…",
    steerUnknownHint: "タスク状態を確認できません。送信時にサーバーが最終判定します。",
    steerQueued: "キュー済み：次の安全な実行点で届きます。実行中のツールは中断しません。",
    steerDelivered: "配信済み：配信のみの確認で、モデルが理解・完了したことの証明ではありません。",
    steerNotDelivered: "未配信：この補足が届く前にタスクが停止しました。",
    steerUnknownResult:
      "送信結果は不明です。自動再送はしていません。タスク履歴を確認してから再試行してください。再試行は同じ request id を使います。",
    steerError: "補足を送信できませんでした。",
    dismissUnknown: "閉じる",
    restoreGuidance: "エディターに戻す",
    sentLabel: "前回の補足",
  },
} satisfies Record<typeof guiV2Locale, Record<string, string>>

function text(key: keyof (typeof local)["en"]) {
  return local[guiV2Locale][key]
}

// SDK 把 4xx 的状态放在 cause.status；没有状态（网络、超时、断流）都算结果未知。
function responseStatus(error: unknown) {
  if (!error || typeof error !== "object" || !("cause" in error)) return
  const cause = (error as { cause?: unknown }).cause
  if (!cause || typeof cause !== "object" || !("status" in cause)) return
  const status = (cause as { status?: unknown }).status
  return typeof status === "number" ? status : undefined
}

function definitiveRejection(status: number | undefined) {
  return status === 400 || status === 401 || status === 403 || status === 404 || status === 409
}

type Read<T> = { ok: true; data: T | undefined } | { ok: false; status: number | undefined }

async function read<T>(
  signal: AbortSignal,
  load: (options: { signal: AbortSignal; throwOnError: true }) => Promise<{ data?: T }>,
): Promise<Read<T>> {
  try {
    const result = await load({ signal, throwOnError: true })
    return { ok: true, data: result.data }
  } catch (error) {
    return { ok: false, status: responseStatus(error) }
  }
}

type Verification =
  | { status: "loading" }
  | { status: "ready"; parent: Session; child: Session }
  | { status: "invalid" }
  | { status: "error" }

function VerificationState(props: { state: Verification; onRetry: () => void }) {
  return (
    <Show
      when={props.state.status === "loading"}
      fallback={
        <div class="child-session-state" data-state="error" role="alert">
          <p>{props.state.status === "invalid" ? text("invalid") : text("verifyError")}</p>
          <Show when={props.state.status === "error"}>
            <button type="button" class="gui-v2-button" onClick={props.onRetry}>
              {t("retry")}
            </button>
          </Show>
        </div>
      }
    >
      <p class="child-session-state" role="status">
        {t("loading")}
      </p>
    </Show>
  )
}

/**
 * 只在校验通过后挂载：父会话与子会话都来自 session.get，children 证明登记关系。
 * isolated 子代理的 directory 就是这里返回的 worktree；工具输出里的路径不参与。
 */
export function ChildSessionPane(props: ChildSessionPaneProps) {
  const [verification, setVerification] = createSignal<Verification>({ status: "loading" })
  let disposed = false
  let generation = 0
  let controller: AbortController | undefined

  async function verify() {
    const sequence = ++generation
    controller?.abort()
    const run = new AbortController()
    controller = run
    setVerification({ status: "loading" })
    const [parentRead, childRead, childrenRead] = await Promise.all([
      read(run.signal, (options) =>
        props.client.session.get({ directory: props.directory, sessionID: props.parentID }, options),
      ),
      read(run.signal, (options) =>
        props.client.session.get({ directory: props.directory, sessionID: props.childID }, options),
      ),
      read(run.signal, (options) =>
        props.client.session.children({ directory: props.directory, sessionID: props.parentID }, options),
      ),
    ])
    if (disposed || sequence !== generation || run.signal.aborted) return
    if (!parentRead.ok || !childRead.ok || !childrenRead.ok) {
      const failures = [parentRead, childRead, childrenRead].flatMap((item) => (item.ok ? [] : [item.status]))
      const invalid = failures.every((status) => status === 400 || status === 404)
      setVerification({ status: invalid ? "invalid" : "error" })
      return
    }
    const parent = parentRead.data
    const child = childRead.data
    const children = childrenRead.data
    if (!parent?.id || parent.id !== props.parentID || !child?.id || child.id !== props.childID) {
      setVerification({ status: "invalid" })
      return
    }
    if (child.parentID !== props.parentID || !child.projectID || child.projectID !== parent.projectID) {
      setVerification({ status: "invalid" })
      return
    }
    if (!children?.some((item) => item.id === props.childID && item.parentID === props.parentID)) {
      setVerification({ status: "invalid" })
      return
    }
    if (!child.directory?.trim()) {
      setVerification({ status: "invalid" })
      return
    }
    setVerification({ status: "ready", parent, child })
  }

  createEffect(
    on(
      () => [props.client, props.directory, props.parentID, props.childID] as const,
      () => void verify(),
      { defer: false },
    ),
  )

  onCleanup(() => {
    disposed = true
    generation++
    controller?.abort()
  })

  const ready = createMemo(() => {
    const value = verification()
    return value.status === "ready" ? value : undefined
  })

  return (
    <section
      data-component="child-session"
      data-state={verification().status}
      aria-busy={verification().status === "loading"}
    >
      <Show when={ready()} keyed fallback={<VerificationState state={verification()} onRetry={() => void verify()} />}>
        {(value) => (
          <VerifiedChildSession
            client={props.client}
            serverKey={props.serverKey}
            directory={props.directory}
            parentID={props.parentID}
            child={value.child}
            source={props.source}
            networkGeneration={props.networkGeneration}
          />
        )}
      </Show>
    </section>
  )
}

type VerifiedChildSessionProps = {
  client: OpencodeClient
  serverKey: string
  directory: string
  parentID: string
  child: Session
  source: SessionEventSource
  networkGeneration?: number
}

type Delivery = "queued" | "delivered"

type SentReceipt = { text: string; messageID: string; state: Delivery }

type StoredDraft = {
  text: string
  // 服务端幂等键：同一正文重试沿用原 ID；正文改了才换新 ID。
  requestID: string
  requestText?: string
  // 已发出但结果未知（断网、超时、关闭时请求在途）：保留 ID，不自动重发。
  pending?: true
  sent?: SentReceipt
}

type JobState =
  | { status: "loading" }
  | { status: "ready"; running: boolean; job?: { status: "running" | "completed" | "error" | "cancelled"; title?: string } }
  | { status: "error" }

function newRequestID() {
  return crypto.randomUUID()
}

function draftKey(serverKey: string, directory: string, parentID: string, childID: string) {
  return `${DRAFT_PREFIX}:${JSON.stringify([serverKey, pathKey(directory), parentID, childID])}`
}

function freshDraft(): StoredDraft {
  return { text: "", requestID: newRequestID() }
}

function readDraft(key: string): StoredDraft {
  if (typeof localStorage === "undefined") return freshDraft()
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return freshDraft()
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object") return freshDraft()
    const record = value as Record<string, unknown>
    const storedText = typeof record.text === "string" ? record.text : ""
    const requestID =
      typeof record.requestID === "string" && record.requestID.trim() ? record.requestID : newRequestID()
    const requestText = typeof record.requestText === "string" ? record.requestText : undefined
    const pending = record.pending === true ? (true as const) : undefined
    const rawSent = record.sent
    const sent =
      rawSent && typeof rawSent === "object"
        ? (() => {
            const item = rawSent as Record<string, unknown>
            const sentText = typeof item.text === "string" ? item.text : undefined
            const messageID = typeof item.messageID === "string" ? item.messageID : undefined
            const state: Delivery | undefined =
              item.state === "queued" ? "queued" : item.state === "delivered" ? "delivered" : undefined
            return sentText !== undefined && messageID && state ? { text: sentText, messageID, state } : undefined
          })()
        : undefined
    return {
      text: storedText,
      requestID,
      ...(requestText !== undefined ? { requestText } : {}),
      ...(pending ? { pending } : {}),
      ...(sent ? { sent } : {}),
    }
  } catch {
    // 损坏的本地记录只影响恢复草稿，不阻塞这条真实会话。
    return freshDraft()
  }
}

/**
 * 子任务补充：只读 background.list 判定是否仍有可接收补充的运行中后台任务，
 * 发送走 background.steer；不调用 session.prompt，不会把已完成/Explore 当新任务重启。
 */
function VerifiedChildSession(props: VerifiedChildSessionProps) {
  const [following, setFollowing] = createSignal(true)
  const assistant = createSoulAssistant(() => props.client, () => props.child.soul)
  const feed = createSessionFeed(props.client, props.child.directory, props.child.id, {
    following,
    source: props.source,
    networkGeneration: () => props.networkGeneration,
  })
  const key = draftKey(props.serverKey, props.directory, props.parentID, props.child.id)
  const [draft, setDraft] = createStore<StoredDraft>(readDraft(key))
  const [job, setJob] = createSignal<JobState>({ status: "loading" })
  const [live, setLive] = createSignal<"running" | "idle" | undefined>()
  const [sending, setSending] = createSignal(false)
  const [failure, setFailure] = createSignal<{ message: string; unknown: boolean } | undefined>()
  const [latestFailed, setLatestFailed] = createSignal(false)
  let disposed = false
  let latestGeneration = 0
  let viewport: HTMLDivElement | undefined
  let textarea: HTMLTextAreaElement | undefined
  let composing = false

  function saveDraft() {
    if (typeof localStorage === "undefined") return
    try {
      localStorage.setItem(
        key,
        JSON.stringify({
          text: draft.text,
          requestID: draft.requestID,
          requestText: draft.requestText,
          pending: draft.pending,
          sent: draft.sent,
        }),
      )
    } catch {
      // 隐私模式或配额不足：编辑框仍可用，只是跨打开恢复会丢失。
    }
  }

  const bytes = createMemo(() => new TextEncoder().encode(draft.text).length)
  const tooLong = () => bytes() > STEER_MESSAGE_MAX_BYTES
  const blank = () => !draft.text.trim()
  const explore = () => props.child.agent?.trim().toLowerCase() === "explore"
  const jobRunning = () => {
    const state = job()
    return state.status === "ready" ? state.running : undefined
  }
  const canSend = () => !sending() && !blank() && !tooLong() && jobRunning() !== false

  // 子任务本身的状态来自 session.status 事件与后台任务记录；两者都不需要另开流。
  const streaming = createMemo(() => {
    const last = feed.rows.at(-1)
    if (!last || last.info.role !== "assistant") return false
    return typeof last.info.time.completed !== "number"
  })
  type RunState = "running" | "idle" | "ended" | "unknown"
  const runState = createMemo<RunState>(() => {
    const current = live()
    if (current === "running") return "running"
    const state = job()
    if (state.status === "ready") {
      if (state.running) return "running"
      if (state.job) return "ended"
      if (current === "idle") return "idle"
      return streaming() ? "running" : "idle"
    }
    if (current === "idle") return "idle"
    return "unknown"
  })
  const jobLabel = () => {
    const state = job()
    switch (runState()) {
      case "running":
        return text("runRunning")
      case "idle":
        return text("runIdle")
      case "ended": {
        const status = state.status === "ready" ? state.job?.status : undefined
        if (status === "completed") return text("runEndedCompleted")
        if (status === "error") return text("runEndedError")
        if (status === "cancelled") return text("runEndedCancelled")
        return text("runEnded")
      }
      default:
        return state.status === "error" ? text("runUnknown") : text("runChecking")
    }
  }
  const steerHint = () => {
    const state = job()
    if (state.status === "error") return text("steerUnknownHint")
    if (state.status === "loading") return text("steerCheckingHint")
    if (state.running) return text("steerHint")
    if (state.job) return explore() ? text("exploreEnded") : text("steerEnded")
    return text("steerBackgroundOnly")
  }

  // background.list 是补充资格的事实来源。轮询只在确有运行中后台任务时继续：
  // 已完成、没有后台 job 或查询失败时停掉定时器，交给 session.status 事件与重连驱动。
  const jobAbort = new AbortController()
  let jobSequence = 0
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  function stopPolling() {
    if (pollTimer === undefined) return
    clearTimeout(pollTimer)
    pollTimer = undefined
  }
  function schedulePolling() {
    if (disposed || pollTimer !== undefined) return
    pollTimer = setTimeout(() => {
      pollTimer = undefined
      void refreshJob()
    }, JOB_POLL_MS)
  }
  async function refreshJob(): Promise<boolean | undefined> {
    const sequence = ++jobSequence
    try {
      const result = await props.client.background.list(
        { directory: props.directory },
        { signal: jobAbort.signal, throwOnError: true },
      )
      if (disposed || sequence !== jobSequence) return undefined
      if (!result.data) {
        setJob({ status: "error" })
        stopPolling()
        return undefined
      }
      const found = result.data.find((item) => item.type === "task" && item.sessionID === props.child.id)
      const running = found?.status === "running"
      setJob({
        status: "ready",
        running,
        ...(found ? { job: { status: found.status, ...(found.title ? { title: found.title } : {}) } } : {}),
      })
      if (running) schedulePolling()
      else stopPolling()
      return running
    } catch {
      if (disposed || sequence !== jobSequence) return undefined
      setJob({ status: "error" })
      stopPolling()
      return undefined
    }
  }

  void refreshJob()
  const stopStatus = feed.subscribe((event) => {
    if (event.type !== "session.status" || event.properties.sessionID !== props.child.id) return
    const next = event.properties.status.type === "idle" ? "idle" : "running"
    const previous = live()
    setLive(next)
    // 状态边沿只读一次任务表：结束时可更新回执，未在轮询时也能发现新的后台任务。
    if (next === "idle" || (previous !== "running" && jobRunning() !== true)) void refreshJob()
  })
  const stopConnected = feed.subscribeConnected?.(() => void refreshJob())
  onCleanup(() => {
    disposed = true
    stopPolling()
    jobAbort.abort()
    stopStatus()
    saveDraft()
  })
  if (stopConnected) onCleanup(stopConnected)

  // 结果未知时先恢复事实：子消息里带 task_steer.request_id，命中即证明已落库，
  // 用真实 delivery 结束 pending；找不到才保留待确认提示，绝不自动重发。
  createEffect(() => {
    if (feed.status !== "ready" || !draft.pending) return
    const requestID = draft.requestID
    const requestText = draft.requestText
    if (!requestID || requestText === undefined) return
    for (const row of feed.rows) {
      if (row.info.role !== "user") continue
      const hit = row.parts.some((part) => {
        if (part.type !== "text") return false
        const steer = part.metadata?.task_steer
        if (!steer || typeof steer !== "object") return false
        const value = steer as Record<string, unknown>
        return (
          value.request_id === requestID && value.parent_session_id === props.parentID && value.source === "user"
        )
      })
      if (!hit) continue
      const messageID = row.info.id
      const state: Delivery = row.info.delivery === "delivered" ? "delivered" : "queued"
      batch(() => {
        setDraft("pending", undefined)
        if (draft.text === requestText) setDraft("text", "")
        setDraft("sent", {
          text: requestText,
          messageID,
          state,
        })
      })
      saveDraft()
      return
    }
  })

  // 回执以持久化消息的 delivery 为准；消息滚出窗口时保留服务端最后一次回执。
  const delivery = createMemo<Delivery | undefined>(() => {
    const receipt = draft.sent
    if (!receipt) return undefined
    const row = feed.rows.find((item) => item.info.id === receipt.messageID)
    if (row?.info.role === "user") return row.info.delivery === "delivered" ? "delivered" : "queued"
    return receipt.state
  })
  // 消息滚出窗口后仍保留最后一次真实投递状态，避免回执退回旧的 queued。
  createEffect(() => {
    const receipt = draft.sent
    const current = delivery()
    if (!receipt || !current || receipt.state === current) return
    setDraft("sent", { ...receipt, state: current })
    saveDraft()
  })
  const receiptLabel = () => {
    const state = delivery()
    if (!state) return ""
    if (state === "delivered") return text("steerDelivered")
    if (runState() === "ended" || runState() === "idle") return text("steerNotDelivered")
    return text("steerQueued")
  }
  const undelivered = () => delivery() === "queued" && (runState() === "ended" || runState() === "idle")

  let lastTop = 0
  function scrollToBottom() {
    if (!viewport || disposed || !following() || feed.newer) return
    viewport.scrollTop = viewport.scrollHeight
    lastTop = viewport.scrollTop
  }

  // 正文和视口都可能在消息数量不变时重新排版。
  let observer: ResizeObserver | undefined
  function observeContent(element: HTMLDivElement) {
    observer?.disconnect()
    if (!viewport || typeof ResizeObserver === "undefined") return
    observer = new ResizeObserver(scrollToBottom)
    observer.observe(element)
    observer.observe(viewport)
  }
  onCleanup(() => observer?.disconnect())

  createEffect(
    on(
      () => [feed.status, feed.rows.length, feed.newer] as const,
      ([status]) => {
        if (status === "ready") queueMicrotask(scrollToBottom)
      },
    ),
  )

  function onScroll() {
    if (!viewport) return
    const top = viewport.scrollTop
    const atBottom = viewport.scrollHeight - top - viewport.clientHeight <= AT_BOTTOM_PX
    if (atBottom && !feed.newer) {
      setFollowing(true)
      setLatestFailed(false)
    } else if (top < lastTop - 1) {
      // 高度变大不等于用户上翻。只在实际向上滚动时脱离尾部。
      setFollowing(false)
    }
    lastTop = top
  }

  function onWheel(event: WheelEvent) {
    if (!viewport || event.deltaY >= 0 || viewport.scrollTop <= 0) return
    setFollowing(false)
  }

  // 当前窗口含末页时无需请求；若旧页正在加载，请先取消它的窗口意图。
  async function jumpLatest() {
    const generation = ++latestGeneration
    setLatestFailed(false)
    try {
      if (feed.newer || feed.loadingOlder) await feed.loadLatest()
    } catch (error) {
      if (disposed || generation !== latestGeneration) return
      if (error instanceof DOMException && error.name === "AbortError") return
      setLatestFailed(true)
      return
    }
    if (disposed || generation !== latestGeneration) return
    setFollowing(true)
    queueMicrotask(scrollToBottom)
  }

  // 重连或补充读取恢复后，上一次失败不应一直占着同一位置。
  createEffect(
    on(
      () => feed.status,
      (status, previous) => {
        if (status === "ready" && previous !== undefined && previous !== "ready") setLatestFailed(false)
      },
      { defer: true },
    ),
  )

  async function send() {
    if (sending()) return
    const content = draft.text
    if (!content.trim()) {
      setFailure({ message: text("steerBlank"), unknown: false })
      return
    }
    if (new TextEncoder().encode(content).length > STEER_MESSAGE_MAX_BYTES) {
      setFailure({ message: text("steerTooLong"), unknown: false })
      return
    }
    const requestID = draft.requestText === content && draft.requestID ? draft.requestID : newRequestID()
    // 发前先落盘幂等键：关闭、断网或超时后重试都沿用同一条请求。
    batch(() => {
      setDraft("requestID", requestID)
      setDraft("requestText", content)
      setDraft("pending", true)
    })
    saveDraft()
    setFailure(undefined)
    setSending(true)
    try {
      const running = await refreshJob()
      if (disposed) return
      if (running === false) {
        setDraft("pending", undefined)
        saveDraft()
        setFailure({ message: explore() ? text("exploreEnded") : text("steerEnded"), unknown: false })
        return
      }
      const result = await props.client.background.steer(
        {
          sessionID: props.child.id,
          message: content,
          requestID,
          directory: props.directory,
        },
        { throwOnError: true },
      )
      if (disposed) return
      const receipt = result.data
      if (!receipt?.messageID || !receipt.state) {
        // 200 但回执不完整：同样按未知处理，保留 pending 等 feed 对账。
        return
      }
      batch(() => {
        setDraft("pending", undefined)
        setDraft("requestID", newRequestID())
        setDraft("requestText", undefined)
        if (draft.text === content) setDraft("text", "")
        setDraft("sent", { text: content, messageID: receipt.messageID, state: receipt.state })
      })
      saveDraft()
    } catch (error) {
      if (disposed) return
      const status = responseStatus(error)
      if (definitiveRejection(status)) {
        setDraft("pending", undefined)
        saveDraft()
        const detail = errorMessage(error, "")
        setFailure({
          message: detail ? `${text("steerError")} ${detail}` : text("steerError"),
          unknown: false,
        })
      }
      // 其余错误保持 pending：结果未知，提示用户核对后再显式重试，不自动发。
    } finally {
      if (!disposed) setSending(false)
    }
  }

  function dismissUnknown() {
    setDraft("pending", undefined)
    setFailure(undefined)
    saveDraft()
  }

  function restoreGuidance() {
    const receipt = draft.sent
    if (!receipt || draft.text.trim()) return
    setDraft("text", receipt.text)
    saveDraft()
    textarea?.focus({ preventScroll: true })
  }

  return (
    <>
      <div class="child-session-status" data-state={runState()}>
        <span class="child-session-dot" data-state={runState()} aria-hidden="true" />
        <span role="status">{jobLabel()}</span>
        <Show when={job().status === "error"}>
          <button type="button" class="gui-v2-button" onClick={() => void refreshJob()}>
            {text("refresh")}
          </button>
        </Show>
        <span class="child-session-hint">{steerHint()}</span>
      </div>
      <div class="child-session-transcript">
        <div
          class="child-session-log"
          data-slot="log"
          ref={(element) => (viewport = element)}
          tabIndex={0}
          aria-label={t("reader.viewport")}
          data-following={following() && !feed.newer}
          onScroll={onScroll}
          onWheel={onWheel}
        >
          <Show when={feed.status === "loading" && feed.rows.length === 0}>
            <p class="child-session-state" role="status">
              {t("loading")}
            </p>
          </Show>
          <Show when={feed.status === "error"}>
            <div class="child-session-state" data-state="error" role="alert">
              <p>{t("reader.error")}</p>
              <button type="button" class="gui-v2-button" onClick={() => feed.retry()}>
                {t("retry")}
              </button>
            </div>
          </Show>
          <Show when={feed.status === "ready" && feed.rows.length === 0}>
            <p class="child-session-state" data-state="empty">
              {text("empty")}
            </p>
          </Show>
          <Show when={feed.rows.length > 0}>
            <div class="child-session-list" ref={observeContent}>
              <div class="child-session-older-slot">
                <Show when={feed.more}>
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="load-older"
                    disabled={feed.loadingOlder || feed.status !== "ready"}
                    onClick={() => {
                      setFollowing(false)
                      void feed.loadOlder()
                    }}
                  >
                    {feed.loadingOlder ? t("reader.loadingOlder") : t("reader.older")}
                  </button>
                </Show>
              </div>
              <MarkedProvider deferMedia>
                <For each={feed.rows}>
                  {(row) => (
                    <SessionMessageContent
                      row={row}
                      client={props.client}
                      directory={props.child.directory}
                      sessionID={props.child.id}
                      assistant={props.child.soul ? assistant() : undefined}
                    />
                  )}
                </For>
              </MarkedProvider>
            </div>
          </Show>
        </div>
        <Show when={feed.status === "ready" && (latestFailed() || feed.newer || !following())}>
          <div class="child-session-tail">
            <Show
              when={latestFailed()}
              fallback={
                <button type="button" class="child-session-newer" data-action="load-latest" onClick={() => void jumpLatest()}>
                  {t("reader.latest")}
                </button>
              }
            >
              <div class="child-session-feedback child-session-latest-error" data-state="error" role="alert">
                <p>{t("reader.latestError")}</p>
                <button type="button" class="gui-v2-button" data-action="retry-latest" onClick={() => void jumpLatest()}>
                  {t("retry")}
                </button>
              </div>
            </Show>
          </div>
        </Show>
      </div>
      <div class="child-session-compose">
        <Show when={draft.sent}>
          {(receipt) => (
            <div class="child-session-receipt" data-state={delivery()}>
              <p class="child-session-receipt-label">
                {text("sentLabel")} · {receiptLabel()}
              </p>
              <pre class="child-session-receipt-text">{receipt().text}</pre>
              <Show when={undelivered() && !draft.text.trim()}>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="restore-guidance"
                  onClick={restoreGuidance}
                >
                  {text("restoreGuidance")}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <Show when={draft.pending && !sending()}>
          <div class="child-session-feedback" data-state="warning" role="alert">
            <p>{text("steerUnknownResult")}</p>
            <button type="button" class="gui-v2-button" data-action="dismiss-unknown-steer" onClick={dismissUnknown}>
              {text("dismissUnknown")}
            </button>
          </div>
        </Show>
        <Show when={failure()}>
          {(value) => (
            <p class="child-session-feedback" data-state={value().unknown ? "warning" : "error"} role="alert">
              {value().message}
            </p>
          )}
        </Show>
        <textarea
          class="child-session-input"
          data-slot="draft"
          ref={(element) => (textarea = element)}
          rows={2}
          aria-label={text("steerTitle")}
          placeholder={text("steerPlaceholder")}
          value={draft.text}
          disabled={sending()}
          onInput={(event) => {
            setDraft("text", event.currentTarget.value)
            saveDraft()
          }}
          onKeyDown={(event) => {
            if (composing || !matchesSendShortcut(event)) return
            if (!canSend()) return
            event.preventDefault()
            void send()
          }}
          onCompositionStart={() => (composing = true)}
          onCompositionEnd={() => (composing = false)}
        />
        <div class="child-session-actions">
          <span class="child-session-count" data-state={tooLong() ? "error" : undefined}>
            {bytes()} / {STEER_MESSAGE_MAX_BYTES}
          </span>
          <button
            type="button"
            class="gui-v2-button"
            data-action="send-child-guidance"
            aria-keyshortcuts={shortcutAria(workspaceSendBinding())}
            aria-busy={sending()}
            disabled={!canSend()}
            onClick={() => void send()}
          >
            {sending() ? text("steerSending") : draft.pending ? text("steerRetry") : text("steerSend")}
          </button>
        </div>
      </div>
    </>
  )
}
