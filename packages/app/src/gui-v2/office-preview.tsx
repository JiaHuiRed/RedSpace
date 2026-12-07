import type { Event, OpencodeClient, Session, SessionStatus } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { pathKey } from "@/utils/path-key"
import { deskFor, officeDesks, officeState, stateOrder, type OfficeDesk, type OfficeState } from "./office-data"
import { codeSoulRoster } from "./code-soul-roster"
import type { WorkspaceEventSource } from "./session-event-source"
import {
  compareSessions,
  loadHomeAttention,
  loadHomeSessions,
  loadHomeStatuses,
  sessionBelongs,
  sessionOwnerMatches,
  type AttentionRequests,
} from "./workbench-home-data"
import { workspaceHref } from "./workspace-sessions"
import "./office-preview.css"

type Scope = { id: string; directory: string; chat: boolean }
type Slice = {
  rows: Session[]
  roots: Record<string, string>
  statuses: Record<string, SessionStatus>
  attention: AttentionRequests
  ready: boolean
}
type Entry = { row: Session; owner: Scope; state: OfficeState; desk: string | null }
type Props = {
  client?: OpencodeClient
  eventSource?: WorkspaceEventSource
  project?: { id: string; directory: string; directories: readonly string[] }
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

function empty(): Slice {
  return { rows: [], roots: {}, statuses: {}, attention: { permissions: {}, questions: {} }, ready: false }
}

export default function OfficePreview(props: Props) {
  let dialog!: HTMLDialogElement
  const [camera, setCamera] = createSignal<"room" | "fridge">("room")
  const [selected, select] = createSignal<string | null>()
  const [refresh, setRefresh] = createSignal<() => void>()
  const [loading, setLoading] = createSignal(true)
  const [data, setData] = createSignal<{
    scopes: Scope[]
    slices: Map<string, Slice>
    desks: OfficeDesk[]
    rosterOK: boolean
    companionsOK: boolean
  }>({
    scopes: [],
    slices: new Map(),
    desks: [],
    rosterOK: false,
    companionsOK: false,
  })

  onMount(() => dialog.showModal())
  onCleanup(() => {
    if (dialog?.open) dialog.close()
  })

  createEffect(() => {
    const sdk = props.client
    const project = props.project
    const source = props.eventSource
    const lifetime = new AbortController()
    let run: AbortController | undefined
    const fetching = new Map<string, AbortSignal>()
    let queued: { event: Event; directory: string }[] | undefined
    setData({ scopes: [], slices: new Map(), desks: [], rosterOK: false, companionsOK: false })
    if (!sdk || !source) {
      setLoading(false)
      return
    }
    async function resolveRoot(owner: Scope, id: string, signal: AbortSignal) {
      if (!sdk) return
      const seen = new Set<string>()
      while (id && !seen.has(id) && seen.size < 16 && !signal.aborted) {
        seen.add(id)
        const response = await sdk.session.get(
          { directory: owner.directory, sessionID: id },
          { signal, throwOnError: true },
        )
        const row = response.data
        if (
          !row?.id ||
          row.id !== id ||
          !row.directory ||
          row.time?.archived != null ||
          pathKey(row.directory) !== pathKey(owner.directory) ||
          !sessionOwnerMatches(row, owner.id, owner.chat ? owner.directory : undefined)
        )
          return
        if (!row.parentID) return row
        id = row.parentID
      }
    }

    function load() {
      if (!sdk || lifetime.signal.aborted) return
      run?.abort()
      setLoading(true)
      const controller = new AbortController()
      run = controller
      const events: typeof queued = []
      queued = events
      const owns = () => !controller.signal.aborted && !lifetime.signal.aborted
      const code = project
        ? [
            ...new Map(
              [project.directory, ...project.directories]
                .filter(Boolean)
                .map((directory) => [pathKey(directory), directory]),
            ).values(),
          ].map((directory) => ({ id: project.id, directory, chat: false }))
        : []
      void (async () => {
        const options = { signal: controller.signal, throwOnError: true } as const
        const [profiles, souls] = await Promise.all([
          sdk.companion.list(options).then((r) => Array.isArray(r.data) ? r.data : undefined).catch(() => undefined),
          sdk.soul.list(options).then((r) => Array.isArray(r.data) ? r.data : undefined).catch(() => undefined),
        ])
        if (!owns()) return
        const roster = profiles && souls ? officeDesks(codeSoulRoster(souls, new Set(profiles.map((p) => p.soulID)))) : undefined
        const scopes = [
          ...code,
          ...(profiles ?? [])
            .filter((p) => p.id && p.directory)
            .map((p) => ({ id: p.id, directory: p.directory, chat: true })),
        ]
        const items = await Promise.all(
          scopes.map(async (owner): Promise<[string, Slice]> => {
            const signal = controller.signal
            const key = scopeKey(owner)
            try {
              const [all, statuses, attention] = await Promise.all([
                loadHomeSessions(
                  sdk,
                  { directory: owner.directory, projectID: owner.id, chat: owner.chat, archived: false },
                  signal,
                ),
                loadHomeStatuses(sdk, owner.directory, signal),
                loadHomeAttention(sdk, owner.directory, signal),
              ])
              const rows = all.filter((row) => pathKey(row.directory) === pathKey(owner.directory))
              // Include older active roots outside the recent-session limit when the scoped endpoint returns them.
              const ids = [
                ...new Set([
                  ...Object.keys(statuses).filter((id) => statuses[id]?.type !== "idle"),
                  ...Object.values(attention.permissions),
                  ...Object.values(attention.questions),
                ]),
              ].filter((id) => !rows.some((row) => row.id === id))
              const roots: Record<string, string> = {}
              const found = new Map(rows.map((row) => [row.id, row]))
              await Promise.all(
                ids.map(async (id) => {
                  const row = await resolveRoot(owner, id, signal).catch(() => undefined)
                  if (!row) return
                  roots[id] = row.id
                  if (!found.has(row.id)) found.set(row.id, row)
                }),
              )
              return [key, { rows: [...found.values()], roots, statuses, attention, ready: true }]
            } catch {
              return [key, { ...(data().slices.get(key) ?? empty()), ready: false }]
            }
          }),
        )
        if (!owns()) return
        setData((old) => ({
          scopes,
          slices: new Map(items),
          desks: roster ?? old.desks,
          rosterOK: roster !== undefined,
          companionsOK: profiles !== undefined,
        }))
        setLoading(false)
        queued = undefined
        for (const { event, directory } of events) apply(event, directory)
      })()
    }
    function apply(event: Event, directory?: string) {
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
      const activeID =
        event.type === "session.status" && event.properties.status.type !== "idle"
          ? event.properties.sessionID
          : event.type === "permission.asked" || event.type === "question.asked"
            ? event.properties.sessionID
            : undefined
      const signal = run?.signal
      if (activeID && signal && !signal.aborted) {
        for (const owner of data().scopes) {
          if (pathKey(owner.directory) !== pathKey(directory)) continue
          const key = scopeKey(owner)
          const slice = data().slices.get(key)
          const lookup = JSON.stringify([key, activeID])
          if (
            !slice?.ready ||
            slice.roots[activeID] ||
            slice.rows.some((row) => row.id === activeID) ||
            fetching.get(lookup) === signal
          )
            continue
          fetching.set(lookup, signal)
          void resolveRoot(owner, activeID, signal)
            .then((row) => {
              if (!row || signal.aborted) return
              setData((old) => {
                const current = old.slices.get(key)
                if (!current?.ready) return old
                const slices = new Map(old.slices)
                slices.set(key, {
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
          slices.set(key, next)
        }
        return { ...old, slices }
      })
    }
    const stop = source.listenGlobal(apply, load, () => {
      run?.abort()
      setLoading(false)
      queued = undefined
      setData((old) => ({
        ...old,
        companionsOK: false,
        rosterOK: false,
        slices: new Map([...old.slices].map(([key, slice]) => [key, { ...slice, ready: false }])),
      }))
    })
    setRefresh(() => load)
    load()
    onCleanup(() => {
      setRefresh(undefined)
      lifetime.abort()
      run?.abort()
      stop()
    })
  })

  const desks = () => data().desks
  const codeIDs = createMemo(() => new Set(desks().map((desk) => desk.id)))
  const selectedDesk = () => desks().find((desk) => desk.id === selected())
  createEffect(() => {
    const id = selected()
    if (typeof id === "string" && data().rosterOK && !codeIDs().has(id)) select(null)
  })
  const entries = createMemo(() => {
    const { scopes, slices } = data()
    const ids = codeIDs()
    return scopes
      .flatMap((owner): Entry[] => {
        const slice = slices.get(scopeKey(owner))
        if (!slice) return []
        const statuses: Record<string, SessionStatus> = {}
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
        return slice.rows.map((row) => ({
          row,
          owner,
          desk: deskFor(row, ids),
          state: officeState(row.id, statuses, attention, slice.ready),
        }))
      })
      .sort((a, b) => stateOrder[a.state] - stateOrder[b.state] || compareSessions(a.row, b.row))
  })
  const codeReady = () => {
    const { rosterOK, scopes, slices } = data()
    const code = scopes.filter((scope) => !scope.chat)
    return rosterOK && code.length > 0 && code.every((scope) => slices.get(scopeKey(scope))?.ready)
  }
  const ready = () =>
    codeReady() && data().companionsOK && [...data().slices.values()].every((slice) => slice.ready)
  const entriesByDesk = createMemo(() => {
    const groups = new Map<string | null, Entry[]>()
    for (const entry of entries()) {
      const group = groups.get(entry.desk)
      if (group) group.push(entry)
      else groups.set(entry.desk, [entry])
    }
    return groups
  })
  const forDesk = (id: string | null) => entriesByDesk().get(id) ?? []
  const deskState = (id: string | null): OfficeState => {
    if (id !== null && !data().rosterOK) return "unknown"
    const active = forDesk(id).find((entry) => stateOrder[entry.state] < stateOrder.idle)
    if (active) return active.state
    return (id === null ? ready() : codeReady()) ? "idle" : "unknown"
  }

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
                {loading() ? "正在同步 Code 工位" : data().rosterOK ? "没有可用于 Code 的 Soul" : "未能同步 Code 工位"}
              </p>
            }>
              {(desk) => (
                <button
                  type="button"
                  aria-pressed={selected() === desk.id}
                  class="office-desk"
                  data-soul-id={desk.id}
                  data-state={deskState(desk.id)}
                  style={{ "--desk-color": desk.color }}
                  onClick={() => select(desk.id)}
                >
                  <span class="office-pixel" aria-hidden="true">
                    <i>{desk.icon}</i>
                  </span>
                  <span class="office-desk-name">{desk.name}</span>
                  <span class="office-state">{labels[deskState(desk.id)]}</span>
                </button>
              )}
            </For>
          </div>
        </Show>
        <div class="office-kitchen">
          <strong>{camera() === "fridge" ? "厨房 · 冰箱机位" : "休息区 · 小厨房"}</strong>
          <div class="office-counter" aria-hidden="true">
            <span>♨</span>
            <span>☕</span>
          </div>
          <button
            type="button"
            class="office-fridge"
            aria-label={camera() === "room" ? "切到冰箱机位" : "返回俯视总览"}
            onClick={() => setCamera((value) => (value === "room" ? "fridge" : "room"))}
          >
            <span aria-hidden="true">▣</span>
            <span aria-hidden="true">🍗</span>
          </button>
          <small>{camera() === "fridge" ? "鸡腿库存：机密 · 游戏视角" : "CAM 01"}</small>
        </div>
      </div>
      <div class="office-sessions">
        <button
          type="button"
          class="office-control"
          aria-pressed={selected() === null}
          onClick={() => select(null)}
        >
          其他会话 · {forDesk(null).length}
        </button>
        <Show when={selected() !== undefined}>
          <div
            class="office-list"
            aria-label={selectedDesk() ? `${selectedDesk()!.name}的会话` : "其他会话"}
          >
            <For
              each={forDesk(selected() ?? null)}
              fallback={<span>{deskState(selected() ?? null) === "unknown" ? "暂无可确认的会话" : "当前范围没有会话"}</span>}
            >
              {(entry) => (
                <a
                  href={workspaceHref(entry.owner.chat ? "chat" : "code", entry.owner.id, entry.row.id)}
                  onClick={(event) => {
                    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) props.onClose()
                  }}
                >
                  <b>{labels[entry.state]}</b>
                  <span>{entry.row.title}</span>
                </a>
              )}
            </For>
          </div>
        </Show>
        <small>工位来自 Code 可用 Soul。当前项目已知工作树以外的会话不纳入 Code 状态；Chat 伙伴会话在「其他会话」。</small>
      </div>
    </dialog>
  )
}
