import type { GlobalRuntimeStats, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { SideDock } from "./side-dock"
import { createMemo, For, onCleanup, onMount, Show, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import { compareProcesses, summarizeDesktop, type DesktopRuntimeSnapshot, type DesktopSampler } from "./flight-runtime"
import { runtimeT as t, type RuntimeKey } from "./flight-runtime.strings"
import { guiV2Locale } from "./strings"
import "./flight-runtime.css"

const clock = new Intl.DateTimeFormat(guiV2Locale, { timeStyle: "medium", hour12: false })
const integer = new Intl.NumberFormat(guiV2Locale)
const mib = (value?: number) => value === undefined ? "—" : `${(value / 1048576).toFixed(1)} MiB`
const delta = (bytes: number) => `${t("delta")} ${bytes > 0 ? "+" : ""}${mib(bytes)}`

function uptime(seconds: number) {
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, Math.floor(seconds) % 60]
  return parts.map((value) => String(value).padStart(2, "0")).join(":")
}

// Keep only two manual samples per source. A failed refresh must not replace a good sample with zeros.
function createSample<T extends { sampledAt: number; scope?: DesktopRuntimeSnapshot["scope"] }>(
  read: (signal: AbortSignal, tree: boolean) => Promise<T>,
) {
  const [state, set] = createStore<{
    current?: T
    previous?: T
    loading: boolean
    failed: boolean
    cached: boolean
  }>({ loading: false, failed: false, cached: false })
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const refresh = async (tree = false) => {
    if (state.loading) return
    set({ loading: true, cached: false })
    try {
      const next = await read(controller.signal, tree)
      if (controller.signal.aborted) return
      if (state.current?.sampledAt === next.sampledAt && state.current.scope === next.scope) {
        set({ cached: true, failed: false })
      } else {
        set({ previous: state.current, current: next, failed: false })
      }
    } catch {
      if (!controller.signal.aborted) set({ failed: true })
    } finally {
      if (!controller.signal.aborted) set({ loading: false })
    }
  }
  onMount(() => void refresh())
  return { state, refresh }
}

type Metric = [RuntimeKey, number | string, boolean?]

function Group(props: { title: string; items: Metric[] }) {
  return (
    <div class="runtime-group">
      <strong>{props.title}</strong>
      <dl>
        <For each={props.items}>
          {([label, value, warn]) => (
            <div>
              <dt>{t(label)}</dt>
              <dd classList={{ "runtime-warn": warn }}>{typeof value === "number" ? integer.format(value) : value}</dd>
            </div>
          )}
        </For>
      </dl>
    </div>
  )
}

function ServerMetrics(props: { data: GlobalRuntimeStats; previous?: GlobalRuntimeStats }) {
  const d = () => props.data
  const log = () => d().recorder
  const policy = () => {
    if (log().configFailed) return t("configError")
    if (!log().ready) return t("pending")
    return log().cleanupActive ? t("backlog") : t("ready")
  }
  const change = () => {
    const prev = props.previous
    if (!prev) return
    // Do not compare across a server restart.
    const elapsed = d().server.uptimeSeconds - prev.server.uptimeSeconds
    if (elapsed < 0 || Math.abs(d().sampledAt - prev.sampledAt - elapsed * 1000) > 1000) return
    return delta(d().server.rssBytes - prev.server.rssBytes)
  }

  return (
    <div data-testid="flight-server">
      <div class="runtime-totals">
        <div>
          {t("rss")}
          <b data-testid="flight-rss">{mib(d().server.rssBytes)}</b>
          <Show when={change()}>{(text) => <span>{text()}</span>}</Show>
        </div>
        <div>{t("uptime")}<b>{uptime(d().server.uptimeSeconds)}</b></div>
        <div>{t("instances")}<b>{d().instances.registered}</b></div>
      </div>
      <div class="runtime-heap">
        <span>{t("heap")} <b>{mib(d().server.heapUsedBytes)} / {mib(d().server.heapTotalBytes)}</b></span>
        <span>{t("external")} <b>{mib(d().server.externalBytes)}</b></span>
      </div>
      <div class="runtime-note">{t("memoryNote")}</div>
      <div class="runtime-groups">
        <Group title={t("sessions")} items={[
          ["busy", d().sessions.busy], ["retry", d().sessions.retry],
          ["permissions", d().sessions.permissions], ["questions", d().sessions.questions],
          ["running", d().background.running], ["tasks", d().background.tasks],
        ]} />
        <Group title="MCP" items={[
          ["local", d().mcp.local], ["remote", d().mcp.remote], ["deferred", d().mcp.deferred],
          ["connecting", d().mcp.connecting], ["failed", d().mcp.failed, d().mcp.failed > 0],
          ["disabled", d().mcp.disabled],
        ]} />
        <Group title={t("terminal")} items={[
          ["active", d().pty.running], ["exited", d().pty.exited], ["subscribers", d().pty.subscribers],
          ["buffer", d().pty.bufferChars],
        ]} />
        <Group title="LSP" items={[
          ["connected", d().lsp.connected], ["starting", d().lsp.starting],
          ["broken", d().lsp.broken, d().lsp.broken > 0],
        ]} />
      </div>
      <Group title={t("writer")} items={[
        ["queue", `${log().pending} / ${log().capacity}`, log().pending >= log().capacity],
        ["dropped", log().dropped, log().dropped > 0], ["batches", log().batches],
        ["lastWrite", log().batches ? `${log().lastWriteMs.toFixed(1)} ms` : "—"],
        ["cleanup", policy(), log().configFailed], ["deleted", log().cleanupDeleted],
        ["failures", log().cleanupFailures, log().cleanupFailures > 0],
      ]} />
    </div>
  )
}

function Server(props: { client: OpencodeClient }) {
  const { state, refresh } = createSample(async (signal) => {
    const { data } = await props.client.global.runtimeStats({
      throwOnError: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      cache: "no-store",
    })
    // An older server can return a fallback document or an empty response for an unknown path.
    if (!data?.server || !data.sessions || !data.instances || !data.mcp || !data.lsp || !data.pty ||
      !data.background || !data.recorder || !Number.isFinite(data.sampledAt)) throw Error("runtime unavailable")
    return data
  })
  return (
    <section aria-busy={state.loading}>
      <div class="runtime-head">
        <strong>{t("server")}</strong>
        <Show when={state.current}>{(d) => <time>{clock.format(d().sampledAt)}</time>}</Show>
        <button type="button" data-action="flight-refresh" disabled={state.loading} onClick={() => refresh()}>
          {state.loading ? t("loading") : t("refresh")}
        </button>
      </div>
      <Show when={state.failed}>
        <div data-testid="flight-server-error" role="status" class="runtime-warn">
          {state.current ? t("stale") : t("serverError")}
        </div>
      </Show>
      <Show when={state.current}>{(d) => <ServerMetrics data={d()} previous={state.previous} />}</Show>
    </section>
  )
}

const roles: Record<string, string> = {
  main: t("main"), renderer: t("renderer"), server: t("serverRole"), utility: t("utility"),
  network: t("network"), "pet-host": t("petHost"), "pet-child": t("petChild"), other: t("other"),
  gpu: "GPU", electron: "Electron", godot: "Godot", webqa: "WebQA", node: "Node.js", bun: "Bun",
}

function ProcessList(props: { data: DesktopRuntimeSnapshot; previous?: DesktopRuntimeSnapshot }) {
  const tree = () => props.data.scope === "tree"
  const summary = createMemo(() => summarizeDesktop(props.data))
  const changes = createMemo(() => compareProcesses(props.data, props.previous))
  const change = () => {
    if (!props.previous || props.previous.scope !== props.data.scope) return
    const prev = summarizeDesktop(props.previous)
    if (prev.field === summary().field) return delta(summary().bytes - prev.bytes)
  }
  return (
    <div data-testid="flight-desktop" data-scope={props.data.scope}>
      <div class="runtime-totals">
        <div>
          {tree() ? t("private") : t("ws")}
          <b data-testid={tree() ? "flight-private-ws" : "flight-ws"}>{mib(tree() ? summary().privateWS : summary().bytes)}</b>
          <Show when={change() && (!tree() || summary().privateWS !== undefined)}><span>{change()}</span></Show>
        </div>
        <Show when={tree()}><div>{t("committed")}<b>{mib(summary().committed)}</b></div></Show>
        <div>{t("count")}<b>{summary().count}</b></div>
      </div>
      <div class="runtime-note">{tree() ? t("treeNote") : t("electronNote")}</div>
      <Show when={changes()}>
        {(diff) => (
          <Show
            when={diff().added.length + diff().missing.length > 0}
            fallback={<div class="runtime-note">{t("unchanged")}</div>}
          >
            <details class="runtime-changes" data-testid="flight-process-changes">
              <summary>{t("added")} {diff().added.length} · {t("missing")} {diff().missing.length}</summary>
              <For each={["added", "missing"] as const}>
                {(kind) => (
                  <For each={diff()[kind]}>
                    {(row) => (
                      <div class="runtime-role">
                        <span>{t(kind)} · {roles[row.role] ?? row.role}</span>
                        <span>PID {row.pid}</span>
                      </div>
                    )}
                  </For>
                )}
              </For>
            </details>
          </Show>
        )}
      </Show>
      <Show when={tree() && (summary().privateWS === undefined || summary().committed === undefined)}>
        <div class="runtime-warn">{t("incomplete")}</div>
      </Show>
      <div class="runtime-processes">
        <div class="runtime-role">
          <strong>{t("byRole")}</strong>
          <span>{summary().field === "workingSetBytes" ? t("ws") : t("private")}</span>
        </div>
        <For each={summary().groups}>
          {(group) => (
            <details>
              <summary>
                <span>{roles[group.role] ?? group.role} <small>× {group.items.length}</small></span>
                <span class="runtime-bar"><i style={{ width: (100 * group.bytes / (summary().bytes || 1)) + "%" }} /></span>
                <b>{mib(group.bytes)}</b>
              </summary>
              <For each={group.items}>
                {(row) => (
                  <div class="runtime-role">
                    <span>PID {row.pid} <Show when={row.parentPid}>{t("ppid")} {row.parentPid}</Show></span>
                    <span>{mib(row[summary().field])}</span>
                  </div>
                )}
              </For>
            </details>
          )}
        </For>
      </div>
    </div>
  )
}

function Desktop(props: { sample: DesktopSampler }) {
  const { state, refresh } = createSample((_, tree) => props.sample(tree ? "tree" : "electron"))
  const tree = () => state.current?.scope === "tree"
  const dock = useContext(SideDock)
  function quote(snapshot: DesktopRuntimeSnapshot) {
    const current = summarizeDesktop(snapshot)
    const previous = state.previous && summarizeDesktop(state.previous)
    const comparable = state.previous?.scope === snapshot.scope && previous?.field === current.field
    const changes = compareProcesses(snapshot, state.previous)
    const report = [
      "RedSpace · " + snapshot.scope + " · " + new Date(snapshot.sampledAt).toISOString(),
      current.field + " " + mib(current.bytes),
      ...(comparable ? [new Date(state.previous!.sampledAt).toISOString() + " → " + delta(current.bytes - previous!.bytes)] : []),
      ...(changes ? ["PID +" + changes.added.length + " / −" + changes.missing.length] : []),
      ...current.groups.slice(0, 12).map((group) => group.role + " × " + group.items.length + " · " + mib(group.bytes)),
    ]
    dock?.toDaily().insert(report.join("\n"))
  }
  return (
    <section aria-busy={state.loading}>
      <div class="runtime-head">
        <strong>{t("desktop")} · {tree() ? "Windows" : "Electron"}</strong>
        <Show when={state.current}>{(d) => <time>{clock.format(d().sampledAt)}</time>}</Show>
        <button type="button" data-action="flight-electron" disabled={state.loading} onClick={() => refresh()}>
          {tree() ? t("electronOnly") : t("refresh")}
        </button>
        <Show when={!!dock?.name() && dock.workspace() && state.current}>
          {(snapshot) => <button type="button" disabled={state.loading} onClick={() => quote(snapshot())}>
            {dock?.toDaily().label}
          </button>}
        </Show>
        <Show when={state.current?.treeAvailable}>
          <button type="button" data-action="flight-tree" disabled={state.loading} onClick={() => refresh(true)}>
            {tree() ? t("treeAgain") : t("tree")}
          </button>
        </Show>
      </div>
      <Show when={state.loading}><div role="status">{t("loading")}</div></Show>
      <Show when={state.failed}>
        <div role="status" class="runtime-warn">{state.current ? t("stale") : t("desktopError")}</div>
      </Show>
      <Show when={state.cached}><div role="status" class="runtime-note">{t("cached")}</div></Show>
      <Show when={state.current}>{(d) => <ProcessList data={d()} previous={state.previous} />}</Show>
    </section>
  )
}

export function FlightRuntime(props: { client: OpencodeClient; desktopSampler?: DesktopSampler }) {
  return (
    <div class="flight-runtime">
      <Show when={props.desktopSampler} keyed>{(sample) => <Desktop sample={sample} />}</Show>
      <Server client={props.client} />
    </div>
  )
}
