// V2 设置里的工程项：agents、permissions、Shell、MCP，以及只读的能力清单。
// 读取有效配置供展示；写回只发送用户修改的字段。
import { createResource, createSignal, For, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent, Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { formatInstructionBytes, settingsCodeT } from "./workspace-settings-code.strings"
import { SettingsMcpGroup } from "./workspace-settings-mcp"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"

async function readConfig(client: OpencodeClient) {
  const { data } = await client.global.config.get({ throwOnError: true })
  return (data ?? {}) as Config
}

// 清单类端点在旧服务端上可能不存在：包成 async，缺端点的同步抛错会变成资源错误，
// 只让那一行显示「读取失败」，而不是把整页渲染打断。
async function readList<T>(run: () => Promise<{ data?: T }>) {
  return (await run()).data
}

// Solid 读取出错的资源会直接抛（没有 ErrorBoundary 就炸掉整页），所以先看 error 再读。
function safeRead<T>(resource: { (): T | undefined; error: unknown }): T | undefined {
  return resource.error ? undefined : resource()
}

// 只在 Windows 上有意义：双 shell 路由决定 agent 的 bash 工具跑在哪个 shell。
function windowsHost() {
  if (typeof navigator === "undefined") return false
  return /win/i.test(navigator.userAgent ?? "")
}

export function SettingsCode(props: { client: OpencodeClient; directory?: string }) {
  const [config, { refetch }] = createResource(() => readConfig(props.client))
  const [agents] = createResource(() => props.client.app.agents({}, { throwOnError: true }))
  const [providers] = createResource(() => readList(() => props.client.provider.list({}, { throwOnError: true })))
  const [tierDraft, setTierDraft] = createStore<Partial<Record<"explore" | "execute", Partial<Record<"light" | "strong", string>>>>>({})
  const [shells] = createResource(() => readList(() => props.client.pty.shells({}, { throwOnError: true })))
  const [skills] = createResource(() => readList(() => props.client.app.skills({}, { throwOnError: true })))
  const [commands] = createResource(() => readList(() => props.client.command.list({}, { throwOnError: true })))
  const [toolIDs] = createResource(() => readList(() => props.client.tool.ids({}, { throwOnError: true })))
  const [instructions] = createResource(() => readList(() => props.client.app.instructions({}, { throwOnError: true })))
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

  // 261208 A07：恢复继承 = 删除这一层的覆盖键，不能写一个假的 "inherit" 值。
  async function removePermission(key: "edit" | "bash" | "webfetch") {
    if (busy()) return
    setBusy("permission")
    setError(undefined)
    try {
      await props.client.global.config.permissionRemove({ key }, { throwOnError: true })
      await refetch()
    } catch {
      setError(t("settings.code.failed"))
    } finally {
      setBusy(undefined)
    }
  }

  const tierConfig = (role: "explore" | "execute") => {
    const value = safeRead(config)?.subagent_models?.[role]
    return value === "inherit" ? undefined : value
  }
  const tierValue = (role: "explore" | "execute", tier: "light" | "strong") =>
    tierDraft[role]?.[tier] ?? tierConfig(role)?.[tier] ?? ""
  const tierOptions = (role: "explore" | "execute", tier: "light" | "strong") => {
    const directory = safeRead(providers)
    const options = [{ value: "", label: settingsCodeT("tiers.choose") }]
    for (const provider of directory?.all ?? []) {
      if (directory?.connected?.length && !directory.connected.includes(provider.id)) continue
      for (const [id, model] of Object.entries(provider.models)) {
        options.push({ value: `${provider.id}/${id}`, label: `${model.name ?? id} · ${provider.name ?? provider.id}` })
      }
    }
    const current = tierValue(role, tier)
    if (current && !options.some((item) => item.value === current)) options.push({ value: current, label: current })
    return options
  }

  const defaultAgent = () => (config() as Config | undefined)?.default_agent ?? ""
  const permission = (key: "edit" | "bash" | "webfetch") => {
    const value = (config() as Config | undefined)?.permission
    // 单键未写时回退 "*" 兜底规则；"*" 也没有才是真正的继承默认。
    const entry = typeof value === "object" ? (value[key] ?? value["*"]) : value
    if (entry && typeof entry === "object") return "custom"
    return entry ?? "inherit"
  }
  const mcpEntries = () => Object.entries((config() as Config | undefined)?.mcp ?? {})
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
    const current = (config() as Config | undefined)?.shell
    if (current && !known.has(current)) options.push({ value: current, label: current })
    return options
  }
  const shellValue = () => (config() as Config | undefined)?.shell ?? ""
  const routingValue = () => (config() as Config | undefined)?.shellRouting?.agentDefault ?? "legacy"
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

      <SettingsGroup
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

      <SettingsGroup title={settingsCodeT("tiers.title")} description={settingsCodeT("tiers.hint")} item={{ "data-group": "subagent-model-tiers" }}>
        <For each={["explore", "execute"] as const}>
          {(role) => (
            <>
              <For each={["light", "strong"] as const}>
                {(tier) => (
                  <SettingsRow label={`${role} · ${settingsCodeT(`tiers.${tier}`)}`} item={{ "data-subagent-tier": `${role}-${tier}` }}>
                    <SettingsSelect
                      label={`${role} · ${settingsCodeT(`tiers.${tier}`)}`}
                      value={tierValue(role, tier)}
                      options={tierOptions(role, tier)}
                      disabled={!!busy() || !safeRead(config)}
                      onChange={(value) => setTierDraft(role, { ...tierDraft[role], [tier]: value })}
                    />
                  </SettingsRow>
                )}
              </For>
              <SettingsRow label={role}>
                <SettingsButton
                  action={`save-subagent-models-${role}`}
                  disabled={!!busy() || !tierValue(role, "light") || !tierValue(role, "strong") || tierValue(role, "light") === tierValue(role, "strong")}
                  onClick={() => void write(role, { subagent_models: { [role]: { light: tierValue(role, "light"), strong: tierValue(role, "strong") } } })}
                >{settingsCodeT("tiers.save")}</SettingsButton>
                <Show when={tierConfig(role)}>
                  <SettingsButton action={`reset-subagent-models-${role}`} disabled={!!busy()} onClick={async () => {
                    await write(role, { subagent_models: { [role]: "inherit" } })
                    if (!error()) setTierDraft(role, undefined)
                  }}>{settingsCodeT("tiers.reset")}</SettingsButton>
                </Show>
              </SettingsRow>
            </>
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
                onChange={(action) => {
                  if (action === "inherit") return void removePermission(key)
                  void write("permission", { permission: { [key]: action } as Config["permission"] })
                }}
              />
            </SettingsRow>
          )}
        </For>
      </SettingsGroup>

      <SettingsGroup title={settingsCodeT("shell.title")} description={settingsCodeT("shell.hint")}>
        <SettingsRow label={settingsCodeT("shell.title")} item={{ "data-shell": "default" }}>
          <SettingsSelect
            label={settingsCodeT("shell.title")}
            value={shellValue()}
            options={shellOptions()}
            disabled={!!busy() || !safeRead(shells)}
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
              disabled={!!busy()}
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
        busy={!!busy()}
        onToggleConfig={(name, enabled) => void write("mcp", { mcp: { [name]: { enabled } } })}
        onConfigChanged={() => void refetch()}
      />

      <SettingsGroup title={settingsCodeT("inventory.title")} description={settingsCodeT("inventory.hint")}>
        <Inventory
          kind="skills"
          title={settingsCodeT("inventory.skills")}
          state={skills.error ? "failed" : skills.loading ? "loading" : "ready"}
          count={safeRead(skills)?.length ?? 0}
        >
          <For each={safeRead(skills) ?? []}>
            {(skill) => (
              <li>
                <span class="gui-v2-settings-inventory-name">{skill.name}</span>
                <Show when={skill.description}>
                  <span class="gui-v2-settings-inventory-note">{skill.description}</span>
                </Show>
              </li>
            )}
          </For>
        </Inventory>
        <Inventory
          kind="commands"
          title={settingsCodeT("inventory.commands")}
          state={commands.error ? "failed" : commands.loading ? "loading" : "ready"}
          count={safeRead(commands)?.length ?? 0}
        >
          <For each={safeRead(commands) ?? []}>
            {(command) => (
              <li>
                <span class="gui-v2-settings-inventory-name">{command.name}</span>
                <Show when={command.description}>
                  <span class="gui-v2-settings-inventory-note">{command.description}</span>
                </Show>
              </li>
            )}
          </For>
        </Inventory>
        <Inventory
          kind="tools"
          title={settingsCodeT("inventory.tools")}
          state={toolIDs.error ? "failed" : toolIDs.loading ? "loading" : "ready"}
          count={safeRead(toolIDs)?.length ?? 0}
        >
          <For each={safeRead(toolIDs) ?? []}>
            {(id) => (
              <li>
                <span class="gui-v2-settings-inventory-name">{id}</span>
              </li>
            )}
          </For>
        </Inventory>
        <Inventory
          kind="instructions"
          title={settingsCodeT("inventory.instructions")}
          state={instructions.error ? "failed" : instructions.loading ? "loading" : "ready"}
          count={safeRead(instructions)?.sources.length ?? 0}
          note={
            safeRead(instructions)
              ? settingsCodeT("inventory.instructions.total", {
                  bytes: formatInstructionBytes(safeRead(instructions)!.totalBytes),
                  budget: formatInstructionBytes(safeRead(instructions)!.budget.maxTotalBytes),
                })
              : undefined
          }
        >
          <For each={safeRead(instructions)?.sources ?? []}>
            {(source) => (
              <li>
                <span class="gui-v2-settings-inventory-name">{source.path}</span>
                <span class="gui-v2-settings-inventory-note">
                  {source.kind} · {source.status} · {formatInstructionBytes(source.effectiveBytes ?? source.bytes)}
                </span>
              </li>
            )}
          </For>
        </Inventory>
      </SettingsGroup>
    </SettingsPanel>
  )
}

// 只读清单：默认收起，摘要行给数量，避免把设置页堆成一面墙。
function Inventory(props: {
  kind: string
  title: string
  state: "loading" | "failed" | "ready"
  count: number
  note?: string
  children: JSX.Element
}) {
  return (
    <details class="gui-v2-settings-inventory" data-slot="inventory" data-kind={props.kind} data-state={props.state}>
      <summary>
        <span class="gui-v2-settings-row-label">{props.title}</span>
        <span class="gui-v2-settings-row-value">
          {props.state === "loading"
            ? settingsCodeT("inventory.loading")
            : props.state === "failed"
              ? settingsCodeT("inventory.failed")
              : settingsCodeT("inventory.count", { count: props.count })}
        </span>
      </summary>
      <Show when={props.note}>
        <p class="gui-v2-settings-inventory-total">{props.note}</p>
      </Show>
      <Show
        when={props.state === "ready" && props.count > 0}
        fallback={
          <Show when={props.state === "ready"}>
            <p class="gui-v2-settings-inventory-empty">{settingsCodeT("inventory.empty")}</p>
          </Show>
        }
      >
        <ul class="gui-v2-settings-inventory-list">{props.children}</ul>
      </Show>
    </details>
  )
}
