import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Capsule } from "@redcode-ai/ui/capsule"
import { Icon } from "@redcode-ai/ui/icon"
import {
  availableEffortSteps,
  EffortSliderV2,
  effortStepTone,
  selectedEffortIndex,
} from "@redcode-ai/ui/v2/components/effort-slider-v2.jsx"
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { popularFirstProviders, recentModelsFirst, recentProviderIDs, recordRecentModel } from "@/utils/model-picker"
import { t } from "./strings"

export type ModelSelection = { providerID: string; modelID: string }
type Group = { id: string; name: string; models: { id: string; name: string; variants: string[] }[] }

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
      if (!details.open || event.key !== "Escape") return
      event.preventDefault()
      event.stopPropagation()
      close(true)
    },
  }
}

function recentModels(key: string | undefined): ModelSelection[] {
  if (!key) return []
  try {
    const items: unknown = JSON.parse(localStorage.getItem(key) ?? "[]")
    return Array.isArray(items)
      ? items.filter((m) => m && typeof m.providerID === "string" && typeof m.modelID === "string")
      : []
  } catch {
    return []
  }
}

export function SessionModelPicker(props: {
  client: OpencodeClient
  directory: string
  serverKey?: string
  initialModel?: ModelSelection
  initialVariant?: string
  onSelect: (model: ModelSelection | undefined, variant?: string) => void
}) {
  const recentKey = props.serverKey && `RedCode.gui-v2.models.recent:${props.serverKey}`
  const [state, setState] = createStore<{
    status: "idle" | "loading" | "ready" | "error"
    groups: Group[]
    model?: ModelSelection
    variant?: string
    recent: ModelSelection[]
  }>({
    status: "idle",
    groups: [],
    model: props.initialModel && { ...props.initialModel },
    variant: props.initialVariant,
    recent: recentModels(recentKey),
  })
  const controller = new AbortController()
  const picker = pickerLayer(load)
  onCleanup(() => controller.abort())
  const sorted = createMemo(() => {
    const order = recentProviderIDs(state.recent, new Set(state.groups.map((p) => p.id)), state.model?.providerID)
    const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length)
    return state.groups.toSorted((a, b) => rank(a.id) - rank(b.id))
  })
  const variants = createMemo(
    () =>
      state.groups.find((p) => p.id === state.model?.providerID)?.models.find((m) => m.id === state.model?.modelID)
        ?.variants ?? [],
  )
  const steps = createMemo(() => availableEffortSteps(variants()))
  const tone = () => {
    const index = selectedEffortIndex(steps(), state.variant)
    return index >= 0 ? effortStepTone(index) : undefined
  }

  function select(model: ModelSelection | undefined, variant?: string) {
    setState({ model: model && { ...model }, variant })
    if (model && recentKey) {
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
    if (!state.model) return
    setState("variant", value)
    props.onSelect({ ...state.model }, value)
  }

  // Reading a transcript or accepting a keystroke must not wait for the provider catalog.
  async function load() {
    if (state.status === "loading" || state.status === "ready") return
    setState("status", "loading")
    try {
      const { data } = await props.client.config.providers(
        { directory: props.directory },
        { throwOnError: true, signal: controller.signal },
      )
      if (!controller.signal.aborted) {
        setState({
          status: "ready",
          groups: popularFirstProviders(data.providers).flatMap(({ id, name, models }) => {
            const choices = Object.values(models).map((m) => ({
              id: m.id,
              name: m.name || m.id,
              variants: Object.keys(m.variants ?? {}),
            }))
            return choices.length ? [{ id, name, models: choices }] : []
          }),
        })
      }
    } catch {
      if (!controller.signal.aborted) setState("status", "error")
    }
  }

  return (
    <details
      ref={picker.ref}
      class="gui-v2-model gui-v2-model-picker"
      onToggle={picker.onToggle}
      onKeyDown={picker.onKeyDown}
    >
      <summary
        data-action="choose-model"
        title={state.model ? `${state.model.providerID} / ${state.model.modelID}` : undefined}
      >
        <Icon name="providers" />
        <span class="gui-v2-model-kind">{t("reader.model")}</span>
        <span class="gui-v2-model-name">{state.model?.modelID ?? t("reader.modelDefault")}</span>
        <Show when={state.variant && state.variant !== "default"}>
          <span class="gui-v2-model-variant" data-effort-tone={tone()}>
            {state.variant}
          </span>
        </Show>
      </summary>
      <Show when={picker.open()}>
        <Capsule attach="floating" class="gui-v2-model-body gui-v2-model-popover" title={t("reader.model")}>
          <Show
            when={state.status !== "error"}
            fallback={
              <>
                <span role="alert">{t("reader.modelError")}</span>
                <button type="button" class="gui-v2-button" onClick={() => void load()}>
                  {t("retry")}
                </button>
              </>
            }
          >
            <Show when={state.status === "ready"} fallback={<span role="status">{t("loading")}</span>}>
              <Show when={state.groups.length} fallback={<span role="status">{t("reader.modelEmpty")}</span>}>
                <select
                  aria-label={t("reader.model")}
                  data-slot="session-model"
                  value={state.model ? JSON.stringify([state.model.providerID, state.model.modelID]) : ""}
                  onChange={(e) => {
                    const option = e.currentTarget.selectedOptions[0]
                    if (!option) return
                    const providerID = option.dataset.provider
                    const modelID = option.dataset.model
                    const model = providerID && modelID ? { providerID, modelID } : undefined
                    const kept =
                      model &&
                      model.providerID === props.initialModel?.providerID &&
                      model.modelID === props.initialModel.modelID
                    select(model, kept ? props.initialVariant : undefined)
                  }}
                >
                  <option value="">{t("reader.modelDefault")}</option>
                  <For each={sorted()}>
                    {(p) => (
                      <optgroup label={p.name}>
                        <For each={recentModelsFirst(p.models, state.recent, p.id, state.model)}>
                          {(m) => (
                            <option value={JSON.stringify([p.id, m.id])} data-provider={p.id} data-model={m.id}>
                              {m.name}
                            </option>
                          )}
                        </For>
                      </optgroup>
                    )}
                  </For>
                </select>
                <Show when={state.model && steps().length > 0}>
                  <div class="gui-v2-effort" data-slot="session-effort" role="group" aria-label={t("reader.effort")}>
                    <div class="gui-v2-effort-head">
                      <span>{t("reader.effort")}</span>
                      <strong data-effort-tone={tone()}>{tone() ? state.variant : t("reader.effortDefault")}</strong>
                    </div>
                    <EffortSliderV2
                      steps={steps()}
                      current={state.variant}
                      onChange={setEffort}
                      title={t("reader.effort")}
                      unselectedLabel={t("reader.effortDefault")}
                      style={{
                        "--effort-slider-v2-width": "100%",
                        "--effort-slider-v2-height": "22px",
                        "--effort-slider-v2-thumb-size": "26px",
                      }}
                    />
                    <Show when={tone()}>
                      <button
                        type="button"
                        class="gui-v2-effort-reset"
                        data-action="reset-effort"
                        onClick={() => setEffort("default")}
                      >
                        {t("reader.effortDefault")}
                      </button>
                    </Show>
                  </div>
                </Show>
              </Show>
            </Show>
          </Show>
        </Capsule>
      </Show>
    </details>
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
  const name = () =>
    state.agents.find((row) => row.name === props.agent)?.displayName || props.agent || t("reader.agentDefault")
  const choose = (agent: string | undefined) => {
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
      <summary data-action="choose-agent">
        <Icon name="sliders" />
        <span class="gui-v2-model-kind">{t("reader.agent")}</span>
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
              <button type="button" data-agent-id="" aria-pressed={!props.agent} onClick={() => choose(undefined)}>
                {t("reader.agentDefault")}
                <Show when={!props.agent}>
                  <Icon name="check" />
                </Show>
              </button>
              <For each={state.agents}>
                {(a) => (
                  <button
                    type="button"
                    data-agent-id={a.name}
                    aria-pressed={props.agent === a.name}
                    onClick={() => choose(a.name)}
                  >
                    {a.displayName || a.name}
                    <Show when={props.agent === a.name}>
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

export function SessionDeliveryPicker(props: {
  value: "steer" | "queue"
  onSelect: (value: "steer" | "queue") => void
}) {
  const picker = pickerLayer()
  const title = t("reader.followup")
  const choices = ["steer", "queue"] as const

  return (
    <details
      ref={picker.ref}
      class="gui-v2-model gui-v2-model-picker"
      onToggle={(event) => {
        picker.onToggle()
        if (event.currentTarget.open)
          event.currentTarget.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus({ preventScroll: true })
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return picker.onKeyDown(event)
        event.preventDefault()
        if (!event.currentTarget.open) {
          event.currentTarget.open = true
          return
        }
        const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>("[data-delivery]")
        // Two choices: previous and next both move to the other row.
        buttons[document.activeElement === buttons[0] ? 1 : 0]?.focus()
      }}
    >
      <summary data-slot="busy-delivery" title={title} aria-label={`${title}: ${t(`reader.${props.value}`)}`}>
        <Icon name={props.value === "steer" ? "arrow-undo-down" : "chevron-double-right"} />
        <span class="gui-v2-model-name">{t(`reader.${props.value}`)}</span>
      </summary>
      <Show when={picker.open()}>
        <Capsule class="gui-v2-model-popover gui-v2-choice-popover" attach="floating" title={title}>
          <div class="gui-v2-choice-list" role="group" aria-label={title}>
            <For each={choices}>
              {(value) => (
                <button
                  type="button"
                  data-delivery={value}
                  aria-pressed={props.value === value}
                  onClick={() => {
                    props.onSelect(value)
                    picker.close(true)
                  }}
                >
                  {t(`reader.${value}`)}
                  <Show when={props.value === value}>
                    <Icon name="check" />
                  </Show>
                </button>
              )}
            </For>
          </div>
        </Capsule>
      </Show>
    </details>
  )
}
