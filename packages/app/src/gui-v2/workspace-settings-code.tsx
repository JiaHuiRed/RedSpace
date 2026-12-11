// V2 设置里的工程项：agents、permissions、Shell、MCP，以及只读的能力清单。
// 读取有效配置供展示；写回只发送用户修改的字段。
import { createResource, createSignal, For, Show, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import type { Agent, Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { modelHidden, readModelVisibility } from "./session-model-preferences"
import { t } from "./strings"
import { formatInstructionBytes, settingsCodeT } from "./workspace-settings-code.strings"
import { SettingsMcpGroup } from "./workspace-settings-mcp"
import { SettingsButton, SettingsGroup, SettingsPanel, SettingsRow, SettingsSelect } from "./workspace-settings-ui"

type Role = "explore" | "execute"
type Tier = "light" | "strong"
type TierPair = Record<Tier, string>

async function readTierModels(client: OpencodeClient, directory?: string) {
  const [{ data }, visibility] = await Promise.all([
    client.config.providers({ directory }, { throwOnError: true }),
    readModelVisibility(),
  ])
  const options = [{ value: "", label: settingsCodeT("tiers.choose") }]
  const available = new Set<string>()
  for (const provider of data.providers) {
    for (const model of Object.values(provider.models)) {
      const id = model.id
      if (modelHidden(visibility, provider.id, id)) continue
      const value = `${provider.id}/${id}`
      available.add(value)
      options.push({ value, label: `${model.name || id} · ${provider.name || provider.id}` })
    }
  }
  return { options, available }
}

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
  const [models] = createResource(() => props.directory ?? "", (dir) => readTierModels(props.client, dir || undefined))
  const [shells] = createResource(() => readList(() => props.client.pty.shells({}, { throwOnError: true })))
  const [skills] = createResource(() => readList(() => props.client.app.skills({}, { throwOnError: true })))
  const [commands] = createResource(() => readList(() => props.client.command.list({}, { throwOnError: true })))
  const [toolIDs] = createResource(() => readList(() => props.client.tool.ids({}, { throwOnError: true })))
  const [instructions] = createResource(() => readList(() => props.client.app.instructions({}, { throwOnError: true })))
  const [busy, setBusy] = createSignal<string>()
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

      <SettingsGroup
        title={settingsCodeT("tiers.title")}
        description={settingsCodeT("tiers.hint")}
        item={{ "data-group": "subagent-model-tiers" }}
      >
        <Show when={models.error || (!models.loading && !safeRead(models)?.available.size)}>
          <p class="gui-v2-settings-note" role="status">
            {models.error ? settingsCodeT("inventory.failed") : settingsCodeT("tiers.empty")}
          </p>
        </Show>
        <For each={["explore", "execute"] as const}>
          {(role) => (
            <ModelTiers
              role={role}
              saved={safeRead(config)?.subagent_models?.[role]}
              catalog={safeRead(models)}
              disabled={!!busy() || !safeRead(config)}
              loading={models.loading}
              onSave={(pair) => write(role, { subagent_models: { [role]: pair } })}
            />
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

function ModelTiers(props: {
  role: Role
  saved?: TierPair | "inherit"
  catalog?: Awaited<ReturnType<typeof readTierModels>>
  disabled: boolean
  loading: boolean
  onSave: (pair: TierPair | "inherit") => Promise<boolean>
}) {
  const role = props.role
  const [draft, setDraft] = createStore<Partial<TierPair>>({})
  const tierConfig = () => (props.saved === "inherit" ? undefined : props.saved)
  const tierValue = (tier: Tier) => draft[tier] ?? tierConfig()?.[tier] ?? ""
  const tierOptions = (current: string) => {
    const catalog = props.catalog
    const options = catalog?.options ?? [{ value: "", label: settingsCodeT("tiers.choose") }]
    if (!current || catalog?.available.has(current)) return options
    // 供应商离线或模型被隐藏时，保留原配置，直到用户明确替换或恢复继承。
    const label = catalog ? settingsCodeT("tiers.unavailable", { id: current }) : current
    return [...options, { value: current, label, disabled: true }]
  }

  const light = () => tierValue("light")
  const strong = () => tierValue("strong")
  const canSave = () => {
    const available = props.catalog?.available
    if (!available?.has(light()) || !available.has(strong()) || light() === strong()) return false
    const saved = tierConfig()
    return light() !== saved?.light || strong() !== saved?.strong
  }
  const hint = () => {
    if (!light() || !strong()) return
    if (light() === strong()) return settingsCodeT("tiers.duplicate")
    if (light().split("/", 1)[0] === strong().split("/", 1)[0]) return settingsCodeT("tiers.shared")
  }
  async function save(pair: TierPair | "inherit") {
    if (await props.onSave(pair)) setDraft({ light: undefined, strong: undefined })
  }
  return (
    <>
      <For each={["light", "strong"] as const}>
        {(tier) => {
          const label = `${role} · ${settingsCodeT(`tiers.${tier}`)}`
          const value = () => tierValue(tier)
          return (
            <SettingsRow label={label} item={{ "data-subagent-tier": `${role}-${tier}` }}>
              <SettingsSelect
                label={label}
                value={value()}
                options={tierOptions(value())}
                disabled={props.disabled || props.loading || !props.catalog?.available.size}
                onChange={(choice) => setDraft(tier, choice)}
              />
            </SettingsRow>
          )
        }}
      </For>
      <SettingsRow label={role} hint={hint()} item={{ "data-tier-role": role }}>
        <SettingsButton
          action={`save-subagent-models-${role}`}
          disabled={props.disabled || props.loading || !canSave()}
          onClick={() => void save({ light: light(), strong: strong() })}
        >
          {settingsCodeT("tiers.save")}
        </SettingsButton>
        <Show when={tierConfig()}>
          <SettingsButton
            action={`reset-subagent-models-${role}`}
            disabled={props.disabled}
            onClick={() => void save("inherit")}
          >
            {settingsCodeT("tiers.reset")}
          </SettingsButton>
        </Show>
      </SettingsRow>
    </>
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
