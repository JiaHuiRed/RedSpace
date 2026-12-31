import { Portal } from "solid-js/web"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { computerDetail } from "./computer-record"
import { constructionLabel } from "./construction-site"
import type {
  ContextSnapshot,
  Goal,
  OpencodeClient,
  Provider,
  Session,
  Todo,
  ToolPart,
} from "@redcode-ai/sdk/v2/client"
import { createSessionContextFormatter } from "@/components/session/session-context-format"
import { modelWithEffort } from "@/utils/model-picker"
import { messageActivityTime } from "@redcode-ai/core/util/message-activity"
import { formatQuotaPercent } from "@redcode-ai/core/util/quota"
import { compactTokens, formatElapsed, formatMs } from "@redcode-ai/core/util/session-format"
import { Icon } from "@redcode-ai/ui/icon"
import { ToolGlyph } from "@redcode-ai/ui/tool-glyph"
import { For, Show, createEffect, createMemo, createSignal, on, onCleanup, onMount, useContext, type JSX } from "solid-js"
import {
  createReaderTurns,
  contextUsageTier,
  formatContextLimit,
  loadReaderProviders,
  readerCumulativeUsage,
  readerContextView,
  readerGoalVisible,
  readerPlanProgress,
  readerQuotaPeak,
  readerRows,
  readerTurnCache,
  readerTurnCost,
  type ReaderContextView,
  type ReaderCost,
  type ReaderTurn,
} from "./reader-insights"
import { readerText, type ReaderInsightsKey } from "./reader-insights.strings"
import type { SessionFeed, SessionFeedRow } from "./session-feed"
import type { ModelSelection } from "./session-model"
import { createSessionQuota, quotaRows, type SessionQuota } from "./session-quota"
import { errorDetail } from "./session-error"
import { SessionSearch, type SessionSearchProps, type SessionSearchLocate } from "./session-search"
import { setPartExpanded, type SessionViewState } from "./session-view"
import { createV2Tooltip } from "./v2-tooltip"
import { guiV2Locale } from "./strings"
import { WorkspaceInspector } from "./workspace-split"
import { readerContextSamples } from "./reader-context-trend"
import "./reader-insights.css"
import "./reader-context-weather.css"

const quotaResetFormat = new Intl.DateTimeFormat(guiV2Locale, {
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
})

/**
 * 这两个组件只消费 reader 已经拿到的窗口与 SDK，不读 V1 全局 store，也不另开 SSE。
 *
 * - ReaderContextUsage：输入框上方工具栏中的用量环。
 * - ReaderCapsules：面板挂在 .session-reader-stage，收起时入口移至会话标题行。
 *   feed 可选，仅用于复用现有事件流更新计划/额度；rows 缺省时直接读 feed.rows。
 */

const formatter = createSessionContextFormatter(guiV2Locale)
const formatTokens = (tokens: number | undefined) => tokens === undefined ? readerText("none") : compactTokens(tokens)

type ReaderFeed = Pick<SessionFeed, "rows" | "subscribe" | "subscribeConnected"> & Partial<Pick<SessionFeed, "newer" | "status">>

export type ReaderContextUsageProps = {
  client: OpencodeClient
  directory: string
  sessionID: string
  rows?: readonly SessionFeedRow[]
  feed?: Pick<SessionFeed, "rows"> & Partial<Pick<SessionFeed, "newer">>
  session?: Session
  selection?: { model?: ModelSelection; variant?: string }
  /** reader 的当前运行态；只影响提示，不把累计账本混进本轮窗口。 */
  busy?: boolean
}

export type ReaderCapsulesProps = {
  serverKey?: string
  titleRow?: HTMLElement
  sideChatOpen?: boolean
  dockFits?: boolean
  client: OpencodeClient
  directory: string
  sessionID: string
  rows?: readonly SessionFeedRow[]
  feed?: ReaderFeed
  quota?: SessionQuota
  providerID?: string
  session?: Session
  busy?: boolean
  onConstruction?: () => void
  /** Mounted lazily once; the reader must release heavy content while active() is false. */
  renderReview?: (active: () => boolean, preview: () => boolean) => JSX.Element
  reviewRequest?: object
  /** 跳转到已加载窗口中的某一轮；不传时退回 DOM 滚动。 */
  onJump?: (messageID: string) => void
  /** 轮次页的全会话搜索：传入后「轮次」标签顶部出现搜索面板，命中交给 reader 定位。 */
  onSearchHit?: SessionSearchLocate
  onSearchPage?: SessionSearchProps["onPage"]
  /** 显式清除或提交新搜索时清掉正文旧高亮；窄窗自动收起不调用。 */
  onClearSearch?: () => void
}

type CapsuleTab = "review" | "context" | "outline" | "plan" | "status"

const CAPSULE_TABS: CapsuleTab[] = ["review", "context", "outline", "plan", "status"]

function wideViewport() {
  if (typeof window === "undefined") return true
  if (typeof window.matchMedia !== "function") return true
  return window.matchMedia("(min-width: 1280px)").matches
}

// SDK 拒绝/断网都映射成 undefined：调用方按“未知”渲染，不把失败当空数组或零。
async function safeRead<T>(call: () => Promise<T>): Promise<T | undefined> {
  try {
    return await call()
  } catch {
    return undefined
  }
}

function contextTone(context: ReaderContextView) {
  const tier = contextUsageTier(context.window, context.autoCompaction)
  return tier === 0 ? "normal" : tier === 1 ? "warning" : tier === 2 ? "high" : "critical"
}

function costText(cost: ReaderCost | undefined) {
  if (!cost) return readerText("none")
  const parts: string[] = []
  if (cost.buckets) parts.push(formatter.costBuckets(cost.buckets))
  if (cost.legacy) parts.push(formatter.cost(cost.legacy.value, cost.legacy.currency))
  return parts.length ? parts.join(" + ") : readerText("none")
}

function todoKey(status: string): ReaderInsightsKey {
  if (status === "in_progress") return "todo.in_progress"
  if (status === "completed") return "todo.completed"
  if (status === "cancelled") return "todo.cancelled"
  return "todo.pending"
}

function goalKey(status: Goal["status"]): ReaderInsightsKey {
  if (status === "done") return "plan.status.done"
  if (status === "cleared") return "plan.status.cleared"
  if (status === "blocked") return "plan.status.blocked"
  if (status === "budget_limited") return "plan.status.budget_limited"
  return "plan.status.active"
}

function toolKey(status: ToolPart["state"]["status"]): ReaderInsightsKey {
  if (status === "running") return "tool.running"
  if (status === "completed") return "tool.completed"
  if (status === "error") return "tool.error"
  return "tool.pending"
}

function toolMark(status: ToolPart["state"]["status"]) {
  if (status === "completed") return "✓"
  if (status === "running") return "◷"
  if (status === "error") return "×"
  return "○"
}

function contextValue(context: ReaderContextView, limitUnknown = false) {
  const window = context.window
  const limit =
    context.limit === undefined
      ? limitUnknown
        ? readerText("context.limitUnknown")
        : undefined
      : formatter.number(context.limit)
  if (window === undefined) return limit === undefined ? readerText("none") : `${readerText("none")} / ${limit}`
  return `${formatter.number(window)}${limit === undefined ? "" : ` / ${limit}`}${
    context.usage === undefined ? "" : ` · ${context.usage.toLocaleString(guiV2Locale)}%`
  }`
}

function dialogDismiss(getRoot: () => HTMLElement | undefined, close: () => void) {
  createEffect(() => {
    const root = getRoot()
    if (!root) return
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.contains(event.target)) close()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !isImeKey(event)) close()
    }
    document.addEventListener("pointerdown", pointer)
    document.addEventListener("keydown", key)
    onCleanup(() => {
      document.removeEventListener("pointerdown", pointer)
      document.removeEventListener("keydown", key)
    })
  })
}

const speedMetrics = [
  ["firstEventMs", "context.firstEvent", "first-event"],
  ["firstOutputMs", "context.firstOutput", "first-output"],
  ["firstTextMs", "context.firstText", "first-text"],
  ["toolMs", "context.toolTime", "tool-time"],
  ["generationMs", "context.generation", "generation-time"],
  ["generationRate", "context.generationRate", "generation-rate"],
  ["stepMs", "context.step", "step-time"],
  ["stepRate", "context.stepRate", "step-rate"],
] as const

/** 输入区的上下文圈：窗口/上限、最近一步的计时，以及需确认的真实压缩。 */
export function ReaderContextUsage(props: ReaderContextUsageProps) {
  const [open, setOpen] = createSignal(false)
  const [confirm, setConfirm] = createSignal(false)
  const [submitting, setSubmitting] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [providers, setProviders] = createSignal<Provider[]>()
  const [catalogState, setCatalogState] = createSignal<"loading" | "ready" | "error">("loading")
  let root: HTMLDivElement | undefined
  let anchor: HTMLButtonElement | undefined
  const [panel, setPanel] = createSignal<HTMLDivElement>()
  createEffect(() => {
    if (!open()) return
    const element = panel()
    const button = anchor
    const frame = root?.closest("main") ?? root?.closest('[data-component="session-reader"]')
    if (!element || !button || !frame) return
    const place = () => {
      const parent = element.offsetParent
      if (!(parent instanceof HTMLElement)) return
      const buttonBox = button.getBoundingClientRect()
      const frameBox = frame.getBoundingClientRect()
      const min = Math.max(0, frameBox.left) + 10
      const max = Math.min(window.innerWidth, frameBox.right) - 10
      const preferred = Math.min(365, Math.max(0, max - min))
      const gutter = Math.floor(buttonBox.left - min - 10)
      const width = gutter >= 208 ? Math.min(gutter, preferred) : preferred
      const left = Math.max(min, Math.min(buttonBox.left - width - 10, max - width))
      element.style.width = width + "px"
      element.style.left = left - parent.getBoundingClientRect().left - parent.clientLeft + "px"
      element.toggleAttribute("data-compact-card", width < 345)
    }
    place()
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(place)
    observer?.observe(frame)
    if (root) observer?.observe(root)
    const stream = root?.closest('[data-component="session-reader"]')?.querySelector(".session-reader-stream")
    if (stream) observer?.observe(stream)
    window.addEventListener("resize", place)
    onCleanup(() => {
      observer?.disconnect()
      window.removeEventListener("resize", place)
    })
  })
  let disposed = false
  let catalogGeneration = 0
  const abort = new AbortController()

  async function refreshCatalog(force = false) {
    const generation = ++catalogGeneration
    const next = await loadReaderProviders(props.client, props.directory, force)
    if (disposed || generation !== catalogGeneration) return
    setProviders(next)
    setCatalogState(next ? "ready" : "error")
  }

  onMount(() => {
    void refreshCatalog()
    // 设置保存模型/上限后由外层广播；不靠 TTL 等旧目录过期。
    const onCatalogChanged = () => void refreshCatalog(true)
    window.addEventListener("gui-v2:catalog-changed", onCatalogChanged)
    onCleanup(() => window.removeEventListener("gui-v2:catalog-changed", onCatalogChanged))
  })
  onCleanup(() => {
    disposed = true
    abort.abort()
  })

  const rows = () => readerRows(props)
  // Search may temporarily replace the visible feed with older rows; those are not the current window.
  const context = createMemo<ReaderContextView>((previous) => props.feed?.newer ? previous : readerContextView(rows(), providers()), readerContextView([], undefined))
  const speed = () => context().speed
  const trend = createMemo(() => !open() || props.feed?.newer ? [] : readerContextSamples(rows()))
  const trendMax = () => Math.max(1, ...trend().map((sample) => sample.tokens))
  const hasCompaction = () => trend().some((sample) => sample.compacted)
  const tip = createV2Tooltip({
    label: () => contextValue(context(), catalogState() === "error"),
    placement: "top",
  })
  const compacting = () => submitting() || !!props.session?.time.compacting
  // The meter describes the last measured turn. A manual request follows the
  // composer, including an effort change that has not been sent in a prompt.
  const target = createMemo(() => {
    const last = context().message
    if (!last) return
    const selection = props.selection
    const { providerID, modelID } = selection?.model ?? last
    const variant = selection?.model ? selection.variant : last.variant
    return { providerID, modelID, ...(variant ? { variant } : {}) }
  })
  const canCompact = () => !!target() && !compacting()

  dialogDismiss(
    () => (open() ? root : undefined),
    () => {
      setOpen(false)
      setConfirm(false)
    },
  )

  function toggle() {
    const next = !open()
    setOpen(next)
    if (!next) setConfirm(false)
  }

  async function compact() {
    const model = target()
    if (!model || compacting()) return
    setSubmitting(true)
    setError(undefined)
    try {
      await props.client.session.summarize(
        {
          sessionID: props.sessionID,
          directory: props.directory,
          ...model,
          background: true,
        },
        { throwOnError: true, signal: abort.signal },
      )
      if (disposed) return
      setConfirm(false)
      setOpen(false)
    } catch (cause) {
      if (disposed || abort.signal.aborted) return
      const detail = errorDetail(cause)
      setError(detail ? `${readerText("context.compactError")} ${detail}` : readerText("context.compactError"))
    } finally {
      if (!disposed) setSubmitting(false)
    }
  }

  const value = () => formatTokens(context().window)
  const limit = () => {
    const n = context().limit
    return n === undefined ? undefined : formatContextLimit(n)
  }

  return (
    <div class="reader-context" data-component="reader-context" ref={root} data-busy={props.busy ? "true" : "false"}>
      <button
        type="button"
        ref={anchor}
        class="reader-context-trigger"
        data-action="open-context-usage"
        data-slot="reader-context-trigger"
        data-window={context().window}
        data-limit={context().limit}
        data-limit-unknown={context().limit === undefined && catalogState() === "error" ? "true" : undefined}
        data-usage={context().usage}
        aria-expanded={open()}
        aria-haspopup="dialog"
        {...tip.trigger}
        aria-label={readerText("context.trigger", {
          window: context().window === undefined ? "" : `: ${contextValue(context())}`,
        })}
        onClick={toggle}
      >
        <span
          class="reader-context-ring"
          data-tone={contextTone(context())}
          style={{ "--reader-context-used": `${Math.max(0, Math.min(100, context().usage ?? 0))}%` }}
          aria-hidden="true"
        />
        <span class="reader-context-value" data-slot="reader-context-value">
          {value()}
        </span>
        <Show when={limit()}>
          {(text) => <span class="reader-context-limit">/ {text()}</span>}
        </Show>
      </button>
      <Show when={open()}>
        <div
          ref={setPanel}
          class="reader-context-popover reader-context-weather"
          data-state={confirm() ? "confirm" : "details"}
          role="dialog"
          aria-label={readerText("context.window")}
        >
          <div class="reader-context-head">
            <span class="reader-context-weather-title">{readerText("context.panelTitle")}</span>
            <Show when={!confirm()}>
              <span class="reader-context-model">
                {context().modelLabel ?? context().message?.modelID ?? readerText("none")}
              </span>
            </Show>
            <button
              type="button"
              class="reader-context-close"
              data-action="close-context-usage"
              aria-label={readerText("context.cancel")}
              onClick={() => {
                setOpen(false)
                setConfirm(false)
              }}
            >
              ×
            </button>
          </div>
          <Show when={!confirm()}>
            <div class="reader-weather-brief" data-has-trend={trend().length > 0 ? "" : undefined}>
              <div class="reader-weather-main">
                <span>{readerText(props.feed?.newer ? "context.lastKnownUsage" : "context.currentUsage")}</span>
                <strong data-slot="context-window-value" data-empty={context().window === undefined ? "true" : undefined}
                  data-v2-tooltip={contextValue(context(), catalogState() === "error")}>
                  {value()}
                </strong>
                <small>
                  <Show when={limit()} fallback={readerText("context.limitUnavailable")}>
                    {(text) => readerText("context.upperLimit", { limit: text() })}
                  </Show>
                  <Show when={context().usage !== undefined}> · {context().usage}%</Show>
                </small>
                <Show when={context().autoCompaction}>
                  {(policy) => <small>{policy().enabled
                    ? readerText("context.automatic", { limit: policy().limit ? formatContextLimit(policy().limit) : readerText("none") })
                    : readerText("context.automaticOff")}</small>}
                </Show>
                <Show when={context().usage !== undefined}>
                  <div class="reader-weather-meter" aria-hidden="true">
                    <i style={{ width: Math.min(100, context().usage!) + "%" }} />
                  </div>
                </Show>
              </div>
              <Show when={trend().length > 0}>
                <div class="reader-weather-trend">
                  <span>{readerText("context.recentUsage", { count: trend().length })}</span>
                  <small>{readerText("context.recentNote")}</small>
                  <div class="reader-weather-bars" role="list" aria-label={readerText("context.recentUsage", { count: trend().length })}
                    style={{ "--reader-weather-count": trend().length }}>
                    <For each={trend()}>{(sample) =>
                      <div role="listitem" class="reader-weather-bar" data-compacted={sample.compacted ? "" : undefined}
                        aria-label={formatter.number(sample.tokens) + (sample.compacted ? " · " + readerText("context.afterCompaction") : "")}
                        data-v2-tooltip={formatter.number(sample.tokens)}
                        style={{ "--reader-weather-bar": Math.max(2, sample.tokens / trendMax() * 70) + "%" }}>
                        <span>{compactTokens(sample.tokens)}</span>
                      </div>
                    }</For>
                  </div>
                  <div class="reader-weather-axis">
                    <span>{readerText("context.older")}</span>
                    <Show when={hasCompaction()}>
                      <span class="reader-weather-marker">{readerText("context.compactionMarker")}</span>
                    </Show>
                    <span>{readerText("context.latest")}</span>
                  </div>
                </div>
              </Show>
            </div>
            <strong>{readerText("context.lastStep")}</strong>
            <dl class="reader-context-metrics reader-weather-metrics">
              <For each={speedMetrics}>{([key, label, slot]) => {
                const value = () => speed()?.[key]
                return (
                  <div>
                    <dt>{readerText(label)}</dt>
                    <dd data-slot={`context-${slot}`} data-empty={value() === undefined ? "true" : undefined}>
                      {value() === undefined ? readerText("context.unavailable")
                        : key.endsWith("Rate") ? `${value()} tok/s` : formatMs(value()!)}
                    </dd>
                  </div>
                )
              }}</For>
            </dl>
            <p class="reader-context-note">{readerText("context.note")}</p>
            <Show when={props.busy && !compacting()}>
              <p class="reader-context-note" data-slot="context-busy">
                {readerText("turn.running")}
              </p>
            </Show>
            <Show
              when={canCompact()}
              fallback={
                <Show
                  when={compacting()}
                  fallback={<p class="reader-context-note">{readerText("context.compactUnavailable")}</p>}
                >
                  <p class="reader-context-note" data-slot="context-compacting">
                    {readerText("context.compacting")}
                  </p>
                </Show>
              }
            >
              <button
                type="button"
                class="reader-context-action"
                data-action="compact-context"
                disabled={compacting()}
                onClick={() => setConfirm(true)}
              >
                {compacting() ? readerText("context.compacting") : readerText("context.compact")}
              </button>
            </Show>
            <Show when={!compacting()}><p class="reader-context-hint">{readerText("context.confirmHint")}</p></Show>
          </Show>
          <Show when={confirm()}>
            <Show when={target()}>
              {(model) => (
                <p class="reader-context-confirm">
                  {readerText("context.compactBody", {
                    model: modelWithEffort(`${model().providerID}/${model().modelID}`, model().variant),
                  })}
                </p>
              )}
            </Show>
            <div class="reader-context-actions">
              <button
                type="button"
                class="reader-context-cancel"
                data-action="cancel-compact-context"
                disabled={submitting()}
                onClick={() => setConfirm(false)}
              >
                {readerText("context.cancel")}
              </button>
              <button
                type="button"
                class="reader-context-action"
                data-action="confirm-compact-context"
                disabled={submitting() || !canCompact()}
                onClick={() => void compact()}
              >
                {submitting() ? readerText("context.submitting") : readerText("context.confirm")}
              </button>
            </div>
          </Show>
          <Show when={error()}>
            {(message) => (
              <p class="reader-context-error" role="alert" data-slot="context-error">
                {message()}
              </p>
            )}
          </Show>
        </div>
      </Show>
      {tip.tooltip()}
    </div>
  )
}

function InsightRow(props: {
  label: string
  value: JSX.Element
  primary?: boolean
  empty?: boolean
  slot?: string
  details?: JSX.Element
  detailsSlot?: string
  onToggle?: (open: boolean) => void
}) {
  const summary = () => (
    <>
      <span class="reader-insight-label">{props.label}</span>
      <span
        class="reader-insight-value"
        classList={{ "reader-insight-value--primary": !!props.primary }}
        data-slot={props.slot}
        data-empty={props.empty ? "true" : undefined}
      >
        {props.value}
      </span>
    </>
  )
  return (
    <Show
      when={props.details}
      fallback={
        <div class="reader-insight-row" classList={{ "reader-insight-row--primary": !!props.primary }}>
          {summary()}
        </div>
      }
    >
      <details
        class="reader-insight"
        classList={{ "reader-insight--primary": !!props.primary }}
        data-slot={props.detailsSlot}
        onToggle={(event) => props.onToggle?.(event.currentTarget.open)}
      >
        <summary>
          <span class="reader-insight-chevron" aria-hidden="true"><Icon name="chevron-right" size="small" /></span>
          {summary()}
        </summary>
        <div class="reader-insight-details">{props.details}</div>
      </details>
    </Show>
  )
}

function RawMessage(props: { row: SessionFeedRow; index: number }) {
  const [open, setOpen] = createSignal(false)
  const json = createMemo(() => {
    if (!open()) return ""
    // Older sessions and live events may contain tool arguments or inline screenshots.
    const parts = props.row.parts.map((part) => {
      if (part.type !== "tool") return part
      const record = computerDetail(part)
      if (!record) return part
      const { id, type, tool } = part
      const { title, facts, outcome, reason } = record
      return { id, type, tool, status: part.state.status, redacted: true, title, facts, outcome, reason }
    })
    return JSON.stringify({ info: props.row.info, parts }, null, 2)
  })
  return (
    <details
      class="reader-raw"
      data-slot="raw-message"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        {String(props.index + 1).padStart(2, "0")} · {props.row.info.role} · {props.row.info.id}
      </summary>
      <Show when={open()}>
        <pre class="reader-raw-body">{json()}</pre>
      </Show>
    </details>
  )
}

function RawMessages(props: { rows: readonly SessionFeedRow[] }) {
  return (
    <div class="reader-raw-list">
      <For each={props.rows}>
        {(row, index) => <RawMessage row={row} index={index()} />}
      </For>
      <p class="reader-insight-note">{readerText("raw.note")}</p>
    </div>
  )
}

function PlanBody(props: { goal?: Goal; todos: readonly Todo[] }) {
  const progress = () => readerPlanProgress(props.todos)
  return (
    <div class="reader-plan-body">
      <Show when={readerGoalVisible(props.goal) ? props.goal : undefined}>
        {(goal) => (
          <div class="reader-plan-goal">
            <div class="reader-plan-goal-head">
              <span>{readerText("plan.goal")}</span>
              <span data-status={goal().status}>{readerText(goalKey(goal().status))}</span>
            </div>
            <p>{goal().text}</p>
            <small>{readerText("plan.tokens", { tokens: formatter.number(goal().tokens_used) })}</small>
          </div>
        )}
      </Show>
      <Show
        when={props.todos.length > 0}
        fallback={
          <Show when={!readerGoalVisible(props.goal)}>
            <p class="reader-insight-empty">{readerText("plan.empty")}</p>
          </Show>
        }
      >
        <div class="reader-plan-progress-line">
          <span>{readerText("plan.title")}</span>
          <span data-slot="plan-progress">
            {readerText("plan.progress", { done: progress().done, total: progress().total })}
          </span>
        </div>
        <ul class="reader-plan-list">
          <For each={props.todos}>
            {(todo) => (
              <li data-status={todo.status}>
                <span class="reader-plan-mark" aria-hidden="true">
                  {todo.status === "completed" ? "✓" : todo.status === "cancelled" ? "×" : todo.status === "in_progress" ? "◷" : "○"}
                </span>
                <span class="reader-plan-content">{todo.content}</span>
                <span class="reader-plan-status">{readerText(todoKey(todo.status))}</span>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  )
}

function CopySessionID(props: { value: string }) {
  const [result, setResult] = createSignal<{ value: string; ok: boolean }>()
  const currentResult = () => result()?.value === props.value ? result() : undefined
  async function copyValue() {
    const value = props.value
    try {
      await navigator.clipboard.writeText(value)
      setResult({ value, ok: true })
    } catch {
      setResult({ value, ok: false })
    }
  }

  return (
    <span class="reader-context-id">
      <code>{props.value}</code>
      <button type="button" aria-label={readerText("context.copySessionID")} onClick={copyValue}>
        <Icon name={currentResult()?.ok ? "check" : "copy"} size="small" />
      </button>
      <span class="reader-context-copy-result" role="status" data-copy-result={currentResult()?.ok === false ? "error" : undefined}>
        {currentResult() ? readerText(currentResult()!.ok ? "context.copied" : "context.copyFailed") : ""}
      </span>
    </span>
  )
}

function ContextSessionInfo(props: { sessionID: string; created?: number; active: number }) {
  return (
    <InsightRow
      label={readerText("context.sessionInfo")}
      value=""
      detailsSlot="context-session-info"
      details={
        <div class="reader-insight-list reader-context-session-info">
          <div class="reader-insight-detail-line">
            <span>{readerText("context.sessionID")}</span>
            <span data-slot="context-session-id"><CopySessionID value={props.sessionID} /></span>
          </div>
          <For each={["created", "active"] as const}>
            {(key) => {
              const date = createMemo(() => {
                const value = props[key]
                if (typeof value !== "number" || value <= 0) return
                const date = new Date(value)
                if (Number.isFinite(date.getTime())) return date
              })
              return (
                <div class="reader-insight-detail-line">
                  <span>{readerText(key === "created" ? "context.created" : "context.lastActivity")}</span>
                  <span data-slot={`context-session-${key}`} data-empty={date() ? undefined : "true"}>
                    <Show when={date()} fallback={readerText("none")}>
                      {(time) => <time dateTime={time().toISOString()}>{formatter.time(time().getTime())}</time>}
                    </Show>
                  </span>
                </div>
              )
            }}
          </For>
        </div>
      }
    />
  )
}

function ContextComposition(props: Pick<ReaderCapsulesProps, "client" | "directory" | "sessionID"> & {
  rows: readonly SessionFeedRow[]
}) {
  const [expanded, setExpanded] = createSignal(false)
  const [result, setResult] = createSignal<
    { key: string; kind: "ready"; snapshot: ContextSnapshot } | { key: string; kind: "empty" | "error" }
  >()
  // Match the TUI's completion boundary: streaming deltas must not start new reads.
  const key = createMemo(() => {
    if (!expanded()) return undefined
    const last = props.rows.findLast((row) => row.info.role === "assistant" && !row.info.summary && row.info.time.completed)
    return JSON.stringify([props.directory, props.sessionID, last?.info.id])
  })
  createEffect(on(key, (next) => {
    if (!next) return
    const previous = result()
    if (previous?.key === next && previous.kind !== "error") return
    setResult(undefined)
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    void safeRead(() => props.client.session.contextInspect(
      { directory: props.directory, sessionID: props.sessionID },
      { signal: controller.signal, throwOnError: false },
    )).then((reply) => {
      if (controller.signal.aborted) return
      if (reply?.data) {
        setResult({ key: next, kind: "ready", snapshot: reply.data })
      } else {
        setResult({ key: next, kind: reply?.response?.status === 404 ? "empty" : "error" })
      }
    })
  }))
  const visible = () => {
    const entry = result()
    return entry?.key === key() ? entry : undefined
  }
  const snapshot = () => {
    const entry = visible()
    return entry?.kind === "ready" ? entry.snapshot : undefined
  }
  const groups = () => {
    const value = snapshot()
    return value ? [
      { key: "system", tokens: value.system.tokens, segments: value.system.segments },
      { key: "tools", tokens: value.tools.tokens, segments: value.tools.top },
      { key: "messages", tokens: value.messages.tokens, segments: value.messages.byRole },
    ] as const : []
  }
  return (
    <InsightRow
      label={readerText("composition.label")}
      value=""
      slot="context-composition"
      onToggle={setExpanded}
      details={
        <Show when={expanded()}>
          <Show when={snapshot()} fallback={
            <p class="reader-insight-note" role="status">
              {readerText(visible()?.kind === "empty" ? "composition.empty"
                : visible()?.kind === "error" ? "composition.error" : "composition.loading")}
            </p>
          }>
            {(value) => (
              <div class="reader-insight-list">
                <p class="reader-insight-note">{readerText("composition.note")}</p>
                <For each={groups()}>
                  {(group) => (
                    <div class="reader-composition-group" data-context-group={group.key}>
                      <div class="reader-insight-detail-line">
                        <span>{readerText(`composition.${group.key}`)}</span>
                        <strong>
                          {formatter.number(group.tokens)}
                          {value().total > 0 && ` · ${Math.round(group.tokens / value().total * 100)}%`}
                        </strong>
                      </div>
                      <For each={group.segments.slice(0, 3)}>
                        {(segment) => (
                          <div class="reader-insight-detail-line reader-composition-segment">
                            <span>{segment.label}</span>
                            <span>{formatter.number(segment.tokens)}</span>
                          </div>
                        )}
                      </For>
                    </div>
                  )}
                </For>
              </div>
            )}
          </Show>
        </Show>
      }
    />
  )
}

// Keep navigation state only. A hidden narrow overlay must never reopen on return.
const capsuleHistory = new Map<string, { tab: CapsuleTab; docked: boolean }>()
type McpStatusLike = { status: string }
type LspStatusLike = { id: string; name: string; status: string }

/** 会话和计划共用一个面板。桌面并排；窄窗和辅助栏打开时从入口唤出。 */
export function ReaderCapsules(props: ReaderCapsulesProps) {
  const inspector = useContext(WorkspaceInspector)
  const wide = () => (props.dockFits ?? wideViewport()) && !inspector?.isOpen?.() && !props.sideChatOpen
  const entryTip = createV2Tooltip({ label: () => readerText("capsules.open") })
  const collapseTip = createV2Tooltip({ label: () => readerText("capsules.close") })
  const key = props.serverKey && JSON.stringify([props.serverKey, props.directory, props.sessionID])
  const previous = key ? capsuleHistory.get(key) : undefined
  const [tab, setTab] = createSignal<CapsuleTab>(previous?.tab ?? "context")
  // The compact overlay has its own toggle. Resizing the reading area preserves the wide layout preference.
  const [docked, setDocked] = createSignal(previous?.docked ?? true)
  createEffect(() => {
    if (!key) return
    capsuleHistory.delete(key)
    capsuleHistory.set(key, { tab: tab(), docked: docked() })
    if (capsuleHistory.size > 100) capsuleHistory.delete(capsuleHistory.keys().next().value!)
  })
  const [overlay, setOverlay] = createSignal(false)
  const open = () => wide() ? docked() : overlay()
  const setOpen = (value: boolean) => wide() ? setDocked(value) : setOverlay(value)
  createEffect(on([wide, () => props.sideChatOpen, () => inspector?.isOpen?.()], () => setOverlay(false), { defer: true }))
  const [reviewVisited, setReviewVisited] = createSignal(false)
  let explicitReview = false
  const reviewActive = () => open() && tab() === "review"
  createEffect(() => {
    if (reviewActive()) setReviewVisited(true)
    else explicitReview = false
  })
  // Own the review component outside the conditional tab DOM. Closing the
  // capsule releases its content via active(), while its bounded reading cache
  // and selection survive both closing the capsule and visiting another tab.
  const reviewContent = createMemo(() => reviewVisited() ? props.renderReview?.(reviewActive, () => explicitReview) : undefined)
  createEffect(on(() => props.reviewRequest, (request) => {
    if (!request) return
    setTab("review")
    setOpen(true)
  }))
  const [providers, setProviders] = createSignal<Provider[]>()
  const [sessionInfo, setSessionInfo] = createSignal<Session | undefined>(props.session)
  const [ledgerDirty, setLedgerDirty] = createSignal(false, { equals: false })
  const [children, setChildren] = createSignal<readonly Session[] | undefined>(undefined)
  const quota = props.quota ?? createSessionQuota(props.client, props.directory, props.feed)
  // 输入框选中的模型可以先于下一次发送变更。显式还原服务端默认时不沿用旧供应商。
  const quotas = createMemo(() => quota.forProvider(
    "providerID" in props ? props.providerID : sessionInfo()?.model?.providerID,
  ))
  const [todos, setTodos] = createSignal<readonly Todo[]>([])
  const [goal, setGoal] = createSignal<Goal>()
  const [planState, setPlanState] = createSignal<"idle" | "loading" | "ready" | "error">("idle")
  const [mcp, setMcp] = createSignal<Record<string, McpStatusLike>>()
  const [lsp, setLsp] = createSignal<readonly LspStatusLike[]>()
  const [plugins, setPlugins] = createSignal<readonly string[]>()
  const [statusState, setStatusState] = createSignal<"idle" | "loading" | "ready">("idle")
  let root: HTMLElement | undefined
  let entryButton: HTMLButtonElement | undefined
  function collapse() {
    setOpen(false)
    // The title portal mounts after Solid updates the panel.
    queueMicrotask(() => entryButton?.focus({ preventScroll: true }))
  }
  let disposed = false
  let childrenLoading = false
  let childrenAt = 0
  let planLoading = false

  onCleanup(() => {
    disposed = true
  })

  const rows = () => readerRows(props)
  const context = createMemo(() => readerContextView(rows(), providers()))
  const cumulative = createMemo(() => readerCumulativeUsage(sessionInfo(), children(), context().costCurrency))
  const turns = createReaderTurns(rows)
  const conn = createMemo(() => props.feed?.newer ? undefined : readerTurnCache(turns().at(-1)))
  const planVisible = () => readerGoalVisible(goal()) || todos().length > 0
  const quotaPeak = createMemo(() => readerQuotaPeak(quotas()))
  createEffect(() => setSessionInfo(props.session))

  // step-finish 已经记账，但文件快照没变时不一定有 session.updated。
  // 只给可见的上下文页补读会话行；下次记账、推送新行或收起面板都会撤销旧读。
  createEffect(() => {
    if (!open() || tab() !== "context" || !ledgerDirty()) return
    const request = new AbortController()
    onCleanup(() => request.abort())
    void safeRead(() => props.client.session.get(
      { sessionID: props.sessionID, directory: props.directory },
      { signal: request.signal, throwOnError: true },
    )).then((result) => {
      if (request.signal.aborted || result?.data?.id !== props.sessionID) return
      setSessionInfo(result.data)
      setLedgerDirty(false)
    })
  })

  async function loadChildren(force = false) {
    if (childrenLoading) return
    if (!force && Date.now() - childrenAt < 2_000) return
    childrenLoading = true
    childrenAt = Date.now()
    const result = await safeRead(() =>
      props.client.session.children(
        { sessionID: props.sessionID, directory: props.directory },
        { throwOnError: false },
      ),
    )
    childrenLoading = false
    if (disposed) return
    setChildren(result?.data ? (result.data as readonly Session[]) : undefined)
  }

  async function loadPlan(force = false) {
    if (planLoading) return
    if (!force && planState() === "ready") return
    planLoading = true
    setPlanState("loading")
    const [todoResult, goalResult] = await Promise.all([
      safeRead(() =>
        props.client.session.todo(
          { sessionID: props.sessionID, directory: props.directory },
          { throwOnError: false },
        ),
      ),
      safeRead(() =>
        props.client.session.goal(
          { sessionID: props.sessionID, directory: props.directory },
          { throwOnError: false },
        ),
      ),
    ])
    planLoading = false
    if (disposed) return
    if (todoResult?.data) setTodos(todoResult.data)
    if (goalResult?.data !== undefined) setGoal(goalResult.data)
    setPlanState(todoResult?.data ? "ready" : "error")
  }

  async function loadStatus() {
    if (statusState() !== "idle") return
    setStatusState("loading")
    const [mcpResult, lspResult, configResult] = await Promise.all([
      safeRead(() => props.client.mcp.status({ directory: props.directory }, { throwOnError: false })),
      safeRead(() => props.client.lsp.status({ directory: props.directory }, { throwOnError: false })),
      safeRead(() => props.client.config.get({ directory: props.directory }, { throwOnError: false })),
    ])
    if (disposed) return
    setMcp((mcpResult?.data ?? undefined) as Record<string, McpStatusLike> | undefined)
    setLsp((lspResult?.data ?? undefined) as readonly LspStatusLike[] | undefined)
    const configured = configResult?.data?.plugin ?? []
    setPlugins(
      configured
        .map((item) => (typeof item === "string" ? item : item[0]))
        .filter((name): name is string => !!name),
    )
    setStatusState("ready")
  }

  onMount(() => {
    const refreshProviders = async (force = false) => {
      const next = await loadReaderProviders(props.client, props.directory, force)
      if (!disposed) setProviders(next)
    }
    void refreshProviders()
    const onCatalogChanged = () => void refreshProviders(true)
    window.addEventListener("gui-v2:catalog-changed", onCatalogChanged)
    onCleanup(() => window.removeEventListener("gui-v2:catalog-changed", onCatalogChanged))
    if (!props.feed) return
    const off = props.feed.subscribe((event) => {
      if (event.type === "message.part.updated") {
        const part = event.properties.part
        if (part.sessionID === props.sessionID && part.type === "step-finish") setLedgerDirty(true)
        return
      }
      if (event.type === "message.branches.switched" && event.properties.sessionID === props.sessionID) {
        setLedgerDirty(true)
        return
      }
      if (event.type === "session.updated") {
        const info = event.properties.info
        if (info.id === props.sessionID) {
          setLedgerDirty(false)
          setSessionInfo(info)
          return
        }
        if (info.parentID === props.sessionID) {
          setChildren((current) => {
            if (!current) return current
            const index = current.findIndex((child) => child.id === info.id)
            if (index === -1) return [...current, info]
            const copy = current.slice()
            copy[index] = info
            return copy
          })
        }
        return
      }
      if (event.type === "session.deleted") {
        if (event.properties.info.parentID !== props.sessionID) return
        setChildren((current) => current?.filter((child) => child.id !== event.properties.info.id))
        return
      }
      if (event.type === "todo.updated" && event.properties.sessionID === props.sessionID) {
        setTodos(event.properties.todos)
        setPlanState("ready")
        return
      }
      if (event.type === "goal.updated" && event.properties.sessionID === props.sessionID) {
        setGoal(event.properties.goal)
        setPlanState("ready")
        return
      }
    })
    onCleanup(off)
    const offConnected = props.feed.subscribeConnected?.(() => {
      setLedgerDirty(true)
      if (props.feed?.status === "loading") return
      void loadPlan(true)
      void loadChildren(true)
    })
    if (offConnected) onCleanup(offConnected)
  })

  createEffect(on(() => props.feed?.status === "loading", (loading) => {
    if (loading) return
    void loadChildren()
    void quota.load(15_000)
    // An early event may have supplied just one of the two plan fields.
    void loadPlan(true)
  }))

  createEffect(() => {
    if (!open() || props.feed?.status === "loading") return
    if (tab() === "context") {
      void loadChildren()
      void quota.load(15_000)
    }
    if (tab() === "plan") void loadPlan()
    if (tab() === "status") void loadStatus()
  })

  function selectTab(next: CapsuleTab) {
    explicitReview = next === "review"
    setTab(next)
    if (next === "plan") void loadPlan()
    if (next === "status") void loadStatus()
  }

  function onTabKeyDown(event: KeyboardEvent) {
    const index = CAPSULE_TABS.indexOf(tab())
    let next: number | undefined
    if (event.key === "ArrowRight") next = (index + 1) % CAPSULE_TABS.length
    else if (event.key === "ArrowLeft") next = (index - 1 + CAPSULE_TABS.length) % CAPSULE_TABS.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = CAPSULE_TABS.length - 1
    if (next === undefined) return
    event.preventDefault()
    const selected = CAPSULE_TABS[next]!
    selectTab(selected)
    queueMicrotask(() => root?.querySelector<HTMLElement>(`[data-tab="${selected}"]`)?.focus())
  }

  function jump(messageID: string) {
    if (props.onJump) props.onJump(messageID)
    else {
      const target = Array.from(document.querySelectorAll<HTMLElement>('[data-slot="row"]')).find(
        (row) => row.dataset.rowId === messageID,
      )
      target?.scrollIntoView({ block: "start" })
    }
    if (!wide()) setOpen(false)
  }

  const latestModel = () => {
    const message = context().message
    if (message) return `${message.providerID} / ${message.modelID}`
    const pinned = sessionInfo()?.model
    return pinned ? `${pinned.providerID} / ${pinned.id}` : undefined
  }
  const reviewSummary = () => sessionInfo()?.summary
  const reviewFiles = () => reviewSummary()?.files ?? 0
  // A search or history window must not roll back the last known activity at the live tail.
  const lastActivity = createMemo<number>((previous) => props.feed?.newer ? previous : rows().reduce(
    (at, row) => Math.max(at, messageActivityTime(row.info, row.parts)), 0,
  ), 0)

  function quotaPlan(id: string, plan: string) {
    const name = providers()?.find((provider) => provider.id === id)?.name ?? id
    return name.toLowerCase() === plan.toLowerCase() ? plan : `${name} · ${plan}`
  }

  const quotaDetails = () => (
    <div class="reader-insight-list">
      <For each={quotas()}>
        {(quota) => (
          <div class="reader-quota">
            <div class="reader-quota-head">
              <span>{quotaPlan(quota.providerID, quota.planType)}</span>
              <Show when={quota.accountID}>
                {(account) => <small>{account()}</small>}
              </Show>
            </div>
            <For each={quotaRows(quota)}>
              {(entry) => {
                const reset = new Date(entry.resetAt * 1000)
                return (
                  <div class="reader-quota-window">
                    <span>{entry.label}</span>
                    <span data-tone={entry.tone}>{entry.usedText}%</span>
                    <Show when={reset.getTime() > 0}>
                      <time dateTime={reset.toISOString()}>
                        {readerText("quota.reset", { when: quotaResetFormat.format(reset) })}
                      </time>
                    </Show>
                  </div>
                )
              }}
            </For>
          </div>
        )}
      </For>
    </div>
  )

  const contextDetails = () => (
    <div class="reader-insight-list">
      <Show
        when={cumulative().tokens.session !== undefined}
        fallback={<p class="reader-insight-empty">{readerText("usage.missing")}</p>}
      >
        <div class="reader-insight-detail-line">
          <span>{readerText("usage.session")}</span>
          <span>{formatter.number(cumulative().tokens.session)}</span>
        </div>
        <Show when={(cumulative().tokens.subagent ?? 0) > 0}>
          <div class="reader-insight-detail-line">
            <span>{readerText("usage.subagent")}</span>
            <span>{formatter.number(cumulative().tokens.subagent)}</span>
          </div>
        </Show>
        <Show when={!cumulative().subagentsKnown}>
          <p class="reader-insight-note" data-slot="subagent-unknown">
            {readerText("usage.subagentUnknown")}
          </p>
        </Show>
        <p class="reader-insight-note">{readerText("usage.note")}</p>
      </Show>
    </div>
  )

  const costDetails = () => {
    const cost = cumulative().cost
    if (!cost?.unknownSubagents) return undefined
    return (
      <div class="reader-insight-list">
        <div class="reader-insight-detail-line">
          <span>{readerText("usage.session")}</span>
          <span>{costText(cost)}</span>
        </div>
        <p class="reader-insight-note">{readerText("usage.subagentUnknown")}</p>
      </div>
    )
  }

  const cacheDetails = () => (
    <div class="reader-insight-list">
      <div class="reader-insight-detail-line">
        <span>{readerText("cache.conn")}</span>
        <span data-slot="cache-conn">{conn()?.coverage !== undefined ? readerText("cache.partial") : formatter.percent(conn()?.percent)}</span>
      </div>
      <Show when={conn()?.coverage !== undefined}>
        <div class="reader-insight-detail-line">
          <span>{readerText("cache.turnReported")}</span>
          <span>{formatter.percent(conn()?.reportedPercent)}</span>
        </div>
        <div class="reader-insight-detail-line">
          <span>{readerText("cache.turnCoverage")}</span>
          <span>{formatter.percent(conn()?.coverage)}</span>
        </div>
      </Show>
      <Show when={cumulative().cache?.coverage !== undefined}>
        <div class="reader-insight-detail-line">
          <span>{readerText("cache.reported")}</span>
          <span>{formatter.percent(cumulative().cache?.reportedPercent)}</span>
        </div>
        <div class="reader-insight-detail-line">
          <span>{readerText("cache.coverage")}</span>
          <span>{formatter.percent(cumulative().cache?.coverage)}</span>
        </div>
      </Show>
      <Show when={cumulative().cache?.coverage === undefined}>
        <div class="reader-insight-detail-line">
          <span>{readerText("cache.read")}</span>
          <span>{formatter.number(cumulative().cache?.read)}</span>
        </div>
        <div class="reader-insight-detail-line">
          <span>{readerText("cache.miss")}</span>
          <span>{formatter.number(cumulative().cache?.miss)}</span>
        </div>
      </Show>
    </div>
  )

  const quotaValue = () => {
    const peak = quotaPeak()
    return peak === undefined ? readerText("none") : `${formatQuotaPercent(peak)}%`
  }

  const reviewTab = () => (
    <div class="reader-capsule-section reader-capsule-review" data-slot="review-panel">
      <Show when={props.onConstruction}>
        <button type="button" class="gui-v2-button" data-action="open-construction" onClick={() => {
          collapse()
          props.onConstruction?.()
        }}>{constructionLabel}</button>
      </Show>
      <Show
        when={props.renderReview}
        fallback={
          <Show
            when={reviewFiles() > 0}
            fallback={<p class="reader-insight-empty">{readerText("review.empty")}</p>}
          >
            <div class="reader-review-summary">
              <span>{readerText("review.files")}</span>
              <strong>
                {readerText("review.change", {
                  files: reviewFiles(),
                  added: reviewSummary()?.additions ?? 0,
                  removed: reviewSummary()?.deletions ?? 0,
                })}
              </strong>
            </div>
          </Show>
        }
      >
        {reviewContent()}
      </Show>
    </div>
  )

  const contextTab = () => (
    <div class="reader-capsule-section" data-slot="context-panel">
      <ContextSessionInfo
        sessionID={props.sessionID}
        created={sessionInfo()?.id === props.sessionID ? sessionInfo()?.time.created : undefined}
        active={lastActivity()}
      />
      <ContextComposition client={props.client} directory={props.directory} sessionID={props.sessionID} rows={rows()} />
      <InsightRow
        primary
        label={readerText("usage.cumulative")}
        value={formatTokens(cumulative().tokens.total)}
        empty={cumulative().tokens.total === undefined}
        slot="cumulative-total"
        details={contextDetails()}
      />
      <InsightRow
        label={readerText("cache.hit")}
        value={cumulative().cache?.coverage !== undefined ? readerText("cache.partial") : formatter.percent(cumulative().cache?.percent)}
        empty={!cumulative().cache}
        slot="cache-hit"
        details={cacheDetails()}
      />
      <InsightRow
        label={readerText("cost")}
        value={cumulative().cost?.unknownSubagents ? readerText("none") : costText(cumulative().cost)}
        empty={!cumulative().cost || !!cumulative().cost?.unknownSubagents}
        slot="total-cost"
        details={costDetails()}
      />
      <InsightRow
        label={readerText("quota")}
        value={quotaValue()}
        empty={quotaPeak() === undefined}
        slot="quota-peak"
        details={quotas().length ? quotaDetails() : undefined}
      />
      <InsightRow
        label={readerText("raw")}
        value={readerText("raw.loaded", { count: formatter.number(rows().length) })}
        empty={rows().length === 0}
        slot="raw-messages"
        details={<RawMessages rows={rows()} />}
      />
    </div>
  )

  const outlineTab = () => (
    <div class="reader-capsule-section" data-slot="outline-panel">
      {/* 只有 reader（Code）传了定位回调才挂搜索面板；大纲本身仍只覆盖已加载窗口。 */}
      <Show when={props.onSearchHit}>
        {(onSearchHit) => (
          <SessionSearch
            client={props.client}
            directory={props.directory}
            sessionID={props.sessionID}
            onLocate={async (hit, query, signal) => {
              const located = await onSearchHit()(hit, query, signal)
              // 窄窗里定位成功后收回胶囊入口，让正文可见；桌面并排保持面板。
              if (located && !wide()) setOpen(false)
              return located
            }}
            onPage={props.onSearchPage}
            onClear={props.onClearSearch}
          />
        )}
      </Show>
      <Show
        when={turns().length > 0}
        fallback={<p class="reader-insight-empty">{readerText("outline.empty")}</p>}
      >
        <ol class="reader-outline">
          <For each={turns()}>
            {(turn, index) => {
              const tip = createV2Tooltip({ label: () => readerText("outline.jump") })
              return (
                <li>
                  <button
                    type="button"
                    class="reader-outline-btn"
                    data-action="jump-turn"
                    data-message-id={turn.user.id}
                    {...tip.trigger}
                    onClick={() => jump(turn.user.id)}
                  >
                    <span class="reader-outline-index">{String(index() + 1).padStart(2, "0")}</span>
                    <span class="reader-outline-text">{turn.text || turn.user.id}</span>
                  </button>
                  {tip.tooltip()}
                </li>
              )
            }}
          </For>
        </ol>
      </Show>
    </div>
  )

  const planTab = () => (
    <div class="reader-capsule-section" data-slot="plan-panel">
      <Show
        when={planState() === "error" && !planVisible()}
        fallback={
          <Show
            when={planState() === "loading" && !planVisible()}
            fallback={<PlanBody goal={goal()} todos={todos()} />}
          >
            <p class="reader-insight-empty">{readerText("none")}</p>
          </Show>
        }
      >
        <p class="reader-insight-empty">{readerText("plan.unknown")}</p>
      </Show>
    </div>
  )

  const statusTab = () => {
    const state = () => {
      if (sessionInfo()?.time.compacting) return readerText("status.compacting")
      if (props.busy === undefined) return readerText("none")
      return props.busy ? readerText("status.running") : readerText("status.idle")
    }
    const mcpValues = () => (mcp() ? Object.entries(mcp()!) : undefined)
    const mcpCount = () => {
      const values = mcpValues()
      if (!values) return undefined
      return values.filter(([, value]) => value.status === "connected").length
    }
    const pluginValues = () => plugins()
    return (
      <div class="reader-capsule-section" data-slot="status-panel">
        <div class="reader-insight-row">
          <span class="reader-insight-label">{readerText("status.state")}</span>
          <span class="reader-insight-value" data-slot="status-state">
            {state()}
          </span>
        </div>
        <div class="reader-insight-row">
          <span class="reader-insight-label">{readerText("status.model")}</span>
          <span class="reader-insight-value" data-slot="status-model">
            {latestModel() ?? readerText("none")}
          </span>
        </div>
        <div class="reader-insight-row">
          <span class="reader-insight-label">{readerText("status.messages")}</span>
          <span class="reader-insight-value" data-slot="status-messages">
            {formatter.number(rows().length)}
          </span>
        </div>
        <div class="reader-insight-row" data-slot="status-mcp">
          <span class="reader-insight-label">{readerText("status.mcp")}</span>
          <span class="reader-insight-value" data-empty={mcpValues() === undefined ? "true" : undefined}>
            {mcpValues() === undefined
              ? readerText("none")
              : readerText("status.connected", { connected: mcpCount() ?? 0, total: mcpValues()!.length })}
          </span>
        </div>
        <Show when={mcpValues()?.length}>
          <ul class="reader-insight-list">
            <For each={mcpValues()!}>
              {([name, value]) => (
                <li class="reader-insight-detail-line">
                  <span>{name}</span>
                  <span>{value.status}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div class="reader-insight-row" data-slot="status-lsp">
          <span class="reader-insight-label">{readerText("status.lsp")}</span>
          <span class="reader-insight-value" data-empty={lsp() === undefined ? "true" : undefined}>
            {lsp() === undefined ? readerText("none") : readerText("status.count", { count: lsp()!.length })}
          </span>
        </div>
        <Show when={lsp()?.length}>
          <ul class="reader-insight-list">
            <For each={lsp()!}>
              {(item) => (
                <li class="reader-insight-detail-line">
                  <span>{item.name || item.id}</span>
                  <span>{item.status}</span>
                </li>
              )}
            </For>
          </ul>
        </Show>
        <div class="reader-insight-row" data-slot="status-plugins">
          <span class="reader-insight-label">{readerText("status.plugins")}</span>
          <span class="reader-insight-value" data-empty={pluginValues() === undefined ? "true" : undefined}>
            {pluginValues() === undefined
              ? readerText("none")
              : readerText("status.count", { count: pluginValues()!.length })}
          </span>
        </div>
        <Show when={pluginValues()?.length}>
          <ul class="reader-insight-list">
            <For each={pluginValues()!}>{(name) => <li class="reader-insight-detail-line">{name}</li>}</For>
          </ul>
        </Show>
        <p class="reader-insight-note">{readerText("status.note")}</p>
      </div>
    )
  }

  const surface = (
    <aside
      data-component="reader-capsules"
      data-open={open() ? "true" : "false"}
      data-view={open() ? tab() : undefined}
      aria-label={readerText("capsules.label")}
      ref={root}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isImeKey(event) || !open()) return
        event.preventDefault()
        event.stopPropagation()
        collapse()
      }}
    >
      <button
        type="button"
        ref={entryButton}
        class="reader-capsules-entry"
        data-action="open-capsules"
        aria-expanded={open()}
        aria-label={readerText("capsules.open")}
        {...entryTip.trigger}
        onClick={() => {
          setOpen(true)
          queueMicrotask(() => root?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true }))
        }}
      >
        <span class="reader-capsules-entry-icon" aria-hidden="true">
          <Icon name="layout-right" size="small" />
        </span>
        <span>{readerText("capsules.label")}</span>
        <Icon name="chevron-down" size="small" />
      </button>
      {entryTip.tooltip()}
      <Show when={open()}>
        <section class="reader-capsules-panel" data-slot="capsules-panel" data-view={tab()}>
          <header class="reader-capsules-bar">
            <div class="reader-capsules-heading">
              <span class="reader-capsules-entry-icon" aria-hidden="true">
                <Icon name="layout-right" size="small" />
              </span>
              <strong>{readerText("capsules.label")}</strong>
              <button
                type="button"
                class="reader-capsules-collapse"
                data-action="collapse-capsules"
                aria-label={readerText("capsules.close")}
                {...collapseTip.trigger}
                onClick={collapse}
              >
                <Icon name="chevron-down" size="small" />
              </button>
              {collapseTip.tooltip()}
            </div>
            <div class="reader-capsules-tabs" role="tablist" aria-label={readerText("capsules.label")} onKeyDown={onTabKeyDown}>
              <For each={CAPSULE_TABS}>
                {(entry) => (
                  <button
                    type="button"
                    role="tab"
                    data-action="capsule-tab"
                    data-tab={entry}
                    aria-selected={tab() === entry}
                    tabIndex={tab() === entry ? 0 : -1}
                    onClick={() => selectTab(entry)}
                  >
                    {readerText(`tab.${entry}` as ReaderInsightsKey)}
                    <Show when={entry === "plan" && planVisible()}>
                      <span class="reader-plan-tab-dot" data-slot="plan-tab-indicator" aria-hidden="true" />
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </header>
          <div class="reader-capsules-page" role="tabpanel" tabIndex={0}>
            <Show when={tab() === "review"}>{reviewTab()}</Show>
            <Show when={tab() === "context"}>{contextTab()}</Show>
            <Show when={tab() === "outline"}>{outlineTab()}</Show>
            <Show when={tab() === "plan"}>{planTab()}</Show>
            <Show when={tab() === "status"}>{statusTab()}</Show>
          </div>
        </section>
      </Show>
    </aside>
  )
  return (
    <Show when={!open() && props.titleRow} keyed fallback={surface}>
      {(row) => (
        <Portal mount={row} ref={(slot) => { slot.className = "reader-capsules-slot" }}>
          {surface}
        </Portal>
      )}
    </Show>
  )
}

/** 轮末统计：跨该轮全部 assistant step 的耗时与工具次数。 */
export function ReaderTurnStats(props: {
  turn: ReaderTurn
  providers?: readonly Provider[]
  primary?: boolean
  view?: SessionViewState
  /** 点工具行跳到该工具的原消息/part；父级接 reader 的定位回调。 */
  onTool?: (messageID: string, partID: string) => void
}) {
  const key = () => `turn-stats:${props.turn.user.id}`
  const [open, setOpen] = createSignal(props.view?.expanded.get(key()) ?? false)
  const duration = () => props.turn.durationMs
  const cost = createMemo(() => readerTurnCost(props.turn, props.providers))
  const summary = () => (
    <>
      <Show when={props.turn.model}>
        {(model) => (
          <strong class="reader-turn-stats-model" data-v2-tooltip={`${model().providerID}/${model().modelID}`}>
            {modelWithEffort(
              props.providers?.find((entry) => entry.id === model().providerID)?.models[model().modelID]?.name || model().modelID,
              model().variant,
            )}
          </strong>
        )}
      </Show>
      {duration() === undefined ? (
        <span data-slot="turn-state">
          {props.turn.finish === "tool-calls" ? readerText("turn.pending") : readerText("turn.running")}
        </span>
      ) : (
        <span data-slot="turn-duration">{formatElapsed(duration()!)}</span>
      )}
      <Show when={cost()}>
        {(buckets) => (
          <span data-slot="turn-cost" classList={{ "reader-turn-cost--primary": !!props.primary }} data-v2-tooltip={readerText("turn.cost")}>
            <Show when={props.primary}><span>{readerText("turn.costHeadline")}</span></Show>
            <strong>{formatter.costBuckets(buckets())}</strong>
          </span>
        )}
      </Show>
      <span data-slot="turn-tools" data-count={props.turn.tools.length}>
        {props.turn.tools.length
          ? readerText("turn.tools", { count: props.turn.tools.length })
          : readerText("turn.noTools")}
      </span>
    </>
  )
  return (
    <Show
      when={props.turn.tools.length > 0}
      fallback={
        <div class="reader-turn-stats" data-component="reader-turn-stats">
          <div class="reader-turn-stats-summary">{summary()}</div>
        </div>
      }
    >
      <details
        class="reader-turn-stats"
        data-component="reader-turn-stats"
        data-slot="turn-stats"
        open={open()}
        onToggle={(e) => {
          const next = e.currentTarget.open
          setOpen(next)
          if (props.view) setPartExpanded(props.view, key(), next)
        }}
      >
        <summary>{summary()}</summary>
        <Show when={open()}>
          <ol class="reader-turn-tools">
            <For each={props.turn.tools}>
              {(tool) => {
                const tip = createV2Tooltip({ label: () => readerText("turn.toolsTitle") })
                return (
                  <li data-status={tool.status}>
                    <button
                      type="button"
                      class="reader-turn-tool"
                      data-action="open-turn-tool"
                      data-message-id={tool.messageID}
                      data-part-id={tool.id}
                      disabled={!props.onTool}
                      {...tip.trigger}
                      onClick={() => props.onTool?.(tool.messageID, tool.id)}
                    >
                      <ToolGlyph tool={tool.tool} />
                      <span class="reader-turn-tool-name">{tool.tool}</span>
                      <span class="reader-turn-tool-title">{tool.title}</span>
                      <span class="reader-turn-tool-status">
                        <span class="reader-turn-tool-mark" aria-hidden="true">{toolMark(tool.status)}</span>
                        {readerText(toolKey(tool.status))}
                      </span>
                    </button>
                    {tip.tooltip()}
                  </li>
                )
              }}
            </For>
          </ol>
        </Show>
      </details>
    </Show>
  )
}
