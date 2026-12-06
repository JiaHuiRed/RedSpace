import type { Event, OpencodeClient, Session, SessionStatus } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { pathKey } from "@/utils/path-key"
import { deskFor, desks, officeState, stateOrder, type OfficeDesk, type OfficeState } from "./office-data"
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
type Entry = { row: Session; owner: Scope; state: OfficeState; desk: OfficeDesk }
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
  const [selected, select] = createSignal<OfficeDesk>()
  const [data, setData] = createSignal<{
    scopes: Scope[]
    slices: Map<string, Slice>
    souls: Map<string, string>
    companionsOK: boolean
  }>({
    scopes: [],
    slices: new Map(),
    souls: new Map(),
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
    setData({ scopes: [], slices: new Map(), souls: new Map(), companionsOK: false })
    if (!sdk || !source) return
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
        const profiles = await sdk.companion
          .list({ signal: controller.signal, throwOnError: true })
          .then((r) => r.data ?? [])
          .catch(() => undefined)
        if (!owns()) return
        const souls = new Map((profiles ?? []).map((p) => [p.id, p.soulID]))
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
        setData({ scopes, slices: new Map(items), souls, companionsOK: !!profiles })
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
      queued = undefined
      setData((old) => ({
        ...old,
        companionsOK: false,
        slices: new Map([...old.slices].map(([key, slice]) => [key, { ...slice, ready: false }])),
      }))
    })
    load()
    onCleanup(() => {
      lifetime.abort()
      run?.abort()
      stop()
    })
  })

  const entries = createMemo(() => {
    const { scopes, slices, souls } = data()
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
          desk: deskFor(row, souls),
          state: officeState(row.id, statuses, attention, slice.ready),
        }))
      })
      .sort((a, b) => stateOrder[a.state] - stateOrder[b.state] || compareSessions(a.row, b.row))
  })
  const ready = () =>
    data().companionsOK && data().scopes.length > 0 && [...data().slices.values()].every((slice) => slice.ready)
  const forDesk = (id: OfficeDesk) => entries().filter((entry) => entry.desk === id)
  const deskState = (id: OfficeDesk): OfficeState => {
    const active = forDesk(id).find((entry) => stateOrder[entry.state] < stateOrder.idle)
    if (active) return active.state
    return ready() && (forDesk(id).length || [...data().souls.values()].includes(id)) ? "idle" : "unknown"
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
          <small>REDSPACE / 01</small>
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
        <span role="status">{ready() ? "● 已同步" : "○ 同步中／部分不可用"}</span>
      </div>
      <div class="office-scene" data-camera={camera()}>
        <Show when={camera() === "room"}>
          <div class="office-desks">
            <For each={desks}>
              {(desk) => (
                <button
                  type="button"
                  aria-pressed={selected() === desk.id}
                  class="office-desk"
                  data-state={deskState(desk.id)}
                  style={{ "--desk-color": desk.color }}
                  onClick={() => select(desk.id)}
                >
                  <span class="office-pixel" aria-hidden="true">
                    <i>{desk.icon}</i>
                  </span>
                  <span class="office-desk-name">
                    {desk.name}
                    <small>{desk.duty}</small>
                  </span>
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
          aria-pressed={selected() === "other"}
          onClick={() => select("other")}
        >
          其他会话 · {forDesk("other").length}
        </button>
        <Show when={selected()} keyed>
          {(id) => (
            <div
              class="office-list"
              aria-label={id === "other" ? "其他会话" : `${desks.find((desk) => desk.id === id)?.name}的会话`}
            >
              <For
                each={forDesk(id)}
                fallback={<span>{deskState(id) === "unknown" ? "暂无可确认的会话" : "当前范围没有会话"}</span>}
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
          )}
        </Show>
        <small>仅显示当前项目的已知工作树与本连接已配置的伙伴会话。</small>
      </div>
    </dialog>
  )
}
