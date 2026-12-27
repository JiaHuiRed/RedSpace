import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ProviderIcon } from "@redcode-ai/ui/provider-icon"
import { availableEffortSteps } from "@redcode-ai/ui/v2/components/effort-slider-v2.jsx"
import { createEffect, createMemo, createResource, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { ModelEffortPickerView } from "@/components/model-effort-picker-view"
import type { PickerModelKey } from "@/utils/model-picker"
import { pickerLabels, readModelCatalog, recentModels, recentModelsKey } from "./model-catalog"
import { t } from "./strings"
import { settingsCodeT } from "./workspace-settings-code.strings"
import { SettingsButton, SettingsGroup } from "./workspace-settings-ui"
import "./session-model.css"
import "./workspace-settings-tiers.css"

type Tiers = NonNullable<Config["subagent_models"]>
type Pair = Exclude<Tiers["explore"], "inherit" | undefined>
type Catalog = Awaited<ReturnType<typeof readModelCatalog>>

export function SettingsModelTiers(props: {
  client: OpencodeClient
  serverKey?: string
  directory?: string
  saved?: Tiers
  disabled: boolean
  onSave: (role: keyof Tiers, pair: Pair | "inherit") => Promise<boolean>
}) {
  const [catalog] = createResource(() => props.directory ?? "", (dir) => readModelCatalog(props.client, dir || undefined))
  const choices = createMemo(() => {
    if (catalog.error || catalog.loading) return
    const data = catalog()
    if (!data) return
    return {
      ...data,
      byID: new Map(data.models.map((m) => [`${m.providerID}/${m.id}`, m])),
      names: new Map(data.providers.map((p) => [p.id, p.name])),
    }
  })
  // 只读输入框的最近使用记录，编辑子代理不能改变下一条主会话的默认模型。
  const recent = createMemo(() => recentModels(recentModelsKey(props.serverKey)))
  return (
    <SettingsGroup scope="server"
      title={settingsCodeT("tiers.title")}
      description={settingsCodeT("tiers.hint")}
      item={{ "data-group": "subagent-model-tiers" }}
    >
      <Show when={!catalog.loading && !choices()?.models.length}>
        <p class="gui-v2-settings-note" role="status">
          {catalog.error ? settingsCodeT("composer.catalogFailed") : settingsCodeT("tiers.empty")}
        </p>
      </Show>
      <For each={["explore", "execute"] as const}>
        {(role) => {
          const saved = () => {
            const pair = props.saved?.[role]
            return pair === "inherit" ? undefined : pair
          }
          const [draft, setDraft] = createSignal<Pair>()
          const pair = () => draft() ?? saved()
          const dirty = () => {
            const next = draft()
            const prev = saved()
            return !!next && (next.light !== prev?.light || next.strong !== prev?.strong ||
              next.light_variant !== prev?.light_variant || next.strong_variant !== prev?.strong_variant)
          }
          const valid = () => {
            const next = pair()
            const ids = choices()?.byID
            return next && next.light !== next.strong && ids?.has(next.light) && ids.has(next.strong)
          }
          const hint = () => {
            const next = pair()
            if (!next?.light || !next.strong) return
            if (next.light === next.strong) return settingsCodeT("tiers.duplicate")
            if (next.light.split("/", 1)[0] === next.strong.split("/", 1)[0]) return settingsCodeT("tiers.shared")
          }
          async function save(next: Pair | "inherit") {
            if (await props.onSave(role, next)) setDraft(undefined)
          }
          return (
            <section class="gui-v2-settings-row tier-role" data-tier-role={role} data-settings-search-title={role}>
              <header>
                <strong>{role}</strong>
                <Show when={dirty()}><span class="tier-unsaved">{settingsCodeT("tiers.unsaved")}</span></Show>
                <div class="tier-actions">
                  <Show when={saved()}>
                    <SettingsButton
                      action={`reset-subagent-models-${role}`}
                      disabled={props.disabled}
                      onClick={() => void save("inherit")}
                    >
                      {settingsCodeT("tiers.reset")}
                    </SettingsButton>
                  </Show>
                  <SettingsButton
                    action={`save-subagent-models-${role}`}
                    disabled={props.disabled || !valid() || !dirty()}
                    tone={dirty() && valid() ? "primary" : "default"}
                    onClick={() => void save(draft()!)}
                  >
                    {settingsCodeT("tiers.save")}
                  </SettingsButton>
                </div>
              </header>
              <div class="tier-options">
                <For each={["light", "strong"] as const}>
                  {(tier) => {
                    const key = `${tier}_variant` as const
                    const caption = settingsCodeT(`tiers.${role}.${tier}`)
                    const value = () => pair()?.[tier] ?? ""
                    const model = () => choices()?.byID.get(value())
                    const name = () => {
                      if (!value()) return settingsCodeT("tiers.choose")
                      if (!choices()) return value()
                      return model()?.name ?? settingsCodeT("tiers.unavailable", { id: value() })
                    }
                    return (
                      <SettingsModelPicker
                        label={`${role} · ${caption}`}
                        caption={caption}
                        item={{ "data-subagent-tier": `${role}-${tier}` }}
                        name={name()}
                        provider={choices()?.names.get(model()?.providerID ?? "")}
                        model={model()}
                        variant={pair()?.[key]}
                        catalog={choices()}
                        recent={recent()}
                        disabled={props.disabled || !choices()?.models.length}
                        onChange={(id, variant) => setDraft({ ...(pair() ?? { light: "", strong: "" }), [tier]: id, [key]: variant })}
                      />
                    )
                  }}
                </For>
              </div>
              <Show when={hint()}>{(text) => <span class="gui-v2-settings-row-hint">{text()}</span>}</Show>
            </section>
          )
        }}
      </For>
    </SettingsGroup>
  )
}

export function SettingsModelPicker(props: {
  label: string
  caption?: string
  align?: "end"
  item?: Record<string, string>
  name: string
  provider?: string
  model?: Catalog["models"][number]
  variant?: string
  catalog?: Catalog
  recent: PickerModelKey[]
  disabled: boolean
  onChange: (id: string, variant?: string) => void
}) {
  const id = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const current = createMemo(() => {
    const model = props.model
    return model && { providerID: model.providerID, modelID: model.id }
  })
  const effort = (variant: string) => {
    const model = props.model
    if (model) props.onChange(`${model.providerID}/${model.id}`, variant)
  }
  let trigger!: HTMLButtonElement
  let panel!: HTMLDivElement
  createEffect(() => {
    if (!open()) return
    // 原生弹层在顶层，直接用视口坐标，避免设置页的滚动偏移再次作用到锚点。
    const content = trigger.closest(".gui-v2-settings-content")
    const edge = 12
    const gap = 8
    const maxHeight = 360
    const fit = (value: number, limit: number) => Math.max(edge, Math.min(value, limit - edge))
    const place = () => {
      const anchor = trigger.getBoundingClientRect()
      const bounds = content?.getBoundingClientRect()
      if (bounds && (anchor.bottom <= bounds.top || anchor.top >= bounds.bottom)) {
        panel.hidePopover()
        return
      }
      const { width, height } = panel.getBoundingClientRect()
      // 用完整菜单决定方向，避免搜索结果变少时弹层突然翻到另一侧。
      const above = anchor.top - gap - edge
      const below = window.innerHeight - anchor.bottom - gap - edge
      const up = below < maxHeight && above > below
      const top = up ? anchor.top - height - gap : anchor.bottom + gap
      panel.style.setProperty("--picker-height", `${Math.min(maxHeight, up ? above : below)}px`)
      const left = props.align === "end" ? anchor.right - width : anchor.left
      panel.style.left = `${fit(left, window.innerWidth - width)}px`
      panel.style.top = `${fit(top, window.innerHeight - height)}px`
    }
    place()
    const observer = new ResizeObserver(place)
    observer.observe(trigger)
    observer.observe(panel)
    content?.addEventListener("scroll", place)
    window.addEventListener("resize", place)
    onCleanup(() => {
      observer.disconnect()
      content?.removeEventListener("scroll", place)
      window.removeEventListener("resize", place)
    })
  })
  return (
    <div class="tier-choice">
      <Show when={props.caption}>{(value) => <span>{value()}</span>}</Show>
      <button
        ref={trigger}
        type="button"
        popovertarget={id}
        {...props.item}
        aria-label={`${props.label}: ${props.name} ${props.provider ?? ""} ${props.variant ?? ""}`}
        disabled={props.disabled}
      >
        <Show when={props.model} fallback={<Icon name="providers" />}>
          {(model) => <ProviderIcon id={model().providerID} aria-hidden />}
        </Show>
        <span class="tier-title">
          <span>{props.name}</span>
          <Show when={props.provider}>{(name) => <small>{name()}</small>}</Show>
        </span>
        <Show when={props.variant && props.variant !== "default"}><strong>{props.variant}</strong></Show>
        <Icon name="chevron-down" size="small" />
      </button>
      <div
        ref={panel}
        id={id}
        popover="auto"
        class="gui-v2-mep-popover tier-popover"
        role="group"
        aria-label={props.label}
        on:toggle={(event) => {
          // Let the browser restore focus to the invoker before unmounting the focused control.
          setOpen(event.newState === "open")
          if (open()) panel.querySelector("input")?.focus({ preventScroll: true })
        }}
      >
        <Show when={open() && props.catalog}>
          {(catalog) => (
            <ModelEffortPickerView
              open={open}
              providers={() => catalog().providers}
              models={() => catalog().models}
              recent={() => props.recent}
              currentModel={current}
              searchLabel={settingsCodeT("tiers.search")}
              onModelSelect={(model) => {
                const keep = model.providerID === current()?.providerID && model.modelID === current()?.modelID
                props.onChange(`${model.providerID}/${model.modelID}`, keep ? props.variant : undefined)
                if (!availableEffortSteps(props.model?.variants ?? []).length) panel.hidePopover()
              }}
              effort={{
                steps: props.model?.variants ?? [],
                current: () => props.variant,
                onChange: effort,
                unselectedLabel: t("reader.effortDefault"),
              }}
              onEffortReset={() => effort("default")}
              labels={pickerLabels}
            />
          )}
        </Show>
      </div>
    </div>
  )
}
