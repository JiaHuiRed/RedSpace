// MCP 设置组：配置启停写 config，连接/断开只作用于当前目录的运行实例。
// 两者互不写回；最终状态只认 status，服务端 connect 返回成功也可能没连上。
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import type { Config, McpStatus, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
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

export function SettingsMcpGroup(props: {
  client: OpencodeClient
  directory?: string
  entries: ReadonlyArray<readonly [string, McpConfigEntry]>
  busy?: boolean
  onToggleConfig: (name: string, enabled: boolean) => void
}) {
  const [status, { refetch }] = createResource(
    () => props.directory ?? "",
    async (directory) => {
      const { data } = await props.client.mcp.status(directory ? { directory } : undefined)
      return (data ?? {}) as Record<string, McpStatus>
    },
  )
  const [pending, setPending] = createSignal<string>()
  const [failure, setFailure] = createSignal<string>()

  const rows = createMemo<McpRow[]>(() => {
    const configured = new Map(props.entries)
    const names = new Set([...Object.keys(status() ?? {}), ...configured.keys()])
    return [...names]
      .sort((a, b) => a.localeCompare(b))
      .map((name) => ({ name, entry: configured.get(name), status: status()?.[name] }))
  })

  const connected = (row: McpRow) => row.status?.status === "connected"

  async function operate(row: McpRow) {
    if (pending()) return
    const disconnect = connected(row)
    const failedKey = disconnect ? "action.disconnectFailed" : "action.connectFailed"
    const target = props.directory ? { name: row.name, directory: props.directory } : { name: row.name }
    setPending(row.name)
    setFailure(undefined)
    try {
      const result = disconnect ? await props.client.mcp.disconnect(target) : await props.client.mcp.connect(target)
      if (result.error) setFailure(settingsMcpT(failedKey, { name: row.name }))
    } catch {
      setFailure(settingsMcpT(failedKey, { name: row.name }))
    } finally {
      // 成功和异常都重读状态，避免把 connect 的返回值当成已连接。
      try {
        await refetch()
      } catch {
        // 状态读取失败保留上一份快照，交给下一次操作重试。
      }
      setPending(undefined)
    }
  }

  const actionLabel = (row: McpRow) => {
    if (pending() === row.name) return settingsMcpT(connected(row) ? "action.disconnecting" : "action.connecting")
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

  return (
    <SettingsGroup title={t("settings.code.mcp")} description={settingsMcpT("hint")}>
      <Show when={failure()}>
        {(message) => (
          <p class="gui-v2-settings-mcp-error" role="alert" data-slot="settings-mcp-error">
            {message()}
          </p>
        )}
      </Show>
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
              <SettingsButton
                action={connected(row) ? "disconnect-mcp" : "connect-mcp"}
                disabled={!!pending()}
                onClick={() => void operate(row)}
              >
                {actionLabel(row)}
              </SettingsButton>
              <Show when={row.entry}>
                <SettingsButton
                  action="toggle-mcp"
                  tone={row.entry!.enabled === false ? "default" : "quiet"}
                  disabled={props.busy}
                  onClick={() => props.onToggleConfig(row.name, row.entry!.enabled === false)}
                >
                  {settingsMcpT(row.entry!.enabled === false ? "config.enable" : "config.disable")}
                </SettingsButton>
              </Show>
            </SettingsRow>
          )}
        </For>
      </Show>
    </SettingsGroup>
  )
}
