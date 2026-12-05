import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import {
  filterHomeSessions,
  intlLocale,
  laneBuckets,
  loadHomeAttention,
  loadHomeSessions,
  loadHomeStatuses,
  removeHomeSession,
  sessionBelongs,
  subscribeHomeEvents,
  upsertHomeSession,
  workbenchLabels,
  type AttentionRequests,
  type Lane,
} from "./workbench-home-data"
import { guiV2Locale } from "./strings"
import { responseStatus, sessionDisplayTitle, workspaceHref } from "./workspace-sessions"
import "./workbench-home-board.css"

type BoardView = "board" | "archived"
type BoardPhase = "loading" | "ready" | "error"

const EMPTY_ATTENTION = { permissions: new Set<string>(), questions: new Set<string>() }
const dayStamp = new Intl.DateTimeFormat(intlLocale(guiV2Locale), { month: "2-digit", day: "2-digit" })

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

/**
 * Code 首页看板：只读当前项目/目录的根会话，按 V1 的三列规则（工作中/需关注/空闲）
 * 展示，状态与授权/提问都走 SDK 快照 + 同一条事件流增量更新。
 * 归档/取消归档是唯一写操作；所有请求都带当前作用域的 AbortSignal。
 */
export function WorkbenchBoard(props: {
  client: OpencodeClient
  directory: string
  projectID: string
  onUnauthorized?: () => void
}) {
  const labels = createMemo(() => workbenchLabels(guiV2Locale))
  const [store, setStore] = createStore({
    view: "board" as BoardView,
    rows: [] as Session[],
    statuses: {} as Record<string, SessionStatus>,
    // requestID → sessionID：同一会话可挂着多条请求，答一条只删那一条。
    permissionRequests: {} as Record<string, string>,
    questionRequests: {} as Record<string, string>,
    query: "",
    phase: "loading" as BoardPhase,
    actionError: false,
  })
  const [attempt, setAttempt] = createSignal(0)
  const [busy, setBusy] = createSignal<string>()
  let active: { controller: AbortController; events: Event[]; done: boolean } | undefined
  let connectedOnce = false

  const attention = createMemo(() => ({
    permissions: new Set(Object.values(store.permissionRequests)),
    questions: new Set(Object.values(store.questionRequests)),
  }))
  const filtered = createMemo(() => filterHomeSessions(store.rows, store.query))
  const showAllIdle = () => store.view === "archived" || store.query.trim().length > 0
  const columns = createMemo(() =>
    laneBuckets(
      filtered(),
      store.view === "archived" ? {} : store.statuses,
      store.view === "archived" ? EMPTY_ATTENTION : attention(),
      showAllIdle(),
    ),
  )
  const hasRows = createMemo(() => columns().some((column) => column.rows.length > 0))
  let searchInput: HTMLInputElement | undefined

  // 只按当前 props 取一次快照；在途请求被新作用域 abort，迟到结果由 run 身份丢弃。
  // 快照在途时收到的事件先入队，快照落地后按序重放——旧响应不能盖掉更新的会话/状态。
  function startLoad(options: { preserve?: boolean } = {}) {
    const { client, directory, projectID } = props
    const view = store.view
    if (!directory || !projectID) {
      setStore({
        rows: [],
        statuses: {},
        permissionRequests: {},
        questionRequests: {},
        phase: "ready",
      })
      return
    }
    active?.controller.abort()
    const controller = new AbortController()
    const run = { controller, events: [] as Event[], done: false }
    active = run
    const owns = () => active === run && !controller.signal.aborted
    if (!options.preserve) setStore("phase", "loading")

    const archived = view === "archived"
    const sessions = loadHomeSessions(client, { directory, projectID, archived }, controller.signal)
    const auxiliary: Promise<{ statuses: Record<string, SessionStatus>; attention: AttentionRequests }> = archived
      ? Promise.resolve({ statuses: {}, attention: { permissions: {}, questions: {} } })
      : Promise.all([
          loadHomeStatuses(client, directory, controller.signal),
          loadHomeAttention(client, directory, controller.signal),
        ]).then(([statuses, attention]) => ({ statuses, attention }))

    void Promise.all([sessions, auxiliary]).then(
      ([rows, extra]) => {
        if (!owns()) return
        run.done = true
        setStore({
          rows,
          statuses: extra.statuses,
          permissionRequests: extra.attention.permissions,
          questionRequests: extra.attention.questions,
          phase: "ready",
          actionError: false,
        })
        // 重放在途事件：它们发生在快照请求之后，必须排在旧快照之后应用。
        for (const event of run.events.splice(0)) applyEvent(event)
      },
      (error: unknown) => {
        if (!owns()) return
        run.done = true
        if (responseStatus(error) === 401) {
          run.events.length = 0
          props.onUnauthorized?.()
          return
        }
        // 后台补拉失败时保留已有看板，并把在途事件继续落到旧快照上；
        // 只有首载/首屏失败才显示错误态。
        if (options.preserve && store.rows.length > 0) {
          for (const event of run.events.splice(0)) applyEvent(event)
          return
        }
        run.events.length = 0
        setStore("phase", "error")
      },
    )
  }

  createEffect(
    on(
      [() => props.client, () => props.directory, () => props.projectID, () => store.view, attempt],
      () => {
        // 选项目/切视图立刻清空旧行：上一作用域的数据不能挂在新标题下。
        setStore({
          rows: [],
          statuses: {},
          permissionRequests: {},
          questionRequests: {},
          phase: "loading",
          actionError: false,
        })
        startLoad()
      },
      { defer: false },
    ),
  )

  createEffect(
    on(
      () => props.client,
      (client) => {
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        subscribeHomeEvents(client, handleEvent, controller.signal)
      },
      { defer: false },
    ),
  )

  function removeStatus(sessionID: string) {
    setStore("statuses", produce((statuses) => {
      delete statuses[sessionID]
    }))
  }

  function addRequest(kind: "permissionRequests" | "questionRequests", requestID: string, sessionID: string) {
    if (!requestID || !sessionID) return
    setStore(kind, requestID, sessionID)
  }

  function dropRequest(kind: "permissionRequests" | "questionRequests", requestID: string) {
    if (!requestID) return
    setStore(kind, produce((requests) => {
      delete requests[requestID]
    }))
  }

  function forgetSessionAttention(sessionID: string) {
    for (const kind of ["permissionRequests", "questionRequests"] as const) {
      setStore(kind, produce((requests) => {
        for (const [id, owner] of Object.entries(requests)) {
          if (owner === sessionID) delete requests[id]
        }
      }))
    }
  }

  function handleEvent(event: Event | "connected") {
    if (event === "connected") {
      // 首次连接与首次快照并行，跳过重复首拉；重连时补一次快照，别让断线期间的变化丢失。
      if (connectedOnce || store.phase === "error") startLoad({ preserve: true })
      connectedOnce = true
      return
    }
    // 快照在途：事件先排队，等快照落地后重放，保证旧响应不覆盖更新的会话/状态。
    if (active && !active.done && !active.controller.signal.aborted) {
      active.events.push(event)
      return
    }
    applyEvent(event)
  }

  function applyEvent(event: Event) {
    switch (event.type) {
      case "session.created":
      case "session.updated": {
        const info = event.properties.info
        if (!info?.id) return
        const archived = store.view === "archived"
        const present = store.rows.some((row) => row.id === info.id)
        if (sessionBelongs(info, props.projectID, archived)) {
          setStore("rows", (rows) => upsertHomeSession(rows, info))
        } else if (present) {
          setStore("rows", (rows) => removeHomeSession(rows, info.id))
          removeStatus(info.id)
        }
        return
      }
      case "session.deleted": {
        setStore("rows", (rows) => removeHomeSession(rows, event.properties.sessionID))
        removeStatus(event.properties.sessionID)
        forgetSessionAttention(event.properties.sessionID)
        return
      }
      case "session.status": {
        const { sessionID, status } = event.properties
        if (!sessionID) return
        if (status.type === "idle") removeStatus(sessionID)
        else setStore("statuses", sessionID, status)
        return
      }
      case "session.idle": {
        removeStatus(event.properties.sessionID)
        return
      }
      case "permission.asked": {
        const request = event.properties as PermissionRequest
        addRequest("permissionRequests", request.id, request.sessionID)
        return
      }
      case "permission.replied": {
        // 只删被答复的那条：同会话还有别的挂起请求时继续留在「需关注」。
        dropRequest("permissionRequests", event.properties.requestID)
        return
      }
      case "question.asked": {
        const request = event.properties as QuestionRequest
        addRequest("questionRequests", request.id, request.sessionID)
        return
      }
      case "question.replied":
      case "question.rejected": {
        dropRequest("questionRequests", event.properties.requestID)
        return
      }
      default:
        // message.* / token 级事件只影响会话正文，不触发看板整表重读。
        return
    }
  }

  async function toggleArchive(session: Session, archived: boolean) {
    if (busy()) return
    setBusy(session.id)
    setStore("actionError", false)
    try {
      await props.client.session.update(
        archived
          ? { sessionID: session.id, directory: session.directory, unarchive: true }
          : { sessionID: session.id, directory: session.directory, time: { archived: Date.now() } },
        { throwOnError: true },
      )
      setStore("rows", (rows) => removeHomeSession(rows, session.id))
      removeStatus(session.id)
    } catch (error) {
      if (responseStatus(error) === 401) return props.onUnauthorized?.()
      setStore("actionError", true)
    } finally {
      setBusy(undefined)
    }
  }

  const laneLabel = (lane: Lane) =>
    lane === "working" ? labels().working : lane === "attention" ? labels().attention : labels().idle

  const emptyLabel = () =>
    store.query.trim() ? labels().boardFilterEmpty : store.view === "archived" ? labels().archivedEmpty : labels().boardEmpty

  return (
    <section class="workbench-home-board-view" data-view={store.view} aria-label={labels().board}>
      <header class="workbench-home-board-header">
        <h2>{store.view === "archived" ? labels().archived : labels().board}</h2>
        <div class="workbench-home-board-tools">
          <label class="workbench-home-search">
            <Icon name="magnifying-glass" size="small" />
            <input
              ref={(element) => (searchInput = element)}
              type="search"
              autocomplete="off"
              data-slot="home-board-search"
              value={store.query}
              placeholder={labels().search}
              aria-label={labels().search}
              onInput={(event) => setStore("query", event.currentTarget.value)}
            />
            <Show when={store.query.trim()}>
              <button
                type="button"
                class="workbench-home-search-clear"
                data-action="home-board-clear-search"
                aria-label={labels().boardFilterEmpty}
                onClick={() => {
                  setStore("query", "")
                  searchInput?.focus()
                }}
              >
                ×
              </button>
            </Show>
          </label>
          <button
            type="button"
            class="workbench-home-icon-button"
            data-action="home-board-toggle-archived"
            aria-pressed={store.view === "archived"}
            aria-label={store.view === "archived" ? labels().unarchive : labels().archive}
            title={store.view === "archived" ? labels().unarchive : labels().archive}
            onClick={() => setStore("view", (view) => (view === "archived" ? "board" : "archived"))}
          >
            <Icon name="archive" size="small" />
          </button>
        </div>
      </header>
      <Show when={store.actionError}>
        <p class="workbench-home-board-alert" role="alert">
          {labels().actionError}
        </p>
      </Show>
      <Show
        when={store.phase !== "loading"}
        fallback={
          <div class="workbench-home-board-skeleton" aria-busy="true">
            <span />
            <span />
            <span />
          </div>
        }
      >
        <Show
          when={store.phase !== "error"}
          fallback={
            <div class="workbench-home-board-alert" role="alert">
              <span>{labels().boardError}</span>
              <button type="button" class="gui-v2-button" data-action="home-board-retry" onClick={() => setAttempt((n) => n + 1)}>
                {labels().retry}
              </button>
            </div>
          }
        >
          <Show
            when={hasRows()}
            fallback={
              <p class="workbench-home-board-empty" role="status">
                {emptyLabel()}
              </p>
            }
          >
            <div class="home-board-grid">
              <For each={columns()}>
                {(column) => (
                  <section class="home-board-lane" data-lane={column.id} aria-label={laneLabel(column.id)}>
                    <div class="workbench-home-lane-head">
                      <i data-tone={column.id} aria-hidden="true" />
                      <span>{laneLabel(column.id)}</span>
                      <b>{column.rows.length}</b>
                    </div>
                    <div class="workbench-home-lane-rows">
                      <Show
                        when={column.rows.length > 0}
                        fallback={<p class="workbench-home-lane-empty">{labels().emptyLane}</p>}
                      >
                        <For each={column.rows}>
                          {(session) => (
                            <BoardCard
                              session={session}
                              projectID={props.projectID}
                              lane={column.id}
                              archived={store.view === "archived"}
                              busy={busy() === session.id}
                              onToggle={(archived) => void toggleArchive(session, archived)}
                            />
                          )}
                        </For>
                        <Show when={column.hidden}>
                          <p class="workbench-home-lane-hidden">{labels().hidden(column.hidden ?? 0)}</p>
                        </Show>
                      </Show>
                    </div>
                  </section>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </Show>
    </section>
  )
}

function BoardCard(props: {
  session: Session
  projectID: string
  lane: Lane
  archived: boolean
  busy: boolean
  onToggle: (archived: boolean) => void
}) {
  const labels = () => workbenchLabels(guiV2Locale)
  const title = () => sessionDisplayTitle(props.session.title)
  const stamp = () => {
    const value = props.session.time?.updated ?? props.session.time?.created
    if (!value) return ""
    const date = new Date(value)
    const now = new Date()
    if (sameDay(date, now)) return labels().today
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
    if (sameDay(date, yesterday)) return labels().yesterday
    return dayStamp.format(date)
  }
  return (
    <div data-component="kanban-card" data-lane={props.lane} data-session-id={props.session.id} class="workbench-home-card">
      <a class="workbench-home-card-link" href={workspaceHref("code", props.projectID, props.session.id)}>
        <span class="workbench-home-card-title">
          <Show when={props.lane !== "idle"}>
            <i class="workbench-home-card-dot" data-tone={props.lane} aria-hidden="true" />
          </Show>
          <span class="workbench-home-card-title-text">{title()}</span>
          <Show when={props.session.time?.compacting}>
            <span class="workbench-home-card-badge">{labels().compacting}</span>
          </Show>
        </span>
        <span class="workbench-home-card-meta">
          <span class="workbench-home-card-date">{stamp()}</span>
        </span>
      </a>
      <button
        type="button"
        class="workbench-home-card-action"
        data-action={props.archived ? "home-unarchive" : "home-archive"}
        data-session-id={props.session.id}
        aria-label={props.archived ? labels().unarchiveSession : labels().archiveSession}
        title={props.archived ? labels().unarchiveSession : labels().archiveSession}
        disabled={props.busy}
        onClick={() => props.onToggle(props.archived)}
      >
        <Icon name="archive" size="small" />
      </button>
    </div>
  )
}
