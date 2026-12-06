import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, For, Index, on, onCleanup, Show } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import { ActivityIsland } from "./workbench-activity-island"
import {
  filterHomeSessions,
  HOME_IDLE_LIMIT,
  HOME_SESSION_LIMIT,
  compareSessions,
  sessionStamp,
  laneBuckets,
  loadHomeAttention,
  loadHomeSessions,
  loadHomeStatuses,
  pendingReason,
  removeHomeSession,
  sessionBelongs,
  subscribeHomeEvents,
  upsertHomeSession,
  workbenchLabels,
  type AttentionRequests,
  type Collection,
  type CollectionPhase,
} from "./workbench-home-data"
import { setSessionArchived } from "./session-archive"
import { guiV2Locale } from "./strings"
import { responseStatus, sessionDisplayTitle, workspaceHref } from "./workspace-sessions"
import "./workbench-home-board.css"

type BoardView = "board" | "archived"
type BoardPhase = Exclude<CollectionPhase, "unloaded">

/**
 * Code 首页按根会话展示工作与历史。状态、授权和提问共享 SDK 快照与事件流。
 * 归档/取消归档是唯一写操作；所有请求都带当前作用域的 AbortSignal。
 */
export function WorkbenchBoard(props: {
  client: OpencodeClient
  directory: string
  directories?: readonly string[]
  projectID: string
  islandOnly?: boolean
  currentSessionID?: string
  onUnauthorized?: () => void
}) {
  const labels = createMemo(() => workbenchLabels(guiV2Locale))
  const [store, setStore] = createStore({
    view: "board" as BoardView,
    watching: !props.islandOnly,
    rows: [] as Session[],
    archivedRows: [] as Session[],
    archivePhase: "unloaded" as CollectionPhase,
    statuses: {} as Record<string, SessionStatus>,
    parents: {} as Record<string, string>,
    // requestID → sessionID：同一会话可挂着多条请求，答一条只删那一条。
    permissionRequests: {} as Record<string, string>,
    questionRequests: {} as Record<string, string>,
    query: "",
    phase: "loading" as BoardPhase,
    actionError: false,
  })
  const [pendingWrites, setPendingWrite] = createStore<Record<string, boolean | undefined>>({})
  const lineageInFlight = new Map<string, AbortSignal>()
  type Buffered = { event: Event; directory?: string }
  let active: { controller: AbortController; events: Buffered[]; done: boolean } | undefined
  let scope: AbortController
  let archiveChanges: Map<string, Session | undefined> | undefined

  const directories = () => {
    const dirs = new Map<string, string>()
    for (const directory of [props.directory, ...(props.directories ?? [])])
      if (directory) dirs.set(pathKey(directory), directory)
    return [...dirs.values()]
  }

  function rootOf(id: string) {
    const seen = new Set<string>()
    let current = id
    while (store.parents[current] && !seen.has(current)) {
      seen.add(current)
      current = store.parents[current]
    }
    return current
  }

  const rootStatuses = createMemo(() => {
    const next: Record<string, SessionStatus> = {}
    for (const [id, status] of Object.entries(store.statuses)) {
      if (status.type !== "idle") next[rootOf(id)] = status
    }
    return next
  })

  // Resolve only active/attention sessions, not all children of all visible roots.
  function rememberLineage(id: string, directory: string) {
    const signal = active?.controller.signal
    if (!id || !signal || signal.aborted || store.rows.some((row) => row.id === id)) return
    const key = rootOf(id)
    if (store.rows.some((row) => row.id === key) || lineageInFlight.get(key) === signal) return
    const { client, projectID } = props
    if (!client.session.get) return
    lineageInFlight.set(key, signal)
    void (async () => {
      let current = key
      const seen = new Set<string>()
      while (current && !seen.has(current) && seen.size < 16 && !signal.aborted) {
        seen.add(current)
        if (store.rows.some((row) => row.id === current)) break
        const { data } = await client.session.get({ directory, sessionID: current }, { signal, throwOnError: true })
        if (signal.aborted || data?.projectID !== projectID || !data.parentID) break
        setStore("parents", current, data.parentID)
        current = data.parentID
      }
    })()
      .catch(() => undefined)
      .finally(() => {
        if (lineageInFlight.get(key) === signal) lineageInFlight.delete(key)
      })
  }

  const attention = createMemo(() => ({
    permissions: new Set(Object.values(store.permissionRequests).map(rootOf)),
    questions: new Set(Object.values(store.questionRequests).map(rootOf)),
  }))
  const live = createMemo(() => laneBuckets(store.rows, rootStatuses(), attention()))
  const rowsFor = (key: Collection) => (key === "archived" ? store.archivedRows : live()[key])
  const phaseFor = (key: Collection) => (key === "archived" ? store.archivePhase : store.phase)
  const boardPhase = () => phaseFor(store.view === "archived" ? "archived" : "working")
  const columns = createMemo(() => {
    const keys: Collection[] = store.view === "archived" ? ["archived"] : ["working", "idle"]
    return keys.map((id) => {
      const query = store.query.trim()
      const matches = query ? filterHomeSessions(rowsFor(id), query) : rowsFor(id)
      const rows = id === "idle" && !query ? matches.slice(0, HOME_IDLE_LIMIT) : matches
      return { id, rows, hidden: matches.length - rows.length }
    })
  })
  const hasRows = createMemo(() => columns().some((column) => column.rows.length > 0))
  let searchInput: HTMLInputElement | undefined

  // 只按当前 props 取一次快照；在途请求被新作用域 abort，迟到结果由 run 身份丢弃。
  // 快照在途时收到的事件先入队，快照落地后按序重放——旧响应不能盖掉更新的会话/状态。
  function startLoad(options: { preserve?: boolean } = {}) {
    const { client, directory, projectID } = props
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
    const run = { controller, events: [] as Buffered[], done: false }
    active = run
    const owns = () => active === run && !controller.signal.aborted
    if (!options.preserve) setStore("phase", "loading")

    const sessions = loadHomeSessions(client, { directory, projectID, archived: false }, controller.signal)
    const auxiliary = Promise.all(
      directories().map(async (scope) => {
        try {
          const [statuses, attention] = await Promise.all([
            loadHomeStatuses(client, scope, controller.signal),
            loadHomeAttention(client, scope, controller.signal),
          ])
          return { scope, statuses, attention }
        } catch (error) {
          // A deleted worktree must not block the selected project's board.
          if (pathKey(scope) === pathKey(directory)) throw error
          return undefined
        }
      }),
    )

    void Promise.all([sessions, auxiliary]).then(
      ([rows, extra]) => {
        if (!owns()) return
        run.done = true
        const statuses: Record<string, SessionStatus> = {}
        const attention: AttentionRequests = { permissions: {}, questions: {} }
        const actors = new Map<string, string>()
        for (const result of extra) {
          if (!result) continue
          for (const [id, status] of Object.entries(result.statuses)) {
            if (status.type === "idle") continue
            statuses[id] = status
            actors.set(id, result.scope)
          }
          Object.assign(attention.permissions, result.attention.permissions)
          Object.assign(attention.questions, result.attention.questions)
          for (const id of [
            ...Object.values(result.attention.permissions),
            ...Object.values(result.attention.questions),
          ])
            actors.set(id, result.scope)
        }
        setStore({ rows, phase: "ready" })
        setStore("statuses", reconcile(statuses))
        setStore("permissionRequests", reconcile(attention.permissions))
        setStore("questionRequests", reconcile(attention.questions))
        // Replay the live update after the snapshots, never the other way around.
        for (const { event, directory: scope } of run.events.splice(0)) applyEvent(event, scope)
        for (const [id, scope] of actors) rememberLineage(id, scope)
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
          for (const { event, directory: scope } of run.events.splice(0)) applyEvent(event, scope)
          return
        }
        run.events.length = 0
        setStore("phase", "error")
      },
    )
  }

  function loadArchives(refresh = false) {
    if (archiveChanges || (store.archivePhase !== "unloaded" && !refresh)) return
    const { client, directory, projectID } = props
    if (!directory || !projectID) return
    const { signal } = scope
    const changes = new Map<string, Session | undefined>()
    archiveChanges = changes
    if (store.archivePhase !== "ready") setStore("archivePhase", "loading")
    const snapshots = directories().map(async (worktree) => {
      try {
        return await loadHomeSessions(client, { directory: worktree, projectID, archived: true }, signal)
      } catch (error) {
        if (pathKey(worktree) !== pathKey(directory) && responseStatus(error) === 404) return []
        throw error
      }
    })
    void Promise.all(snapshots).then(
      (groups) => {
        if (signal.aborted) return
        const byID = new Map(groups.flat().map((row) => [row.id, row]))
        for (const [id, row] of changes) {
          if (row) byID.set(id, row)
          else byID.delete(id)
        }
        const rows = [...byID.values()].sort(compareSessions).slice(0, HOME_SESSION_LIMIT)
        archiveChanges = undefined
        setStore({ archivedRows: rows, archivePhase: "ready" })
      },
      (error: unknown) => {
        if (signal.aborted) return
        archiveChanges = undefined
        if (responseStatus(error) === 401) return props.onUnauthorized?.()
        if (store.archivePhase !== "ready") setStore("archivePhase", "error")
      },
    )
  }

  function syncArchive(id: string, info?: Session) {
    if (store.archivePhase === "unloaded") return
    const row = info && sessionBelongs(info, props.projectID, true) ? info : undefined
    archiveChanges?.set(id, row)
    if (row) setStore("archivedRows", (rows) => upsertHomeSession(rows, row))
    else if (store.archivedRows.some((item) => item.id === id)) {
      setStore("archivedRows", (rows) => removeHomeSession(rows, id))
    }
  }

  createEffect(
    on(
      [() => props.client, () => props.directory, () => props.projectID, () => props.directories],
      () => {
        scope = new AbortController()
        archiveChanges = undefined
        setPendingWrite(reconcile({}))
        onCleanup(() => {
          scope.abort()
          active?.controller.abort()
        })
        setStore({
          rows: [],
          archivedRows: [],
          archivePhase: "unloaded",
          watching: !props.islandOnly,
          statuses: {},
          permissionRequests: {},
          questionRequests: {},
          phase: "loading",
          actionError: false,
        })
        setStore("statuses", reconcile({}))
        setStore("parents", reconcile({}))
        setStore("permissionRequests", reconcile({}))
        setStore("questionRequests", reconcile({}))
        if (store.watching) startLoad()
      },
      { defer: false },
    ),
  )

  createEffect(() => {
    if (store.view === "archived" && store.archivePhase === "unloaded") loadArchives()
  })

  createEffect(
    on(
      () => store.watching && props.client,
      (client) => {
        if (!client) return
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        subscribeHomeEvents(client, handleEvent, controller.signal)
      },
      { defer: false },
    ),
  )

  function removeStatus(sessionID: string) {
    setStore(
      "statuses",
      produce((statuses) => {
        delete statuses[sessionID]
      }),
    )
  }

  function addRequest(kind: "permissionRequests" | "questionRequests", requestID: string, sessionID: string) {
    if (!requestID || !sessionID) return
    setStore(kind, requestID, sessionID)
  }

  function dropRequest(kind: "permissionRequests" | "questionRequests", requestID: string) {
    if (!requestID) return
    setStore(
      kind,
      produce((requests) => {
        delete requests[requestID]
      }),
    )
  }

  function forgetSessionAttention(sessionID: string) {
    for (const kind of ["permissionRequests", "questionRequests"] as const) {
      setStore(
        kind,
        produce((requests) => {
          for (const [id, owner] of Object.entries(requests)) {
            if (owner === sessionID) delete requests[id]
          }
        }),
      )
    }
  }

  function handleEvent(event: Event | "connected", directory?: string) {
    if (event === "connected") {
      // 快照先于订阅完成也可能丢事件；首连和重连都做一次订阅后的权威补拉。
      startLoad({ preserve: true })
      if (store.archivePhase !== "unloaded") loadArchives(true)
      return
    }
    if (
      directory &&
      event.type !== "session.created" &&
      event.type !== "session.updated" &&
      !directories().some((scope) => pathKey(scope) === pathKey(directory))
    )
      return
    if (event.type === "session.created" || event.type === "session.updated") {
      syncArchive(event.properties.info.id, event.properties.info)
    } else if (event.type === "session.deleted") {
      syncArchive(event.properties.sessionID)
    }
    // 快照在途：事件先排队，等快照落地后重放，保证旧响应不覆盖更新的会话/状态。
    if (active && !active.done && !active.controller.signal.aborted) {
      active.events.push({ event, directory })
      return
    }
    applyEvent(event, directory)
  }

  function applyEvent(event: Event, directory = props.directory) {
    switch (event.type) {
      case "session.created":
      case "session.updated": {
        const info = event.properties.info
        if (!info?.id) return
        if (info.projectID === props.projectID && info.parentID) setStore("parents", info.id, info.parentID)
        const present = store.rows.some((row) => row.id === info.id)
        if (sessionBelongs(info, props.projectID)) {
          setStore("rows", (rows) => upsertHomeSession(rows, info))
        } else if (present) {
          setStore("rows", (rows) => removeHomeSession(rows, info.id))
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
        else {
          setStore("statuses", sessionID, status)
          rememberLineage(sessionID, directory)
        }
        return
      }
      case "session.idle": {
        removeStatus(event.properties.sessionID)
        return
      }
      case "permission.asked": {
        const request = event.properties as PermissionRequest
        addRequest("permissionRequests", request.id, request.sessionID)
        rememberLineage(request.sessionID, directory)
        return
      }
      case "permission.replied": {
        // 只删被答复的请求，其他待处理事项继续显示在会话上。
        dropRequest("permissionRequests", event.properties.requestID)
        return
      }
      case "question.asked": {
        const request = event.properties as QuestionRequest
        addRequest("questionRequests", request.id, request.sessionID)
        rememberLineage(request.sessionID, directory)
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
    if (pendingWrites[session.id]) return
    const { signal } = scope
    setPendingWrite(session.id, true)
    setStore("actionError", false)
    try {
      const info = await setSessionArchived(props.client, session, !archived, signal)
      if (signal.aborted) return
      handleEvent(
        { id: session.id, type: "session.updated", properties: { sessionID: session.id, info } },
        session.directory,
      )
    } catch (error) {
      if (signal.aborted) return
      if (responseStatus(error) === 401) return props.onUnauthorized?.()
      setStore("actionError", true)
    } finally {
      if (!signal.aborted) setPendingWrite(session.id, undefined)
    }
  }

  function waitingLabel(sessionID: string) {
    const key = pendingReason(sessionID, attention())
    return key && labels()[key]
  }

  const emptyLabel = () =>
    store.query.trim()
      ? labels().boardFilterEmpty
      : store.view === "archived"
        ? labels().archivedEmpty
        : labels().boardEmpty

  const island = () => (
    <Show when={props.projectID} keyed>
      {(projectID) => (
        <ActivityIsland
          projectID={projectID}
          rowsFor={rowsFor}
          phaseFor={phaseFor}
          waitingLabel={waitingLabel}
          runningLabel={(id) => (rootStatuses()[id]?.type === "retry" ? labels().retrying : labels().running)}
          loadArchives={loadArchives}
          currentSessionID={props.currentSessionID}
          onBrowse={() => {
            if (store.watching) return
            setStore("watching", true)
            startLoad()
          }}
          retryLive={startLoad}
          busy={(id) => !!pendingWrites[id]}
          actionError={store.actionError}
          onToggle={toggleArchive}
        />
      )}
    </Show>
  )
  if (props.islandOnly) return <div class="workbench-reader-switcher">{island()}</div>

  return (
    <section class="workbench-home-board-view" data-view={store.view} aria-label={labels().board}>
      <header class="workbench-home-board-header">
        <div class="workbench-home-board-heading">
          <h2>{store.view === "archived" ? labels().archived : labels().board}</h2>
          {island()}
        </div>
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
            <Icon name={store.view === "archived" ? "arrow-left" : "archive"} size="small" />
          </button>
        </div>
      </header>
      <Show when={store.actionError}>
        <p class="workbench-home-board-alert" role="alert">
          {labels().actionError}
        </p>
      </Show>
      <Show
        when={boardPhase() !== "loading" && boardPhase() !== "unloaded"}
        fallback={
          <div class="workbench-home-board-skeleton" aria-busy="true">
            <span />
            <span />
            <span />
          </div>
        }
      >
        <Show
          when={boardPhase() !== "error"}
          fallback={
            <div class="workbench-home-board-alert" role="alert">
              <span>{labels().boardError}</span>
              <button
                type="button"
                class="gui-v2-button"
                data-action="home-board-retry"
                onClick={() => (store.view === "archived" ? loadArchives(true) : startLoad())}
              >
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
              <Index each={columns()}>
                {(column) => (
                  <section class="home-board-lane" data-lane={column().id} aria-label={labels()[column().id]}>
                    <div class="workbench-home-lane-head">
                      <i data-tone={column().id} aria-hidden="true" />
                      <span>{labels()[column().id]}</span>
                      <Show when={column().id === "idle" && store.view === "board"}>
                        <small>{labels().history}</small>
                      </Show>
                      <b>{column().rows.length + column().hidden}</b>
                    </div>
                    <div class="workbench-home-lane-rows">
                      <Show
                        when={column().rows.length > 0}
                        fallback={<p class="workbench-home-lane-empty">{labels().emptyLane}</p>}
                      >
                        <For each={column().rows}>
                          {(session) => (
                            <BoardCard
                              session={session}
                              projectID={props.projectID}
                              lane={column().id}
                              waitingLabel={column().id === "working" ? waitingLabel(session.id) : undefined}
                              archived={store.view === "archived"}
                              busy={!!pendingWrites[session.id]}
                              onToggle={(archived) => void toggleArchive(session, archived)}
                            />
                          )}
                        </For>
                        <Show when={column().hidden}>
                          <p class="workbench-home-lane-hidden">{labels().hidden(column().hidden ?? 0)}</p>
                        </Show>
                      </Show>
                    </div>
                  </section>
                )}
              </Index>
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
  lane: Collection
  waitingLabel?: string
  archived: boolean
  busy: boolean
  onToggle: (archived: boolean) => void
}) {
  const labels = () => workbenchLabels(guiV2Locale)
  const title = () => sessionDisplayTitle(props.session.title)
  return (
    <div
      data-component="kanban-card"
      data-lane={props.lane}
      data-session-id={props.session.id}
      class="workbench-home-card"
    >
      <a class="workbench-home-card-link" href={workspaceHref("code", props.projectID, props.session.id)}>
        <span class="workbench-home-card-title">
          <span class="workbench-home-card-title-text">{title()}</span>
          <Show when={props.session.time?.compacting}>
            <span class="workbench-home-card-badge">{labels().compacting}</span>
          </Show>
        </span>
        <span class="workbench-home-card-meta">
          <Show when={props.waitingLabel}>
            {(reason) => <span class="workbench-home-card-waiting">{reason()}</span>}
          </Show>
          <span class="workbench-home-card-date">{sessionStamp(props.session)}</span>
          <Show when={props.session.summary}>
            {(summary) => (
              <Show when={summary().additions > 0 || summary().deletions > 0}>
                <span
                  class="workbench-home-card-diff"
                  aria-label={labels().changedLines(summary().additions, summary().deletions)}
                >
                  <span>+{summary().additions}</span>
                  <span>−{summary().deletions}</span>
                </span>
              </Show>
            )}
          </Show>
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
        <Icon name={props.archived ? "arrow-undo-down" : "archive"} size="small" />
      </button>
    </div>
  )
}
