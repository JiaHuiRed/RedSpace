// V2 设置里的服务器页：只负责展示与收集操作，真实切换（换 client、换 serverKey、
// 重挂外壳）和持久化由宿主通过 props 接线。健康检查只在页面可见时轮询。
import { For, Show, createEffect, createSignal, on, onCleanup, onMount } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { ServerConnection } from "@/context/server"
import {
  SERVER_HEALTH_POLL_INTERVAL_MS,
  addServerConnection,
  connectionKey,
  normalizeServerConnection,
  removeServerConnection,
  serverConnectionName,
  setDefaultServerConnection,
  updateServerConnection,
  type ServerConnectionEntry,
} from "./server-connections"
import { settingsServersT } from "./workspace-settings-servers.strings"
import { SettingsButton, SettingsGroup, SettingsPanel } from "./workspace-settings-ui"
import "./gui-v2-workspace-settings-servers.css"

export type SettingsServersProps = {
  connections: ServerConnectionEntry[]
  activeKey: string
  onChange: (next: ServerConnectionEntry[]) => Promise<void>
  onActivate: (connection: ServerConnectionEntry) => Promise<void>
  checkHealth: (connection: ServerConnection.Any, signal?: AbortSignal) => Promise<boolean>
}

const t = settingsServersT

export function SettingsServers(props: SettingsServersProps) {
  const [health, setHealth] = createStore<Record<string, boolean | undefined>>({})
  const [form, setForm] = createStore({
    open: false,
    editingKey: undefined as string | undefined,
    url: "",
    name: "",
    username: "",
    password: "",
    error: undefined as string | undefined,
  })
  const [switchingKey, setSwitchingKey] = createSignal<string>()
  const [submitting, setSubmitting] = createSignal(false)
  const [pageError, setPageError] = createSignal<string>()
  const [pendingRemove, setPendingRemove] = createSignal<string>()

  const busy = () => submitting() || switchingKey() !== undefined

  let pollTimer: ReturnType<typeof setInterval> | undefined
  let healthRound: AbortController | undefined
  let formRound: AbortController | undefined
  let disposed = false

  async function refreshHealth() {
    healthRound?.abort()
    const round = new AbortController()
    healthRound = round
    const entries = props.connections.slice()
    const results = await Promise.all(
      entries.map(async (entry): Promise<[string, boolean]> => {
        try {
          return [connectionKey(entry), await props.checkHealth(entry, round.signal)]
        } catch {
          return [connectionKey(entry), false]
        }
      }),
    )
    if (disposed || round.signal.aborted) return
    const next: Record<string, boolean> = {}
    for (const [key, healthy] of results) next[key] = healthy
    setHealth(reconcile(next))
  }

  function stopPolling() {
    if (pollTimer !== undefined) clearInterval(pollTimer)
    pollTimer = undefined
    healthRound?.abort()
    healthRound = undefined
  }

  function startPolling() {
    if (disposed || pollTimer !== undefined) return
    void refreshHealth()
    pollTimer = setInterval(() => void refreshHealth(), SERVER_HEALTH_POLL_INTERVAL_MS)
  }

  function syncVisibility() {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") stopPolling()
    else startPolling()
  }

  onMount(() => {
    syncVisibility()
    document.addEventListener("visibilitychange", syncVisibility)
    onCleanup(() => document.removeEventListener("visibilitychange", syncVisibility))
  })

  onCleanup(() => {
    disposed = true
    formRound?.abort()
    stopPolling()
  })

  createEffect(
    on(
      () => props.connections,
      () => {
        if (disposed || pollTimer === undefined) return
        void refreshHealth()
      },
      { defer: true },
    ),
  )

  function resetForm() {
    setForm({
      open: false,
      editingKey: undefined,
      url: "",
      name: "",
      username: "",
      password: "",
      error: undefined,
    })
  }

  function openAdd() {
    if (busy()) return
    setPendingRemove(undefined)
    setPageError(undefined)
    resetForm()
    setForm("open", true)
  }

  function openEdit(entry: ServerConnection.Http) {
    if (busy()) return
    setPendingRemove(undefined)
    setPageError(undefined)
    setForm({
      open: true,
      editingKey: connectionKey(entry),
      url: entry.http.url,
      name: entry.displayName ?? "",
      username: entry.http.username ?? "",
      // 编辑时回填密码，保持 V1 的可清空语义；输入框是 password 类型，列表从不明文回显。
      password: entry.http.password ?? "",
      error: undefined,
    })
  }

  function closeForm() {
    if (busy()) return
    resetForm()
  }

  // 保存成功后不再要求用户先关表单，因此不受 busy() 守卫。
  function finishForm() {
    resetForm()
  }

  async function runActivate(entry: ServerConnectionEntry, skipHealth = false) {
    const key = connectionKey(entry)
    if (!skipHealth && health[key] === false) {
      setPageError(t("error.unhealthy", { server: serverConnectionName(entry) }))
      return
    }
    setPageError(undefined)
    setSwitchingKey(key)
    try {
      await props.onActivate(entry)
    } catch {
      setPageError(t("error.activate", { server: serverConnectionName(entry) }))
    } finally {
      setSwitchingKey(undefined)
    }
  }

  async function activate(entry: ServerConnectionEntry) {
    if (busy()) return
    if (connectionKey(entry) === props.activeKey) return
    await runActivate(entry)
  }

  async function saveList(next: ServerConnectionEntry[]) {
    if (busy()) return
    setPageError(undefined)
    setSubmitting(true)
    try {
      await props.onChange(next)
    } catch {
      setPageError(t("error.save"))
    } finally {
      setSubmitting(false)
    }
  }

  function toggleDefault(entry: ServerConnectionEntry) {
    const key = connectionKey(entry)
    void saveList(setDefaultServerConnection(props.connections, entry.default ? null : key))
  }

  function remove(entry: ServerConnectionEntry) {
    if (busy()) return
    const key = connectionKey(entry)
    if (pendingRemove() !== key) {
      setPendingRemove(key)
      return
    }
    setPendingRemove(undefined)
    void saveList(removeServerConnection(props.connections, key))
  }

  async function submit(event?: Event) {
    event?.preventDefault()
    if (busy()) return
    setForm("error", undefined)
    const next = normalizeServerConnection({
      url: form.url,
      name: form.name,
      username: form.username,
      password: form.password,
    })
    if (!next) {
      setForm("error", t("form.invalidUrl"))
      return
    }

    const editingKey = form.editingKey
    setSubmitting(true)
    const round = new AbortController()
    formRound = round
    try {
      let healthy = false
      try {
        healthy = await props.checkHealth(next, round.signal)
      } catch {
        if (!round.signal.aborted) setForm("error", t("form.checkFailed"))
        return
      } finally {
        if (formRound === round) formRound = undefined
      }
      if (!healthy) {
        setForm("error", t("form.unreachable"))
        return
      }

      const key = connectionKey(next)
      setHealth(key, true)
      if (editingKey && !props.connections.some((entry) => connectionKey(entry) === editingKey)) {
        setForm("error", t("error.save"))
        return
      }
      const list = editingKey
        ? updateServerConnection(props.connections, editingKey, next)
        : addServerConnection(props.connections, next)
      try {
        await props.onChange(list)
      } catch {
        if (!disposed) setForm("error", t("error.save"))
        return
      }
      if (disposed) return
      finishForm()
      // A reload only follows an acknowledged save. If activation itself
      // fails, the already-saved entry stays available for an explicit retry.
      if (!editingKey || editingKey === props.activeKey) await runActivate(next, true)
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <SettingsPanel slot="settings-servers" title={t("title")} description={t("hint")}>
      <Show when={pageError()}>
        {(message) => (
          <p class="gui-v2-settings-error" role="alert" data-slot="servers-error">
            {message()}
          </p>
        )}
      </Show>

      <SettingsGroup scope="local" unsaved={form.open} title={t("list.title")} description={t("list.hint")}>
        <Show
          when={props.connections.length > 0}
          fallback={
            <p class="gui-v2-settings-empty" data-slot="servers-empty">
              {t("empty")}
            </p>
          }
        >
          <ul class="gui-v2-servers-list">
            <For each={props.connections}>
              {(entry) => {
                const key = connectionKey(entry)
                const current = () => key === props.activeKey
                const status = () => (health[key] === true ? "online" : health[key] === false ? "offline" : "checking")
                const statusLabel = () =>
                  status() === "online"
                    ? t("state.online")
                    : status() === "offline"
                      ? t("state.offline")
                      : t("state.checking")
                return (
                  <li
                    class="gui-v2-servers-row"
                    data-slot="server-row"
                    data-key={key}
                    data-current={current() ? "true" : "false"}
                    data-default={entry.default ? "true" : "false"}
                    data-health={status()}
                  >
                    <div class="gui-v2-servers-copy">
                      <span class="gui-v2-servers-name">
                        <span class="gui-v2-servers-name-text">{serverConnectionName(entry)}</span>
                        <Show when={entry.default}>
                          <span class="gui-v2-servers-badge" data-slot="server-default-badge">
                            {t("badge.default")}
                          </span>
                        </Show>
                        <Show when={current()}>
                          <span class="gui-v2-servers-badge" data-tone="current" data-slot="server-current-badge">
                            {t("badge.current")}
                          </span>
                        </Show>
                      </span>
                      <span class="gui-v2-servers-url">{entry.http.url}</span>
                    </div>
                    <div class="gui-v2-servers-actions">
                      <span class="gui-v2-servers-health" data-slot="server-health" data-health={status()}>
                        <i class="gui-v2-servers-dot" aria-hidden="true" />
                        {statusLabel()}
                      </span>
                      <button
                        type="button"
                        class="gui-v2-settings-button"
                        data-action="activate-server"
                        disabled={busy() || current()}
                        onClick={() => void activate(entry)}
                      >
                        {switchingKey() === key ? t("action.activating") : t("action.activate")}
                      </button>
                      <Show when={entry.type === "http" ? entry : undefined}>
                        {(conn) => (
                          <>
                            <button
                              type="button"
                              class="gui-v2-settings-button"
                              data-action={entry.default ? "clear-default-server" : "set-default-server"}
                              disabled={busy()}
                              onClick={() => toggleDefault(entry)}
                            >
                              {entry.default ? t("action.clearDefault") : t("action.makeDefault")}
                            </button>
                            <button
                              type="button"
                              class="gui-v2-settings-button"
                              data-action="edit-server"
                              disabled={busy()}
                              onClick={() => openEdit(conn())}
                            >
                              {t("action.edit")}
                            </button>
                            <button
                              type="button"
                              class="gui-v2-settings-button"
                              data-tone={pendingRemove() === key ? "danger" : "quiet"}
                              data-action={pendingRemove() === key ? "confirm-remove-server" : "remove-server"}
                              disabled={busy()}
                              onClick={() => remove(entry)}
                            >
                              {pendingRemove() === key ? t("action.confirmRemove") : t("action.remove")}
                            </button>
                          </>
                        )}
                      </Show>
                    </div>
                  </li>
                )
              }}
            </For>
          </ul>
        </Show>
      </SettingsGroup>

      <Show
        when={form.open}
        fallback={
          <div class="gui-v2-servers-add">
            <SettingsButton action="add-server" disabled={busy()} onClick={openAdd}>
              {t("add")}
            </SettingsButton>
          </div>
        }
      >
        <form class="gui-v2-servers-form" data-slot="server-form" onSubmit={(event) => void submit(event)}>
          <h3>{form.editingKey ? t("form.editTitle") : t("form.addTitle")}</h3>
          <div class="gui-v2-servers-fields">
            <label class="gui-v2-settings-field">
              <span>{t("form.url")}</span>
              <input
                type="text"
                inputMode="url"
                autocomplete="off"
                spellcheck={false}
                data-action="server-url"
                value={form.url}
                disabled={busy()}
                placeholder={t("form.urlPlaceholder")}
                aria-invalid={form.error ? "true" : undefined}
                onInput={(event) => setForm({ url: event.currentTarget.value, error: undefined })}
              />
            </label>
            <label class="gui-v2-settings-field">
              <span>{t("form.name")}</span>
              <input
                type="text"
                autocomplete="off"
                spellcheck={false}
                data-action="server-name"
                value={form.name}
                disabled={busy()}
                placeholder={t("form.namePlaceholder")}
                onInput={(event) => setForm({ name: event.currentTarget.value, error: undefined })}
              />
            </label>
            <div class="gui-v2-servers-credentials">
              <label class="gui-v2-settings-field">
                <span>{t("form.username")}</span>
                <input
                  type="text"
                  autocomplete="off"
                  spellcheck={false}
                  data-action="server-username"
                  value={form.username}
                  disabled={busy()}
                  placeholder={t("form.usernamePlaceholder")}
                  onInput={(event) => setForm({ username: event.currentTarget.value, error: undefined })}
                />
              </label>
              <label class="gui-v2-settings-field">
                <span>{t("form.password")}</span>
                <input
                  type="password"
                  autocomplete="off"
                  data-action="server-password"
                  value={form.password}
                  disabled={busy()}
                  placeholder={t("form.passwordPlaceholder")}
                  onInput={(event) => setForm({ password: event.currentTarget.value, error: undefined })}
                />
              </label>
            </div>
          </div>
          <Show when={form.error}>
            {(message) => (
              <p class="gui-v2-settings-note" data-tone="warn" role="alert" data-slot="server-form-error">
                {message()}
              </p>
            )}
          </Show>
          <p class="gui-v2-settings-hint">{t("form.hint")}</p>
          <div class="gui-v2-servers-form-actions">
            <button
              type="button"
              class="gui-v2-settings-button"
              data-action="cancel-server"
              disabled={busy()}
              onClick={closeForm}
            >
              {t("form.cancel")}
            </button>
            <button
              type="submit"
              class="gui-v2-settings-button"
              data-tone="primary"
              data-action="submit-server"
              disabled={busy()}
            >
              {submitting() ? t("form.checking") : t("form.submit")}
            </button>
          </div>
        </form>
      </Show>
    </SettingsPanel>
  )
}
