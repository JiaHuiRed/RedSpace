// Slash commands live on the server. Keyboard preferences stay in local settings.
import { formatKeybind, recordKeybind } from "@/context/command"
import { useSettings } from "@/context/settings"
import { createMemo, createResource, createSignal, For, Show } from "solid-js"
import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { t } from "./strings"
import { readConfig, safeRead } from "./workspace-settings-resource"
import {
  approveKey,
  defaultBinding,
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

const FIXED_KEYS = [
  { keys: formatKeybind("mod+shift+enter"), label: "settings.keys.always" },
  { keys: "Esc", label: "settings.keys.escape" },
  { keys: "/", label: "settings.keys.command" },
  { keys: "!", label: "settings.keys.shell" },
  { keys: "@", label: "settings.keys.mention" },
  { keys: "↑ ↓", label: "settings.keys.completion" },
] as const

export function SettingsKeys(props: { client?: OpencodeClient; directory?: string }) {
  return (
    <SettingsPanel slot="settings-keys" title={t("settings.keys.title")} description={t("settings.keys.hint")}>
      <ShortcutsSection />
      <Show
        when={props.client}
        keyed
        fallback={<p class="gui-v2-settings-empty" role="status">{t("settings.keys.commands.connect")}</p>}
      >
        {(client) => <CommandSettings client={client} directory={props.directory} />}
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
  const [error, setError] = createSignal<{ id: string; message: string }>()
  const fallback = defaultBinding(approveKey, "mod+enter")
  const occupied = createMemo(() => settings.keybinds.get(approveKey.id) === undefined
    ? workspaceBindingConflict(approveKey, fallback) : undefined)
  const stop = () => {
    setActive(undefined)
    setError(undefined)
  }
  const conflict = (shortcut: (typeof workspaceShortcuts)[number], value: string) => {
    const other = workspaceBindingConflict(shortcut, value)
    if (!other) return false
    setError({ id: shortcut.id, message: t("settings.keys.conflict", { action: t(other.label) }) })
    return true
  }

  return (
    <div class="gui-v2-settings-shortcuts">
      <SettingsGroup scope="local" title={t("settings.keys.shortcuts")} description={t("settings.keys.shortcuts.hint")}>
        <SettingsRow
          label={t("settings.keys.send")}
          hint={occupied() ? t("settings.keys.approveConflict", {
            action: t(occupied()!.label), key: formatKeybind(fallback), send: formatKeybind("mod+enter"),
          }) : workspaceSendBinding() === "enter" ? t("settings.keys.shiftNewline") : t("settings.keys.enterNewline")}
          item={{ "data-keybind": sendShortcutID }}
        >
          <SettingsSelect
            label={t("settings.keys.send")}
            value={workspaceSendBinding()}
            options={[
              { value: "enter", label: formatKeybind("enter") },
              { value: "mod+enter", label: formatKeybind("mod+enter"), disabled: !!occupied() },
            ]}
            onChange={(value) => {
              if (value === "mod+enter" && occupied()) return
              if (value === "mod+enter") settings.keybinds.set(sendShortcutID, value)
              else settings.keybinds.reset(sendShortcutID)
            }}
          />
          <Show when={occupied()}>{(other) =>
            <SettingsButton tone="quiet" action="resolve-approve-conflict" onClick={() => {
              document.querySelector<HTMLButtonElement>(`[data-keybind="${other().id}"] [data-action="shortcut-record"]`)?.focus()
            }}>{t(other().label)}</SettingsButton>
          }</Show>
        </SettingsRow>
        <For each={workspaceShortcuts}>
          {(shortcut) => {
            const editing = () => active() === shortcut.id
            const custom = () => settings.keybinds.get(shortcut.id)
            const keys = () => formatKeybind(workspaceBinding(shortcut))
            const label = t(shortcut.label)
            const problem = () => error()?.id === shortcut.id ? error()?.message : undefined
            let button!: HTMLButtonElement
            return (
              <SettingsRow
                label={label}
                hint={shortcut.id === "file.attach" ? t("settings.keys.attach.hint") :
                  shortcut.id === "v2.voice.toggle" || shortcut.id === "v2.computer.open" ? t("compose.desktopOnly") : undefined}
                item={{ "data-keybind": shortcut.id }}
              >
                <button
                  ref={button}
                  type="button"
                  class="gui-v2-settings-shortcut"
                  data-action="shortcut-record"
                  aria-label={`${label}: ${editing() ? t("settings.keys.record") : keys() || t("settings.keys.unassigned")}`}
                  aria-pressed={editing()}
                  aria-describedby={problem() ? "v2-shortcut-error" : undefined}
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
                    if (!isWorkspaceBinding(value)) return setError({ id: shortcut.id, message: t("settings.keys.reserved") })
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
                    if (conflict(shortcut, defaultBinding(shortcut))) return
                    settings.keybinds.reset(shortcut.id)
                    button.focus({ preventScroll: true })
                  }}
                >
                  {t("settings.keys.reset")}
                </SettingsButton>
                <Show when={problem()}>{(message) =>
                  <p id="v2-shortcut-error" class="gui-v2-settings-error" role="alert" data-slot="shortcut-error"
                    ref={(el) => queueMicrotask(() => el.scrollIntoView({ block: "nearest" }))}>
                    {message()}
                  </p>
                }</Show>
              </SettingsRow>
            )
          }}
        </For>
      </SettingsGroup>
    </div>
  )
}

function CommandSettings(props: { client: OpencodeClient; directory?: string }) {
  const [config, { refetch }] = createResource(() => readConfig(props.client))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const [adding, setAdding] = createSignal(false)
  const [name, setName] = createSignal("")
  const [template, setTemplate] = createSignal("")

  type Entry = NonNullable<Config["command"]>[string]
  const [editing, setEditing] = createSignal<string>()
  const [removed, setRemoved] = createSignal<{ name: string; entry: Entry }>()
  const [sample, setSample] = createSignal("")
  const [catalog, { refetch: reload }] = createResource(() => props.directory ?? "", async (directory) => {
    try {
      const result = await props.client.command.list({ directory: directory || undefined }, { throwOnError: true })
      return result.data?.map((item) => item.name) ?? []
    } catch {
      return []
    }
  })
  const commands = () => Object.entries(safeRead(config)?.command ?? {}).filter(([, entry]) => entry.template)
  const normalized = () => name().replace(/^\//, "")
  function validation() {
    const key = normalized()
    if (!key || /[\s/\\\u0000-\u001f]/.test(key) || key in Object.prototype || key === "prototype") return t("compose.invalid")
    if (key === editing()) return
    if (["init", "review", ...(catalog() ?? [])].includes(key) || commands().some(([id]) => id === key)) return t("compose.exists")
  }
  function edit(key?: string, copy = false) {
    setEditing(copy ? undefined : key)
    setName(key ? key + (copy ? "-copy" : "") : "")
    setTemplate(key ? config()?.command?.[key]?.template ?? "" : "")
    setSample("")
    setError(undefined)
    setAdding(true)
  }
  async function remove(name: string, entry: Entry) {
    if (await write({ command: { [name]: { template: "" } } })) setRemoved({ name, entry })
  }
  async function undoDelete() {
    const previous = removed()
    if (!previous || commands().some(([key]) => key === previous.name)) return
    if (await write({ command: { [previous.name]: previous.entry } })) setRemoved(undefined)
  }

  async function write(patch: Config) {
    if (busy()) return
    setBusy(true)
    setError(undefined)
    try {
      await props.client.global.config.update({ config: patch }, { throwOnError: true })
      window.dispatchEvent(new Event("gui-v2:commands-changed"))
      await Promise.all([refetch(), reload()])
      return true
    } catch {
      setError(t("settings.keys.failed"))
    } finally {
      setBusy(false)
    }
  }

  async function saveCommand() {
    if (validation() || !template().trim() || config.loading || config.error || catalog.loading) return
    const key = normalized()
    const previous = editing() ? config()?.command?.[key] : undefined
    if (await write({ command: { [key]: { ...previous, template: template() } } })) {
      setAdding(false)
      if (key === removed()?.name) setRemoved(undefined)
    }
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

      <SettingsGroup scope="server" unsaved={adding()} title={t("settings.keys.commands")} description={t("settings.keys.commands.hint")}>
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
                <SettingsButton action="command-edit" disabled={busy() || adding()} onClick={() => edit(key)}>
                  {t("compose.edit")}
                </SettingsButton>
                <SettingsButton action="command-copy" tone="quiet" disabled={busy() || adding()} onClick={() => edit(key, true)}>
                  {t("compose.duplicate")}
                </SettingsButton>
                <SettingsButton
                  action="command-remove"
                  tone="quiet"
                  disabled={busy() || adding()}
                  onClick={() => void remove(key, entry)}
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
              onClick={() => edit()}
            >
              {t("settings.keys.commands.add")}
            </SettingsButton>
            <Show when={removed()}>
              <SettingsButton action="command-undo" disabled={busy()} onClick={() => void undoDelete()}>
                {t("compose.undoDelete")} · {removed()?.name}
              </SettingsButton>
            </Show>
          </div>
        </Show>

        <Show when={adding()}>
          <div class="gui-v2-settings-form" data-slot="command-form">
            <SettingsRow label={t("settings.keys.commands.name")} hint={t("settings.keys.commands.name.hint")}>
              <SettingsInput
                label={t("settings.keys.commands.name")}
                value={name()}
                placeholder="check-page"
                disabled={!!editing() || busy()}
                onInput={setName}
              />
            </SettingsRow>
            <Show when={name() && validation()}>
              <p role="alert" class="gui-v2-settings-error" data-slot="command-error">{validation()}</p>
            </Show>
            <SettingsRow label={t("settings.keys.commands.template")} hint={t("settings.keys.commands.template.hint")}>
              <textarea class="gui-v2-command-template" rows={4} aria-label={t("settings.keys.commands.template")}
                value={template()} disabled={busy()} placeholder={t("settings.keys.commands.template.placeholder")}
                onInput={(event) => setTemplate(event.currentTarget.value)} />
            </SettingsRow>
            <Show when={template().includes("$ARGUMENTS")}>
              <SettingsRow label={t("compose.args")}>
                <SettingsInput label={t("compose.args")} value={sample()} onInput={setSample} />
              </SettingsRow>
              <pre class="gui-v2-command-preview" aria-label={t("compose.previewPrompt")}>
                {template().replaceAll("$ARGUMENTS", () => sample() || "$ARGUMENTS")}
              </pre>
            </Show>
            <div class="gui-v2-settings-actions">
              <SettingsButton action="command-cancel" disabled={busy()} tone="quiet" onClick={() => setAdding(false)}>
                {t("settings.keys.commands.cancel")}
              </SettingsButton>
              <SettingsButton
                action="command-save"
                disabled={busy() || !!validation() || !template().trim() || catalog.loading || config.loading || !!config.error}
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
