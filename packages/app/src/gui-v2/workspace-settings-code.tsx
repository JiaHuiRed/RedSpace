// V2 设置里的工程项：agents、permissions、MCP。
// 全部读全局 config，改一个键再整体写回，不另造配置协议。
import { createResource, createSignal, For, Show } from "solid-js"
import type { Agent, Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"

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

  return (
    <div class="gui-v2-settings-code" data-slot="settings-code">
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-code-error" role="alert" data-slot="settings-code-error">
            {message()}
          </p>
        )}
      </Show>

      <section data-slot="settings-agents">
        <h3>{t("settings.code.agents")}</h3>
        <p class="gui-v2-settings-code-hint">{t("settings.code.agents.hint")}</p>
        <ul class="gui-v2-settings-code-list">
          <For each={agents()?.data ?? []}>
            {(agent: Agent) => (
              <li data-agent={agent.name} data-hidden={agent.hidden ? "" : undefined}>
                <span class="gui-v2-settings-code-name">{agent.displayName ?? agent.name}</span>
                <Show when={agent.description}>
                  <span class="gui-v2-settings-code-detail">{agent.description}</span>
                </Show>
                <button
                  type="button"
                  data-action="set-default-agent"
                  data-active={defaultAgent() === agent.name || undefined}
                  disabled={!!busy()}
                  onClick={() => void write("agent", (current) => ({ ...current, default_agent: agent.name }))}
                >
                  {defaultAgent() === agent.name
                    ? t("settings.code.agents.default")
                    : t("settings.code.agents.makeDefault")}
                </button>
              </li>
            )}
          </For>
        </ul>
      </section>

      <section data-slot="settings-permissions">
        <h3>{t("settings.code.permissions")}</h3>
        <p class="gui-v2-settings-code-hint">{t("settings.code.permissions.hint")}</p>
        <For each={["edit", "bash", "webfetch"] as const}>
          {(key) => (
            <label class="gui-v2-settings-code-row" data-permission={key}>
              <span>{t(`settings.code.permissions.${key}` as "settings.code.permissions.edit")}</span>
              <select
                value={permission(key)}
                disabled={!!busy()}
                onChange={(event) => {
                  const action = event.currentTarget.value as "allow" | "ask" | "deny"
                  void write("permission", (current) => {
                    const existing = current.permission
                    const next = existing && typeof existing === "object" ? { ...existing } : { "*": existing ?? "ask" }
                    return { ...current, permission: { ...next, [key]: action } }
                  })
                }}
              >
                <option value="allow">{t("settings.code.permissions.allow")}</option>
                <option value="ask">{t("settings.code.permissions.ask")}</option>
                <option value="deny">{t("settings.code.permissions.deny")}</option>
              </select>
            </label>
          )}
        </For>
      </section>

      <section data-slot="settings-mcp">
        <h3>{t("settings.code.mcp")}</h3>
        <p class="gui-v2-settings-code-hint">{t("settings.code.mcp.hint")}</p>
        <Show
          when={mcpEntries().length > 0}
          fallback={<p class="gui-v2-settings-code-empty">{t("settings.code.mcp.empty")}</p>}
        >
          <ul class="gui-v2-settings-code-list">
            <For each={mcpEntries()}>
              {([name, entry]) => (
                <li data-mcp={name}>
                  <span class="gui-v2-settings-code-name">{name}</span>
                  <span class="gui-v2-settings-code-detail">
                    {"type" in (entry as object) ? String((entry as { type?: string }).type ?? "") : ""}
                  </span>
                  <button
                    type="button"
                    data-action="toggle-mcp"
                    data-enabled={(entry as { enabled?: boolean }).enabled !== false ? "" : undefined}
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
                      ? t("settings.code.mcp.enabled")
                      : t("settings.code.mcp.disabled")}
                  </button>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </section>
    </div>
  )
}
