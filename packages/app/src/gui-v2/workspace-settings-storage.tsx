import type { GlobalAttachmentInput, GlobalAttachmentProgress, GlobalStorage, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createResource, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { guiV2Locale, t } from "./strings"
import { safeRead } from "./workspace-settings-resource"
import { storageT as label } from "./workspace-settings-storage.strings"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow } from "./workspace-settings-ui"
import "./workspace-settings-storage.css"

const number = new Intl.NumberFormat(guiV2Locale, { maximumFractionDigits: 2 })
type Mode = GlobalAttachmentProgress["mode"]
function bytes(n: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  const i = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(n, 1)) / 10))
  return number.format(n / 1024 ** i) + " " + units[i]
}
const mainDisk = (stats: GlobalStorage) => stats.fileBytes + stats.walBytes
const totalDisk = (stats: GlobalStorage) => mainDisk(stats) + (stats.historyBytes ?? 0) + (stats.mediaBytes ?? 0)
// External originals live in media volumes, not in the main file's page allocation.
const mainPayload = (stats: GlobalStorage) => Math.max(0, stats.storedBytes - (stats.mediaPayloadBytes ?? 0))

function Allocation(props: { stats: GlobalStorage }) {
  const stats = () => props.stats
  const segments = () => {
    const bodies = mainPayload(stats())
    return [
      { id: "bodies", size: bodies },
      { id: "other", size: Math.max(0, stats().pageBytes - stats().freeBytes - bodies) },
      { id: "free", size: stats().freeBytes },
    ] as const
  }
  return (
    <div class="storage-overview">
      <div class="storage-summary">
        <div class="gui-v2-settings-row-copy">
          <span class="gui-v2-settings-row-label">{label("disk")}</span>
          <span class="gui-v2-settings-row-hint">
            {label("files", { db: bytes(stats().fileBytes), wal: bytes(stats().walBytes) })}
          </span>
        </div>
        <strong>{bytes(totalDisk(stats()))}</strong>
      </div>
      <Show when={stats().historyEnabled !== undefined}>
        <div class="storage-breakdown" role="group" aria-label={label("breakdown")}>
          <span>
            {label("mainVolume")} <b>{bytes(mainDisk(stats()))}</b>
          </span>
          <span>
            {label("historyVolume")} <b>{bytes(stats().historyBytes ?? 0)}</b>
            {" · " + label("volumeCount", { count: number.format(stats().historyVolumes ?? 0) })}
          </span>
          <span>
            {label("mediaVolume")} <b>{bytes(stats().mediaBytes ?? 0)}</b>
            {" · " + label("volumeCount", { count: number.format(stats().mediaVolumes ?? 0) })}
          </span>
        </div>
        <Show
          when={stats().historyEnabled}
          fallback={
            <div class="storage-archive" data-enabled="false">
              <span class="gui-v2-settings-row-hint">{label("archiveHint")}</span>
              <code dir="ltr">redspace storage enable --backup "RedSpace-backup.db" --compact</code>
            </div>
          }
        >
          <div class="storage-archive" data-enabled="true">
            <span class="gui-v2-settings-row-hint">{label("archiveOn")}</span>
          </div>
        </Show>
      </Show>
      <div class="gui-v2-settings-row-hint">
        {label("allocation", { used: bytes(stats().pageBytes - stats().freeBytes), size: bytes(stats().pageBytes) })}
      </div>
      <div class="storage-bar" aria-hidden="true">
        <For each={segments()}>{(s) => <span data-segment={s.id} style={{ "flex-grow": s.size }} />}</For>
      </div>
      <div class="storage-legend">
        <For each={segments()}>
          {(s) => (
            <span>
              <i data-segment={s.id} />
              {label(s.id)} <b>{bytes(s.size)}</b>
            </span>
          )}
        </For>
      </div>
      <div class="gui-v2-settings-row-hint">{label("tip")}</div>
    </div>
  )
}

function repeats(p: GlobalAttachmentProgress) {
  return p.duplicates
    ? label("preview", { count: number.format(p.duplicates), size: bytes(p.duplicateBytes) })
    : label("unique")
}

function status(p: GlobalAttachmentProgress) {
  switch (p.phase) {
    case "scanning":
      return label("scanning", { count: number.format(p.scannedParts) })
    case "applying":
      return label("applying", { count: number.format(p.changedParts) })
    case "ready":
      if (!p.mode) return p.duplicates ? repeats(p) : label("empty")
      if (!p.targetParts) return label(p.mode === "compact" ? "emptyCompact" : "empty")
      return label("estimated", { size: bytes(p.estimatedPayloadSavingsBytes) })
    case "cancelled":
      return label("stopped", { count: number.format(p.changedParts) })
    case "done":
      return label("done", { count: number.format(p.changedParts) })
    case "expired":
      return label("expired")
    case "busy":
      return label("busy")
  }
}

// The server holds one preview token per database for five minutes. No polling or disk reads.
export function createStoragePreview(client: OpencodeClient) {
  const api = client.global
  const [current, setCurrent] = createSignal<GlobalAttachmentProgress>()
  // The dialog owns the in-flight request, even while its storage tab is unmounted.
  const [state, setState] = createStore({
    mode: "duplicates" as Mode | "legacy",
    busy: false,
    stopping: false,
    failed: false,
    revision: 0,
  })
  let deadline = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  function expire() {
    const value = current()
    if (value?.phase === "ready") setCurrent({ ...value, phase: "expired", token: "" })
  }
  function hold(value?: GlobalAttachmentProgress) {
    clearTimeout(timer)
    setCurrent(value)
    if (value) {
      deadline = Date.now() + 5 * 60_000
      timer = setTimeout(expire, 5 * 60_000)
    }
  }
  function discard() {
    const token = current()?.token
    hold()
    if (token) void api.storageAttachments({ globalAttachmentInput: { action: "cancel", token } }).catch(() => {})
  }
  onCleanup(discard)
  function check() {
    if (Date.now() >= deadline) expire()
  }
  return { client, current, hold, check, state, setState, discard }
}

export function SettingsStorage(props: { preview: ReturnType<typeof createStoragePreview> }) {
  const preview = props.preview
  const api = preview.client.global
  const { state, setState } = preview
  preview.check()
  const [stats, { refetch }] = createResource(() => state.revision, async () => {
    const { data } = await api.storage({ throwOnError: true })
    if (typeof data?.fileBytes !== "number" || typeof data?.storedBytes !== "number")
      throw new Error("Storage unavailable")
    return data
  })
  const [progress, setResult] = createSignal<GlobalAttachmentProgress>()
  const result = () => preview.current() ?? progress()
  const group = createUniqueId()
  const ready = () => {
    const p = preview.current()
    if (state.failed || state.busy || p?.phase !== "ready" || !p.token) return false
    return state.mode === "legacy" ? p.duplicates > 0 : p.mode === state.mode && p.targetParts > 0
  }
  let notice: HTMLDivElement | undefined
  let disposed = false

  function select(mode: Mode) {
    if (state.busy || mode === state.mode) return
    preview.discard()
    setResult(undefined)
    setState({ mode, failed: false })
  }

  const request = async (action: GlobalAttachmentInput["action"], token?: string) => {
    const input: GlobalAttachmentInput =
      action === "scan" && state.mode === "compact" ? { action, mode: "compact" } : { action, token }
    const { data } = await api.storageAttachments({ globalAttachmentInput: input }, { throwOnError: true })
    if (!data?.phase || typeof data.token !== "string") throw new Error("Storage scan unavailable")
    return data
  }

  // Wait for the in-flight slice to finish. Closing this panel must never
  // schedule another batch or apply the preview in the background.
  onCleanup(() => {
    disposed = true
    if (state.busy) setState("stopping", true)
  })

  async function run(action: "scan" | "apply") {
    preview.check()
    if (state.busy || (action === "apply" && !ready())) return
    const token = action === "apply" ? preview.current()?.token : undefined
    setState({ busy: true, failed: false, stopping: false })
    setResult(undefined)
    preview.hold()
    try {
      let response = await request(action, token)
      while (true) {
        if (disposed || state.stopping) {
          if (response.token) response = await request("cancel", response.token)
          if (!disposed) setResult(response)
          break
        }
        if (response.phase === "ready") {
          // Older servers ignore the scan mode. Never present their token as consent to compact.
          const expected = state.mode === "compact" ? "compact" : "duplicates"
          if (response.mode !== undefined && response.mode !== expected) throw new Error("Unexpected attachment scan mode")
          setState("mode", response.mode ?? "legacy")
          preview.hold(response)
        } else setResult(response)
        if (response.phase !== "scanning" && response.phase !== "applying") break
        response = await request("continue", response.token)
      }
    } catch {
      setState("failed", true)
    } finally {
      setState({ busy: false, stopping: false })
      if (!disposed && notice?.isConnected) notice.scrollIntoView({ block: "nearest" })
      if (action === "apply") setState("revision", (n) => n + 1)
    }
  }

  return (
    <SettingsPanel
      slot="settings-storage"
      title={t("settings.storage.title")}
      actions={
        <SettingsButton action="refresh-storage" disabled={state.busy || stats.loading} onClick={() => void refetch()}>
          {label("refresh")}
        </SettingsButton>
      }
    >
      <Show when={safeRead(stats)} fallback={<p role="status">{stats.error ? label("unavailable") : t("loading")}</p>}>
        {(s) => (
          <>
            <SettingsGroup title={label("database")} scope="server">
              <Allocation stats={s()} />
            </SettingsGroup>
            <SettingsGroup title={label("sharing")}>
              <SettingsRow
                label={
                  s().references
                    ? label("saved", { count: number.format(s().references), files: number.format(s().uniqueFiles) })
                    : label("none")
                }
                hint={label("scope")}
                value={
                  s().sourceBytes > s().storedBytes
                    ? label("savings", { size: bytes(s().sourceBytes - s().storedBytes) })
                    : undefined
                }
              />
            </SettingsGroup>
            <SettingsGroup title={label("history")}>
              <div class="gui-v2-settings-row storage-scan">
                <div class="gui-v2-settings-row-copy">
                  <Show when={state.mode !== "legacy"} fallback={<span class="gui-v2-settings-row-label">{label("legacy")}</span>}>
                    <div class="storage-modes" role="radiogroup" aria-label={label("mode")}>
                      <For each={["duplicates", "compact"] as const}>
                        {(mode) => (
                          <label>
                            <input
                              type="radio"
                              name={group}
                              value={mode}
                              checked={state.mode === mode}
                              disabled={state.busy}
                              onChange={() => select(mode)}
                            />
                            <span>{label(mode)}</span>
                          </label>
                        )}
                      </For>
                    </div>
                  </Show>
                  <span class="gui-v2-settings-row-hint">
                    {label("hint")} {state.mode === "compact" && label("large")}
                  </span>
                </div>
                <Show
                  when={state.busy}
                  fallback={
                    <SettingsButton action="scan-storage" disabled={stats.loading} onClick={() => void run("scan")}>
                      {result() || state.failed ? label("again") : label("scan")}
                    </SettingsButton>
                  }
                >
                  <SettingsButton action="stop-storage" disabled={state.stopping} onClick={() => setState("stopping", true)}>
                    {state.stopping ? label("stopping") : label("stop")}
                  </SettingsButton>
                </Show>
              </div>
              <Show when={state.failed}>
                <p class="storage-note" role="alert">
                  {label("failed")}
                </p>
              </Show>
              <Show when={!state.failed && result()}>
                {(p) => (
                  <div ref={notice} class="gui-v2-settings-row" data-phase={p().phase}>
                    <div class="gui-v2-settings-row-copy" role="status">
                      <span class="gui-v2-settings-row-label">{status(p())}</span>
                      <Show when={p().phase === "ready" && p().targetParts > 0}>
                        <span class="gui-v2-settings-row-hint">
                          {label("targets", { files: number.format(p().targetFiles), parts: number.format(p().targetParts) })}
                          {" · "}{repeats(p())}
                        </span>
                      </Show>
                      <span class="gui-v2-settings-row-hint">
                        {p().phase === "ready" && !p().targetParts &&
                          label("examined", { count: number.format(p().inlineFiles), size: bytes(p().inlineBytes) })}
                        {ready() && " " + label("consent")}
                        {p().phase === "done" && label("freeNote")}
                        {!!p().skippedParts && " " + label("skipped", { count: number.format(p().skippedParts) })}
                      </span>
                    </div>
                    <Show when={ready()}>
                      <SettingsButton
                        action="apply-storage"
                        tone="primary"
                        disabled={stats.loading}
                        onClick={() => void run("apply")}
                      >
                        {label(p().mode === "compact" ? "applyCompact" : "apply")}
                      </SettingsButton>
                    </Show>
                  </div>
                )}
              </Show>
            </SettingsGroup>
          </>
        )}
      </Show>
    </SettingsPanel>
  )
}
