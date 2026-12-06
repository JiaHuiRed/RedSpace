// V2 设置里的工程项：agents、permissions、MCP。
// 全部读全局 config，改一个键再整体写回，不另造配置协议。
import { createResource, createSignal, For, Show } from "solid-js"
import type { Agent, Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"

type ConfigPatch = (config: Config) => Config

async function readConfig(client: OpencodeClient) {
  const { data } = await client.global.config.get({ throwOnError: true })
  return (data ?? {}) as Config
}

export function SettingsCode(props: { client: OpencodeClient }) {
  const [config, { refetch }] = createResource(() => readConfig(props.client))
  const [agents] = createResource(() => props.client.app.agents({}, { throwOnError: true }))
  const [busy, setBusy] = createSignal<string>()
  const [error, setError] = createSignal<string>()

  async function write(key: string, patch: ConfigPatch) {
    if (busy()) return
    setBusy(key)
    setError(undefined)
    try {
      const current = (await readConfig(props.client)) as Config
      await props.client.global.config.update({ config: patch(current) as Config }, { throwOnError: true })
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
    if (!value) return "ask"
    if (typeof value === "string") return value
    const entry = (value as Record<string, unknown>)[key]
    return typeof entry === "string" ? entry : "ask"
  }
  const mcpEntries = () => Object.entries((config() as Config | undefined)?.mcp ?? {})
  const actions = [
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
              <Show when={defaultAgent() !== agent.name}>
                <SettingsButton
                  action="set-default-agent"
                  disabled={!!busy()}
                  onClick={() => void write("agent", (current) => ({ ...current, default_agent: agent.name }))}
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
                  void write("permission", (current) => {
                    const existing = current.permission
                    const next = existing && typeof existing === "object" ? { ...existing } : { "*": existing ?? "ask" }
                    return { ...current, permission: { ...next, [key]: action } as Config["permission"] }
                  })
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
                  onClick={() =>
                    void write("mcp", (current) => ({
                      ...current,
                      mcp: {
                        ...current.mcp,
                        [name]: { ...(entry as object), enabled: (entry as { enabled?: boolean }).enabled === false },
                      },
                    }))
                  }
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
