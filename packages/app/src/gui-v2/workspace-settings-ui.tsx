import { t } from "./strings"
import { isImeKey } from "@redcode-ai/ui/hooks"
// 设置页共用的排版原语：分组、行、控件。只负责视觉与最小无障碍，不懂业务。
import { createEffect, For, on, Show, type JSX } from "solid-js"

export function SettingsPanel(props: {
  title: string
  description?: string
  slot?: string
  actions?: JSX.Element
  children: JSX.Element
}) {
  return (
    <div class="gui-v2-settings-panel" data-component="settings-panel" data-slot={props.slot}>
      <header class="gui-v2-settings-panel-head">
        <div>
          <h2>{props.title}</h2>
          <Show when={props.description}>{(text) => <p>{text()}</p>}</Show>
        </div>
        {props.actions}
      </header>
      <div class="gui-v2-settings-panel-body">{props.children}</div>
    </div>
  )
}

export function SettingsGroup(props: {
  title?: string
  scope?: "local" | "server" | "directory"
  unsaved?: boolean
  description?: string
  /** 组级 data-* 标记，供样式定位，例如 data-group="agents"。 */
  item?: Record<string, string>
  children: JSX.Element
}) {
  return (
    <section class="gui-v2-settings-group" {...props.item}>
      <Show when={props.title || props.scope}>
        <header class="gui-v2-settings-group-head">
          <Show when={props.title}>{(title) => <h3>{title()}</h3>}</Show>
          <Show when={props.scope}>
            <small class="settings-scope" data-scope={props.scope}>
              {t(props.scope === "local" ? "compose.scopeLocal" : props.scope === "server" ? "compose.scopeServer" : "compose.scopeDirectory")}
            </small>
          </Show>
          <Show when={props.unsaved}><small class="tier-unsaved">{t("compose.unsaved")}</small></Show>
          <Show when={props.description}>{(text) => <p>{text()}</p>}</Show>
        </header>
      </Show>
      <div class="gui-v2-settings-rows">{props.children}</div>
    </section>
  )
}

export function SettingsInventory<T>(props: {
  slot?: "inventory" | "diagnostics"
  kind: string
  title: string
  resource: { error: unknown; loading: boolean }
  items: readonly T[] | undefined
  name: (item: T) => string
  detail?: (item: T) => string | undefined
  note?: string
}) {
  const state = () => props.resource.error ? "failed" : props.resource.loading ? "loading" : "ready"
  const count = () => props.items?.length ?? 0
  return (
    <details
      class="gui-v2-settings-inventory"
      data-settings-search-title={props.title}
      data-slot={props.slot ?? "inventory"}
      data-kind={props.kind}
      data-state={state()}
    >
      <summary>
        <span class="gui-v2-settings-row-label">{props.title}</span>
        <span class="gui-v2-settings-row-value">
          {state() === "loading" ? t("loading")
            : state() === "failed" ? t("settings.inventory.failed")
            : t(count() === 1 ? "settings.inventory.one" : "settings.inventory.count", { count: count() })}
        </span>
      </summary>
      <Show when={state() === "ready"}>
        <Show when={props.note}>{(note) => <p class="gui-v2-settings-inventory-total">{note()}</p>}</Show>
        <Show when={count()} fallback={<p class="gui-v2-settings-inventory-empty">{t("settings.inventory.empty")}</p>}>
          <ul class="gui-v2-settings-inventory-list">
            <For each={props.items}>
              {(item) => (
                <li>
                  <span class="gui-v2-settings-inventory-name">{props.name(item)}</span>
                  <Show when={props.detail?.(item)}>
                    {(text) => <span class="gui-v2-settings-inventory-note">{text()}</span>}
                  </Show>
                </li>
              )}
            </For>
          </ul>
        </Show>
      </Show>
    </details>
  )
}

export function SettingsRow(props: {
  label: string
  hint?: string
  /** 行尾的说明文字，用于展示当前值或状态。 */
  value?: string
  /** 行级 data-* 标记，供测试和样式定位，例如 data-agent。 */
  item?: Record<string, string>
  children?: JSX.Element
}) {
  return (
    <div class="gui-v2-settings-row" data-component="settings-row" {...props.item}>
      <div class="gui-v2-settings-row-copy">
        <span class="gui-v2-settings-row-label">{props.label}</span>
        <Show when={props.hint}>{(hint) => <span class="gui-v2-settings-row-hint">{hint()}</span>}</Show>
      </div>
      <div class="gui-v2-settings-row-control">
        <Show when={props.value}>{(value) => <span class="gui-v2-settings-row-value">{value()}</span>}</Show>
        {props.children}
      </div>
    </div>
  )
}

export function SettingsSwitch(props: {
  label?: string
  action?: string
  checked: boolean
  disabled?: boolean
  onChange: (checked: boolean) => void
}) {
  return (
    <input
      type="checkbox"
      role="switch"
      data-action={props.action}
      aria-label={props.label}
      checked={props.checked}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.currentTarget.checked)}
    />
  )
}

export function SettingsSelect(props: {
  label?: string
  value: string
  options: { value: string; label: string; disabled?: boolean }[]
  disabled?: boolean
  onChange: (value: string) => void
}) {
  let select!: HTMLSelectElement
  // 异步替换选项会让浏览器自动选中首项，即使配置值没有变化。
  createEffect(
    on([() => props.options, () => props.value], ([, value]) => {
      select.value = value
    }),
  )
  return (
    <select
      ref={select}
      class="gui-v2-settings-select"
      aria-label={props.label}
      disabled={props.disabled}
      onChange={(event) => props.onChange(event.currentTarget.value)}
    >
      <For each={props.options}>{(option) => <option value={option.value} disabled={option.disabled}>{option.label}</option>}</For>
    </select>
  )
}

export function SettingsInput(props: {
  value: string
  placeholder?: string
  label: string
  disabled?: boolean
  onInput: (value: string) => void
  onCommit?: () => void
}) {
  return (
    <input
      class="gui-v2-settings-input"
      type="text"
      aria-label={props.label}
      placeholder={props.placeholder}
      value={props.value}
      disabled={props.disabled}
      onInput={(event) => props.onInput(event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter" && !isImeKey(event)) {
          event.preventDefault()
          props.onCommit?.()
        }
      }}
    />
  )
}

export function SettingsButton(props: {
  children: JSX.Element
  action: string
  tone?: "default" | "quiet" | "danger" | "primary"
  disabled?: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      class="gui-v2-settings-button"
      data-action={props.action}
      data-tone={props.tone ?? "default"}
      disabled={props.disabled}
      onClick={() => props.onClick()}
    >
      {props.children}
    </button>
  )
}
