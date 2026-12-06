// Slash commands live on the server. Keyboard preferences stay in local settings.
import { formatKeybind, recordKeybind } from "@/context/command"
import { useSettings } from "@/context/settings"
import { createResource, createSignal, For, Show } from "solid-js"
import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import {
  isTypingKey,
  isWorkspaceBinding,
  sendShortcutID,
  workspaceBinding,
  workspaceBindingConflict,
  workspaceSendBinding,
  workspaceShortcuts,
} from "./workspace-shortcuts"
import {
  SettingsButton,
  SettingsGroup,
  SettingsInput,
  SettingsPanel,
  SettingsRow,
  SettingsSelect,
} from "./workspace-settings-ui"

async function readConfig(client: OpencodeClient) {
  const { data } = await client.global.config.get({ throwOnError: true })
  return (data ?? {}) as Config
}

const FIXED_KEYS = [
  { keys: "Esc", label: "settings.keys.escape" },
  { keys: "/", label: "settings.keys.command" },
  { keys: "!", label: "settings.keys.shell" },
  { keys: "@", label: "settings.keys.mention" },
  { keys: "↑ ↓", label: "settings.keys.completion" },
] as const

export function SettingsKeys(props: { client?: OpencodeClient }) {
  return (
    <SettingsPanel slot="settings-keys" title={t("settings.keys.title")} description={t("settings.keys.hint")}>
      <ShortcutsSection />
      <Show
        when={props.client}
        keyed
        fallback={<p class="gui-v2-settings-empty" role="status">{t("settings.keys.commands.connect")}</p>}
      >
        {(client) => <CommandSettings client={client} />}
      </Show>
      <SettingsGroup title={t("settings.keys.builtin")}>
        <For each={FIXED_KEYS}>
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

function ShortcutsSection() {
  const settings = useSettings()
  const [active, setActive] = createSignal<(typeof workspaceShortcuts)[number]["id"]>()
  const [error, setError] = createSignal<string>()
  const stop = () => {
    setActive(undefined)
    setError(undefined)
  }
  const conflict = (shortcut: (typeof workspaceShortcuts)[number], value: string) => {
    const other = workspaceBindingConflict(shortcut, value)
    if (!other) return false
    setError(t("settings.keys.conflict").replace("{action}", t(other.label)))
    return true
  }

  return (
    <div class="gui-v2-settings-shortcuts">
      <SettingsGroup title={t("settings.keys.shortcuts")} description={t("settings.keys.shortcuts.hint")}>
        <SettingsRow
          label={t("settings.keys.send")}
          hint={workspaceSendBinding() === "enter" ? t("settings.keys.shiftNewline") : t("settings.keys.enterNewline")}
          item={{ "data-keybind": sendShortcutID }}
        >
          <SettingsSelect
            label={t("settings.keys.send")}
            value={workspaceSendBinding()}
            options={[
              { value: "enter", label: formatKeybind("enter") },
              { value: "mod+enter", label: formatKeybind("mod+enter") },
            ]}
            onChange={(value) => {
              if (value === "mod+enter") settings.keybinds.set(sendShortcutID, value)
              else settings.keybinds.reset(sendShortcutID)
            }}
          />
        </SettingsRow>
        <For each={workspaceShortcuts}>
          {(shortcut) => {
            const editing = () => active() === shortcut.id
            const custom = () => settings.keybinds.get(shortcut.id)
            const keys = () => formatKeybind(workspaceBinding(shortcut))
            const label = t(shortcut.label)
            let button!: HTMLButtonElement
            return (
              <SettingsRow
                label={label}
                hint={shortcut.id === "file.attach" ? t("settings.keys.attach.hint") : undefined}
                item={{ "data-keybind": shortcut.id }}
              >
                <button
                  ref={button}
                  type="button"
                  class="gui-v2-settings-shortcut"
                  data-action="shortcut-record"
                  aria-label={`${label}: ${editing() ? t("settings.keys.record") : keys() || t("settings.keys.unassigned")}`}
                  aria-pressed={editing()}
                  onClick={() => {
                    if (editing()) return stop()
                    setError(undefined)
                    setActive(shortcut.id)
                    button.focus({ preventScroll: true })
                  }}
                  onBlur={() => {
                    if (editing()) stop()
                  }}
                  on:keydown={(event) => {
                    if (!editing() || event.key === "Tab") return
                    event.preventDefault()
                    event.stopPropagation()
                    if (event.repeat || isTypingKey(event)) return
                    if (event.key === "Escape") return stop()
                    if (
                      (event.key === "Delete" || event.key === "Backspace") &&
                      !event.ctrlKey && !event.altKey && !event.metaKey && !event.shiftKey
                    ) {
                      settings.keybinds.set(shortcut.id, "none")
                      return stop()
                    }
                    const value = recordKeybind(event)
                    if (!value) return
                    if (!isWorkspaceBinding(value)) return setError(t("settings.keys.reserved"))
                    if (conflict(shortcut, value)) return
                    settings.keybinds.set(shortcut.id, value)
                    stop()
                  }}
                >
                  <Show when={!editing()} fallback={t("settings.keys.record")}>
                    <Show when={keys()} fallback={t("settings.keys.unassigned")}>
                      <kbd class="gui-v2-settings-kbd">{keys()}</kbd>
                    </Show>
                  </Show>
                </button>
                <SettingsButton
                  action="shortcut-reset"
                  tone="quiet"
                  disabled={custom() === undefined}
                  onClick={() => {
                    stop()
                    if (conflict(shortcut, shortcut.defaultKey)) return
                    settings.keybinds.reset(shortcut.id)
                    button.focus({ preventScroll: true })
                  }}
                >
                  {t("settings.keys.reset")}
                </SettingsButton>
              </SettingsRow>
            )
          }}
        </For>
      </SettingsGroup>
      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-error" role="alert" data-slot="shortcut-error">
            {message()}
          </p>
        )}
      </Show>
    </div>
  )
}

function CommandSettings(props: { client: OpencodeClient }) {
  const [config, { refetch }] = createResource(() => readConfig(props.client))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [adding, setAdding] = createSignal(false)
  const [name, setName] = createSignal("")
  const [template, setTemplate] = createSignal("")

  const commands = () => Object.entries((config.error ? undefined : config())?.command ?? {})

  async function write(patch: Config) {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await props.client.global.config.update({ config: patch }, { throwOnError: true })
      await refetch()
      return true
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
    if (!key || !body || config.loading || config.error) return
    if (config()?.command?.[key]) return
    void write({ command: { [key]: { template: body } } }).then((saved) => {
      if (!saved) return
      setAdding(false)
      setName("")
      setTemplate("")
    })
  }

  return (
    <>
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
          fallback={
            <p class="gui-v2-settings-empty" role="status">
              {t(config.error ? "settings.keys.commands.unavailable" : config.loading ? "loading" : "settings.keys.commands.empty")}
            </p>
          }
        >
          <For each={commands()}>
            {([key, entry]) => (
              <SettingsRow label={`/${key}`} hint={entry.description} value={entry.template}>
                <SettingsButton
                  action="command-remove"
                  tone="quiet"
                  disabled={busy()}
                  onClick={() => void write({ command: { [key]: { template: "" } } })}
                >
                  {t("settings.keys.commands.remove")}
                </SettingsButton>
              </SettingsRow>
            )}
          </For>
        </Show>
        <Show when={!adding()}>
          <div class="gui-v2-settings-empty-row">
            <SettingsButton
              action="command-add"
              disabled={busy() || config.loading || !!config.error}
              onClick={() => setAdding(true)}
            >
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
    </>
  )
}
