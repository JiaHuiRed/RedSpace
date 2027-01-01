import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { For, Show, createMemo, createUniqueId } from "solid-js"
import { createStore } from "solid-js/store"
import type { CatalogModel } from "./model-catalog"
import { formatContextLimit as tokens } from "./reader-insights"
import { sessionModelT as t } from "./session-model.strings"

const K = 1000
const presets = [32, 64, 96, 128, 200, 272, 300, 400, 600, 1000]

export function ModelCompaction(props: { client: OpencodeClient; model: CatalogModel }) {
  // The picker is keyed by the catalog model. Keep edits in whole decimal K until save.
  const policy = props.model.autoCompaction!
  const max = Math.min(1024, Math.floor((policy.available || props.model.context || 1024 * K) / K))
  // Keep the 32K preset for small windows, with room to adjust even below 32K.
  const min = max >= 128 ? 128 : max > 32 ? 32 : Math.max(1, Math.floor(max / 2))
  const valid = (n: number) => Number.isInteger(n) && n >= min && n <= max
  const choices = [0, ...presets.filter(valid)]
  if (max && max < 1000 && !choices.includes(max)) choices.push(max)
  const current = policy.limit / K
  // Old overrides may not be whole K. Never submit a rounded value just by opening the editor.
  const draft = valid(current) ? String(current) : ""
  const [state, set] = createStore({ open: false, draft, saving: false, failed: false })
  const value = createMemo(() => {
    const n = Number(state.draft)
    return valid(n) ? n : undefined
  })
  const initial = Math.max(min, Math.min(max, Math.round(current)))
  const position = createMemo<number>(previous => state.open ? value() ?? previous : initial, initial)
  const hint = createUniqueId()
  function edit(input: HTMLInputElement) {
    if (!/^\d*$/.test(input.value)) {
      input.value = state.draft
      return
    }
    set({ draft: input.value, failed: false })
  }
  let toggle!: HTMLButtonElement
  async function save(thousands: number | undefined) {
    if (thousands === undefined || state.saving || !policy.enabled) return
    const amount = thousands * K
    if (amount === (policy.override ?? 0)) {
      set("open", false)
      toggle.focus()
      return
    }
    const key = props.model.providerID + "/" + props.model.id
    set({ saving: true, failed: false })
    try {
      await props.client.global.config.update(
        { config: { compaction: { model_thresholds: { [key]: amount } } } },
        { throwOnError: true },
      )
      // Refreshing the catalog remounts the options. Keep keyboard focus inside this picker.
      const details = toggle.closest("details")
      if (details?.contains(document.activeElement)) details.querySelector("summary")?.focus({ preventScroll: true })
      window.dispatchEvent(new Event("gui-v2:catalog-changed"))
    } catch {
      set({ saving: false, failed: true })
    }
  }

  return (
    <div class="gui-v2-model-compaction" onKeyDown={(event) => {
      if (event.key !== "Escape" || isImeKey(event) || !state.open) return
      event.preventDefault()
      event.stopPropagation()
      set("open", false)
      toggle.focus()
    }}>
      <button ref={toggle} type="button" data-action="model-compaction" aria-expanded={state.open}
        disabled={!policy.enabled} onClick={() => set({ open: !state.open, draft, failed: false })}>
        {t("compact.title")}
        <span>{!policy.enabled ? t("compact.off") : !policy.limit ? t("compact.default") :
          policy.override ? tokens(policy.limit) : t("compact.inherit", { limit: tokens(policy.limit) })}</span>
        <Show when={policy.enabled}><Icon name="chevron-right" size="small" /></Show>
      </button>
      <Show when={state.open}>
        <div class="model-compaction-options" aria-busy={state.saving}
          ref={(el) => queueMicrotask(() => el.scrollIntoView?.({ block: "nearest" }))}>
          <small>{props.model.providerID} / {props.model.name} · {t("compact.window", { limit: props.model.context ? tokens(props.model.context) : "–" })}
            <Show when={policy.available}> · {t("compact.max", { limit: tokens(policy.available) })}</Show>
          </small>
          <div class="model-compaction-choices">
            <For each={choices}>{n => (
              <button type="button" aria-disabled={state.saving} aria-pressed={n * K === (policy.override ?? 0)}
                data-threshold={n * K} onClick={() => void save(n)}>{n ? `${n}K` : t("compact.default")}</button>
            )}</For>
          </div>
          <Show when={max > min}>
            <div class="model-compaction-custom" onKeyDown={(event) => {
              if (event.key !== "Enter" || isImeKey(event) || !(event.target instanceof HTMLInputElement)) return
              event.preventDefault()
              event.stopPropagation()
              void save(value())
            }}>
              <div class="model-compaction-slider">
                <input type="range" min={min} max={max} step="1" value={position()} disabled={state.saving}
                  aria-label={t("compact.title")} aria-valuetext={`${position()}K`}
                  onInput={(event) => edit(event.currentTarget)} />
                <small>{min}K</small><small>{max}K</small>
              </div>
              <label>
                <input type="text" inputmode="numeric" value={state.draft} aria-label={t("compact.custom")}
                  aria-invalid={!!state.draft && !value()} aria-describedby={hint} readOnly={state.saving}
                  onInput={(event) => edit(event.currentTarget)} />
                K
              </label>
              <button type="button" disabled={!value()} aria-disabled={state.saving} onClick={() => void save(value())}>{t("compact.save")}</button>
            </div>
          </Show>
          <Show when={state.failed}><small role="alert">{t("compact.failed")}</small></Show>
          <small id={hint} aria-live="polite">{state.draft && !value() ? t("compact.invalid", { min, max }) : t("compact.scope")}</small>
        </div>
      </Show>
    </div>
  )
}
