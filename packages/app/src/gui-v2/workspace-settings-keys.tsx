// 设置里的命令与快捷键：命令读写 config.command，快捷键只展示 V2 当前绑定。
import { createResource, createSignal, For, Show } from "solid-js"
import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { SettingsButton, SettingsGroup, SettingsInput, SettingsPanel, SettingsRow } from "./workspace-settings-ui"

async function readConfig(client: OpencodeClient) {
  const { data } = await client.global.config.get({ throwOnError: true })
  return (data ?? {}) as Config
}

const KEYBINDS = [
  { keys: "Enter", label: "settings.keys.send" },
  { keys: "Shift + Enter", label: "settings.keys.newline" },
  { keys: "Esc", label: "settings.keys.escape" },
  { keys: "/", label: "settings.keys.command" },
  { keys: "!", label: "settings.keys.shell" },
  { keys: "@", label: "settings.keys.mention" },
  { keys: "↑ ↓", label: "settings.keys.completion" },
] as const

export function SettingsKeys(props: { client: OpencodeClient }) {
  const [config, { refetch }] = createResource(() => readConfig(props.client))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [adding, setAdding] = createSignal(false)
  const [name, setName] = createSignal("")
  const [template, setTemplate] = createSignal("")

  const commands = () => Object.entries((config() as Config | undefined)?.command ?? {})

  async function write(patch: (current: Config) => Config) {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      const current = (await readConfig(props.client)) as Config
      await props.client.global.config.update({ config: patch(current) as Config }, { throwOnError: true })
      await refetch()
    } catch {
      setError(t("settings.keys.failed"))
    } finally {
      setBusy(false)
    }
  }

  // 命令名是调用入口，去掉首尾空白和前导斜杠，空名或重名都不写入。
  function saveCommand() {
    const key = name().trim().replace(/^\/+/, "")
    const body = template().trim()
    if (!key || !body) return
    void write((current) => ({
      ...current,
      command: { ...current.command, [key]: { ...current.command?.[key], template: body } },
    })).then(() => {
      setAdding(false)
      setName("")
      setTemplate("")
    })
  }

  return (
    <SettingsPanel slot="settings-keys" title={t("settings.keys.title")} description={t("settings.keys.hint")}>
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-error" role="alert" data-slot="settings-keys-error">
            {message()}
          </p>
        )}
      </Show>

      <SettingsGroup title={t("settings.keys.commands")} description={t("settings.keys.commands.hint")}>
        <Show
          when={commands().length > 0}
          fallback={<p class="gui-v2-settings-empty">{t("settings.keys.commands.empty")}</p>}
        >
          <For each={commands()}>
            {([key, entry]) => (
              <SettingsRow label={`/${key}`} hint={entry.description} value={entry.template}>
                <SettingsButton
                  action="command-remove"
                  tone="quiet"
                  disabled={busy()}
                  onClick={() =>
                    void write((current) => {
                      const next = { ...current.command }
                      delete next[key]
                      return { ...current, command: next }
                    })
                  }
                >
                  {t("settings.keys.commands.remove")}
                </SettingsButton>
              </SettingsRow>
            )}
          </For>
        </Show>
        <Show when={!adding()}>
          <div class="gui-v2-settings-empty-row">
            <SettingsButton action="command-add" onClick={() => setAdding(true)}>
              {t("settings.keys.commands.add")}
            </SettingsButton>
          </div>
        </Show>

        <Show when={adding()}>
          <div class="gui-v2-settings-form" data-slot="command-form">
            <SettingsRow label={t("settings.keys.commands.name")} hint={t("settings.keys.commands.name.hint")}>
              <SettingsInput
                label={t("settings.keys.commands.name")}
                value={name()}
                placeholder="review"
                onInput={setName}
              />
            </SettingsRow>
            <SettingsRow label={t("settings.keys.commands.template")} hint={t("settings.keys.commands.template.hint")}>
              <SettingsInput
                label={t("settings.keys.commands.template")}
                value={template()}
                placeholder={t("settings.keys.commands.template.placeholder")}
                onInput={setTemplate}
                onCommit={saveCommand}
              />
            </SettingsRow>
            <div class="gui-v2-settings-actions">
              <SettingsButton action="command-cancel" tone="quiet" onClick={() => setAdding(false)}>
                {t("settings.keys.commands.cancel")}
              </SettingsButton>
              <SettingsButton
                action="command-save"
                disabled={busy() || !name().trim() || !template().trim()}
                onClick={saveCommand}
              >
                {t("settings.keys.commands.save")}
              </SettingsButton>
            </div>
          </div>
        </Show>
      </SettingsGroup>

      <SettingsGroup title={t("settings.keys.builtin")} description={t("settings.keys.builtin.hint")}>
        <For each={KEYBINDS}>
          {(item) => (
            <SettingsRow label={t(item.label)}>
              <kbd class="gui-v2-settings-kbd">{item.keys}</kbd>
            </SettingsRow>
          )}
        </For>
      </SettingsGroup>
    </SettingsPanel>
  )
}
