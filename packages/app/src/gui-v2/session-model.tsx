import { isImeKey } from "@redcode-ai/ui/hooks"
import { isCompanionAgent } from "@redcode-ai/core/util/companion-agent"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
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
import { modelWithEffort, recordRecentModel, type PickerModelKey } from "@/utils/model-picker"
import type { SessionFeed } from "./session-feed"
import { createModelLabels, type CatalogModel, pickerLabels, readModelCatalog, recentModels, recentModelsKey } from "./model-catalog"
import { createSessionQuota, type SessionQuota } from "./session-quota"
import { ModelCompaction } from "./session-model-compaction"
import { ModelQuotaPanel } from "./session-model-quota"
import { sessionModelT } from "./session-model.strings"
import { t } from "./strings"
import { bindShortcut, cycleEffortKey, lastEffortKey, chooseModelKey, chooseModeKey, shortcutTooltip } from "./workspace-shortcuts"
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
  let keyboard = false
  const editor = () => details.closest(".session-reader-composer, .side-chat")
    ?.querySelector<HTMLTextAreaElement>('textarea[data-slot="draft"], textarea[data-slot="side-chat-input"]')
  const active = () => {
    if (!details?.isConnected || !details.getClientRects().length) return false
    const focus = document.activeElement
    if (details.contains(focus) || focus === editor()) return true
    return !details.closest(".side-chat, #daily-dock") &&
      !(focus?.closest('.side-chat, #daily-dock, input, textarea, [contenteditable="true"]'))
  }
  function focusWhenReady() {
      if (!keyboard || !open()) return
      queueMicrotask(() => {
        if (!keyboard || !details.open || !details.isConnected) return
        const first = details.querySelector<HTMLElement>('input[type="search"], [data-agent-id][aria-pressed=true]') ??
          details.querySelector<HTMLElement>('[data-agent-id]')
        first?.focus()
        if (first) keyboard = false
      })
    }
  function restore() {
    const draft = editor()
    if (!draft || draft.disabled) return details.querySelector("summary")?.focus({ preventScroll: true })
    const scroll = draft.scrollTop
    draft.focus({ preventScroll: true })
    draft.scrollTop = scroll
  }
  function close(refocus = false) {
    keyboard = false
    details.open = false
    setOpen(false)
    if (refocus) restore()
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
    active,
    show() {
      keyboard = true
      details.open = true
    },
    focusWhenReady,
    close,
    ref: (element: HTMLDetailsElement) => {
      details = element
    },
    onToggle() {
      if (!details.open && open() && details.contains(document.activeElement)) restore()
      setOpen(details.open)
      if (details.open) load?.()
      focusWhenReady()
    },
    onKeyDown(event: KeyboardEvent) {
      if (!details.open || isImeKey(event) || event.defaultPrevented) return
      const target = event.target as HTMLElement
      if (target.matches("[data-model-id], [data-agent-id]") && ["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) {
        const items = Array.from(details.querySelectorAll<HTMLElement>("[data-model-id], [data-agent-id]"))
        const index = items.indexOf(target)
        const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1 :
          (index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length
        event.preventDefault()
        items[next]?.focus()
        return
      }
      if (event.key !== "Escape") return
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
  recentCompanionID?: string
  onRestore?: (forSend: () => Promise<void>) => void
  sideChat?: { locked: boolean; placeholder: string; search: string }
  onSelect: (model: ModelSelection | undefined, variant?: string, persistDraft?: boolean) => void
  quota?: SessionQuota
  feed?: SessionFeed
}) {
  // The compiled JSX prop getters can create memos. Read them under the picker owner,
  // never from a native toggle handler or after the catalog request resolves.
  const initialModel = createMemo(() => props.initialModel)
  const initialVariant = createMemo(() => props.initialVariant)
  const companionID = createMemo(() => props.recentCompanionID)
  const recentKey = recentModelsKey(props.serverKey)
  // Chat has its own draft and last sent selection. Only Code shares efforts across drafts.
  const effortKey = props.restoreRecent && props.serverKey && !companionID()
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
    model: initialModel() && { ...initialModel()! },
    variant: initialVariant(),
    recent: recentModels(recentKey),
  })
  const quota = props.quota ?? createSessionQuota(props.client, props.directory, props.feed)
  const entries = createMemo(() => quota.forProvider(state.model?.providerID))
  const [quotaHint, setQuotaHint] = createSignal(false)
  const controller = new AbortController()
  // 目录缓存的代际：设置保存后的 gui-v2:catalog-changed 让旧请求作废并允许重新加载。
  let catalogGeneration = 0
  const QUOTA_REFRESH_MS = 60_000
  const picker = pickerLayer(() => {
    void load()
    void quota.load(QUOTA_REFRESH_MS)
  })
  bindShortcut(chooseModelKey, () => {
    if (!picker.active() || props.sideChat?.locked) return false
    picker.show()
    if (state.status === "ready") picker.focusWhenReady()
  })
  createEffect(() => { if (state.status === "ready") picker.focusWhenReady() })
  onCleanup(() => controller.abort())
  createEffect(() => {
    if (picker.open()) setQuotaHint(false)
    if (props.sideChat?.locked && picker.open()) picker.close()
  })
  const selectedModel = createMemo(() =>
    state.models.find((model) => model.providerID === state.model?.providerID && model.id === state.model?.modelID),
  )
  const variants = createMemo(() => selectedModel()?.variants ?? [])
  const steps = createMemo(() => availableEffortSteps(variants()))
  const tone = () => {
    const index = selectedEffortIndex(steps(), state.variant)
    return index >= 0 ? effortStepTone(index) : undefined
  }
  function restoreEffort(model: ModelSelection, current?: string, initial?: string) {
    const supported = state.models.find((item) => item.providerID === model.providerID && item.id === model.modelID)
    if (!supported) return
    return [current, efforts.get(modelKey(model)), initial].find(
      (value) => value === "default" || (value !== undefined && supported.variants.includes(value)),
    )
  }

  function select(model: ModelSelection | undefined, pinned?: string) {
    if (props.sideChat?.locked) return
    const kept =
      model !== undefined &&
      initialModel() !== undefined &&
      model.providerID === initialModel()?.providerID &&
      model.modelID === initialModel()?.modelID
    const current = model?.providerID === state.model?.providerID && model?.modelID === state.model?.modelID
    const variant = pinned ?? (props.restoreRecent && model
      ? restoreEffort(model, current ? state.variant : undefined, kept ? initialVariant() : undefined)
      : kept ? initialVariant() : undefined)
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
    if (!steps().length && !selectedModel()?.autoCompaction?.enabled) picker.close(true)
  }

  type Preset = ModelSelection & { variant: string }
  const presetKey = props.serverKey && !props.sideChat ? "RedCode.gui-v2.model-presets:" + props.serverKey : undefined
  function readPresets(): Preset[] {
    if (!presetKey) return []
    try {
      const rows = JSON.parse(localStorage.getItem(presetKey) ?? "[]")
      return Array.isArray(rows) ? rows.filter((row) => typeof row?.providerID === "string" &&
        typeof row.modelID === "string" && typeof row.variant === "string").slice(0, 2) : []
    } catch { return [] }
  }
  const [presets, setPresets] = createSignal(readPresets())
  const selected = (row: Preset) => !!state.model && modelKey(row) === modelKey(state.model) &&
    row.variant === (state.variant ?? "default")
  const presetName = (row: Preset) => modelWithEffort(row.providerID + " / " + row.modelID, row.variant)
  const other = () => presets().find((row) => !selected(row))
  const valid = (row: Preset) => state.models.some((model) =>
    model.providerID === row.providerID && model.id === row.modelID &&
    (row.variant === "default" || model.variants.includes(row.variant)))
  function togglePreset() {
    if (!state.model || !presetKey) return
    const entry = { ...state.model, variant: state.variant ?? "default" }
    if (!valid(entry) && !presets().some(selected)) return
    const rows = presets().some(selected) ? presets().filter((row) => !selected(row)) :
      [entry, ...presets()].slice(0, 2)
    setPresets(rows)
    try { localStorage.setItem(presetKey, JSON.stringify(rows)) } catch { /* In-memory for this picker. */ }
  }
  async function swap(row: Preset) {
    await load()
    if (controller.signal.aborted) return
    if (!valid(row)) { picker.show(); return }
    select({ providerID: row.providerID, modelID: row.modelID }, row.variant)
    picker.close(true)
  }

  let previousEffort: { model: string; value: string } | undefined
  function setEffort(value: string) {
    if (!state.model || props.sideChat?.locked) return
    if (state.variant && state.variant !== value && steps().includes(state.variant))
      previousEffort = { model: modelKey(state.model), value: state.variant }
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

  async function changeEffort(recent: boolean) {
    const model = state.model
    if (!model || props.sideChat?.locked) return
    await load()
    if (controller.signal.aborted || !picker.active() || state.model !== model || steps().length < 2) return
    const last = previousEffort?.model === modelKey(model) ? previousEffort.value : undefined
    const options = steps()
    const next = recent && last && options.includes(last) ? last :
      options[(selectedEffortIndex(options, state.variant) + 1) % options.length]
    if (next) setEffort(next)
  }
  bindShortcut(cycleEffortKey, () => picker.active() ? void changeEffort(false) : false)
  bindShortcut(lastEffortKey, () => picker.active() ? void changeEffort(true) : false)

  // 设置弹层由 V2 外壳提供；这里只发同窗口事件，不让模型选择器自己承载设置实现。
  function openSettings(section: "models" | "providers", action?: "connect") {
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: action ? { section, action } : { section } }))
    }
    picker.close()
  }

  // The last sent model lives on the session row. A later pick in Code or another
  // companion should not displace it, and opening a draft needs no message history.
  async function lastChatModel(companionID: string) {
    const { data } = await props.client.experimental.session.list({
      mode: "chat", companionID, directory: props.directory,
      roots: true, withUserMessages: true, archivedOnly: false, limit: 1,
    }, { signal: controller.signal, throwOnError: true })
    return data.find((row) => row.mode === "chat" && row.companionID === companionID)?.model
  }

  // History is a preference, not a prerequisite for picking a model or sending.
  const firstSend = companionID() && !state.model ? Promise.withResolvers<undefined>() : undefined
  async function load() {
    if (state.status === "loading" || state.status === "ready") return
    const generation = ++catalogGeneration
    const stale = () => controller.signal.aborted || generation !== catalogGeneration
    setState("status", "loading")
    try {
      const history = companionID() && !state.model
        ? lastChatModel(companionID()!).catch(() => undefined)
        : undefined
      const { providers, models, defaults } = await readModelCatalog(props.client, props.directory, controller.signal)
      if (stale()) return
      setState({ status: "ready", providers, models })
      if (props.restoreRecent && !state.model) {
        const previous = history && firstSend ? await Promise.race([history, firstSend.promise]) : undefined
        if (stale() || state.model) return
        const available = (item: ModelSelection) =>
          models.some((model) => model.providerID === item.providerID && model.id === item.modelID)
        const chat = previous && { providerID: previous.providerID, modelID: previous.id }
        const recent = chat && available(chat) ? chat : state.recent.find(available)
        const initial = models.find((model) => defaults?.[model.providerID] === model.id) ?? models[0]
        const model = recent ?? (initial && { providerID: initial.providerID, modelID: initial.id })
        if (model) {
          const variant = restoreEffort(model, model === chat ? previous?.variant : undefined)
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
      if (!stale()) setState("status", "error")
    }
  }

  // 设置页保存供应商/模型偏好后发同窗口事件：清掉这份目录缓存，已打开的弹层就地重读，
  // 编辑器不重挂；下一次打开也会重新拉目录。
  function invalidateCatalog() {
    catalogGeneration += 1
    // Keep the draft's explicit model and effort. The previous catalog's
    // options must not be selectable while the new account is loading.
    setState({ status: "idle", providers: [], models: [] })
    if (picker.open()) void load()
  }

  onMount(() => {
    if (props.sideChat) void load()
    if (props.restoreRecent && (!state.model || (state.variant === undefined && efforts.has(modelKey(state.model))))) {
      const ready = load()
      props.onRestore?.(() => {
        firstSend?.resolve(undefined)
        return ready
      })
    }
    const onCatalogChanged = () => invalidateCatalog()
    window.addEventListener("gui-v2:catalog-changed", onCatalogChanged)
    onCleanup(() => window.removeEventListener("gui-v2:catalog-changed", onCatalogChanged))
    // 弹层长时间打开时跟 V1 的全局额度刷新同节奏；不打开就不轮询。
    const timer = setInterval(() => {
      if (picker.open()) void quota.load(QUOTA_REFRESH_MS)
    }, QUOTA_REFRESH_MS)
    onCleanup(() => clearInterval(timer))
  })

  const labels = createModelLabels(
    props.client,
    props.directory,
    () => state.model?.providerID,
    () => state.model?.modelID,
  )
  const quotaProviderName = () =>
    state.providers.find((provider) => provider.id === state.model?.providerID)?.name ??
    labels()?.provider ?? state.model?.providerID ?? t("reader.modelDefault")
  const quotaTitle = () => sessionModelT("quota.title", { provider: quotaProviderName() })
  const label = createMemo(() => {
    const name = labels()?.model
    if (name) return name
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
        data-v2-tooltip={shortcutTooltip(props.sideChat && state.model ? label() + " · " + quotaProviderName() : t("reader.model"), chooseModelKey)}
        aria-label={`${t("reader.model")}: ${modelWithEffort(label(), state.variant)}`}
        onMouseEnter={() => {
          setQuotaHint(true)
          void quota.load(QUOTA_REFRESH_MS)
        }}
        onMouseLeave={() => setQuotaHint(false)}
        onFocus={() => {
          setQuotaHint(true)
          void quota.load(QUOTA_REFRESH_MS)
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
                  searchLabel={props.sideChat?.search ?? sessionModelT("find")}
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
                  <Show when={selectedModel()?.autoCompaction && selectedModel()} keyed>
                    {(model) => <ModelCompaction client={props.client} model={model} />}
                  </Show>
                  <Show when={presetKey && state.model}>
                    <div class="gui-v2-model-pins">
                      <button type="button" data-action="pin-model" aria-pressed={presets().some(selected)} onClick={togglePreset}>
                        {presets().some(selected) ? "★ " + sessionModelT("unpin") : "☆ " + sessionModelT("pin")}
                      </button>
                      <For each={presets()}>{(row) => (
                        <button type="button" disabled={!valid(row)} onClick={() => void swap(row)} title={presetName(row)}>
                          {presetName(row)}
                        </button>
                      )}</For>
                    </div>
                  </Show>
                  <ModelQuotaPanel title={quotaTitle()} quotas={entries()} />
                </ModelEffortPickerView>
              </Show>
            </Show>
          </Show>
        </Capsule>
      </Show>
    </details>
    <Show when={other()}>{(row) => (
      <button type="button" class="gui-v2-model-swap" data-action="swap-model"
        aria-label={sessionModelT("swap", { name: presetName(row()) })}
        data-v2-tooltip={sessionModelT("swap", { name: presetName(row()) })}
        onClick={() => void swap(row())}>⇄</button>
    )}</Show>
    <Show when={!props.sideChat && quotaHint() && !picker.open()}>
      <div class="gui-v2-model-quota-hint" role="tooltip">
        <ModelQuotaPanel title={quotaTitle()} quotas={entries()} />
      </div>
    </Show>
    </div>
  )
}

export function SessionAgentPicker(props: {
  client: OpencodeClient
  directory: string
  mode?: "code" | "chat"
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
  bindShortcut(chooseModeKey, () => {
    if (!picker.active()) return false
    picker.show()
    if (state.status === "ready") picker.focusWhenReady()
  })
  createEffect(() => { if (state.status === "ready") picker.focusWhenReady() })
  const currentAgent = () => props.agent || "redmind"
  const label = (agent: string) => agent === "redmind" ? "RedMind" : props.mode === "chat" && agent === "auto" ? "Auto" : agent
  const name = () =>
    state.agents.find((row) => row.name === currentAgent())?.displayName || label(currentAgent())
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
            .filter((a) => props.mode !== "chat" || isCompanionAgent(a.name))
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
      <summary data-action="choose-agent" data-v2-tooltip={shortcutTooltip(t("reader.agent"), chooseModeKey)} aria-label={`${t("reader.agent")}: ${name()}`}>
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
                    {a.displayName || label(a.name)}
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
