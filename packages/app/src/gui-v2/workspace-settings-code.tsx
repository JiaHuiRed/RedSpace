// V2 设置里的工程项：agents、permissions、Shell、MCP，以及只读的能力清单。
// 读取有效配置供展示；写回只发送用户修改的字段。
import { createResource, createSignal, For, Show } from "solid-js"
import { EffortSliderV2 } from "@redcode-ai/ui/v2/components/effort-slider-v2.jsx"
import type { Agent, Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { formatInstructionBytes, settingsCodeT } from "./workspace-settings-code.strings"
import { SettingsMcpGroup } from "./workspace-settings-mcp"
import { readConfig, readList, safeRead } from "./workspace-settings-resource"
import { SettingsModelTiers } from "./workspace-settings-tiers"
import { SettingsButton, SettingsGroup, SettingsInventory, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"

// 只在 Windows 上有意义：双 shell 路由决定 agent 的 bash 工具跑在哪个 shell。
function windowsHost() {
  if (typeof navigator === "undefined") return false
  return /win/i.test(navigator.userAgent ?? "")
}

export function SettingsCode(props: { client: OpencodeClient; directory?: string; serverKey?: string }) {
  const [saved, { refetch }] = createResource(() => readConfig(props.client))
  const config = () => safeRead(saved)
  const [agents] = createResource(() => props.client.app.agents({}, { throwOnError: true }))
  const [shells] = createResource(() => readList(() => props.client.pty.shells({}, { throwOnError: true })))
  const [skills] = createResource(() => props.directory ?? "", (directory) => readList(() => props.client.app.skills({ directory: directory || undefined }, { throwOnError: true })))
  const [commands] = createResource(() => props.directory ?? "", (directory) => readList(() => props.client.command.list({ directory: directory || undefined }, { throwOnError: true })))
  const [toolIDs] = createResource(() => props.directory ?? "", (directory) => readList(() => props.client.tool.ids({ directory: directory || undefined }, { throwOnError: true })))
  const [instructions] = createResource(() => props.directory ?? "", (directory) => readList(
    () => props.client.app.instructions({ directory: directory || undefined }, { throwOnError: true }),
    (value) => Array.isArray(value.sources) && typeof value.budget?.maxTotalBytes === "number",
  ))
  const instructionTotal = () => {
    const value = safeRead(instructions)
    if (!value) return
    return settingsCodeT("inventory.instructions.total", {
      bytes: formatInstructionBytes(value.totalBytes),
      budget: formatInstructionBytes(value.budget.maxTotalBytes),
    })
  }
  const [busy, setBusy] = createSignal<string>()
  const disabled = () => !!busy() || !config()
  const [error, setError] = createSignal<string>()

  async function save(key: string, update: () => Promise<unknown>) {
    if (busy()) return false
    setBusy(key)
    setError(undefined)
    try {
      await update()
      await refetch()
      return true
    } catch {
      setError(t("settings.code.failed"))
      return false
    } finally {
      setBusy(undefined)
    }
  }

  const write = (key: string, config: Config) =>
    save(key, () => props.client.global.config.update({ config }, { throwOnError: true }))

  // 权限的继承需要删除覆盖键。只有双模型档位才写入 "inherit"。
  const removePermission = (key: "edit" | "bash" | "webfetch") =>
    save("permission", () => props.client.global.config.permissionRemove({ key }, { throwOnError: true }))

  const defaultAgent = () => config()?.default_agent ?? ""
  const permission = (key: "edit" | "bash" | "webfetch") => {
    const value = config()?.permission
    // 单键未写时回退 "*" 兜底规则；"*" 也没有才是真正的继承默认。
    const entry = typeof value === "object" ? (value[key] ?? value["*"]) : value
    if (entry && typeof entry === "object") return "custom"
    return entry ?? "inherit"
  }
  const mcpEntries = () => Object.entries(config()?.mcp ?? {})
  const actions = [
    { value: "inherit", label: t("settings.code.permissions.inherit") },
    { value: "custom", label: t("settings.code.permissions.custom"), disabled: true },
    { value: "allow", label: t("settings.code.permissions.allow") },
    { value: "ask", label: t("settings.code.permissions.ask") },
    { value: "deny", label: t("settings.code.permissions.deny") },
  ]

  // 只列出服务端判定可用的 shell；当前值不在列表里也保留，避免静默改掉用户的配置。
  const shellOptions = () => {
    const options = [{ value: "", label: settingsCodeT("shell.system") }]
    const known = new Set<string>([""])
    for (const shell of safeRead(shells) ?? []) {
      if (!shell.acceptable || known.has(shell.path)) continue
      known.add(shell.path)
      options.push({ value: shell.path, label: shell.name })
    }
    const current = config()?.shell
    if (current && !known.has(current)) options.push({ value: current, label: current })
    return options
  }
  const shellValue = () => config()?.shell ?? ""
  const routingValue = () => config()?.shellRouting?.agentDefault ?? "legacy"
  const routingOptions = [
    { value: "legacy", label: settingsCodeT("shell.routing.legacy") },
    { value: "git-bash", label: settingsCodeT("shell.routing.git-bash") },
    { value: "powershell", label: settingsCodeT("shell.routing.powershell") },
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

      <SettingsGroup scope="server"
        title={t("settings.code.agents")}
        description={t("settings.code.agents.hint")}
        item={{ "data-group": "agents" }}
      >
        <For each={safeRead(agents)?.data ?? []}>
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
                  disabled={disabled()}
                  onClick={() => void write("agent", { default_agent: agent.name })}
                >
                  {t("settings.code.agents.makeDefault")}
                </SettingsButton>
              </Show>
            </SettingsRow>
          )}
        </For>
      </SettingsGroup>

      <ToolConcurrency
        saved={config()?.experimental?.parallel_tool_limit}
        disabled={disabled()}
        onSave={(value) => write("parallel", { experimental: { parallel_tool_limit: value } })}
      />

      <SettingsModelTiers
        client={props.client}
        serverKey={props.serverKey}
        directory={props.directory}
        saved={config()?.subagent_models}
        disabled={disabled()}
        onSave={(role, pair) => write(role, { subagent_models: { [role]: pair } })}
      />

      <SettingsGroup scope="server" title={t("settings.code.permissions")} description={t("settings.code.permissions.hint")}>
        <For each={["edit", "bash", "webfetch"] as const}>
          {(key) => (
            <SettingsRow
              label={t(`settings.code.permissions.${key}` as "settings.code.permissions.edit")}
              item={{ "data-permission": key }}
            >
              <SettingsSelect
                value={permission(key)}
                options={actions}
                disabled={disabled()}
                onChange={(action) => {
                  if (action === "inherit") return void removePermission(key)
                  void write("permission", { permission: { [key]: action } as Config["permission"] })
                }}
              />
            </SettingsRow>
          )}
        </For>
      </SettingsGroup>

      <SettingsGroup scope="server" title={settingsCodeT("shell.title")} description={settingsCodeT("shell.hint")}>
        <SettingsRow label={settingsCodeT("shell.title")} item={{ "data-shell": "default" }}>
          <SettingsSelect
            label={settingsCodeT("shell.title")}
            value={shellValue()}
            options={shellOptions()}
            disabled={disabled() || !safeRead(shells)}
            onChange={(value) => void write("shell", { shell: value })}
          />
        </SettingsRow>
        <Show when={windowsHost()}>
          <SettingsRow
            label={settingsCodeT("shell.routing")}
            hint={settingsCodeT("shell.routing.hint")}
            item={{ "data-shell": "routing" }}
          >
            <SettingsSelect
              label={settingsCodeT("shell.routing")}
              value={routingValue()}
              options={routingOptions}
              disabled={disabled()}
              onChange={(value) =>
                void write("shellRouting", {
                  shellRouting: { agentDefault: value as "git-bash" | "powershell" | "legacy" },
                })
              }
            />
          </SettingsRow>
        </Show>
      </SettingsGroup>

      <SettingsMcpGroup
        client={props.client}
        directory={props.directory}
        entries={mcpEntries()}
        busy={disabled()}
        onToggleConfig={(name, enabled) => void write("mcp", { mcp: { [name]: { enabled } } })}
        onConfigChanged={() => void refetch()}
      />

      <SettingsGroup scope="directory" title={settingsCodeT("inventory.title")} description={settingsCodeT("inventory.hint")}>
        <SettingsInventory
          kind="skills"
          title={settingsCodeT("inventory.skills")}
          resource={skills}
          items={safeRead(skills)}
          name={(skill) => skill.name}
          detail={(skill) => skill.description}
        />
        <SettingsInventory
          kind="commands"
          title={settingsCodeT("inventory.commands")}
          resource={commands}
          items={safeRead(commands)}
          name={(command) => command.name}
          detail={(command) => command.description}
        />
        <SettingsInventory
          kind="tools"
          title={settingsCodeT("inventory.tools")}
          resource={toolIDs}
          items={safeRead(toolIDs)}
          name={(id) => id}
        />
        <SettingsInventory
          kind="instructions"
          title={settingsCodeT("inventory.instructions")}
          resource={instructions}
          items={safeRead(instructions)?.sources}
          name={(source) => source.path}
          detail={(source) => `${source.kind} · ${source.status} · ${formatInstructionBytes(source.effectiveBytes ?? source.bytes)}`}
          note={instructionTotal()}
        />
      </SettingsGroup>
    </SettingsPanel>
  )
}

const limits = ["auto", ...Array.from({ length: 10 }, (_, i) => String(i + 1))]

function ToolConcurrency(props: {
  saved?: "auto" | number
  disabled: boolean
  onSave: (value: "auto" | number) => Promise<boolean>
}) {
  const [draft, setDraft] = createSignal<string>()
  const saved = () => String(props.saved ?? "auto")
  const current = () => draft() ?? saved()
  const label = (value: string) =>
    value === "auto"
      ? settingsCodeT("tools.default")
      : value === "1"
        ? settingsCodeT("tools.serial")
        : settingsCodeT("tools.count", { count: value })
  const save = async () => {
    if (props.disabled || current() === saved()) return
    if (await props.onSave(current() === "auto" ? "auto" : Number(current()))) setDraft(undefined)
  }

  return (
    <SettingsGroup scope="server" unsaved={current() !== saved()} title={settingsCodeT("tools.title")} item={{ "data-group": "parallel-tools" }}>
      <SettingsRow
        label={settingsCodeT("tools.limit")}
        hint={settingsCodeT(current() === "auto" ? "tools.original" : "tools.hint")}
      >
        <div class="gui-v2-tool-limit">
          <div class="gui-v2-tool-limit-track" inert={props.disabled}>
            <EffortSliderV2
              steps={limits}
              current={current()}
              onChange={(value) => {
                if (!props.disabled) setDraft(value)
              }}
              label={label}
              title={settingsCodeT("tools.limit")}
            />
            <output data-slot="parallel-value" data-value={current()}>
              {label(current())}
            </output>
          </div>
          <div class="gui-v2-tool-limit-actions">
            <SettingsButton
              action="reset-tool-limit"
              tone="quiet"
              disabled={props.disabled || current() === "auto"}
              onClick={() => setDraft("auto")}
            >
              {settingsCodeT("tools.reset")}
            </SettingsButton>
            <SettingsButton
              action="save-tool-limit"
              tone="primary"
              disabled={props.disabled || current() === saved()}
              onClick={() => void save()}
            >
              {settingsCodeT("tools.save")}
            </SettingsButton>
          </div>
        </div>
      </SettingsRow>
    </SettingsGroup>
  )
}
