import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
} from "@redcode-ai/sdk/v2/client"
import { batch, createEffect, createMemo, createSignal, on, onCleanup, onMount, Show } from "solid-js"
import { createStore, produce, reconcile } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import type { MusicPlayer } from "./music-player"
import type { IslandClipboard } from "./island-clipboard"
import type { HistoryScope } from "./reader-actions"
import { ActivityIsland, type IslandApproval, type IslandSessions } from "./workbench-activity-island"
import {
  ISLAND_PAGE_SIZE,
  compareSessions,
  laneBuckets,
  loadDirectoryActivity,
  loadIslandPage,
  pendingReason,
  removeHomeSession,
  sessionBelongs,
  sessionOwnerMatches,
  HOME_EVENT_TYPES,
  upsertHomeSession,
  workbenchLabels,
  type AttentionRequests,
  type Collection,
  type CollectionPhase,
} from "./workbench-home-data"
import { createEventSource, type WorkspaceEventSource } from "./session-event-source"
import { setSessionArchived } from "./session-archive"
import { guiV2Locale } from "./strings"
import { activityByDirectory, readSessionActivity, type SessionActivity } from "./session-activity"
import { responseStatus } from "./session-error"

type LivePhase = Exclude<CollectionPhase, "unloaded">

type SessionScope = { client: OpencodeClient; directory: string; projectID: string }
type IslandProps = {
  eventSource?: WorkspaceEventSource
  directories?: readonly string[]
  mode?: "code" | "chat"
  preload?: boolean
  currentSessionID?: string
  onUnauthorized?: () => void
}

export function WorkbenchSessionIsland(
  props: Partial<SessionScope> &
    IslandProps & {
      history?: HistoryScope
      serverKey?: string
      music?: MusicPlayer
      clipboard?: IslandClipboard
      approvals?: readonly IslandApproval[]
      reply?: Pick<Session, "title"> & { href?: string; sessionID?: string }
    },
) {
  const [sessions, setSessions] = createSignal<IslandSessions>()
  const scope = createMemo(() => {
    const { client, directory, projectID } = props
    if (client && directory && projectID) return { client, directory, projectID }
  }, undefined, {
    // Resolving the home draft can re-publish the same scope. Keep its in-flight page.
    equals: (a, b) => a?.client === b?.client && a?.directory === b?.directory && a?.projectID === b?.projectID,
  })
  return (
    <>
      <Show when={scope()}>
        {(ready) => (
          <SessionData
            {...ready()}
            eventSource={props.eventSource}
            directories={props.directories}
            mode={props.mode}
            preload={props.preload}
            currentSessionID={props.currentSessionID}
            onUnauthorized={props.onUnauthorized}
            publish={setSessions}
          />
        )}
      </Show>
      <ActivityIsland
        serverKey={props.serverKey}
        mode={props.mode}
        music={props.music}
        clipboard={props.clipboard}
        history={props.history}
        onUnauthorized={props.onUnauthorized}
        sessions={sessions()}
        approvals={props.approvals}
        reply={props.reply}
        currentSessionID={props.currentSessionID}
      />
    </>
  )
}

function SessionData(props: SessionScope & IslandProps & { publish: (model?: IslandSessions) => void }) {
  const labels = createMemo(() => workbenchLabels(guiV2Locale))
  const [store, setStore] = createStore({
    watching: false,
    rows: [] as Session[],
    archivedRows: [] as Session[],
    activeRoots: {} as Record<string, Session>,
    limit: ISLAND_PAGE_SIZE,
    archiveLimit: ISLAND_PAGE_SIZE,
    archivePhase: "unloaded" as CollectionPhase,
    statuses: {} as SessionActivity["statuses"],
    parents: {} as Record<string, string>,
    // requestID → sessionID：同一会话可挂着多条请求，答一条只删那一条。
    permissionRequests: {} as Record<string, string>,
    questionRequests: {} as Record<string, string>,
    phase: "loading" as LivePhase,
    auxiliaryReady: false,
    auxiliaryError: false,
    confirmedRows: {} as Record<string, number>,
    actionError: false,
  })
  const [pendingWrites, setPendingWrite] = createStore<Record<string, boolean | undefined>>({})
  const lineageInFlight = new Map<string, AbortSignal>()
  type Buffered = { event: Event; directory?: string }
  let active:
    | {
        controller: AbortController
        events: Map<string, Buffered>
        rowsDone: boolean
        auxiliaryDone: boolean
        done: boolean
      }
    | undefined
  let scope: AbortController
  let archiveChanges: Map<string, Session | undefined> | undefined

  type PagedGroup = "idle" | "archived"
  type PageState = { next?: string; loading: boolean; error: boolean }
  const emptyPage = (): PageState => ({ next: undefined, loading: false, error: false })
  const [pages, setPages] = createStore({ idle: emptyPage(), archived: emptyPage() })
  const pageRuns = new Map<PagedGroup, { controller: AbortController; changes: Map<string, Session | undefined> }>()
  function cancelPage(group: PagedGroup) {
    pageRuns.get(group)?.controller.abort()
    pageRuns.delete(group)
    setPages(group, { loading: false, error: false })
  }
  const queryFor = (archived: boolean, cursor?: string) => ({
    directory: props.directory,
    projectID: props.projectID,
    chat: props.mode === "chat",
    archived,
    cursor,
  })

  const directories = createMemo(
    () => {
      const dirs = new Map<string, string>()
      for (const directory of [props.directory, ...(props.directories ?? [])])
        if (directory) dirs.set(pathKey(directory), directory)
      return [...dirs.values()]
    },
    [],
    { equals: (a, b) => a.length === b.length && a.every((value, i) => value === b[i]) },
  )

  const chatDirectory = () => (props.mode === "chat" ? props.directory : undefined)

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
    const next: SessionActivity["statuses"] = {}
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
        if (signal.aborted || !data || data.id !== current || !sessionOwnerMatches(data, projectID, chatDirectory()))
          break
        if (!data.parentID) {
          if (sessionBelongs(data, projectID, false, chatDirectory())) setStore("activeRoots", data.id, data)
          break
        }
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
  const live = createMemo(() => {
    const active = rootStatuses()
    const pending = attention()
    const combined = new Map(store.rows.map((row) => [row.id, row]))
    for (const row of Object.values(store.activeRoots)) {
      if ((active[row.id] || pendingReason(row.id, pending)) && !combined.has(row.id)) combined.set(row.id, row)
    }
    return laneBuckets([...combined.values()].sort(compareSessions), active, pending)
  })
  const confirmed = (row: Session) => store.auxiliaryReady || store.confirmedRows[row.id] === row.time.updated
  const pendingRows = () =>
    store.phase !== "ready"
      ? []
      : live()
          .idle.filter((row) => !confirmed(row))
          .slice(0, store.limit)
  const rowsFor = (key: Collection) =>
    key === "archived"
      ? store.archivedRows.slice(0, store.archiveLimit)
      : key === "idle"
        ? live().idle.filter(confirmed).slice(0, store.limit)
        : live().working
  const phaseFor = (key: Collection) => (key === "archived" ? store.archivePhase : store.phase)
  // A session row can be opened before its worktree status is available. Until all
  // status snapshots arrive, unclassified rows stay in a neutral pending group.
  // Coalesce events by entity while reads are pending, then replay after each
  // snapshot so an older response can never overwrite a newer live update.
  function startLoad(options: { preserve?: boolean; connection?: AbortSignal } = {}) {
    const { client, directory, projectID } = props
    if (!directory || !projectID) {
      setStore({
        rows: [],
        statuses: {},
        permissionRequests: {},
        questionRequests: {},
        phase: "ready",
        auxiliaryReady: true,
        auxiliaryError: false,
      })
      return
    }
    active?.controller.abort()
    cancelPage("idle")
    const controller = new AbortController()
    const run = {
      controller,
      events: new Map<string, Buffered>(),
      rowsDone: false,
      auxiliaryDone: false,
      done: false,
    }
    active = run
    const owns = () => active === run && !controller.signal.aborted
    const actors = new Map<string, string>()
    const replay = () => {
      for (const { event, directory: scope } of run.events.values()) applyEvent(event, scope)
      run.done = run.rowsDone && run.auxiliaryDone
      if (!run.done) return
      run.events.clear()
      // A fast activity read can precede the page. Resolve only actors still missing from it.
      for (const [id, scope] of actors) rememberLineage(id, scope)
    }
    const confirmedRows = options.preserve
      ? Object.fromEntries(store.rows.filter(confirmed).map((row) => [row.id, row.time.updated]))
      : {}
    batch(() => {
      setStore("confirmedRows", reconcile(confirmedRows))
      setStore({ auxiliaryReady: false, auxiliaryError: false })
      if (!options.preserve) setStore("phase", "loading")
    })

    // Rendering the first page is independent of status/attention reads in other
    // worktrees. Those reads still begin together and share this run's lifetime.
    void loadIslandPage(client, queryFor(false), controller.signal).then(
      (page) => {
        if (!owns()) return
        run.rowsDone = true
        batch(() => {
          setStore({ rows: page.rows, limit: ISLAND_PAGE_SIZE, phase: "ready" })
          setPages("idle", { ...emptyPage(), next: page.next })
          replay()
        })
      },
      (error: unknown) => {
        if (!owns()) return
        if (responseStatus(error) === 401) return unauthorized()
        run.rowsDone = true
        if (!(options.preserve && store.rows.length)) setStore("phase", "error")
        replay()
      },
    )

    async function activity(): Promise<((SessionActivity & { scope: string; partial?: boolean }) | undefined)[]> {
      const paths = directories()
      const connection = options.connection
      // One-directory reads stay local. Never wake every worktree on an outage or access denial.
      if (paths.length > 1 && typeof client.global?.sessionActivity === "function") {
        const snapshot = await readSessionActivity(client, connection ?? controller.signal, !!connection)
        if (!owns() || !snapshot || connection?.aborted) return [undefined]
        if (snapshot !== "legacy") {
          const groups = activityByDirectory(snapshot)
          return paths.flatMap((scope) => {
            const group = groups.get(pathKey(scope))
            return group ? [{ scope, ...group }] : []
          })
        }
      }
      return Promise.all(paths.map(async (scope) => {
        try {
          return { scope, ...await loadDirectoryActivity(client, scope, controller.signal) }
        } catch (error) {
          if (pathKey(scope) === pathKey(directory) && responseStatus(error) === 401) unauthorized()
        }
      }))
    }
    function unauthorized() {
      if (!owns()) return
      controller.abort()
      run.events.clear()
      props.onUnauthorized?.()
    }

    void activity().catch((error) => {
      if (responseStatus(error) === 401) unauthorized()
      return [undefined]
    }).then((extra) => {
      if (!owns()) return
      const statuses: SessionActivity["statuses"] = {}
      const attention: AttentionRequests = { permissions: {}, questions: {} }
      for (const result of extra) {
        if (!result) continue
        for (const [id, status] of Object.entries(result.statuses)) {
          if (status.type === "idle") continue
          statuses[id] = status
          actors.set(id, result.scope)
        }
        Object.assign(attention.permissions, result.attention.permissions)
        Object.assign(attention.questions, result.attention.questions)
        for (const id of [...Object.values(result.attention.permissions), ...Object.values(result.attention.questions)])
          actors.set(id, result.scope)
      }
      run.auxiliaryDone = true
      const failed = extra.some((item) => !item || item.partial)
      batch(() => {
        setStore({ auxiliaryReady: !failed, auxiliaryError: failed })
        setStore("confirmedRows", reconcile({}))
        setStore("activeRoots", reconcile({}))
        setStore("statuses", reconcile(statuses))
        setStore("permissionRequests", reconcile(attention.permissions))
        setStore("questionRequests", reconcile(attention.questions))
        replay()
      })
    })
  }

  function eventKey(event: Event) {
    switch (event.type) {
      case "session.created":
      case "session.updated":
        return `session:${event.properties.info.id}`
      case "session.deleted":
        return `session:${event.properties.sessionID}`
      case "session.status":
      case "session.idle":
        return `status:${event.properties.sessionID}`
      case "permission.asked":
        return `permission:${event.properties.id}`
      case "permission.replied":
        return `permission:${event.properties.requestID}`
      case "question.asked":
        return `question:${event.properties.id}`
      case "question.replied":
      case "question.rejected":
        return `question:${event.properties.requestID}`
      default:
        return event.id
    }
  }

  function mergePage(
    rows: readonly Session[],
    incoming: readonly Session[],
    changes: Map<string, Session | undefined>,
  ) {
    const byID = new Map([...rows, ...incoming].map((row) => [row.id, row]))
    for (const [id, row] of changes) {
      if (row) byID.set(id, row)
      else byID.delete(id)
    }
    return [...byID.values()].sort(compareSessions)
  }

  function loadArchives(refresh = false) {
    if (archiveChanges || (store.archivePhase !== "unloaded" && !refresh)) return
    if (!props.directory || !props.projectID) return
    cancelPage("archived")
    const { signal } = scope
    const changes = new Map<string, Session | undefined>()
    archiveChanges = changes
    if (store.archivePhase !== "ready") setStore("archivePhase", "loading")
    void loadIslandPage(props.client, queryFor(true), signal).then(
      (page) => {
        if (signal.aborted || archiveChanges !== changes) return
        const rows = mergePage([], page.rows, changes).slice(0, ISLAND_PAGE_SIZE)
        archiveChanges = undefined
        setStore({ archivedRows: rows, archiveLimit: ISLAND_PAGE_SIZE, archivePhase: "ready" })
        setPages("archived", { ...emptyPage(), next: page.next })
      },
      (error: unknown) => {
        if (signal.aborted || archiveChanges !== changes) return
        archiveChanges = undefined
        if (responseStatus(error) === 401) return props.onUnauthorized?.()
        if (store.archivePhase !== "ready") setStore("archivePhase", "error")
      },
    )
  }

  function loadMore(group: Collection) {
    if (group === "working" || phaseFor(group) !== "ready" || pageRuns.has(group)) return
    if ((group === "idle" && active && !active.rowsDone) || (group === "archived" && archiveChanges)) return
    const cursor = pages[group].next
    if (!cursor) return
    const archived = group === "archived"
    const run = { controller: new AbortController(), changes: new Map<string, Session | undefined>() }
    pageRuns.set(group, run)
    setPages(group, { loading: true, error: false })
    const owns = () => pageRuns.get(group) === run && !run.controller.signal.aborted
    void loadIslandPage(props.client, queryFor(archived, cursor), run.controller.signal).then(
      (page) => {
        if (!owns()) return
        pageRuns.delete(group)
        const limit = (archived ? store.archiveLimit : store.limit) + ISLAND_PAGE_SIZE
        const rows = mergePage(archived ? store.archivedRows : store.rows, page.rows, run.changes)
        if (archived) setStore({ archivedRows: rows, archiveLimit: limit })
        else setStore({ rows, limit })
        setPages(group, { ...emptyPage(), next: page.next === cursor ? undefined : page.next })
      },
      (error: unknown) => {
        if (!owns()) return
        pageRuns.delete(group)
        setPages(group, { loading: false, error: true })
        if (responseStatus(error) === 401) props.onUnauthorized?.()
      },
    )
  }

  function syncArchive(id: string, info?: Session) {
    if (store.archivePhase === "unloaded") return
    const row = info && sessionBelongs(info, props.projectID, true, chatDirectory()) ? info : undefined
    archiveChanges?.set(id, row)
    if (row) setStore("archivedRows", (rows) => upsertHomeSession(rows, row, store.archiveLimit + ISLAND_PAGE_SIZE))
    else if (store.archivedRows.some((item) => item.id === id)) {
      setStore("archivedRows", (rows) => removeHomeSession(rows, id))
    }
  }

  createEffect(
    on(
      [() => props.client, () => props.directory, () => props.projectID, () => props.mode, directories],
      () => {
        scope = new AbortController()
        archiveChanges = undefined
        setPendingWrite(reconcile({}))
        onCleanup(() => {
          scope.abort()
          active?.controller.abort()
          cancelPage("idle")
          cancelPage("archived")
        })
        setStore({
          rows: [],
          archivedRows: [],
          limit: ISLAND_PAGE_SIZE,
          archiveLimit: ISLAND_PAGE_SIZE,
          archivePhase: "unloaded",
          watching: false,
          statuses: {},
          permissionRequests: {},
          questionRequests: {},
          phase: "loading",
          auxiliaryReady: false,
          auxiliaryError: false,
          confirmedRows: {},
          actionError: false,
        })
        setPages("idle", emptyPage())
        setPages("archived", emptyPage())
        setStore("confirmedRows", reconcile({}))
        setStore("activeRoots", reconcile({}))
        setStore("statuses", reconcile({}))
        setStore("parents", reconcile({}))
        setStore("permissionRequests", reconcile({}))
        setStore("questionRequests", reconcile({}))
      },
      { defer: false },
    ),
  )

  function watchProject() {
    if (store.watching) return
    setStore("watching", true)
    startLoad()
  }

  createEffect(() => {
    if (props.preload && !store.watching) watchProject()
  })

  createEffect(
    on(
      () => [store.watching && props.client, props.eventSource] as const,
      ([client, shared]) => {
        if (!client) return
        const source = shared ?? createEventSource(client)
        onCleanup(
          source.listenGlobal(
            (event, directory) => {
              if (HOME_EVENT_TYPES.has(event.type)) handleEvent(event, directory)
            },
            (connection) => {
              // The subscription can become ready after the first page was fetched.
              startLoad({ preserve: true, connection })
              if (store.archivePhase !== "unloaded") loadArchives(true)
            },
          ),
        )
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

  function handleEvent(event: Event, directory?: string) {
    if (
      directory &&
      event.type !== "session.created" &&
      event.type !== "session.updated" &&
      !directories().some((scope) => pathKey(scope) === pathKey(directory))
    )
      return
    if (event.type === "session.created" || event.type === "session.updated") {
      const row = event.properties.info
      syncArchive(row.id, row)
      for (const [group, run] of pageRuns) {
        run.changes.set(
          row.id,
          sessionBelongs(row, props.projectID, group === "archived", chatDirectory()) ? row : undefined,
        )
      }
    } else if (event.type === "session.deleted") {
      syncArchive(event.properties.sessionID)
      for (const run of pageRuns.values()) run.changes.set(event.properties.sessionID, undefined)
    }
    // Update visible rows immediately, retaining the last event for each entity
    // until both reads finish. Reinsertion preserves event ordering for deletion.
    if (active && !active.done && !active.controller.signal.aborted) {
      const key = eventKey(event)
      active.events.delete(key)
      active.events.set(key, { event, directory })
    }
    applyEvent(event, directory)
  }

  function applyEvent(event: Event, directory = props.directory) {
    switch (event.type) {
      case "session.created":
      case "session.updated": {
        const info = event.properties.info
        if (!info?.id) return
        if (info.parentID && sessionOwnerMatches(info, props.projectID, chatDirectory()))
          setStore("parents", info.id, info.parentID)
        const present = store.rows.some((row) => row.id === info.id)
        if (sessionBelongs(info, props.projectID, false, chatDirectory())) {
          setStore("rows", (rows) => upsertHomeSession(rows, info, store.limit + ISLAND_PAGE_SIZE))
          if (store.activeRoots[info.id]) setStore("activeRoots", info.id, info)
        } else {
          if (present) setStore("rows", (rows) => removeHomeSession(rows, info.id))
          if (store.activeRoots[info.id])
            setStore(
              "activeRoots",
              produce((roots) => {
                delete roots[info.id]
              }),
            )
        }
        return
      }
      case "session.deleted": {
        setStore("rows", (rows) => removeHomeSession(rows, event.properties.sessionID))
        if (store.activeRoots[event.properties.sessionID]) {
          setStore(
            "activeRoots",
            produce((roots) => {
              delete roots[event.properties.sessionID]
            }),
          )
        }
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
        // message.* / token 级事件只影响会话正文，无需重新读取会话列表。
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

  const model: IslandSessions = {
    get projectID() {
      return props.projectID
    },
    get currentSessionID() {
      return props.currentSessionID
    },
    rowsFor,
    pendingRows,
    pendingError: () => store.auxiliaryError,
    phaseFor,
    waitingLabel,
    loadArchives,
    hasMore: (key) => key !== "working" && Boolean(pages[key].next),
    loadingMore: (key) => key !== "working" && pages[key].loading,
    moreError: (key) => key !== "working" && pages[key].error,
    loadMore,
    runningLabel: (id) => (rootStatuses()[id]?.type === "retry" ? labels().retrying : labels().running),
    onBrowse: watchProject,
    retryLive: startLoad,
    busy: (id) => !!pendingWrites[id],
    get actionError() {
      return store.actionError
    },
    onToggle: toggleArchive,
  }
  onMount(() => props.publish(model))
  onCleanup(() => props.publish(undefined))
  return null
}
