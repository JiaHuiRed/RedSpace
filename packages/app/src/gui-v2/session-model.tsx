import { isImeKey } from "@redcode-ai/ui/hooks"
import type { OpencodeClient, ProviderQuota } from "@redcode-ai/sdk/v2/client"
import { Capsule } from "@redcode-ai/ui/capsule"
import { Icon } from "@redcode-ai/ui/icon"
import { ProviderIcon } from "@redcode-ai/ui/provider-icon"
import {
  availableEffortSteps,
  effortStepTone,
  selectedEffortIndex,
} from "@redcode-ai/ui/v2/components/effort-slider-v2.jsx"
import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { ModelEffortPickerView, type PickerProvider } from "@/components/model-effort-picker-view"
import { recordRecentModel, type PickerModelKey } from "@/utils/model-picker"
import type { SessionFeed } from "./session-feed"
import { createModelDisplayName, type CatalogModel, pickerLabels, readModelCatalog, recentModels, recentModelsKey } from "./model-catalog"
import { ModelQuotaPanel } from "./session-model-quota"
import { sessionModelT } from "./session-model.strings"
import { t } from "./strings"
import "./session-model.css"

export type ModelSelection = PickerModelKey
const modelKey = (model: ModelSelection) => JSON.stringify([model.providerID, model.modelID])
const MODEL_EFFORT_LIMIT = 100

function readModelEfforts(key: string | undefined) {
  if (!key) return
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    if (!Array.isArray(raw)) return
    return new Map<string, string>(
      raw.slice(-MODEL_EFFORT_LIMIT).filter(
        (item): item is [string, string] =>
          Array.isArray(item) && typeof item[0] === "string" && typeof item[1] === "string",
      ),
    )
  } catch {
    return
  }
}

function pickerLayer(load?: () => void) {
  const [open, setOpen] = createSignal(false)
  let details!: HTMLDetailsElement
  function close(refocus = false) {
    details.open = false
    setOpen(false)
    if (refocus) details.querySelector("summary")?.focus({ preventScroll: true })
  }
  createEffect(() => {
    if (!open()) return
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && !details.contains(event.target)) close()
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    })
  })
  return {
    open,
    close,
    ref: (element: HTMLDetailsElement) => {
      details = element
    },
    onToggle() {
      setOpen(details.open)
      if (details.open) load?.()
    },
    onKeyDown(event: KeyboardEvent) {
      if (!details.open || event.key !== "Escape" || isImeKey(event)) return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    },
  }
}

export function SessionModelPicker(props: {
  client: OpencodeClient
  directory: string
  serverKey?: string
  initialModel?: ModelSelection
  initialVariant?: string
  restoreRecent?: boolean
  sideChat?: { locked: boolean; placeholder: string; search: string }
  onSelect: (model: ModelSelection | undefined, variant?: string, persistDraft?: boolean) => void
  /** 已挂会话的同一路 feed：额度随 provider.quota.updated 真实更新，不用另开连接。 */
  feed?: SessionFeed
}) {
  const recentKey = recentModelsKey(props.serverKey)
  const effortKey = props.restoreRecent && props.serverKey
    ? `RedCode.gui-v2.models.effort.v1:${props.serverKey}`
    : undefined
  const efforts = readModelEfforts(effortKey) ?? new Map<string, string>()
  const [state, setState] = createStore<{
    status: "idle" | "loading" | "ready" | "error"
    providers: PickerProvider[]
    models: CatalogModel[]
    model?: ModelSelection
    variant?: string
    recent: ModelSelection[]
  }>({
    status: "idle",
    providers: [],
    models: [],
    model: props.initialModel && { ...props.initialModel },
    variant: props.initialVariant,
    recent: recentModels(recentKey),
  })
  // 额度直读 /provider/quota（与 V1 模型按钮悬停同一条真实数据源）。已挂 feed 的
  // provider.quota.updated 直接合并；没有事件时按 V1 的 60s 全局节奏做有界刷新。
  // 悬停/聚焦只读快照或触发一次受限刷新，不提交任何选择；缺数据不造数。
  const [quota, setQuota] = createStore<{ items: ProviderQuota[] }>({ items: [] })
  const [quotaHint, setQuotaHint] = createSignal(false)
  const controller = new AbortController()
  // 目录缓存的代际：设置保存后的 gui-v2:catalog-changed 让旧请求作废并允许重新加载。
  let catalogGeneration = 0
  let quotaAt = 0
  let quotaLoading = false
  const QUOTA_REFRESH_MS = 60_000
  const picker = pickerLayer(() => {
    void load()
    void loadQuota()
  })
  onCleanup(() => controller.abort())
  createEffect(() => {
    if (picker.open()) setQuotaHint(false)
    if (props.sideChat?.locked && picker.open()) picker.close()
  })
  const variants = createMemo(
    () =>
      state.models.find((model) => model.providerID === state.model?.providerID && model.id === state.model?.modelID)
        ?.variants ?? [],
  )
  const steps = createMemo(() => availableEffortSteps(variants()))
  const tone = () => {
    const index = selectedEffortIndex(steps(), state.variant)
    return index >= 0 ? effortStepTone(index) : undefined
  }
  const quotaProviderName = () =>
    state.providers.find((provider) => provider.id === state.model?.providerID)?.name ?? t("reader.modelDefault")
  const quotaTitle = () => sessionModelT("quota.title", { provider: quotaProviderName() })

  function restoreEffort(model: ModelSelection, current?: string, initial?: string) {
    const supported = state.models.find((item) => item.providerID === model.providerID && item.id === model.modelID)
    if (!supported) return
    return [current, efforts.get(modelKey(model)), initial].find(
      (value) => value === "default" || (value !== undefined && supported.variants.includes(value)),
    )
  }

  function select(model: ModelSelection | undefined) {
    if (props.sideChat?.locked) return
    const kept =
      model !== undefined &&
      props.initialModel !== undefined &&
      model.providerID === props.initialModel.providerID &&
      model.modelID === props.initialModel.modelID
    const current = model?.providerID === state.model?.providerID && model?.modelID === state.model?.modelID
    const variant = props.restoreRecent && model
      ? restoreEffort(model, current ? state.variant : undefined, kept ? props.initialVariant : undefined)
      : kept ? props.initialVariant : undefined
    setState({ model: model && { ...model }, variant })
    if (model && recentKey && !props.sideChat) {
      const next = recordRecentModel(state.recent, model)
      setState("recent", next)
      try {
        localStorage.setItem(recentKey, JSON.stringify(next))
      } catch {
        // Choices still work if the origin has no writable preferences.
      }
    }
    props.onSelect(model, variant)
    if (!steps().length) picker.close(true)
  }

  function setEffort(value: string) {
    if (!state.model || props.sideChat?.locked) return
    setState("variant", value)
    if (props.restoreRecent) {
      const key = modelKey(state.model)
      efforts.delete(key)
      efforts.set(key, value)
      if (efforts.size > MODEL_EFFORT_LIMIT) efforts.delete(efforts.keys().next().value!)
      try {
        if (effortKey) localStorage.setItem(effortKey, JSON.stringify([...efforts]))
      } catch {
        // Keep this pick for the rest of the draft even if local storage is unavailable.
      }
    }
    props.onSelect({ ...state.model }, value)
  }

  // 设置弹层由 V2 外壳提供；这里只发同窗口事件，不让模型选择器自己承载设置实现。
  function openSettings(section: "models" | "providers", action?: "connect") {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: action ? { section, action } : { section } }))
    }
    picker.close(true)
  }

  // Reading a transcript or accepting a keystroke must not wait for the provider catalog.
  async function load() {
    if (state.status === "loading" || state.status === "ready") return
    const generation = ++catalogGeneration
    setState("status", "loading")
    try {
      const { providers, models, defaults } = await readModelCatalog(props.client, props.directory, controller.signal)
      if (controller.signal.aborted || generation !== catalogGeneration) return
      setState({ status: "ready", providers, models })
      if (props.restoreRecent && !state.model) {
        const recent = state.recent.find((item) =>
          models.some((model) => model.providerID === item.providerID && model.id === item.modelID),
        )
        const initial = models.find((model) => defaults?.[model.providerID] === model.id) ?? models[0]
        const model = recent ?? (initial && { providerID: initial.providerID, modelID: initial.id })
        if (model) {
          const variant = restoreEffort(model)
          setState({ model, variant })
          props.onSelect(model, variant, false)
        }
      } else if (props.restoreRecent && state.model && state.variant === undefined) {
        const variant = restoreEffort(state.model)
        if (variant !== undefined) {
          setState("variant", variant)
          props.onSelect({ ...state.model }, variant, false)
        }
      }
    } catch {
      if (!controller.signal.aborted && generation === catalogGeneration) setState("status", "error")
    }
  }

  // 设置页保存供应商/模型偏好后发同窗口事件：清掉这份目录缓存，已打开的弹层就地重读，
  // 编辑器不重挂；下一次打开也会重新拉目录。
  function invalidateCatalog() {
    catalogGeneration += 1
    setState("status", "idle")
    if (picker.open()) void load()
  }

  async function loadQuota(force = false) {
    if (quotaLoading) return
    if (!force && quotaAt > 0 && Date.now() - quotaAt < QUOTA_REFRESH_MS) return
    quotaLoading = true
    quotaAt = Date.now()
    try {
      const read = props.client.provider?.quota
      if (!read) return
      const { data } = await read.call(props.client.provider, { directory: props.directory }, { signal: controller.signal })
      if (!controller.signal.aborted) setQuota("items", Array.isArray(data) ? data : [])
    } catch {
      // 保留上一份真实快照；下一轮打开或 TTL 到期再试，不在悬停里反复打请求。
    } finally {
      quotaLoading = false
    }
  }

  function mergeQuota(next: ProviderQuota) {
    if (!next || typeof next.providerID !== "string") return
    setQuota("items", (items) => {
      const index = items.findIndex(
        (item) => item.providerID === next.providerID && (item.accountID ?? "") === (next.accountID ?? ""),
      )
      if (index < 0) return [...items, next]
      const copy = items.slice()
      copy[index] = next
      return copy
    })
  }

  onMount(() => {
    if (props.sideChat) void load()
    if (props.restoreRecent && (!state.model || (state.variant === undefined && efforts.has(modelKey(state.model))))) {
      void load()
    }
    const onCatalogChanged = () => invalidateCatalog()
    window.addEventListener("gui-v2:catalog-changed", onCatalogChanged)
    onCleanup(() => window.removeEventListener("gui-v2:catalog-changed", onCatalogChanged))
    // 弹层长时间打开时跟 V1 的全局额度刷新同节奏；不打开就不轮询。
    const timer = setInterval(() => {
      if (picker.open()) void loadQuota()
    }, QUOTA_REFRESH_MS)
    onCleanup(() => clearInterval(timer))

    const feed = props.feed
    if (!feed) return
    const off = feed.subscribe((event) => {
      if (event.type === "provider.quota.updated") mergeQuota(event.properties)
    })
    onCleanup(off)
    const connected = feed.subscribeConnected?.(() => void loadQuota(true))
    if (connected) onCleanup(connected)
  })

  const displayName = createModelDisplayName(
    props.client,
    props.directory,
    () => state.model?.providerID,
    () => state.model?.modelID,
  )
  const label = createMemo(() => {
    if (displayName()) return displayName()
    if (props.sideChat) {
      const selected = state.models.find(m => m.providerID === state.model?.providerID && m.id === state.model?.modelID)
      return selected?.name || state.model?.modelID || props.sideChat.placeholder
    }
    return state.model?.modelID ?? (props.restoreRecent ? sessionModelT("title.select") : t("reader.modelDefault"))
  })

  return (
    <div class="gui-v2-model-anchor">
    <details
      ref={picker.ref}
      class="gui-v2-model gui-v2-model-picker"
      onToggle={picker.onToggle}
      onKeyDown={picker.onKeyDown}
    >
      <summary
        data-action={props.sideChat ? "side-chat-model" : "choose-model"}
        data-slot={props.sideChat ? "side-chat-model" : undefined}
        aria-disabled={props.sideChat?.locked}
        onClick={(event) => { if (props.sideChat?.locked) event.preventDefault() }}
        data-v2-tooltip={props.sideChat && state.model ? label() + " · " + quotaProviderName() : undefined}
        aria-label={`${t("reader.model")}: ${state.model?.modelID ?? (props.restoreRecent ? sessionModelT("title.select") : t("reader.modelDefault"))}${state.variant && state.variant !== "default" ? ` · ${state.variant}` : ""}`}
        onMouseEnter={() => {
          setQuotaHint(true)
          void loadQuota()
        }}
        onMouseLeave={() => setQuotaHint(false)}
        onFocus={() => {
          setQuotaHint(true)
          void loadQuota()
        }}
        onBlur={() => setQuotaHint(false)}
      >
        <Show when={state.model} fallback={<Icon name="providers" />}>
          {(model) => <ProviderIcon id={model().providerID} role="img" aria-hidden />}
        </Show>
        <span class="gui-v2-model-name">{label()}</span>
        <Show when={state.variant && state.variant !== "default"}>
          <span class="gui-v2-model-variant" data-effort-tone={tone()}>
            {state.variant}
          </span>
        </Show>
      </summary>
      <Show when={picker.open()}>
        <Capsule attach="floating" class="gui-v2-model-popover gui-v2-mep-popover" title={t("reader.model")}>
          <Show
            when={state.status !== "error" || state.models.length > 0}
            fallback={
              <>
                <span role="alert">{t("reader.modelError")}</span>
                <button type="button" class="gui-v2-button" onClick={() => void load()}>
                  {t("retry")}
                </button>
              </>
            }
          >
            <Show
              when={state.models.length > 0 || state.status === "ready"}
              fallback={<span role="status">{t("loading")}</span>}
            >
              <Show when={state.models.length} fallback={<span role="status">{t("reader.modelEmpty")}</span>}>
                <ModelEffortPickerView
                  open={picker.open}
                  providers={() => state.providers}
                  models={() => state.models}
                  recent={() => state.recent}
                  currentModel={() => state.model}
                  onModelSelect={select}
                  inlineProviders={!!props.sideChat}
                  searchLabel={props.sideChat?.search}
                  onReset={props.restoreRecent || props.sideChat ? undefined : () => select(undefined)}
                  onManage={() => openSettings("models")}
                  onConnect={() => openSettings("providers", "connect")}
                  effort={{
                    steps: variants(),
                    current: () => state.variant,
                    onChange: setEffort,
                    unselectedLabel: t("reader.effortDefault"),
                  }}
                  onEffortReset={() => setEffort("default")}
                  labels={pickerLabels}
                >
                  <ModelQuotaPanel title={quotaTitle()} providerID={state.model?.providerID} quotas={quota.items} />
                </ModelEffortPickerView>
              </Show>
            </Show>
          </Show>
        </Capsule>
      </Show>
    </details>
    <Show when={!props.sideChat && quotaHint() && !picker.open()}>
      <div class="gui-v2-model-quota-hint" role="tooltip">
        <ModelQuotaPanel title={quotaTitle()} providerID={state.model?.providerID} quotas={quota.items} />
      </div>
    </Show>
    </div>
  )
}

export function SessionAgentPicker(props: {
  client: OpencodeClient
  directory: string
  agent?: string
  onSelect: (agent: string | undefined) => void
}) {
  const [state, setState] = createStore<{
    status: "idle" | "loading" | "ready" | "error"
    agents: { name: string; displayName?: string }[]
  }>({ status: "idle", agents: [] })
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  const picker = pickerLayer(load)
  const currentAgent = () => props.agent || "redmind"
  const name = () =>
    state.agents.find((row) => row.name === currentAgent())?.displayName ||
    (currentAgent() === "redmind" ? "RedMind" : currentAgent())
  const choose = (agent: string) => {
    props.onSelect(agent)
    picker.close(true)
  }
  async function load() {
    if (state.status === "ready" || state.status === "loading") return
    setState("status", "loading")
    try {
      const { data } = await props.client.app.agents(
        { directory: props.directory },
        { signal: controller.signal, throwOnError: true },
      )
      if (!controller.signal.aborted)
        setState({
          status: "ready",
          agents: data
            .filter((a) => !a.hidden && a.mode !== "subagent")
            .map(({ name, displayName }) => ({ name, displayName })),
        })
    } catch {
      if (!controller.signal.aborted) setState("status", "error")
    }
  }
  return (
    <details
      ref={picker.ref}
      class="gui-v2-model gui-v2-model-picker gui-v2-agent-picker"
      onToggle={picker.onToggle}
      onKeyDown={picker.onKeyDown}
    >
      <summary data-action="choose-agent" aria-label={`${t("reader.agent")}: ${name()}`}>
        <Icon name="sliders" />
        <span class="gui-v2-model-name">{name()}</span>
      </summary>
      <Show when={picker.open()}>
        <Capsule class="gui-v2-model-popover gui-v2-choice-popover" attach="floating" title={t("reader.agent")}>
          <Show when={state.status === "error"}>
            <span role="alert">{t("reader.agentError")}</span>
            <button type="button" class="gui-v2-button" onClick={() => void load()}>
              {t("retry")}
            </button>
          </Show>
          <Show when={state.status === "loading"}>
            <span role="status">{t("loading")}</span>
          </Show>
          <Show when={state.status === "ready"}>
            <div data-slot="session-agent" class="gui-v2-choice-list" role="group" aria-label={t("reader.agent")}>
               <For each={state.agents}>
                {(a) => (
                  <button
                    type="button"
                    data-agent-id={a.name}
                     aria-pressed={currentAgent() === a.name}
                    onClick={() => choose(a.name)}
                  >
                    {a.displayName || a.name}
                     <Show when={currentAgent() === a.name}>
                      <Icon name="check" />
                    </Show>
                  </button>
                )}
              </For>
            </div>
          </Show>
        </Capsule>
      </Show>
    </details>
  )
}
