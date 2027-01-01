import { isImeKey } from "@redcode-ai/ui/hooks"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js"
import { Icon } from "@redcode-ai/ui/icon"
import { Tag } from "@redcode-ai/ui/tag"
import { ProviderIcon } from "@redcode-ai/ui/provider-icon"
import {
  EffortSliderV2,
  availableEffortSteps,
  effortStepTone,
  selectedEffortIndex,
} from "@redcode-ai/ui/v2/components/effort-slider-v2.jsx"
import {
  isFreeModel,
  popularFirstProviders,
  recentModelsFirst,
  recentProviderIDs,
  type PickerModelKey,
} from "@/utils/model-picker"
import "./model-effort-picker.css"

/** 浏览态只需要供应商的展示信息，连接状态由调用方过滤好再给。 */
export type PickerProvider = { id: string; name: string; source?: string }

/** 调用方已经按可见性过滤后的模型；providerID 用来分到当前浏览的供应商下。 */
export type PickerModel = {
  providerID: string
  id: string
  name: string
  cost?: { input: number }
  latest?: boolean
}

/** 展示层不读 V1 的语言/模型全局；文案由宿主显式给出，语言切换时重新求值。 */
export interface ModelEffortPickerLabels {
  recommended: string
  custom: string
  recent: string
  allProviders: string
  manage: string
  connect: string
  selectTitle: string
  models: string
  empty: string
  defaultModel: string
  effort: string
  variantTitle: string
  free: string
  latest: string
}

export interface ModelEffortPickerViewProps {
  /** 弹层开合。打开那一刻浏览态重置为当前模型的供应商（或第一个可用供应商）。 */
  open: () => boolean
  /** Constrain provider navigation to the same surface in narrow panes. */
  inlineProviders?: boolean
  providers: () => readonly PickerProvider[]
  models: () => readonly PickerModel[]
  /** 最近使用的模型历史，用于供应商与模型列表的最近优先排序。 */
  recent: () => readonly PickerModelKey[]
  currentModel: () => PickerModelKey | undefined
  onModelSelect: (model: PickerModelKey) => void
  /** 默认模型行（仅 Chat 首页），提交 undefined 表示回到服务端默认；不给就不渲染。 */
  onReset?: () => void
  onManage?: () => void
  /** 搜索所有可见供应商；不传时保留输入框原有的紧凑列表。 */
  searchLabel?: string
  /** 连接新供应商的入口；不给就不渲染该行（Chat 首页走设置弹窗时传打开设置）。 */
  onConnect?: () => void
  effort: {
    steps: readonly string[]
    current: () => string | undefined
    onChange: (value: string) => void
    unselectedLabel: string
    /** 档位显示名转换，缺省原值。 */
    label?: (value: string) => string
  }
  /** 显式回到未选中（模型/Agent 默认）；不给就不渲染重置按钮。 */
  onEffortReset?: () => void
  /** 思考强度的循环快捷键提示（如 ⇧Ctrl+D），缺省不显示 kbd。 */
  keybindHint?: () => string | undefined
  labels: () => ModelEffortPickerLabels
  /** 弹层底部附加槽（如 V2 的供应商额度面板）。 */
  children?: JSX.Element
}

/**
 * 261121 Red 统一模型选择弹层内容：供应商行（悬停出右侧飞出层，最近使用→全部供应商→
 * 管理模型）→ 当前浏览供应商的模型 → （可选）默认模型 → 思考强度滑杆。
 *
 * 输入框与子代理档位共用展示层，各自提供目录、文案和选择回调。
 */
export function ModelEffortPickerView(props: ModelEffortPickerViewProps) {
  const [browse, setBrowse] = createSignal("")
  const [query, setQuery] = createSignal("")
  const [flyout, setFlyout] = createSignal(false)
  // 261121 Red 方案③：飞出层固定贴右侧、宽 248px——弹层靠近屏幕右缘（分屏/窄窗/
  // 125% 缩放）时子层整个出界，最后一个供应商选不到。现在打开时量一次：右侧放得下
  // 贴右，放不下贴左，两侧都放不下就不飞出，改为面板内切换「供应商 → 模型」两个视图。
  // 触屏没有 hover：供应商行点击=打开/切换，选完供应商收起并把焦点移到模型列表。
  const [side, setSide] = createSignal<"right" | "left" | "panel">("right")
  const [panelProviders, setPanelProviders] = createSignal(false)
  let zoneRef: HTMLDivElement | undefined
  let modelListRef: HTMLDivElement | undefined

  const FLYOUT_WIDTH = 248
  const FLYOUT_MARGIN = 8

  const measureSide = (): "right" | "left" | "panel" => {
    if (props.inlineProviders) return "panel"
    // A scrolling picker clips its side flyout even when there's room in the viewport.
    const panel = zoneRef?.offsetParent
    if (panel && getComputedStyle(panel).overflowX === "auto") return "panel"
    const rect = zoneRef?.getBoundingClientRect()
    if (!rect) return "right"
    if (rect.right + FLYOUT_WIDTH <= window.innerWidth - FLYOUT_MARGIN) return "right"
    if (rect.left - FLYOUT_WIDTH >= FLYOUT_MARGIN) return "left"
    return "panel"
  }

  const providers = createMemo(() => popularFirstProviders(props.providers()))
  const recentIDs = createMemo(() =>
    recentProviderIDs(props.recent(), new Set(providers().map((p) => p.id)), props.currentModel()?.providerID),
  )

  // 打开即重置浏览态：当前模型的供应商优先，没有就落第一个可用供应商。
  createEffect(() => {
    if (!props.open()) return
    const current = props.currentModel()?.providerID
    if (current) {
      setBrowse(current)
    } else {
      setBrowse(providers()[0]?.id ?? "")
    }
    setSide(measureSide())
    setPanelProviders(false)
    setFlyout(false)
  })

  // 悬停开合（含少量延迟防误触）；飞出层是行的兄弟节点，鼠标滑过去不断触。
  // 面板模式不悬停自动展开——悬停就换走整个面板正文太吵，点击才切换。
  let openTimer: ReturnType<typeof setTimeout> | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  const enter = () => {
    if (closeTimer !== undefined) clearTimeout(closeTimer)
    if (flyout()) return
    openTimer = setTimeout(() => {
      const measured = measureSide()
      setSide(measured)
      if (measured !== "panel") setFlyout(true)
    }, 120)
  }
  const leave = () => {
    if (openTimer !== undefined) clearTimeout(openTimer)
    closeTimer = setTimeout(() => setFlyout(false), 150)
  }
  onCleanup(() => {
    if (openTimer !== undefined) clearTimeout(openTimer)
    if (closeTimer !== undefined) clearTimeout(closeTimer)
  })

  // 供应商行的点击=打开（触屏/键盘主路径）。飞出模式展开子层；面板模式在
  // 「供应商 → 模型」两个视图间切换。
  const openFlyout = () => {
    const measured = measureSide()
    setSide(measured)
    if (measured === "panel") setPanelProviders((value) => !value)
    else setFlyout(true)
  }

  // 选供应商：只换浏览态不提交模型；子层/面板供应商视图收起，焦点移到模型列表。
  const chooseProvider = (id: string) => {
    setQuery("")
    setBrowse(id)
    setFlyout(false)
    setPanelProviders(false)
    if (modelListRef) modelListRef.scrollTop = 0
    modelListRef?.focus({ preventScroll: true })
  }

  const browsed = () => providers().find((p) => p.id === browse())
  const names = createMemo(() => new Map(providers().map((p) => [p.id, p.name])))
  const searching = () => !!query().trim()
  const browseModels = createMemo(() => {
    if (searching()) {
      const words = query().trim().toLowerCase().split(/\s+/)
      return props.models().filter((model) => {
        const text = `${names().get(model.providerID)} ${model.providerID}/${model.id} ${model.name}`.toLowerCase()
        return words.every((word) => text.includes(word))
      })
    }
    const providerID = browse()
    if (!providerID) return []
    const visible = props.models().filter((model) => model.providerID === providerID)
    return recentModelsFirst([...visible], props.recent(), providerID, props.currentModel())
  })
  const current = () => props.currentModel()
  const selectModel = (model: PickerModel) => {
    setQuery("")
    props.onModelSelect({ providerID: model.providerID, modelID: model.id })
  }

  const providerTag = (provider: PickerProvider) => {
    if (provider.id === "redcode" || provider.id === "redcode-go") return props.labels().recommended
    if (provider.source === "custom") return props.labels().custom
    return undefined
  }

  const recent = () => {
    const connected = new Map(providers().map((p) => [p.id, p]))
    return recentIDs().flatMap((id) => {
      const provider = connected.get(id)
      return provider ? [provider] : []
    })
  }
  const rest = () => providers().filter((p) => !recentIDs().includes(p.id))

  const effortSteps = () => availableEffortSteps(props.effort.steps)
  const effortIndex = () => selectedEffortIndex(effortSteps(), props.effort.current())
  const effortValue = () => {
    const index = effortIndex()
    if (index < 0) return props.effort.unselectedLabel
    const step = effortSteps()[index]
    return step === undefined ? props.effort.unselectedLabel : (props.effort.label?.(step) ?? step)
  }

  const flyRow = (provider: PickerProvider) => (
    <button
      type="button"
      class="mep-fly-row"
      data-provider-id={provider.id}
      onClick={() => chooseProvider(provider.id)}
    >
      <ProviderIcon id={provider.id} class="size-4.5 shrink-0" role="img" aria-hidden />
      <span class="p-name">{provider.name}</span>
      <Show when={providerTag(provider)}>
        {(tag) => (
          <span class="mep-row-tags">
            <Tag>{tag()}</Tag>
          </span>
        )}
      </Show>
      <Show when={provider.id === browse()}>
        <span class="p-ok" aria-hidden="true">
          <Icon name="check-small" size="small" />
        </span>
      </Show>
    </button>
  )

  // 供应商列表内容（最近使用 → 全部 → 管理/连接），飞出层与面板内供应商视图共用。
  const providerRows = () => (
    <>
      <Show when={recent().length > 0}>
        <p class="mep-fly-label">{props.labels().recent}</p>
        <For each={recent()}>{flyRow}</For>
      </Show>
      <Show when={rest().length > 0}>
        <p class="mep-fly-label">{props.labels().allProviders}</p>
        <For each={rest()}>{flyRow}</For>
      </Show>
      <Show when={props.onManage || props.onConnect}>
        <div class="mep-fly-manage">
          <Show when={props.onManage}>
            <button
              type="button"
              class="mep-fly-row"
              data-action="manage-models"
              onClick={() => {
                setFlyout(false)
                setPanelProviders(false)
                props.onManage?.()
              }}
            >
              <Icon name="sliders" size="small" class="shrink-0" />
              <span class="p-name">{props.labels().manage}</span>
            </button>
          </Show>
          <Show when={props.onConnect}>
            <button
              type="button"
              class="mep-fly-row"
              data-action="connect-provider"
              onClick={() => {
                setFlyout(false)
                setPanelProviders(false)
                props.onConnect?.()
              }}
            >
              <Icon name="plus-small" size="small" class="shrink-0" />
              <span class="p-name">{props.labels().connect}</span>
            </button>
          </Show>
        </div>
      </Show>
    </>
  )

  return (
    <div data-component="model-effort-picker">
      <div
        class="mep-provider-zone"
        ref={zoneRef}
        onMouseEnter={enter}
        onMouseLeave={leave}
        onKeyDown={(event) => {
          if (event.key === "Escape" && !isImeKey(event) && (flyout() || panelProviders())) {
            event.preventDefault()
            event.stopPropagation()
            setFlyout(false)
            setPanelProviders(false)
          }
        }}
      >
        <button
          type="button"
          class="mep-provider-row"
          onClick={openFlyout}
          aria-expanded={flyout() || (side() === "panel" && panelProviders())}
        >
          <Show when={browsed()} fallback={<span class="p-name">{props.labels().selectTitle}</span>}>
            {(provider) => (
              <>
                <ProviderIcon id={provider().id} class="size-5 shrink-0" role="img" aria-hidden />
                <span class="p-name">{provider().name}</span>
                <Show when={providerTag(provider())}>
                  {(tag) => (
                    <span class="mep-row-tags">
                      <Tag>{tag()}</Tag>
                    </span>
                  )}
                </Show>
              </>
            )}
          </Show>
          <span class="p-go" aria-hidden="true">
            <Icon name="chevron-right" size="small" />
          </span>
        </button>
        <Show when={flyout() && (recent().length > 0 || rest().length > 0)}>
          <div class="mep-flyout" data-side={side()} onMouseEnter={enter} onMouseLeave={leave}>
            {providerRows()}
          </div>
        </Show>
      </div>

      <Show
        when={side() === "panel" && panelProviders()}
        fallback={
          <>
            <div class="mep-divider" />
            <Show when={props.searchLabel} fallback={<p class="mep-section-label">{props.labels().models}</p>}>
              {(label) => (
                <label class="mep-search">
                  <Icon name="magnifying-glass" size="small" />
                  <input
                    type="search"
                    aria-label={label()}
                    placeholder={label()}
                    value={query()}
                    onInput={(event) => {
                      setQuery(event.currentTarget.value)
                      if (modelListRef) modelListRef.scrollTop = 0
                    }}
                    onKeyDown={(event) => {
                      if (isImeKey(event)) return
                      const first = browseModels()[0]
                      if (event.key === "Escape" && query()) setQuery("")
                      else if (event.key === "Enter" && first) selectModel(first)
                      else if (event.key === "ArrowDown") modelListRef?.querySelector("button")?.focus()
                      else return
                      event.preventDefault()
                      event.stopPropagation()
                    }}
                  />
                </label>
              )}
            </Show>
            <div class="mep-model-list" data-slot="session-model" ref={modelListRef} tabindex="-1">
              <For each={browseModels()}>
                {(model) => (
                  <button
                    type="button"
                    class="mep-model-row"
                    data-provider-id={model.providerID}
                    data-model-id={model.id}
                    onClick={() => selectModel(model)}
                  >
                    <span class="m-name">{model.name}</span>
                    <Show when={searching()}>
                      <span class="mep-search-provider">{names().get(model.providerID)}</span>
                    </Show>
                    <span class="mep-row-tags">
                      <Show when={isFreeModel(model.providerID, model.cost)}>
                        <Tag>{props.labels().free}</Tag>
                      </Show>
                      <Show when={model.latest}>
                        <Tag>{props.labels().latest}</Tag>
                      </Show>
                    </span>
                    <Show when={current()?.providerID === model.providerID && current()?.modelID === model.id}>
                      <span class="m-ok" aria-hidden="true">
                        <Icon name="check-small" size="small" />
                      </span>
                    </Show>
                  </button>
                )}
              </For>
              <Show when={browseModels().length === 0}>
                <p class="mep-section-label">{props.labels().empty}</p>
              </Show>
            </div>

            <Show when={props.onReset}>
              <button
                type="button"
                class="mep-model-row mep-auto-row"
                data-action="default-model"
                onClick={() => props.onReset?.()}
              >
                {props.labels().defaultModel}
              </button>
            </Show>

            <Show when={effortSteps().length > 0}>
              <div class="mep-divider" />
              <div class="mep-effort-head">
                <span class="e-label">{props.labels().effort}</span>
                <span class="e-value" data-effort-tone={effortIndex() >= 0 ? effortStepTone(effortIndex()) : undefined}>
                  {effortValue()}
                </span>
                <Show when={props.keybindHint?.()}>{(hint) => <kbd>{hint()}</kbd>}</Show>
                <Show when={props.onEffortReset}>
                  <button
                    type="button"
                    class="mep-effort-reset"
                    data-action="reset-effort"
                    onClick={() => props.onEffortReset?.()}
                  >
                    {props.effort.unselectedLabel}
                  </button>
                </Show>
              </div>
              <div class="mep-effort-slider-wrap">
                <EffortSliderV2
                  class="mep-effort-slider"
                  steps={effortSteps()}
                  current={props.effort.current()}
                  label={props.effort.label}
                  title={props.labels().variantTitle}
                  unselectedLabel={props.effort.unselectedLabel}
                  onChange={props.effort.onChange}
                  style={{
                    "--effort-slider-v2-width": "100%",
                    "--effort-slider-v2-height": "24px",
                    "--effort-slider-v2-thumb-size": "28px",
                  }}
                />
              </div>
            </Show>
          </>
        }
      >
        {/* 261121 Red 方案③：两侧都放不下时的面板内供应商视图——替换模型区，选中即回模型列表 */}
        <div class="mep-divider" />
        <div class="mep-model-list mep-panel-providers" tabindex="-1">
          {providerRows()}
        </div>
      </Show>

      {props.children}
    </div>
  )
}
