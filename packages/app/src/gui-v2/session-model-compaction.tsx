import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { For, Show, createMemo } from "solid-js"
import { createStore } from "solid-js/store"
import type { CatalogModel } from "./model-catalog"
import { formatContextLimit as tokens } from "./reader-insights"
import { sessionModelT as t } from "./session-model.strings"

const presets = [128_000, 200_000, 272_000, 300_000, 400_000, 600_000, 1_000_000]

export function ModelCompaction(props: { client: OpencodeClient; model: CatalogModel }) {
  const policy = () => props.model.autoCompaction!
  const max = () => Math.min(policy().available || 2_000_000, 2_000_000)
  const choices = createMemo(() => {
    const values = (max() < 272_000 ? [32_000, 64_000, 96_000, ...presets] : presets).filter(n => n <= max())
    if (!values.includes(max()) && max() < 1_000_000) values.push(max())
    return [0, ...values]
  })
  const current = policy().override
  const draft = current && current <= max() && !choices().includes(current) ? tokens(current) : ""
  const [state, set] = createStore({ open: false, draft, saving: false, failed: false })
  const value = () => {
    const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(state.draft.trim())
    if (!match) return
    const n = Number(match[1]) * ({ k: 1000, m: 1_000_000 }[match[2].toLowerCase()] ?? 1)
    if (Number.isSafeInteger(n) && n > 0 && n <= max()) return n
  }
  let toggle!: HTMLButtonElement
  async function save(amount: number | undefined) {
    if (amount === undefined || state.saving || !policy().enabled) return
    if (amount === (policy().override ?? 0)) {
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
        disabled={!policy().enabled} onClick={() => set("open", !state.open)}>
        {t("compact.title")}
        <span>{!policy().enabled ? t("compact.off") : !policy().limit ? t("compact.default") :
          policy().override ? tokens(policy().limit) : t("compact.inherit", { limit: tokens(policy().limit) })}</span>
        <Show when={policy().enabled}><Icon name="chevron-right" size="small" /></Show>
      </button>
      <Show when={state.open}>
        <div class="model-compaction-options" aria-busy={state.saving}
          ref={(el) => queueMicrotask(() => el.scrollIntoView?.({ block: "nearest" }))}>
          <small>{props.model.providerID} / {props.model.name} · {t("compact.window", { limit: props.model.context ? tokens(props.model.context) : "–" })}
            <Show when={policy().available}> · {t("compact.max", { limit: tokens(policy().available) })}</Show>
          </small>
          <div class="model-compaction-choices">
            <For each={choices()}>{n => (
              <button type="button" aria-disabled={state.saving} aria-pressed={n === (policy().override ?? 0)}
                data-threshold={n} onClick={() => void save(n)}>{n ? tokens(n) : t("compact.default")}</button>
            )}</For>
          </div>
          <div class="model-compaction-custom">
            <input type="text" value={state.draft} placeholder={t("compact.custom")} aria-label={t("compact.custom")}
              aria-invalid={!!state.draft && !value()} readOnly={state.saving}
              onInput={(event) => set("draft", event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key !== "Enter" || isImeKey(event)) return
                event.preventDefault()
                event.stopPropagation()
                void save(value())
              }} />
            <button type="button" disabled={!value()} aria-disabled={state.saving} onClick={() => void save(value())}>{t("compact.save")}</button>
          </div>
          <Show when={state.failed}><small role="alert">{t("compact.failed")}</small></Show>
          <small>{state.draft && !value() ? t("compact.invalid", { limit: tokens(max()) }) : t("compact.scope")}</small>
        </div>
      </Show>
    </div>
  )
}
