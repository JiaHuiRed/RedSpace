import { windowPreference } from "./window-preference"
import type { Event, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show, untrack } from "solid-js"
import { pathKey } from "@/utils/path-key"
import {
  activityByDirectory,
  readSessionActivity,
  deskFor,
  officeDesks,
  officeState,
  workspaceDesk,
  stateOrder,
  type OfficeActivity,
  type OfficeDesk,
  type OfficeState,
} from "./office-data"
import { newPlay, OfficeLounge, type Play } from "./office-lounge"
import { OfficeWorker } from "./office-worker"
import { codeSoulRoster } from "./code-soul-roster"
import type { WorkspaceEventSource } from "./session-event-source"
import {
  compareSessions,
  directoryName,
  loadDirectoryActivity,
  loadHomeSessions,
  sessionBelongs,
  sessionOwnerMatches,
  usableDirectory,
} from "./workbench-home-data"
import { workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import { buildWorkspaceCatalog, loadWorkspaceCatalog } from "./workspace-catalog"
import "./office-preview.css"

type ProjectScope = Pick<WorkspaceEntry, "id" | "title" | "directory" | "sandboxes">
type Scope = { id: string; title: string; directory: string; chat: boolean }
type Slice = OfficeActivity & {
  rows: Session[]
  roots: Record<string, string>
  ignored: ReadonlySet<string>
  ready: boolean
}
type OfficeData = {
  scopes: Scope[]
  slices: Map<string, Slice>
  desks: OfficeDesk[]
  rosterOK: boolean
  catalogOK: boolean
  companionsOK: boolean
}
type Entry = { row: Session; owner: Scope; state: OfficeState; desk: string | null; active: boolean; running: boolean }
type Props = {
  companionName?: string
  client?: OpencodeClient
  eventSource?: WorkspaceEventSource
  currentProject?: ProjectScope
  onClose: () => void
}

const labels: Record<OfficeState, string> = {
  pending: "等你确认",
  busy: "工作中",
  retry: "重试中",
  idle: "空闲",
  unknown: "未同步",
}

function scopeKey(owner: Scope) {
  return JSON.stringify([owner.chat, owner.id, pathKey(owner.directory)])
}

function codeScopes(catalog: readonly ProjectScope[], current?: ProjectScope): Scope[] {
  const scopes = new Map<string, Scope>()
  for (const item of current ? [...catalog, current] : catalog) {
    for (const directory of [item.directory, ...(item.sandboxes ?? [])].filter(usableDirectory)) {
      const scope = { id: item.id, directory, title: item.title, chat: false }
      if (!scopes.has(scopeKey(scope))) scopes.set(scopeKey(scope), scope)
    }
  }
  return [...scopes.values()]
}

const taskLabel = (owner: Scope) => {
  if (owner.chat) return owner.title
  const folder = directoryName(owner.directory)
  return folder === owner.title ? folder : `${owner.title} · ${folder}`
}

function empty(): Slice {
  return { rows: [], roots: {}, ignored: new Set(), statuses: {}, attention: { permissions: {}, questions: {} }, ready: false }
}

function activeIDs(slice: OfficeActivity) {
  return new Set([
    ...Object.keys(slice.statuses).filter((id) => slice.statuses[id]?.type !== "idle"),
    ...Object.values(slice.attention.permissions),
    ...Object.values(slice.attention.questions),
  ])
}

// Closing the dialog releases its listener and requests. Keep just the last visible
// tasks for this connection, never the optional history or a claim that anyone is idle.
const previousOffice = new WeakMap<OpencodeClient, OfficeData>()

function offline(snapshot?: OfficeData): OfficeData {
  const slices = new Map<string, Slice>()
  for (const [key, slice] of snapshot?.slices ?? []) {
    const roots = new Set([...activeIDs(slice)].map((id) => slice.roots[id] ?? id))
    if (roots.size) slices.set(key, { ...slice, rows: slice.rows.filter((row) => roots.has(row.id)), ready: false })
  }
  return {
    scopes: snapshot?.scopes ?? [],
    slices,
    desks: snapshot?.desks ?? [],
    rosterOK: false,
    catalogOK: false,
    companionsOK: false,
  }
}

function needsRoot(slice: Slice, id: string) {
  return !slice.ignored.has(id) && !slice.rows.some((row) => row.id === (slice.roots[id] ?? id))
}

function scopeReady(slice?: Slice) {
  if (!slice?.ready) return false
  const visible = new Set(slice.rows.map((row) => row.id))
  for (const id of activeIDs(slice))
    if (!slice.ignored.has(id) && !visible.has(slice.roots[id] ?? id)) return false
  return true
}

// Keep a book while the dialog is closed, never across clients or in chat/draft storage.
const plays = new WeakMap<OpencodeClient, Play>()

export default function OfficePreview(props: Props) {
  const [work, setWork] = createSignal(false)
  const current = createMemo(() => {
    const client = props.client
    const play = (client && plays.get(client)) ?? newPlay()
    if (client) plays.set(client, play)
    return { client, play }
  })
  return (
    <Show when={!work()} fallback={<Workroom {...props} onBack={() => setWork(false)} />}>
      <Show when={current()} keyed>
        {({ client, play }) => (
          <OfficeLounge
            name={props.companionName || "秋秋"}
            play={play}
            onClose={props.onClose}
            onDesks={() => setWork(true)}
            generate={client && (async (prompt, signal) => {
              const result = await client.experimental.generate({ generatePayload: { prompt } }, { signal })
              return result.data?.text
            })}
          />
        )}
      </Show>
    </Show>
  )
}

function Workroom(props: Props & { onBack: () => void }) {
  let dialog!: HTMLDialogElement
  const grouping = windowPreference("office-group")
  const [byWorkspace, setByWorkspace] = createSignal(grouping.get() !== "desk")
  const [camera, setCamera] = createSignal<"room" | "fridge">("room")
  const [selected, select] = createSignal<string | null>()
  const [refresh, setRefresh] = createSignal<() => void>()
  const [loading, setLoading] = createSignal(true)
  const [includeIdle, setIncludeIdle] = createSignal(false)
  const [data, setData] = createSignal<OfficeData>(offline())

  onMount(() => dialog.showModal())
  onCleanup(() => {
    if (dialog?.open) dialog.close()
  })

  createEffect(() => {
    const sdk = props.client
    const current = props.currentProject
    const source = props.eventSource
    const lifetime = new AbortController()
    let run: AbortController | undefined
    const fetching = new Map<string, AbortSignal>()
    let queued: { event: Event; directory?: string }[] | undefined
    if (!sdk || !source) {
      setData(offline())
      setLoading(false)
      return
    }
    setData(previousOffice.get(sdk) ?? offline())
    // null: positively excluded from the scope. undefined (or a failed request):
    // identity unknown, so the activity must still count against idle certainty.
    async function resolveRoot(owner: Scope, id: string, signal: AbortSignal): Promise<Session | null | undefined> {
      if (!sdk) return
      const seen = new Set<string>()
      while (id && !seen.has(id) && seen.size < 16 && !signal.aborted) {
        seen.add(id)
        const response = await sdk.session.get(
          { directory: owner.directory, sessionID: id },
          { signal, throwOnError: true },
        )
        const row = response.data
        if (!row?.id || row.id !== id || !usableDirectory(row.directory)) return
        if (
          row.time?.archived != null ||
          pathKey(row.directory) !== pathKey(owner.directory) ||
          !sessionOwnerMatches(row, owner.id, owner.chat ? owner.directory : undefined)
        )
          return null
        if (!row.parentID) return row
        id = row.parentID
      }
    }

    function load(connection?: AbortSignal) {
      if (!sdk || lifetime.signal.aborted) return
      run?.abort()
      setLoading(true)
      const controller = new AbortController()
      run = controller
      const events: typeof queued = []
      queued = events
      const owns = () => !controller.signal.aborted && !lifetime.signal.aborted
      const showIdle = untrack(includeIdle)
      const activeClient = sdk
      void (async () => {
        const options = { signal: controller.signal, throwOnError: true } as const
        const [profiles, catalog, activity, rosterOK] = await Promise.all([
          sdk.companion.list(options).then((r) => Array.isArray(r.data) ? r.data : undefined).catch(() => undefined),
          loadWorkspaceCatalog(sdk, controller.signal).catch(() => undefined),
          readSessionActivity(sdk, connection ?? controller.signal, !!connection)
            .then((data) => data && data !== "legacy" ? activityByDirectory(data) : data)
            .catch(() => undefined),
          untrack(byWorkspace) ? false : sdk.soul.list(options).then(({ data: souls }) => {
            if (!owns() || !Array.isArray(souls)) return false
            const desks = officeDesks(codeSoulRoster(souls))
            setData((old) => ({ ...old, desks }))
            return true
          }).catch(() => false),
        ])
        if (!owns()) return
        const code = catalog
          ? codeScopes(catalog, catalog.some((entry) => entry.id === current?.id) ? current : undefined)
          : [...new Map([...data().scopes.filter((scope) => !scope.chat), ...codeScopes([], current)]
              .map((scope) => [scopeKey(scope), scope])).values()]
        const scopes = [
          ...code,
          ...(profiles ?? [])
            .filter((p) => p.id && p.directory)
            .map((p) => ({ id: p.id, title: p.name, directory: p.directory, chat: true })),
        ]
        // A successful global snapshot is exhaustive: an absent directory has no live tasks.
        const signal = controller.signal
        const snapshots = new Map<string, Promise<OfficeActivity>>()
        function snapshot(directory: string) {
          const key = pathKey(directory)
          if (activity !== "legacy") return activity?.get(key) ?? empty()
          const existing = snapshots.get(key)
          if (existing) return existing
          const promise = loadDirectoryActivity(activeClient, directory, signal)
          snapshots.set(key, promise)
          return promise
        }
        async function loadScope(owner: Scope): Promise<[string, Slice]> {
          const key = scopeKey(owner)
          if (!activity) return [key, { ...(data().slices.get(key) ?? empty()), ready: false }]
          try {
            const [all, { statuses, attention }] = await Promise.all([
              showIdle ? loadHomeSessions(
                activeClient,
                { directory: owner.directory, projectID: owner.id, chat: owner.chat, archived: false },
                signal,
              ) : Promise.resolve([]),
              snapshot(owner.directory),
            ])
            const rows = all.filter((row) => pathKey(row.directory) === pathKey(owner.directory))
            // Include older active roots outside the recent-session limit when the scoped endpoint returns them.
            const ids = [...activeIDs({ statuses, attention })].filter((id) => !rows.some((row) => row.id === id))
            const roots: Record<string, string> = {}
            const ignored = new Set<string>()
            const found = new Map(rows.map((row) => [row.id, row]))
            await Promise.all(
              ids.map(async (id) => {
                const row = await resolveRoot(owner, id, signal).catch(() => undefined)
                if (row === null) ignored.add(id)
                if (!row) return
                roots[id] = row.id
                if (!found.has(row.id)) found.set(row.id, row)
              }),
            )
            return [key, { rows: [...found.values()], roots, ignored, statuses, attention, ready: true }]
          } catch {
            return [key, { ...(data().slices.get(key) ?? empty()), ready: false }]
          }
        }
        const items: [string, Slice][] = []
        for (let index = 0; index < scopes.length && owns(); index += 4) {
          items.push(...await Promise.all(scopes.slice(index, index + 4).map(loadScope)))
        }
        if (!owns()) return
        setData((old) => ({
          scopes,
          slices: new Map(items),
          desks: old.desks,
          rosterOK,
          catalogOK: catalog !== undefined && activity !== undefined,
          companionsOK: profiles !== undefined,
        }))
        setLoading(false)
        queued = undefined
        for (const { event, directory } of events) apply(event, directory)
      })()
    }
    function apply(event: Event, directory?: string) {
      // File-system/worktree catalog changes can arrive on the global stream;
      // don't react to mere last-open bumps or duplicate the connection.
      if (event.type === "project.updated" || event.type === "project.removed") {
        if (queued) {
          queued.push({ event, directory })
          return
        }
        const id = event.type === "project.updated" ? event.properties.id : event.properties
        const old = data().scopes.filter((scope) => !scope.chat && scope.id === id)
        const next = event.type === "project.updated"
          ? codeScopes(buildWorkspaceCatalog([event.properties]), current?.id === id ? current : undefined)
          : []
        const known = new Map(old.map((scope) => [scopeKey(scope), scope.title]))
        if (old.length !== next.length || next.some((scope) => known.get(scopeKey(scope)) !== scope.title)) load()
        return
      }

      if (
        !directory ||
        !/^(session\.(created|updated|deleted|status|idle)|permission\.(asked|replied)|question\.(asked|replied|rejected))$/.test(
          event.type,
        )
      )
        return
      if (queued) {
        queued.push({ event, directory })
        return
      }
      setData((old) => {
        const slices = new Map(old.slices)
        for (const owner of old.scopes) {
          if (pathKey(owner.directory) !== pathKey(directory)) continue
          const key = scopeKey(owner)
          const previous = slices.get(key)
          if (!previous) continue
          const next: Slice = {
            ...previous,
            statuses: { ...previous.statuses },
            attention: {
              permissions: { ...previous.attention.permissions },
              questions: { ...previous.attention.questions },
            },
          }
          switch (event.type) {
            case "session.created":
            case "session.updated": {
              const row = event.properties.info
              if (next.ignored.has(row.id)) next.ignored = new Set([...next.ignored].filter((id) => id !== row.id))
              next.rows = next.rows.filter((entry) => entry.id !== row.id)
              if (
                pathKey(row.directory) === pathKey(directory) &&
                sessionBelongs(row, owner.id, false, owner.chat ? owner.directory : undefined)
              )
                next.rows = [...next.rows, row]
              break
            }
            case "session.deleted": {
              const id = event.properties.sessionID
              next.rows = next.rows.filter((entry) => entry.id !== id)
              delete next.statuses[id]
              for (const map of [next.attention.permissions, next.attention.questions])
                for (const [requestID, sessionID] of Object.entries(map)) if (sessionID === id) delete map[requestID]
              break
            }
            case "session.status":
              next.statuses[event.properties.sessionID] = event.properties.status
              break
            case "session.idle":
              delete next.statuses[event.properties.sessionID]
              break
            case "permission.asked":
              next.attention.permissions[event.properties.id] = event.properties.sessionID
              break
            case "permission.replied":
              delete next.attention.permissions[event.properties.requestID]
              break
            case "question.asked":
              next.attention.questions[event.properties.id] = event.properties.sessionID
              break
            case "question.rejected":
            case "question.replied":
              delete next.attention.questions[event.properties.requestID]
              break
          }
          if (next.ignored.size) {
            const active = activeIDs(next)
            next.ignored = new Set([...next.ignored].filter((id) => active.has(id)))
          }
          slices.set(key, next)
        }
        return { ...old, slices }
      })
      const activeID =
        event.type === "session.status" || event.type === "permission.asked" || event.type === "question.asked"
          ? event.properties.sessionID
          : event.type === "session.created" || event.type === "session.updated"
            ? event.properties.info.id
            : undefined
      const signal = run?.signal
      if (!activeID || !signal || signal.aborted) return
      for (const owner of data().scopes) {
        if (pathKey(owner.directory) !== pathKey(directory)) continue
        const key = scopeKey(owner)
        const slice = data().slices.get(key)
        const lookup = JSON.stringify([key, activeID])
        if (!slice?.ready || !activeIDs(slice).has(activeID) || !needsRoot(slice, activeID) || fetching.get(lookup) === signal)
          continue
        fetching.set(lookup, signal)
        void resolveRoot(owner, activeID, signal)
          .then((row) => {
            if (row === undefined || signal.aborted) return
            setData((old) => {
              const current = old.slices.get(key)
              if (!current?.ready || !activeIDs(current).has(activeID) || !needsRoot(current, activeID)) return old
              const slices = new Map(old.slices)
              slices.set(key, row === null ? {
                ...current,
                ignored: new Set([...current.ignored, activeID]),
              } : {
                ...current,
                roots: { ...current.roots, [activeID]: row.id },
                rows: current.rows.some((existing) => existing.id === row.id) ? current.rows : [...current.rows, row],
              })
              return { ...old, slices }
            })
          })
          .catch(() => undefined)
          .finally(() => {
            if (fetching.get(lookup) === signal) fetching.delete(lookup)
          })
      }
    }
    const stop = source.listenGlobal(apply, load, () => {
      run?.abort()
      setLoading(false)
      queued = undefined
      setData((old) => ({
        ...old,
        companionsOK: false,
        rosterOK: false,
        catalogOK: false,
        slices: new Map([...old.slices].map(([key, slice]) => [key, { ...slice, ready: false }])),
      }))
    })
    setRefresh(() => load)
    load()
    onCleanup(() => {
      previousOffice.set(sdk, offline(untrack(data)))
      setRefresh(undefined)
      lifetime.abort()
      run?.abort()
      stop()
    })
  })

  function toggleGrouping() {
    const next = !byWorkspace()
    setByWorkspace(next)
    grouping.set(next ? "workspace" : "desk")
    refresh()?.()
  }
  const roster = () => byWorkspace() ? [] : data().desks
  const codeIDs = createMemo(() => new Set(roster().map((desk) => desk.id)))
  // 初生会话按项目和工作树入座。同名目录、不同项目或不同工作树各有自己的工位。
  const scopes = createMemo(() => data().scopes)
  const projects = createMemo(() => {
    const desks = new Map<string, OfficeDesk>()
    for (const scope of scopes()) {
      if (scope.chat) continue
      const key = scopeKey(scope)
      desks.set(key, workspaceDesk(key, scope.id, scope.directory, taskLabel(scope)))
    }
    return desks
  })
  const desks = createMemo(() => {
    const workspaces = [...projects().values()]
    if (!roster().length) return workspaces
    return [...workspaces.filter((desk) => data().slices.get(desk.id)?.rows.some((row) => !row.soul)), ...roster()]
  })
  const hasDesk = (id: string) => desks().some((desk) => desk.id === id)
  const selectedDesk = () => desks().find((desk) => desk.id === selected())
  createEffect(() => {
    const id = selected()
    if (typeof id === "string" && !loading() && !hasDesk(id)) select(null)
  })
  const entries = createMemo(() => {
    const { scopes, slices } = data()
    const ids = codeIDs()
    return scopes
      .flatMap((owner): Entry[] => {
        const key = scopeKey(owner)
        const slice = slices.get(key)
        if (!slice) return []
        const statuses: OfficeActivity["statuses"] = {}
        for (const [id, status] of Object.entries(slice.statuses)) {
          const root = slice.roots[id] ?? id
          if (!statuses[root] || statuses[root].type === "idle" || status.type === "busy") statuses[root] = status
        }
        const remap = (requests: Record<string, string>) =>
          Object.fromEntries(Object.entries(requests).map(([request, id]) => [request, slice.roots[id] ?? id]))
        const attention = {
          permissions: remap(slice.attention.permissions),
          questions: remap(slice.attention.questions),
        }
        const pending = new Set([...Object.values(attention.permissions), ...Object.values(attention.questions)])
        return slice.rows.map((row) => {
          const running = statuses[row.id]?.type === "busy" || statuses[row.id]?.type === "retry"
          return {
            row, owner, running,
            active: running || pending.has(row.id),
            desk: deskFor(row, ids, (!ids.size || !row.soul) && !owner.chat ? key : undefined),
            state: officeState(row.id, statuses, attention, slice.ready),
          }
        })
      })
      .sort((a, b) => stateOrder[a.state] - stateOrder[b.state] || compareSessions(a.row, b.row))
  })
  const codeReady = createMemo(() => {
    const { rosterOK, catalogOK, scopes, slices } = data()
    return !loading() && (byWorkspace() || rosterOK) && catalogOK &&
      scopes.every((scope) => scope.chat || scopeReady(slices.get(scopeKey(scope))))
  })
  const ready = createMemo(() => {
    const { companionsOK, scopes, slices } = data()
    return codeReady() && companionsOK && scopes.every((scope) => !scope.chat || scopeReady(slices.get(scopeKey(scope))))
  })
  const entriesByDesk = createMemo(() => {
    const groups = new Map<string | null, Entry[]>()
    for (const entry of entries()) {
      if (!includeIdle() && !entry.active) continue
      const group = groups.get(entry.desk)
      if (group) group.push(entry)
      else groups.set(entry.desk, [entry])
    }
    return groups
  })
  const forDesk = (id: string | null) => entriesByDesk().get(id) ?? []
  const simultaneous = createMemo(() => {
    const byDirectory = new Map<string, number>()
    for (const entry of entries()) {
      if (entry.owner.chat || !entry.running || entry.state === "unknown") continue
      const directory = pathKey(entry.row.directory)
      byDirectory.set(directory, (byDirectory.get(directory) ?? 0) + 1)
    }
    return byDirectory
  })
  const sharesDirectory = (entry: Entry) =>
    !entry.owner.chat && entry.running && entry.state !== "unknown" && (simultaneous().get(pathKey(entry.row.directory)) ?? 0) > 1
  function deskSummary(id: string) {
    const group = forDesk(id)
    const pending = group.filter((entry) => entry.state === "pending").length
    const running = group.filter((entry) => entry.state === "busy" || entry.state === "retry").length
    if (pending + running < 2) return labels[deskState(id)]
    return [pending && `${pending} 条待确认`, running && `${running} 条工作中`].filter(Boolean).join(" · ")
  }
  function toggleIdle() {
    setIncludeIdle((shown) => !shown)
    refresh()?.()
  }
  const deskState = (id: string | null): OfficeState => {
    const workspace = id !== null && projects().has(id)
    if (workspace && (!data().catalogOK || !scopeReady(data().slices.get(id)))) return "unknown"
    if (!workspace && id !== null && !data().rosterOK) return "unknown"
    const active = forDesk(id).find((entry) => stateOrder[entry.state] < stateOrder.idle)
    if (active) return active.state
    return (workspace || (id === null ? ready() : codeReady())) ? "idle" : "unknown"
  }

  const [breakTime, setBreakTime] = createSignal<{ desk: OfficeDesk; snack: "coffee" | "chicken" }>()
  const [breakNotice, setBreakNotice] = createSignal("")
  let breakTimer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(breakTimer))
  function finishBreak() {
    clearTimeout(breakTimer)
    setBreakTime(undefined)
  }
  function takeBreak(snack: "coffee" | "chicken") {
    const current = breakTime()
    if (current) return
    const desk = [selectedDesk(), ...desks()].find((entry) => entry && deskState(entry.id) === "idle")
    if (!desk) {
      setBreakNotice(codeReady() ? "现在没有空闲员工。" : "员工状态未同步，暂不能休息。")
      return
    }
    setBreakTime({ desk, snack })
    setBreakNotice(`${desk.name}${snack === "coffee" ? "来喝杯咖啡。" : "来吃只鸡腿。"}`)
    breakTimer = setTimeout(() => {
      finishBreak()
      setBreakNotice(`${desk.name}回工位了。`)
    }, 3400)
  }
  createEffect(() => {
    const current = breakTime()
    if (!current || hasDesk(current.desk.id) && deskState(current.desk.id) === "idle") return
    finishBreak()
    setBreakNotice(`${current.desk.name}回工位了。`)
  })

  return (
    <dialog
      class="office-dialog"
      ref={dialog}
      aria-labelledby="office-title"
      onCancel={(e) => {
        e.preventDefault()
        props.onClose()
      }}
    >
      <div class="office-header">
        <div>
          <small>REDSPACE / 02</small>
          <h2 id="office-title">办公室</h2>
        </div>
        <button type="button" class="office-control" style={{ "margin-inline-start": "auto" }} onClick={props.onBack}>
          返回休息室
        </button>
        <button type="button" class="office-control" aria-label="关闭办公室" autofocus onClick={props.onClose}>
          ×
        </button>
      </div>
      <div class="office-toolbar">
        <button
          type="button"
          class="office-control"
          aria-pressed={camera() === "room"}
          onClick={() => setCamera("room")}
        >
          俯视总览
        </button>
        <button
          type="button"
          class="office-control"
          aria-pressed={camera() === "fridge"}
          onClick={() => setCamera("fridge")}
        >
          冰箱机位
        </button>
        <Show when={refresh()}>
          {(reload) => (
            <button type="button" class="office-control" data-action="office-refresh" onClick={() => reload()()} disabled={loading()}>
              刷新
            </button>
          )}
        </Show>
        <span role="status">{loading() ? "○ 同步中" : ready() ? "● 已同步" : "○ 部分数据未同步"}</span>
      </div>
      <div class="office-scene" data-camera={camera()}>
        <Show when={camera() === "room"}>
          <div class="office-desks">
            <For each={desks()} fallback={
              <p class="office-roster-empty">
                {loading() ? "正在同步工位" : data().catalogOK ? "打开工作区后，这里就会有它的工位。" : "未能同步工作区"}
              </p>
            }>
              {(desk) => (
                <button
                  type="button"
                  aria-pressed={selected() === desk.id}
                  class="office-desk"
                  data-soul-id={desk.workspace ? undefined : desk.id}
                  data-workspace-id={desk.workspace?.projectID}
                  data-v2-tooltip={desk.workspace?.directory}
                  data-state={deskState(desk.id)}
                  style={{ "--desk-color": desk.color }}
                  onClick={() => select(desk.id)}
                >
                  <span class="office-pixel" aria-hidden="true">
                    <span class="office-pixel-chair" />
                    <Show when={breakTime()?.desk.id !== desk.id}>
                      <OfficeWorker dragon={desk.id === "zhiwei"} variant={desk.variant} />
                    </Show>
                    <span class="office-pixel-monitor" />
                    <span class="office-pixel-keyboard" />
                  </span>
                  <span class="office-desk-name">{desk.name}</span>
                  <span class="office-state">{deskSummary(desk.id)}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="office-kitchen">
          <strong>{camera() === "fridge" ? "厨房 · 冰箱机位" : "休息区 · 小厨房"}</strong>
          <div class="office-counter">
            <button type="button" aria-label="请空闲员工喝咖啡" disabled={Boolean(breakTime())} onClick={() => takeBreak("coffee")}>☕</button>
            <button type="button" aria-label="请空闲员工吃鸡腿" disabled={Boolean(breakTime())} onClick={() => takeBreak("chicken")}>🍗</button>
          </div>
          <div class="office-break-stage">
            <button
              type="button"
              class="office-fridge"
              aria-label={camera() === "room" ? "切到冰箱机位" : "返回俯视总览"}
              onClick={() => setCamera((value) => (value === "room" ? "fridge" : "room"))}
            >
              <span aria-hidden="true">▣</span>
              <span aria-hidden="true">🍗</span>
            </button>
            <Show when={breakTime()}>
              {(current) => (
                <span class="office-break-guest" data-snack={current().snack} style={{ "--desk-color": current().desk.color }}>
                  <OfficeWorker dragon={current().desk.id === "zhiwei"} variant={current().desk.variant} standing walking />
                  <span class="office-break-snack" aria-hidden="true">{current().snack === "coffee" ? "☕" : "🍗"}</span>
                </span>
              )}
            </Show>
          </div>
          <small class="office-break-note" aria-live="polite">{breakNotice()}</small>
          <small>{camera() === "fridge" ? "鸡腿库存：机密 · 游戏视角" : "CAM 01"}</small>
        </div>
      </div>
      <div class="office-sessions">
        <div class="office-session-controls">
          <button type="button" class="office-control" onClick={toggleGrouping}>
            {byWorkspace() ? "旧版工位" : "按工作区"}
          </button>
          <Show when={selectedDesk()?.workspace} keyed>
            {(workspace) => (
              <a class="office-control" href={workspaceHref("code", workspace.projectID)} onClick={props.onClose}>
                打开 {selectedDesk()?.name}
              </a>
            )}
          </Show>
          <button
            type="button"
            class="office-control"
            aria-pressed={selected() === null}
            onClick={() => select(null)}
          >
            其他会话 · {forDesk(null).length}
          </button>
          <button type="button" class="office-control" aria-pressed={includeIdle()} onClick={toggleIdle}>
            {includeIdle() ? "隐藏近期空闲" : "显示近期空闲"}
          </button>
        </div>
        <Show when={selected() !== undefined}>
          <div
            class="office-list"
            aria-label={selectedDesk() ? `${selectedDesk()!.name}的会话` : "其他会话"}
          >
            <For
              each={forDesk(selected() ?? null)}
              fallback={<span>{deskState(selected() ?? null) === "unknown" ? "暂无可确认的会话" : "当前没有可显示的会话"}</span>}
            >
              {(entry) => (
                <a
                  href={workspaceHref(entry.owner.chat ? "chat" : "code", entry.owner.id, entry.row.id)}
                  onClick={(event) => {
                    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) props.onClose()
                  }}
                >
                  <b>{labels[entry.state]}</b>
                  <span class="office-session-label">
                    <span data-slot="office-session-title">{entry.row.title}</span>
                    <small data-v2-tooltip={entry.row.directory}>{taskLabel(entry.owner)}</small>
                  </span>
                  <Show when={sharesDirectory(entry)}><span class="office-directory-warning">同目录并行</span></Show>
                </a>
              )}
            </For>
          </div>
        </Show>
        <small>初生伙伴按工作区和工作树入座。点工位看任务，日常聊天在「其他会话」。</small>
      </div>
    </dialog>
  )
}
