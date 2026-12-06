// V2 设置里的工程项：agents、permissions、MCP。
// 读取有效配置供展示；写回只发送用户修改的字段。
import { createResource, createSignal, For, Show } from "solid-js"
import type { Agent, Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"

async function readConfig(client: OpencodeClient) {
  const { data } = await client.global.config.get({ throwOnError: true })
  return (data ?? {}) as Config
}

export function SettingsCode(props: { client: OpencodeClient }) {
  const [config, { refetch }] = createResource(() => readConfig(props.client))
  const [agents] = createResource(() => props.client.app.agents({}, { throwOnError: true }))
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()

  async function write(key: string, patch: Config) {
    if (busy()) return
    setBusy(key)
    setError(undefined)
    try {
      await props.client.global.config.update({ config: patch }, { throwOnError: true })
      await refetch()
    } catch {
      setError(t("settings.code.failed"))
    } finally {
      setBusy(undefined)
    }
  }

  const defaultAgent = () => (config() as Config | undefined)?.default_agent ?? ""
  const permission = (key: "edit" | "bash" | "webfetch") => {
    const value = (config() as Config | undefined)?.permission
    const entry = typeof value === "object" ? value[key] : undefined
    if (entry && typeof entry === "object") return "custom"
    return entry ?? "inherit"
  }
  const mcpEntries = () => Object.entries((config() as Config | undefined)?.mcp ?? {})
  const actions = [
    { value: "inherit", label: t("settings.code.permissions.inherit"), disabled: true },
    { value: "custom", label: t("settings.code.permissions.custom"), disabled: true },
    { value: "allow", label: t("settings.code.permissions.allow") },
    { value: "ask", label: t("settings.code.permissions.ask") },
    { value: "deny", label: t("settings.code.permissions.deny") },
  ]

  return (
    <SettingsPanel slot="settings-code" title={t("settings.code.title")} description={t("settings.code.hint")}>
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-error" role="alert" data-slot="settings-code-error">
            {message()}
          </p>
        )}
      </Show>

      <SettingsGroup title={t("settings.code.agents")} description={t("settings.code.agents.hint")}>
        <For each={agents()?.data ?? []}>
          {(agent: Agent) => (
            <SettingsRow
              label={agent.displayName ?? agent.name}
              hint={agent.description}
              item={{ "data-agent": agent.name }}
              value={defaultAgent() === agent.name ? t("settings.code.agents.default") : undefined}
            >
              <Show when={defaultAgent() !== agent.name && agent.mode !== "subagent" && !agent.hidden}>
                <SettingsButton
                  action="set-default-agent"
                  disabled={!!busy()}
                  onClick={() => void write("agent", { default_agent: agent.name })}
                >
                  {t("settings.code.agents.makeDefault")}
                </SettingsButton>
              </Show>
            </SettingsRow>
          )}
        </For>
      </SettingsGroup>

      <SettingsGroup title={t("settings.code.permissions")} description={t("settings.code.permissions.hint")}>
        <For each={["edit", "bash", "webfetch"] as const}>
          {(key) => (
            <SettingsRow
              label={t(`settings.code.permissions.${key}` as "settings.code.permissions.edit")}
              item={{ "data-permission": key }}
            >
              <SettingsSelect
                value={permission(key)}
                options={actions}
                disabled={!!busy()}
                onChange={(action) =>
                  void write("permission", { permission: { [key]: action } as Config["permission"] })
                }
              />
            </SettingsRow>
          )}
        </For>
      </SettingsGroup>

      <SettingsGroup title={t("settings.code.mcp")} description={t("settings.code.mcp.hint")}>
        <Show
          when={mcpEntries().length > 0}
          fallback={<p class="gui-v2-settings-empty">{t("settings.code.mcp.empty")}</p>}
        >
          <For each={mcpEntries()}>
            {([name, entry]) => (
              <SettingsRow
                label={name}
                item={{ "data-mcp": name }}
                hint={"type" in (entry as object) ? String((entry as { type?: string }).type ?? "") : undefined}
                value={
                  (entry as { enabled?: boolean }).enabled !== false
                    ? t("settings.code.mcp.enabled")
                    : t("settings.code.mcp.disabled")
                }
              >
                <SettingsButton
                  action="toggle-mcp"
                  tone={(entry as { enabled?: boolean }).enabled !== false ? "quiet" : "default"}
                  disabled={!!busy()}
                  onClick={() => void write("mcp", { mcp: { [name]: { enabled: entry.enabled === false } } })}
                >
                  {(entry as { enabled?: boolean }).enabled !== false
                    ? t("settings.code.mcp.disable")
                    : t("settings.code.mcp.enable")}
                </SettingsButton>
              </SettingsRow>
            )}
          </For>
        </Show>
      </SettingsGroup>
    </SettingsPanel>
  )
}
