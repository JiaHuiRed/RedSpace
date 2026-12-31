import type { GlobalAttachmentProgress, GlobalStorage, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { guiV2Locale, t } from "./strings"
import { safeRead } from "./workspace-settings-resource"
import { storageT as label } from "./workspace-settings-storage.strings"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow } from "./workspace-settings-ui"
import "./workspace-settings-storage.css"

const number = new Intl.NumberFormat(guiV2Locale, { maximumFractionDigits: 2 })
function bytes(n: number) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"]
  const i = Math.min(units.length - 1, Math.floor(Math.log2(Math.max(n, 1)) / 10))
  return number.format(n / 1024 ** i) + " " + units[i]
}

function Allocation(props: { stats: GlobalStorage }) {
  const stats = () => props.stats
  const segments = () =>
    [
      { id: "bodies", size: stats().storedBytes },
      { id: "other", size: Math.max(0, stats().pageBytes - stats().freeBytes - stats().storedBytes) },
      { id: "free", size: stats().freeBytes },
    ] as const
  return (
    <div class="storage-overview">
      <div class="storage-summary">
        <div class="gui-v2-settings-row-copy">
          <span class="gui-v2-settings-row-label">{label("disk")}</span>
          <span class="gui-v2-settings-row-hint">
            {label("files", { db: bytes(stats().fileBytes), wal: bytes(stats().walBytes) })}
          </span>
        </div>
        <strong>{bytes(stats().fileBytes + stats().walBytes)}</strong>
      </div>
      <div class="gui-v2-settings-row-hint">{label("allocation", { size: bytes(stats().pageBytes) })}</div>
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

function status(p: GlobalAttachmentProgress) {
  switch (p.phase) {
    case "scanning":
      return label("scanning", { count: number.format(p.scannedParts) })
    case "applying":
      return label("applying", { count: number.format(p.changedParts) })
    case "ready":
      return p.duplicates
        ? label("preview", { count: number.format(p.duplicates), size: bytes(p.duplicateBytes) })
        : label("empty")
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
  onCleanup(() => {
    clearTimeout(timer)
    const token = current()?.token
    if (token) void api.storageAttachments({ globalAttachmentInput: { action: "cancel", token } }).catch(() => {})
  })
  function check() {
    if (Date.now() >= deadline) expire()
  }
  return { client, current, hold, check }
}

export function SettingsStorage(props: { preview: ReturnType<typeof createStoragePreview> }) {
  const preview = props.preview
  const api = preview.client.global
  preview.check()
  const [stats, { refetch }] = createResource(async () => {
    const { data } = await api.storage({ throwOnError: true })
    if (typeof data?.fileBytes !== "number" || typeof data?.storedBytes !== "number")
      throw new Error("Storage unavailable")
    return data
  })
  const [progress, setResult] = createSignal<GlobalAttachmentProgress>()
  const result = () => preview.current() ?? progress()
  const [busy, setBusy] = createSignal(false)
  const [stopping, setStopping] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const ready = () => result()?.phase === "ready" && !!result()?.duplicates && !failed() && !busy()
  let disposed = false

  const request = async (action: "scan" | "apply" | "continue" | "cancel", token?: string) => {
    const { data } = await api.storageAttachments({ globalAttachmentInput: { action, token } }, { throwOnError: true })
    if (!data?.phase || typeof data.token !== "string") throw new Error("Storage scan unavailable")
    return data
  }

  // Wait for the in-flight slice to finish. Closing this panel must never
  // schedule another batch or apply the preview in the background.
  onCleanup(() => {
    disposed = true
  })

  async function run(action: "scan" | "apply") {
    preview.check()
    if (busy() || (action === "apply" && !ready())) return
    const token = action === "apply" ? result()?.token : undefined
    setBusy(true)
    setFailed(false)
    setStopping(false)
    setResult(undefined)
    preview.hold()
    try {
      let response = await request(action, token)
      while (true) {
        if (disposed || stopping()) {
          if (response.token) response = await request("cancel", response.token)
          if (!disposed) setResult(response)
          break
        }
        if (response.phase === "ready") preview.hold(response)
        else setResult(response)
        if (response.phase !== "scanning" && response.phase !== "applying") break
        response = await request("continue", response.token)
      }
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
      setStopping(false)
      if (!disposed && action === "apply") void refetch()
    }
  }

  return (
    <SettingsPanel
      slot="settings-storage"
      title={t("settings.storage.title")}
      actions={
        <SettingsButton action="refresh-storage" disabled={busy() || stats.loading} onClick={() => void refetch()}>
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
              <SettingsRow label={label("older")} hint={label("hint")}>
                <Show
                  when={busy()}
                  fallback={
                    <SettingsButton action="scan-storage" disabled={stats.loading} onClick={() => void run("scan")}>
                      {result() || failed() ? label("again") : label("scan")}
                    </SettingsButton>
                  }
                >
                  <SettingsButton action="stop-storage" disabled={stopping()} onClick={() => setStopping(true)}>
                    {stopping() ? label("stopping") : label("stop")}
                  </SettingsButton>
                </Show>
              </SettingsRow>
              <Show when={failed()}>
                <p class="storage-note" role="alert">
                  {label("failed")}
                </p>
              </Show>
              <Show when={!failed() && result()}>
                {(p) => (
                  <div class="gui-v2-settings-row" data-phase={p().phase}>
                    <div class="gui-v2-settings-row-copy" role="status">
                      <span class="gui-v2-settings-row-label">{status(p())}</span>
                      <span class="gui-v2-settings-row-hint">
                        {p().phase === "ready" &&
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
                        {label("apply")}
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
