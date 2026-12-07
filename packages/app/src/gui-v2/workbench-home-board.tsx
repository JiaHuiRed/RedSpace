import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createUniqueId, For, on, onCleanup, Show } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import { sessionTitleParts } from "@/utils/session-title"
import type { WorkspaceEventSource } from "./session-event-source"
import { setSessionArchived } from "./session-archive"
import { guiV2Locale } from "./strings"
import {
  HOME_EVENT_TYPES,
  directoryName,
  loadHomeAttention,
  loadHomeSessions,
  loadHomeStatuses,
  pendingReason,
  removeHomeSession,
  sessionBelongs,
  sessionStamp,
  upsertHomeSession,
  workbenchLabels,
  type AttentionRequests,
} from "./workbench-home-data"
import { responseStatus, sessionDisplayTitle, workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import { workbenchHomeBoardT as boardCopy } from "./workbench-home-board.strings"
import "./workbench-home-board.css"

const labels = workbenchLabels(guiV2Locale)

// 空闲列只展示最近的 9 条；工作中与需关注不占用它的额度，展开后全量。
export const BOARD_IDLE_LIMIT = 9

export type BoardGroup = "working" | "attention" | "idle"

export type BoardLane = { id: BoardGroup; rows: Session[]; total: number }

export type BoardView = { lanes: BoardLane[]; hidden: number }

type PendingSessions = { permissions: ReadonlySet<string>; questions: ReadonlySet<string> }

type BufferedEvents = { events: Event[]; done: boolean }

function attentionOfRequests(permissions: Record<string, string>, questions: Record<string, string>) {
  return {
    permissions: new Set(Object.values(permissions)),
    questions: new Set(Object.values(questions)),
  }
}

// 与 V1 看板同口径：挂起请求进「需关注」，忙/重试进「工作中」，其余进「空闲」。
// 空闲默认截断，「工作中」「需关注」不受额度影响；hidden 是折叠掉的空闲条数。
export function boardLanes(
  rows: readonly Session[],
  statuses: Readonly<Record<string, SessionStatus>>,
  attention: PendingSessions,
  idleLimit = BOARD_IDLE_LIMIT,
): BoardView {
  const working: Session[] = []
  const waiting: Session[] = []
  const idle: Session[] = []
  for (const session of rows) {
    const status = statuses[session.id]
    if (pendingReason(session.id, attention)) waiting.push(session)
    else if (status && status.type !== "idle") working.push(session)
    else idle.push(session)
  }
  const shown = idle.slice(0, Math.max(0, idleLimit))
  return {
    lanes: [
      { id: "working", rows: working, total: working.length },
      { id: "attention", rows: waiting, total: waiting.length },
      { id: "idle", rows: shown, total: idle.length },
    ],
    hidden: idle.length - shown.length,
  }
}

export function WorkbenchHomeBoard(props: {
  client: OpencodeClient
  project: WorkspaceEntry
  eventSource?: WorkspaceEventSource
  onUnauthorized?: () => void
}) {
  const [store, setStore] = createStore({
    rows: [] as Session[],
    archivedRows: [] as Session[],
    archivePhase: "unloaded" as "unloaded" | "loading" | "ready" | "error",
    archiveOpen: false,
    statuses: {} as Record<string, SessionStatus>,
    permissions: {} as Record<string, string>,
    questions: {} as Record<string, string>,
    phase: "loading" as "loading" | "ready" | "error",
    expanded: false,
    actionError: false,
    pending: {} as Record<string, boolean | undefined>,
  })
  const archivedID = createUniqueId()
  let scope = new AbortController()
  let archiveRun: AbortController | undefined
  let loadRun = 0
  let pendingEvents: BufferedEvents | undefined
  onCleanup(() => archiveRun?.abort())

  const attention = createMemo(() => attentionOfRequests(store.permissions, store.questions))
  const view = createMemo(() =>
    boardLanes(store.rows, store.statuses, attention(), store.expanded ? Number.MAX_SAFE_INTEGER : BOARD_IDLE_LIMIT),
  )
  const groupLabel = (group: BoardGroup) =>
    group === "working" ? boardCopy("working") : group === "attention" ? boardCopy("attention") : boardCopy("idle")

  function removeStatus(sessionID: string) {
    setStore(
      "statuses",
      produce((statuses) => {
        delete statuses[sessionID]
      }),
    )
  }

  function addRequest(kind: "permissions" | "questions", requestID: string, sessionID: string) {
    if (!requestID || !sessionID) return
    setStore(kind, requestID, sessionID)
  }

  function dropRequest(kind: "permissions" | "questions", requestID: string) {
    if (!requestID) return
    setStore(
      kind,
      produce((requests) => {
        delete requests[requestID]
      }),
    )
  }

  function forgetSession(sessionID: string) {
    setStore("rows", (rows) => removeHomeSession(rows, sessionID))
    setStore("archivedRows", (rows) => removeHomeSession(rows, sessionID))
    removeStatus(sessionID)
    for (const kind of ["permissions", "questions"] as const) {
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

  // 归档态决定了会话该出现在哪一边；事件与本地动作都走同一条合并路径。
  function applySession(info: Session) {
    if (!info?.id) return
    const archived = info.time?.archived != null
    const belongs = sessionBelongs(info, props.project.id, archived)
    if (!belongs) {
      setStore("rows", (rows) => removeHomeSession(rows, info.id))
      setStore("archivedRows", (rows) => removeHomeSession(rows, info.id))
      return
    }
    if (archived) {
      setStore("rows", (rows) => removeHomeSession(rows, info.id))
      if (store.archivePhase !== "unloaded") setStore("archivedRows", (rows) => upsertHomeSession(rows, info))
    } else {
      setStore("rows", (rows) => upsertHomeSession(rows, info))
      setStore("archivedRows", (rows) => removeHomeSession(rows, info.id))
    }
  }

  // 快照在途时到达的事件先入队，快照落地后按序重放，避免旧响应盖掉更新的会话/状态。
  function dispatch(event: Event) {
    const buffer = pendingEvents
    if (buffer && !buffer.done) {
      buffer.events.push(event)
      return
    }
    handleEvent(event)
  }

  function settle(buffer: BufferedEvents) {
    buffer.done = true
    if (pendingEvents === buffer) pendingEvents = undefined
    for (const event of buffer.events.splice(0)) handleEvent(event)
  }

  function load(preserve = false) {
    const { id, directory } = props.project
    const { signal } = scope
    const run = ++loadRun
    const buffer: BufferedEvents = { events: [], done: false }
    pendingEvents = buffer
    if (!preserve) setStore("phase", "loading")
    void loadHomeSessions(props.client, { directory, projectID: id, archived: false }, signal).then(
      async (rows) => {
        if (signal.aborted || run !== loadRun) return
        setStore("rows", rows)
        // 只为确实有会话的目录取状态：没会话的 sandbox 不该因首页而被拉起一套实例。
        const directories = [...new Map(rows.map((row) => [pathKey(row.directory), row.directory])).values()]
        const statuses: Record<string, SessionStatus> = {}
        const attentionRequests: AttentionRequests = { permissions: {}, questions: {} }
        await Promise.all(
          directories.map(async (worktree) => {
            try {
              const [next, requests] = await Promise.all([
                loadHomeStatuses(props.client, worktree, signal),
                loadHomeAttention(props.client, worktree, signal),
              ])
              for (const [sessionID, status] of Object.entries(next)) {
                if (status.type !== "idle") statuses[sessionID] = status
              }
              Object.assign(attentionRequests.permissions, requests.permissions)
              Object.assign(attentionRequests.questions, requests.questions)
            } catch (error) {
              if (signal.aborted || responseStatus(error) === 401) return
              // 已删除的工作树读不到状态时保留会话本身，不让整块看板失败。
            }
          }),
        )
        if (signal.aborted || run !== loadRun) return
        setStore("statuses", reconcile(statuses))
        setStore("permissions", reconcile(attentionRequests.permissions))
        setStore("questions", reconcile(attentionRequests.questions))
        settle(buffer)
        setStore("phase", "ready")
      },
      (error: unknown) => {
        if (signal.aborted || run !== loadRun) return
        settle(buffer)
        if (responseStatus(error) === 401) return props.onUnauthorized?.()
        if (preserve && store.rows.length > 0) return
        setStore("phase", "error")
      },
    )
  }

  function loadArchives(refresh = false) {
    if (store.archivePhase === "loading") return
    if (!refresh && store.archivePhase === "ready") return
    const { id, directory } = props.project
    const { signal } = scope
    archiveRun?.abort()
    const run = new AbortController()
    archiveRun = run
    const wasReady = store.archivePhase === "ready"
    if (!wasReady) setStore("archivePhase", "loading")
    void loadHomeSessions(props.client, { directory, projectID: id, archived: true }, run.signal).then(
      (rows) => {
        if (!signal.aborted && archiveRun === run) {
          setStore({ archivedRows: rows, archivePhase: "ready" })
        }
      },
      (error: unknown) => {
        if (signal.aborted || archiveRun !== run) return
        if (responseStatus(error) === 401) return props.onUnauthorized?.()
        // 后台刷新失败时保留已加载的归档列表，只有首载失败才显示错误态。
        if (!wasReady) setStore("archivePhase", "error")
      },
    )
  }

  function toggleArchived() {
    const next = !store.archiveOpen
    setStore("archiveOpen", next)
    if (next) loadArchives()
  }

  async function toggleArchive(session: Session, archived: boolean) {
    if (store.pending[session.id]) return
    const { signal } = scope
    setStore("pending", session.id, true)
    setStore("actionError", false)
    try {
      const info = await setSessionArchived(props.client, session, !archived, signal)
      if (signal.aborted) return
      dispatch({
        id: info.id,
        type: "session.updated",
        properties: { sessionID: info.id, info },
      } as Event)
    } catch (error) {
      if (signal.aborted) return
      if (responseStatus(error) === 401) return props.onUnauthorized?.()
      setStore("actionError", true)
    } finally {
      if (!signal.aborted) setStore("pending", session.id, undefined)
    }
  }

  function handleEvent(event: Event) {
    switch (event.type) {
      case "session.created":
      case "session.updated":
        applySession(event.properties.info)
        return
      case "session.deleted":
        forgetSession(event.properties.sessionID)
        return
      case "session.status": {
        const { sessionID, status } = event.properties
        if (!sessionID) return
        if (status.type === "idle") removeStatus(sessionID)
        else setStore("statuses", sessionID, status)
        return
      }
      case "session.idle":
        removeStatus(event.properties.sessionID)
        return
      case "permission.asked": {
        const request = event.properties as PermissionRequest
        addRequest("permissions", request.id, request.sessionID)
        return
      }
      case "permission.replied":
        dropRequest("permissions", event.properties.requestID)
        return
      case "question.asked": {
        const request = event.properties as QuestionRequest
        addRequest("questions", request.id, request.sessionID)
        return
      }
      case "question.replied":
      case "question.rejected":
        dropRequest("questions", event.properties.requestID)
        return
      default:
        return
    }
  }

  createEffect(
    on(
      () => [props.client, props.project.id, props.project.directory] as const,
      () => {
        scope.abort()
        const controller = new AbortController()
        scope = controller
        archiveRun = undefined
        onCleanup(() => controller.abort())
        setStore({
          rows: [],
          archivedRows: [],
          archivePhase: "unloaded",
          archiveOpen: false,
          phase: "loading",
          expanded: false,
          actionError: false,
        })
        setStore("statuses", reconcile({}))
        setStore("permissions", reconcile({}))
        setStore("questions", reconcile({}))
        setStore("pending", reconcile({}))
        load()
      },
      { defer: false },
    ),
  )

  // 只用首页注入的那条事件流；断线重连后按订阅后的权威快照补拉一次。
  createEffect(
    on(
      () => props.eventSource,
      (source) => {
        if (!source) return
        onCleanup(
          source.listenGlobal(
            (event) => {
              if (HOME_EVENT_TYPES.has(event.type)) dispatch(event)
            },
            () => {
              load(true)
              if (store.archiveOpen && store.archivePhase !== "unloaded") loadArchives(true)
            },
          ),
        )
      },
      { defer: false },
    ),
  )

  return (
    <section class="workbench-home-board" data-component="workbench-home-board" aria-label={boardCopy("title")}>
      <header class="workbench-home-board-head">
        <h2>{boardCopy("title")}</h2>
        <button
          type="button"
          class="workbench-home-board-toggle"
          data-action="board-archived-toggle"
          aria-expanded={store.archiveOpen}
          aria-controls={store.archiveOpen ? archivedID : undefined}
          onClick={toggleArchived}
        >
          <Icon name="archive" />
          <span>{boardCopy("archived")}</span>
          <Show when={store.archivePhase === "ready"}>
            <b>{store.archivedRows.length}</b>
          </Show>
        </button>
      </header>
      <Show
        when={store.phase !== "error"}
        fallback={
          <p class="workbench-home-board-message" role="alert">
            <span>{boardCopy("loadError")}</span>
            <button type="button" data-action="board-retry" onClick={() => load()}>
              {boardCopy("retry")}
            </button>
          </p>
        }
      >
        <Show
          when={store.phase === "ready" || store.rows.length > 0}
          fallback={
            <p class="workbench-home-board-message" role="status">
              {boardCopy("waiting")}
            </p>
          }
        >
          <div class="workbench-home-board-lanes">
            <For each={view().lanes}>
              {(lane) => (
                <section class="workbench-home-board-lane" data-lane={lane.id} aria-label={groupLabel(lane.id)}>
                  <header class="workbench-home-board-lane-head">
                    <i class="workbench-home-board-dot" data-tone={lane.id} aria-hidden="true" />
                    <span>{groupLabel(lane.id)}</span>
                    <b>{lane.total}</b>
                  </header>
                  <For each={lane.rows} fallback={<p class="workbench-home-board-empty">{boardCopy("empty")}</p>}>
                    {(session) => (
                      <BoardCard
                        session={session}
                        lane={lane.id}
                        projectID={props.project.id}
                        projectDirectory={props.project.directory}
                        reason={lane.id === "attention" ? labels[pendingReason(session.id, attention())!] : undefined}
                        running={
                          lane.id === "working"
                            ? store.statuses[session.id]?.type === "retry"
                              ? labels.retrying
                              : labels.running
                            : undefined
                        }
                        busy={!!store.pending[session.id]}
                        onToggle={toggleArchive}
                      />
                    )}
                  </For>
                  <Show when={lane.id === "idle" && view().hidden > 0}>
                    <div class="workbench-home-board-more">
                      <p data-slot="board-hidden">{boardCopy("hidden", { count: view().hidden })}</p>
                      <button type="button" data-action="board-idle-expand" onClick={() => setStore("expanded", true)}>
                        {boardCopy("expand")}
                      </button>
                    </div>
                  </Show>
                  <Show when={lane.id === "idle" && store.expanded && lane.total > BOARD_IDLE_LIMIT}>
                    <button
                      type="button"
                      class="workbench-home-board-more-button"
                      data-action="board-idle-collapse"
                      onClick={() => setStore("expanded", false)}
                    >
                      {boardCopy("collapse")}
                    </button>
                  </Show>
                </section>
              )}
            </For>
          </div>
        </Show>
      </Show>
      <Show when={store.archiveOpen}>
        <section id={archivedID} class="workbench-home-board-archived" data-slot="board-archived">
          <header class="workbench-home-board-lane-head">
            <i class="workbench-home-board-dot" data-tone="archived" aria-hidden="true" />
            <span>{boardCopy("archived")}</span>
            <Show when={store.archivePhase === "ready"}>
              <b>{store.archivedRows.length}</b>
            </Show>
          </header>
          <Show
            when={store.archivePhase !== "error"}
            fallback={
              <p class="workbench-home-board-message" role="alert">
                <span>{boardCopy("archivedError")}</span>
                <button type="button" data-action="board-archived-retry" onClick={() => loadArchives(true)}>
                  {boardCopy("retry")}
                </button>
              </p>
            }
          >
            <Show
              when={store.archivePhase === "ready"}
              fallback={
                <p class="workbench-home-board-message" role="status">
                  {boardCopy("waiting")}
                </p>
              }
            >
              <div class="workbench-home-board-cards">
                <For
                  each={store.archivedRows}
                  fallback={<p class="workbench-home-board-empty">{boardCopy("archivedEmpty")}</p>}
                >
                  {(session) => (
                    <BoardCard
                      session={session}
                      lane="idle"
                      archived
                      projectID={props.project.id}
                      projectDirectory={props.project.directory}
                      busy={!!store.pending[session.id]}
                      onToggle={toggleArchive}
                    />
                  )}
                </For>
              </div>
            </Show>
          </Show>
        </section>
      </Show>
      <Show when={store.actionError}>
        <p class="workbench-home-board-message" role="alert">
          {boardCopy("actionError")}
        </p>
      </Show>
    </section>
  )
}

function BoardCard(props: {
  session: Session
  lane: BoardGroup
  projectID: string
  projectDirectory: string
  archived?: boolean
  reason?: string
  running?: string
  busy: boolean
  onToggle: (session: Session, archived: boolean) => Promise<void>
}) {
  const parts = createMemo(() => sessionTitleParts(props.session.title))
  const title = createMemo(() => sessionDisplayTitle(parts().text || props.session.title))
  // 项目主目录是常量，印出来没有信息量；只有工作树/sandbox 会话才展示目录名。
  const folder = createMemo(() =>
    pathKey(props.session.directory) === pathKey(props.projectDirectory)
      ? undefined
      : directoryName(props.session.directory),
  )
  const status = createMemo(() => props.reason ?? props.running)
  const action = () => (props.archived ? boardCopy("restore") : boardCopy("archive"))
  return (
    <div
      class="workbench-home-board-card"
      data-session-id={props.session.id}
      data-lane={props.archived ? "archived" : props.lane}
    >
      <a
        href={workspaceHref("code", props.projectID, props.session.id)}
        data-action="board-open"
        aria-label={`${boardCopy("open")}: ${title()}`}
        title={title()}
      >
        <strong class="workbench-home-board-title" data-slot="board-card-title">
          {title()}
        </strong>
        <small class="workbench-home-board-meta">
          <Show when={parts().persona}>
            <span data-slot="board-card-soul">{parts().persona}</span>
          </Show>
          <Show when={folder()}>
            <span data-slot="board-card-folder">{folder()}</span>
          </Show>
          <span data-slot="board-card-date">{sessionStamp(props.session)}</span>
        </small>
        <Show when={status() || props.session.time?.compacting}>
          <span
            class="workbench-home-board-status"
            data-slot="board-card-status"
            data-tone={props.reason ? "attention" : props.running ? "working" : undefined}
          >
            <Show when={status()}>{(text) => <span>{text()}</span>}</Show>
            <Show when={props.session.time?.compacting}>
              <span class="workbench-home-board-badge">{labels.compacting}</span>
            </Show>
          </span>
        </Show>
      </a>
      <button
        type="button"
        class="workbench-home-board-action"
        data-action={props.archived ? "board-restore" : "board-archive"}
        aria-label={`${action()} · ${title()}`}
        disabled={props.busy}
        onClick={() => void props.onToggle(props.session, !!props.archived)}
      >
        {action()}
      </button>
    </div>
  )
}
