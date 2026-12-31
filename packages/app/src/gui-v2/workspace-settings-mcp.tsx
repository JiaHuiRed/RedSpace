// MCP 设置组：配置启停写 config，连接/断开只作用于当前目录的运行实例。
// 两者互不写回；最终状态只认 status，服务端 connect 返回成功也可能没连上。
// 新增/删除/授权走各自的独立端点（mcp.add / mcp.remove / mcp.auth.*），写的是全局配置，
// 成功后必须让父层重读 config，否则列表会停留在旧快照。
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import type { Config, McpStatus, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { guiV2Locale, t } from "./strings"
import { settingsMcpT, type SettingsMcpKey } from "./workspace-settings-mcp.strings"
import { SettingsButton, SettingsGroup, SettingsRow } from "./workspace-settings-ui"
import "./workspace-settings-mcp.css"

export type McpConfigEntry = NonNullable<Config["mcp"]>[string]

type McpRow = { name: string; entry?: McpConfigEntry; status?: McpStatus }

const STATUS_LABELS = {
  connected: "status.connected",
  disabled: "status.disabled",
  connecting: "status.connecting",
  deferred: "status.deferred",
  failed: "status.failed",
  needs_auth: "status.needs_auth",
  needs_client_registration: "status.needs_client_registration",
} as const satisfies Record<McpStatus["status"], SettingsMcpKey>

function statusError(status: McpStatus | undefined) {
  if (!status) return undefined
  if (status.status === "failed") return status.error
  if (status.status === "needs_client_registration") return status.error
  return undefined
}

// 引号内的空格算同一个参数；空引号参数直接丢弃，避免拼出空字符串命令。
export function parseMcpCommand(input: string): string[] {
  const parts: string[] = []
  for (const match of input.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) {
    const value = match[1] ?? match[2] ?? match[3] ?? ""
    if (value) parts.push(value)
  }
  return parts
}

type McpFormState = {
  name: string
  type: "local" | "remote"
  command: string
  url: string
  error?: string
}

const EMPTY_FORM: McpFormState = { name: "", type: "local", command: "", url: "" }

const zh = guiV2Locale === "zh"
const pluginState = zh
  ? { active: "运行中", failed: "加载失败", disabled: "已停用", "timed-out": "加载超时" }
  : { active: "Active", failed: "Failed", disabled: "Disabled", "timed-out": "Timed out" }

function InstalledPlugins(props: { client: OpencodeClient; directory?: string }) {
  const [snapshot, { refetch }] = createResource(
    () => ({ client: props.client, directory: props.directory }),
    async ({ client, directory }) => {
      if (typeof client.config?.plugins !== "function") return
      try {
        const response = await client.config.plugins({ directory })
        if (response.response?.status === 404) return
        if (!Array.isArray(response.data) || response.error) return { failed: true, rows: [] }
        return { failed: false, rows: response.data }
      } catch {
        return { failed: true, rows: [] }
      }
    },
  )
  return (
    <Show when={!snapshot.loading && snapshot()}>
      {(result) => (
        <SettingsGroup scope="directory" item={{ "data-group": "plugins" }}
          title={zh ? "服务端插件" : "Server plugins"}
          description={zh ? "这里显示当前实例加载的外部插件。更改插件代码或版本后需重新加载实例。" :
            "External plugins loaded by this instance. Reload the instance after changing code or versions."}>
          <Show when={result().failed}>
            <p role="alert">{zh ? "未能读取插件状态" : "Could not read plugin status"}</p>
          </Show>
          <Show when={!result().failed && !result().rows.length}>
            <p class="gui-v2-settings-empty">{zh ? "未配置外部插件" : "No external plugins configured"}</p>
          </Show>
          <For each={result().rows}>{(plugin) => (
            <SettingsRow label={[plugin.name, plugin.version].filter(Boolean).join(" · ")}
              item={{ "data-plugin": plugin.name }}
              hint={[plugin.scope === "global" ? (zh ? "全局" : "Global") : (zh ? "项目" : "Project"),
                plugin.source, plugin.target].filter(Boolean).join(" · ")}
              value={pluginState[plugin.status] + " · " + plugin.loadMs + " ms"} />
          )}</For>
          <SettingsButton tone="quiet" action="refresh-plugin-status" onClick={() => void refetch()}>
            {zh ? "刷新状态" : "Refresh status"}
          </SettingsButton>
        </SettingsGroup>
      )}
    </Show>
  )
}

export function SettingsMcpGroup(props: {
  client: OpencodeClient
  directory?: string
  entries: ReadonlyArray<readonly [string, McpConfigEntry]>
  busy?: boolean
  onToggleConfig: (name: string, enabled: boolean) => void | Promise<unknown>
  /** 新增/删除会改全局配置，父层需要重读 config 才能刷新列表。 */
  onConfigChanged?: () => void
}) {
  const [status, { refetch }] = createResource(
    () => props.directory ?? "",
    async (directory) => {
      const { data } = await props.client.mcp.status(directory ? { directory } : undefined)
      return (data ?? {}) as Record<string, McpStatus>
    },
  )
  type Operation = "connect" | "disconnect" | "auth" | "clearAuth" | "remove" | "toggle"
  const [pending, setPending] = createSignal(new Map<string, Operation>())
  const [failures, setFailures] = createSignal(new Map<string, string>())
  const [confirmRemove, setConfirmRemove] = createSignal<string>()
  const [confirmClearAuth, setConfirmClearAuth] = createSignal<string>()
  const [formOpen, setFormOpen] = createSignal(false)
  const [form, setForm] = createSignal<McpFormState>(EMPTY_FORM)
  const [submitting, setSubmitting] = createSignal(false)

  const rows = createMemo<McpRow[]>(() => {
    const configured = new Map(props.entries)
    const names = new Set([...Object.keys(status() ?? {}), ...configured.keys()])
    return [...names]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, entry: configured.get(name), status: status()?.[name] }))
  })

  const connected = (row: McpRow) => row.status?.status === "connected"
  const target = (name: string) => (props.directory ? { name, directory: props.directory } : { name })

  const busy = (row: McpRow) => pending().has(row.name)
  const writing = () => props.busy || submitting() || Array.from(pending().values()).some(
    (action) => action === "remove" || action === "toggle",
  )

  // Solid only publishes the newest status read. Runtime operations never rewrite the config list.
  async function refresh(configChanged = false) {
    try {
      await refetch()
    } catch {
      // A subsequent operation can retry the status read.
    }
    if (configChanged) props.onConfigChanged?.()
  }

  async function operate(row: McpRow, action: Operation) {
    const name = row.name
    if (busy(row) || ((action === "remove" || action === "toggle") && writing())) return
    if (action === "remove" && confirmRemove() !== name) {
      setConfirmRemove(name)
      setConfirmClearAuth(undefined)
      return
    }
    if (action === "clearAuth" && confirmClearAuth() !== name) {
      setConfirmClearAuth(name)
      setConfirmRemove(undefined)
      return
    }
    if (confirmRemove() === name) setConfirmRemove(undefined)
    if (confirmClearAuth() === name) setConfirmClearAuth(undefined)
    setPending((prev) => new Map(prev).set(name, action))
    setFailures((prev) => {
      const next = new Map(prev)
      next.delete(name)
      return next
    })
    try {
      if (action === "toggle") {
        await props.onToggleConfig(name, row.entry?.enabled === false)
        return
      }
      const mcp = props.client.mcp
      const result = action === "auth" ? await mcp.auth.authenticate(target(name))
        : action === "clearAuth" ? await mcp.auth.remove(target(name))
        : await mcp[action](target(name))
      if (result.error) throw result.error
    } catch {
      if (action !== "toggle") {
        const error = settingsMcpT(`action.${action}Failed`, { name })
        setFailures((prev) => new Map(prev).set(name, error))
      }
    } finally {
      await refresh(action === "remove")
      setPending((prev) => {
        const next = new Map(prev)
        next.delete(name)
        return next
      })
    }
  }

  function openForm() {
    setForm(EMPTY_FORM)
    setFormOpen(true)
    setConfirmRemove(undefined)
    setConfirmClearAuth(undefined)
  }

  function closeForm() {
    setFormOpen(false)
    setForm(EMPTY_FORM)
  }

  async function submit(event: Event) {
    event.preventDefault()
    if (writing()) return
    const current = form()
    const name = current.name.trim()
    if (!name) return setForm({ ...current, error: settingsMcpT("form.nameRequired") })
    if (rows().some((row) => row.name === name)) return setForm({ ...current, error: settingsMcpT("form.nameTaken") })

    let config: McpConfigEntry
    if (current.type === "local") {
      const command = parseMcpCommand(current.command)
      if (!command.length) return setForm({ ...current, error: settingsMcpT("form.commandRequired") })
      config = { type: "local", command, enabled: true }
    } else {
      const url = current.url.trim()
      if (!/^https?:\/\//.test(url)) return setForm({ ...current, error: settingsMcpT("form.urlInvalid") })
      config = { type: "remote", url, enabled: true }
    }

    setSubmitting(true)
    try {
      const result = await props.client.mcp.add({ ...target(name), name, config })
      if (result.error) {
        setForm({ ...current, error: settingsMcpT("action.addFailed", { name }) })
      } else {
        closeForm()
      }
    } catch {
      setForm({ ...current, error: settingsMcpT("action.addFailed", { name }) })
    } finally {
      await refresh(true)
      setSubmitting(false)
    }
  }

  const actionLabel = (row: McpRow) => {
    const action = pending().get(row.name)
    if (action === "connect" || action === "disconnect") return settingsMcpT(`action.${action}ing`)
    return settingsMcpT(connected(row) ? "action.disconnect" : "action.connect")
  }

  const statusLabel = (row: McpRow) => (row.status ? settingsMcpT(STATUS_LABELS[row.status.status]) : undefined)

  const hint = (row: McpRow) => {
    const parts: string[] = []
    if (row.entry && "type" in row.entry && row.entry.type) parts.push(String(row.entry.type))
    if (row.entry) parts.push(settingsMcpT(row.entry.enabled === false ? "config.disabled" : "config.enabled"))
    const error = statusError(row.status)
    if (error) parts.push(error)
    return parts.length ? parts.join(" · ") : undefined
  }

  const remote = (row: McpRow) => !!row.entry && "type" in row.entry && row.entry.type === "remote"

  return (
    <>
      <SettingsGroup scope="directory" unsaved={formOpen()} title={t("settings.code.mcp")} description={settingsMcpT("hint")}>
        <For each={Array.from(failures().values())}>
          {(message) => (
            <p class="gui-v2-settings-mcp-error" role="alert" data-slot="settings-mcp-error">
              {message}
            </p>
          )}
        </For>
        <Show when={rows().length > 0} fallback={<p class="gui-v2-settings-empty">{t("settings.code.mcp.empty")}</p>}>
          <For each={rows()}>
            {(row) => (
              <SettingsRow
                label={row.name}
                hint={hint(row)}
                item={{
                  "data-mcp": row.name,
                  ...(row.status ? { "data-mcp-status": row.status.status } : {}),
                }}
                value={statusLabel(row)}
              >
                <Show when={row.status?.status === "needs_auth"}>
                  <SettingsButton
                    action="authenticate-mcp"
                    tone="quiet"
                    disabled={busy(row)}
                    onClick={() => void operate(row, "auth")}
                  >
                    {pending().get(row.name) === "auth" ? settingsMcpT("action.authenticating") : settingsMcpT("action.authenticate")}
                  </SettingsButton>
                </Show>
                <small class="settings-scope" title={props.directory}>{t("compose.directoryRuntime")}</small>
                <SettingsButton
                  action={connected(row) ? "disconnect-mcp" : "connect-mcp"}
                  disabled={busy(row)}
                  onClick={() => void operate(row, connected(row) ? "disconnect" : "connect")}
                >
                  {actionLabel(row)}
                </SettingsButton>
                <Show when={row.entry}>
                  <small class="settings-scope">{t("compose.serverConfig")}</small>
                  <SettingsButton
                    action="toggle-mcp"
                    tone={row.entry!.enabled === false ? "default" : "quiet"}
                    disabled={busy(row) || writing()}
                    onClick={() => void operate(row, "toggle")}
                  >
                    {settingsMcpT(row.entry!.enabled === false ? "config.enable" : "config.disable")}
                  </SettingsButton>
                </Show>
                <Show when={remote(row)}>
                  <SettingsButton
                    action={confirmClearAuth() === row.name ? "confirm-clear-mcp-auth" : "clear-mcp-auth"}
                    tone="quiet"
                    disabled={busy(row)}
                    onClick={() => void operate(row, "clearAuth")}
                  >
                    {confirmClearAuth() === row.name ? settingsMcpT("action.confirmClearAuth") : settingsMcpT("action.clearAuth")}
                  </SettingsButton>
                </Show>
                <SettingsButton
                  action={confirmRemove() === row.name ? "confirm-remove-mcp" : "remove-mcp"}
                  tone={confirmRemove() === row.name ? "danger" : "quiet"}
                  disabled={busy(row) || writing()}
                  onClick={() => void operate(row, "remove")}
                >
                  {confirmRemove() === row.name ? settingsMcpT("action.confirmRemove") : settingsMcpT("action.remove")}
                </SettingsButton>
              </SettingsRow>
            )}
          </For>
        </Show>
      </SettingsGroup>

      <Show
        when={formOpen()}
        fallback={
          <div class="gui-v2-settings-mcp-add">
            <SettingsButton action="add-mcp" disabled={writing()} onClick={openForm}>
              {settingsMcpT("action.add")}
            </SettingsButton>
          </div>
        }
      >
        <form class="gui-v2-settings-mcp-form" data-slot="mcp-form" onSubmit={(event) => void submit(event)}>
          <h3>{settingsMcpT("form.title")}</h3>
          <div class="gui-v2-settings-mcp-fields">
            <label class="gui-v2-settings-field">
              <span>{settingsMcpT("form.name")}</span>
              <input
                type="text"
                spellcheck={false}
                autocomplete="off"
                data-action="mcp-name"
                value={form().name}
                placeholder={settingsMcpT("form.namePlaceholder")}
                aria-invalid={form().error ? "true" : undefined}
                onInput={(event) => setForm({ ...form(), name: event.currentTarget.value, error: undefined })}
              />
            </label>
            <label class="gui-v2-settings-field">
              <span>{settingsMcpT("form.type")}</span>
              <select
                class="gui-v2-settings-select"
                data-action="mcp-type"
                value={form().type}
                onChange={(event) =>
                  setForm({ ...form(), type: event.currentTarget.value as McpFormState["type"], error: undefined })
                }
              >
                <option value="local">{settingsMcpT("form.type.local")}</option>
                <option value="remote">{settingsMcpT("form.type.remote")}</option>
              </select>
            </label>
            <Show
              when={form().type === "local"}
              fallback={
                <label class="gui-v2-settings-field gui-v2-settings-mcp-wide">
                  <span>{settingsMcpT("form.url")}</span>
                  <input
                    type="url"
                    spellcheck={false}
                    autocomplete="off"
                    data-action="mcp-url"
                    value={form().url}
                    placeholder={settingsMcpT("form.urlPlaceholder")}
                    aria-invalid={form().error ? "true" : undefined}
                    onInput={(event) => setForm({ ...form(), url: event.currentTarget.value, error: undefined })}
                  />
                </label>
              }
            >
              <label class="gui-v2-settings-field gui-v2-settings-mcp-wide">
                <span>{settingsMcpT("form.command")}</span>
                <input
                  type="text"
                  spellcheck={false}
                  autocomplete="off"
                  data-action="mcp-command"
                  value={form().command}
                  placeholder={settingsMcpT("form.commandPlaceholder")}
                  aria-invalid={form().error ? "true" : undefined}
                  onInput={(event) => setForm({ ...form(), command: event.currentTarget.value, error: undefined })}
                />
              </label>
            </Show>
          </div>
          <Show when={form().error}>
            {(message) => (
              <p class="gui-v2-settings-note" data-tone="warn" role="alert" data-slot="mcp-form-error">
                {message()}
              </p>
            )}
          </Show>
          <p class="gui-v2-settings-hint">{settingsMcpT("form.hint")}</p>
          <div class="gui-v2-settings-mcp-form-actions">
            <button type="button" class="gui-v2-settings-button" data-action="cancel-mcp" onClick={closeForm}>
              {settingsMcpT("form.cancel")}
            </button>
            <button type="submit" class="gui-v2-settings-button" data-tone="primary" data-action="submit-mcp" disabled={writing()}>
              {submitting() ? settingsMcpT("form.submitting") : settingsMcpT("form.submit")}
            </button>
          </div>
        </form>
      </Show>
      <InstalledPlugins client={props.client} directory={props.directory} />
    </>
  )
}
