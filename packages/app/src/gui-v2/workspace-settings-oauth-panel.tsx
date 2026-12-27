import { identityChanged } from "./account-change"
import type { OpencodeClient, ProviderAuthAuthorization, ProviderAuthMethod } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ProviderIcon } from "@redcode-ai/ui/provider-icon"
import { createEffect, createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { popularProviders } from "@/utils/model-picker"
import {
  authMethodLabel,
  authorizationCode,
  formatAuthError,
  nextPromptIndex,
  promptMatches,
  providerAuthMethods,
} from "./workspace-settings-oauth"
import { oauthT } from "./workspace-settings-oauth.strings"
import { SettingsButton, SettingsInput } from "./workspace-settings-ui"
import "./workspace-settings-oauth.css"

type DirectoryProvider = { id: string; name: string }

type Phase = "pending" | "method" | "prompts" | "apikey" | "code" | "auto" | "error"

type ConnectStore = {
  provider?: DirectoryProvider
  methods?: ProviderAuthMethod[]
  methodIndex?: number
  promptIndex?: number
  inputs: Record<string, string>
  authorization?: ProviderAuthAuthorization
  phase: Phase
  error?: string
  busy: boolean
}

type CallbackOutcome = { ok: true } | { ok: false; error: unknown }

// The V2 settings dialog owns this overlay instead of pushing another dialog:
// provider picker -> method -> prompts -> authorize -> code/auto -> dispose.
// The SDK calls and waits mirror V1 DialogConnectProvider; rendering follows
// the V2 settings layout.
export function ProviderConnectOverlay(props: {
  client: OpencodeClient
  providerID?: string
  onClose: () => void
  onConnected: (name: string) => void
}) {
  const [store, setStore] = createStore<ConnectStore>({ inputs: {}, phase: "pending", busy: false })
  const [directory, setDirectory] = createSignal<DirectoryProvider[]>()
  const [directoryFailed, setDirectoryFailed] = createSignal(false)
  const [query, setQuery] = createSignal("")
  const [code, setCode] = createSignal("")
  const [apiKey, setApiKey] = createSignal("")
  const [formError, setFormError] = createSignal<string>()
  // Read once, during setup. In dev builds every read of this prop creates a memo owned
  // by whatever scope performs the read: after an await that is no scope at all, so the
  // memo outlives this overlay and re-runs against the closed <Show> accessor when the
  // overlay unmounts. Solid dev throws there, which cuts the parent's onConnected short
  // and leaves the overlay on screen. The value only decides where the directory starts.
  const requestedProviderID = props.providerID

  let alive = true
  let flow = 0
  let autoStarted = false
  let completed = false

  onCleanup(() => {
    alive = false
  })

  const method = createMemo(() => (store.methodIndex === undefined ? undefined : store.methods?.[store.methodIndex]))

  const currentPrompt = createMemo(() => {
    if (store.phase !== "prompts" || store.promptIndex === undefined) return
    const prompt = method()?.prompts?.[store.promptIndex]
    if (!prompt || !promptMatches(prompt, store.inputs)) return
    return prompt
  })

  const textPrompt = createMemo(() => {
    const prompt = currentPrompt()
    return prompt?.type === "text" ? prompt : undefined
  })

  const selectPrompt = createMemo(() => {
    const prompt = currentPrompt()
    return prompt?.type === "select" ? prompt : undefined
  })

  const sortedDirectory = createMemo(() => {
    const list = [...(directory() ?? [])]
    return list.sort((a, b) => {
      const left = popularProviders.indexOf(a.id)
      const right = popularProviders.indexOf(b.id)
      if (left !== right) {
        if (left === -1) return 1
        if (right === -1) return -1
        return left - right
      }
      return a.name.localeCompare(b.name)
    })
  })

  const filteredDirectory = createMemo(() => {
    const term = query().trim().toLowerCase()
    if (!term) return sortedDirectory()
    return sortedDirectory().filter(
      (provider) => provider.id.toLowerCase().includes(term) || provider.name.toLowerCase().includes(term),
    )
  })

  const providerName = () => store.provider?.name ?? store.provider?.id ?? ""

  async function loadDirectory() {
    setDirectoryFailed(false)
    try {
      const result = await props.client.provider.list({}, { throwOnError: true })
      if (!alive) return
      const connected = new Set(result.data?.connected ?? [])
      const entries = (result.data?.all ?? [])
        .filter((provider) => provider?.id && !connected.has(provider.id))
        .map((provider) => ({ id: provider.id, name: provider.name || provider.id }))
      setDirectory(entries)
      if (requestedProviderID) {
        const target = entries.find((provider) => provider.id === requestedProviderID)
        await begin(target ?? { id: requestedProviderID, name: requestedProviderID })
      }
    } catch {
      if (!alive) return
      if (requestedProviderID) {
        await begin({ id: requestedProviderID, name: requestedProviderID })
        return
      }
      setDirectoryFailed(true)
    }
  }

  onMount(() => void loadDirectory())

  async function begin(provider: DirectoryProvider) {
    flow++
    autoStarted = false
    completed = false
    setCode("")
    setApiKey("")
    setFormError(undefined)
    setStore({
      provider,
      methods: undefined,
      methodIndex: undefined,
      promptIndex: undefined,
      inputs: {},
      authorization: undefined,
      error: undefined,
      phase: "pending",
      busy: false,
    })
    try {
      const result = await props.client.provider.auth({}, { throwOnError: true })
      if (!alive) return
      const methods = providerAuthMethods(result.data ?? undefined, provider.id, oauthT("method.apiKey"))
      setStore("methods", methods)
      if (methods.length === 1) {
        await selectMethod(0, methods)
        return
      }
      setStore("phase", "method")
    } catch (cause) {
      if (alive) fail(cause)
    }
  }

  async function selectMethod(index: number, known?: ProviderAuthMethod[]) {
    const methods = known ?? store.methods ?? []
    const selected = methods[index]
    if (!selected) return
    flow++
    autoStarted = false
    completed = false
    setFormError(undefined)
    setStore({
      methodIndex: index,
      promptIndex: undefined,
      inputs: {},
      authorization: undefined,
      error: undefined,
      phase: "pending",
      busy: false,
    })
    const prompts = selected.prompts ?? []
    const first = prompts.length ? nextPromptIndex(prompts, {}, 0) : -1
    if (first !== -1) {
      setStore({ promptIndex: first, phase: "prompts" })
      return
    }
    if (selected.type === "api") {
      setStore("phase", "apikey")
      return
    }
    await authorize(index, undefined)
  }

  async function advance(key: string, value: string) {
    const selected = method()
    const index = store.methodIndex
    if (!selected || index === undefined) return
    const values = { ...store.inputs, [key]: value }
    setStore("inputs", values)
    const next = nextPromptIndex(selected.prompts ?? [], values, (store.promptIndex ?? 0) + 1)
    if (next !== -1) {
      setStore("promptIndex", next)
      return
    }
    if (selected.type === "api") {
      setStore("phase", "apikey")
      return
    }
    await authorize(index, values)
  }

  async function authorize(index: number, inputs?: Record<string, string>) {
    const provider = store.provider
    if (!provider) return
    const current = flow
    autoStarted = false
    setStore({ phase: "pending", error: undefined, authorization: undefined })
    try {
      const result = await props.client.provider.oauth.authorize(
        {
          providerID: provider.id,
          method: index,
          ...(inputs && Object.keys(inputs).length ? { inputs } : {}),
        },
        { throwOnError: true },
      )
      if (!alive || current !== flow) return
      const authorization = result.data
      if (!authorization?.url) throw new Error(oauthT("request.failed"))
      setStore({
        authorization,
        phase: authorization.method === "auto" ? "auto" : "code",
      })
    } catch (cause) {
      if (alive && current === flow) fail(cause)
    }
  }

  createEffect(() => {
    if (store.phase !== "auto" || !store.authorization || autoStarted) return
    autoStarted = true
    void waitForAuto()
  })

  async function waitForAuto() {
    const provider = store.provider
    const index = store.methodIndex
    const authorization = store.authorization
    if (!provider || index === undefined) return
    const current = flow
    const outcome = await callback({ providerID: provider.id, method: index })
    if (!alive || current !== flow || store.authorization !== authorization) return
    if (!outcome.ok) {
      fail(outcome.error)
      return
    }
    await complete()
  }

  async function callback(input: { providerID: string; method: number; code?: string }): Promise<CallbackOutcome> {
    try {
      const result = await props.client.provider.oauth.callback(input)
      if (result.error) return { ok: false, error: result.error }
      identityChanged()
      return { ok: true }
    } catch (error) {
      return { ok: false, error }
    }
  }

  async function complete() {
    if (completed) return
    completed = true
    setStore({ phase: "pending", error: undefined })
    try {
      const result = await props.client.global.dispose()
      if (result.error) throw result.error
      if (!alive) return
      const name = providerName()
      props.onConnected(name)
    } catch (cause) {
      if (!alive) return
      completed = false
      fail(cause)
    }
  }

  function fail(cause: unknown) {
    setStore({ phase: "error", error: formatAuthError(cause, oauthT("request.failed")) })
  }

  function back() {
    flow++
    autoStarted = false
    setFormError(undefined)
    if (store.authorization || store.methodIndex !== undefined) {
      setStore({
        authorization: undefined,
        methodIndex: undefined,
        promptIndex: undefined,
        inputs: {},
        error: undefined,
        phase: "method",
        busy: false,
      })
      return
    }
    if (store.provider) {
      setStore({ provider: undefined, error: undefined, phase: "pending", busy: false })
      return
    }
    props.onClose()
  }

  function openAuthorization() {
    const url = store.authorization?.url
    if (url) window.open(url, "_blank")
  }

  function submitPrompt(event: SubmitEvent) {
    event.preventDefault()
    const prompt = textPrompt()
    if (!prompt) return
    const value = (store.inputs[prompt.key] ?? "").trim()
    if (!value) return
    void advance(prompt.key, value)
  }

  async function submitCode(event: SubmitEvent) {
    event.preventDefault()
    const provider = store.provider
    const index = store.methodIndex
    if (!provider || index === undefined || store.busy) return
    const value = code().trim()
    if (!value) {
      setFormError(oauthT("oauth.code.required"))
      return
    }
    const current = flow
    setFormError(undefined)
    setStore("busy", true)
    const outcome = await callback({ providerID: provider.id, method: index, code: value })
    if (!alive || current !== flow) return
    setStore("busy", false)
    if (!outcome.ok) {
      setFormError(formatAuthError(outcome.error, oauthT("oauth.code.invalid")))
      return
    }
    await complete()
  }

  async function submitApiKey(event: SubmitEvent) {
    event.preventDefault()
    const provider = store.provider
    if (!provider || store.busy) return
    const value = apiKey().trim()
    if (!value) {
      setFormError(oauthT("apiKey.required"))
      return
    }
    const metadata = Object.keys(store.inputs).length ? store.inputs : undefined
    const current = flow
    setFormError(undefined)
    setStore("busy", true)
    try {
      await props.client.auth.set(
        {
          providerID: provider.id,
          auth: { type: "api", key: value, ...(metadata ? { metadata } : {}) },
        },
        { throwOnError: true },
      )
      identityChanged()
      if (!alive || current !== flow) return
      await complete()
    } catch (cause) {
      if (!alive || current !== flow) return
      setStore("busy", false)
      setFormError(formatAuthError(cause, oauthT("request.failed")))
    }
  }

  function PickerView() {
    return (
      <div class="gui-v2-settings-oauth-picker">
        <p class="gui-v2-settings-note">{oauthT("picker.description")}</p>
        <label class="gui-v2-settings-field">
          <span>{oauthT("picker.search")}</span>
          <SettingsInput
            label={oauthT("picker.search")}
            value={query()}
            placeholder={oauthT("picker.searchPlaceholder")}
            onInput={setQuery}
          />
        </label>
        <Show
          when={!directoryFailed()}
          fallback={
            <div class="gui-v2-settings-note" role="alert">
              {oauthT("picker.failed")}
              <button
                type="button"
                class="gui-v2-settings-link"
                data-action="retry-providers"
                onClick={() => void loadDirectory()}
              >
                {oauthT("picker.retry")}
              </button>
            </div>
          }
        >
          <Show
            when={directory()}
            fallback={
              <p class="gui-v2-settings-note" role="status">
                {oauthT("picker.loading")}
              </p>
            }
          >
            <Show
              when={filteredDirectory().length}
              fallback={
                <p class="gui-v2-settings-note" role="status">
                  {oauthT("picker.empty")}
                </p>
              }
            >
              <ul class="gui-v2-settings-provider-list gui-v2-settings-oauth-list">
                <For each={filteredDirectory()}>
                  {(provider) => (
                    <li data-provider-id={provider.id}>
                      <ProviderIcon id={provider.id} class="gui-v2-settings-provider-icon" />
                      <span class="gui-v2-settings-provider-name">{provider.name}</span>
                      <SettingsButton action="connect-provider-option" onClick={() => void begin(provider)}>
                        {oauthT("picker.connect")}
                      </SettingsButton>
                    </li>
                  )}
                </For>
              </ul>
            </Show>
          </Show>
        </Show>
      </div>
    )
  }

  function MethodView() {
    return (
      <>
        <p class="gui-v2-settings-note">{oauthT("method.description", { provider: providerName() })}</p>
        <ul class="gui-v2-settings-provider-list">
          <For each={store.methods ?? []}>
            {(item, index) => (
              <li>
                <span class="gui-v2-settings-provider-name">{authMethodLabel(item, oauthT("method.apiKey"))}</span>
                <button
                  type="button"
                  class="gui-v2-settings-button"
                  data-action="oauth-method"
                  data-method={String(index())}
                  onClick={() => void selectMethod(index())}
                >
                  {oauthT("continue")}
                </button>
              </li>
            )}
          </For>
        </ul>
      </>
    )
  }

  function PromptView() {
    return (
      <form class="gui-v2-settings-oauth-form" onSubmit={submitPrompt}>
        <Show when={textPrompt()}>
          {(prompt) => (
            <label class="gui-v2-settings-field">
              <span>{prompt().message}</span>
              <input
                type="text"
                value={store.inputs[prompt().key] ?? ""}
                placeholder={prompt().placeholder}
                autocomplete="off"
                spellcheck={false}
                onInput={(event) => setStore("inputs", prompt().key, event.currentTarget.value)}
              />
            </label>
          )}
        </Show>
        <Show when={selectPrompt()}>
          {(prompt) => (
            <>
              <p class="gui-v2-settings-note">{prompt().message}</p>
              <div class="gui-v2-settings-oauth-options">
                <For each={prompt().options}>
                  {(option) => (
                    <button
                      type="button"
                      class="gui-v2-settings-button"
                      data-action="oauth-prompt-option"
                      data-value={option.value}
                      onClick={() => void advance(prompt().key, option.value)}
                    >
                      <span>{option.label}</span>
                      <Show when={option.hint}>{(hint) => <small class="gui-v2-settings-note">{hint()}</small>}</Show>
                    </button>
                  )}
                </For>
              </div>
            </>
          )}
        </Show>
        <Show when={textPrompt()}>
          {(prompt) => (
            <div class="gui-v2-settings-actions">
              <button
                type="submit"
                class="gui-v2-settings-button"
                data-tone="primary"
                data-action="oauth-continue"
                disabled={!(store.inputs[prompt().key] ?? "").trim()}
              >
                {oauthT("continue")}
              </button>
            </div>
          )}
        </Show>
      </form>
    )
  }

  function ApiKeyView() {
    return (
      <form class="gui-v2-settings-oauth-form" onSubmit={(event) => void submitApiKey(event)}>
        <p class="gui-v2-settings-note">{oauthT("apiKey.description", { provider: providerName() })}</p>
        <label class="gui-v2-settings-field">
          <span>{oauthT("apiKey.label", { provider: providerName() })}</span>
          <input
            type="password"
            value={apiKey()}
            placeholder={oauthT("apiKey.placeholder")}
            autocomplete="off"
            spellcheck={false}
            onInput={(event) => setApiKey(event.currentTarget.value)}
          />
          <Show when={formError()}>{(message) => <small role="alert">{message()}</small>}</Show>
        </label>
        <div class="gui-v2-settings-actions">
          <button
            type="submit"
            class="gui-v2-settings-button"
            data-tone="primary"
            data-action="oauth-save-key"
            disabled={store.busy}
          >
            {oauthT("apiKey.save")}
          </button>
        </div>
      </form>
    )
  }

  function CodeView() {
    return (
      <form class="gui-v2-settings-oauth-form" onSubmit={(event) => void submitCode(event)}>
        <p class="gui-v2-settings-note">{oauthT("oauth.code.visit", { provider: providerName() })}</p>
        <button type="button" class="gui-v2-settings-link" data-action="oauth-open-link" onClick={openAuthorization}>
          {oauthT("oauth.openLink")}
        </button>
        <label class="gui-v2-settings-field">
          <span>{oauthT("oauth.code.label", { method: authMethodLabel(method(), oauthT("method.apiKey")) })}</span>
          <input
            type="text"
            value={code()}
            placeholder={oauthT("oauth.code.placeholder")}
            autocomplete="off"
            spellcheck={false}
            onInput={(event) => setCode(event.currentTarget.value)}
          />
          <Show when={formError()}>{(message) => <small role="alert">{message()}</small>}</Show>
        </label>
        <div class="gui-v2-settings-actions">
          <button
            type="submit"
            class="gui-v2-settings-button"
            data-tone="primary"
            data-action="oauth-submit-code"
            disabled={store.busy}
          >
            {oauthT("oauth.code.submit")}
          </button>
        </div>
      </form>
    )
  }

  function AutoView() {
    return (
      <div class="gui-v2-settings-oauth-form">
        <p class="gui-v2-settings-note">{oauthT("oauth.auto.visit", { provider: providerName() })}</p>
        <button type="button" class="gui-v2-settings-link" data-action="oauth-open-link" onClick={openAuthorization}>
          {oauthT("oauth.openLink")}
        </button>
        <label class="gui-v2-settings-field">
          <span>{oauthT("oauth.confirmationCode")}</span>
          <input type="text" readOnly value={authorizationCode(store.authorization)} spellcheck={false} />
        </label>
        <p class="gui-v2-settings-note" role="status">
          {oauthT("oauth.waiting")}
        </p>
      </div>
    )
  }

  return (
    <div class="gui-v2-settings-oauth" data-slot="settings-provider-connect">
      <header class="gui-v2-settings-oauth-head">
        <button
          type="button"
          class="gui-v2-settings-icon-button"
          data-action="oauth-back"
          aria-label={oauthT("back")}
          data-v2-tooltip={oauthT("back")}
          onClick={back}
        >
          <Icon name="arrow-left" />
        </button>
        <h3>{store.provider ? providerName() : oauthT("connect.title")}</h3>
        <button
          type="button"
          class="gui-v2-settings-icon-button"
          data-action="oauth-close"
          aria-label={oauthT("close")}
          data-v2-tooltip={oauthT("close")}
          onClick={props.onClose}
        >
          <Icon name="close" />
        </button>
      </header>

      <Show when={store.provider} fallback={<PickerView />}>
        <Show when={store.phase === "error"}>
          <p class="gui-v2-settings-note" data-tone="warn" role="alert">
            {oauthT("status.failed", { error: store.error ?? "" })}
          </p>
        </Show>
        <Show when={store.phase === "pending"}>
          <p class="gui-v2-settings-note" role="status">
            {oauthT("status.pending")}
          </p>
        </Show>
        <Show when={store.phase === "method"}>
          <MethodView />
        </Show>
        <Show when={store.phase === "prompts"}>
          <PromptView />
        </Show>
        <Show when={store.phase === "apikey"}>
          <ApiKeyView />
        </Show>
        <Show when={store.phase === "code"}>
          <CodeView />
        </Show>
        <Show when={store.phase === "auto"}>
          <AutoView />
        </Show>
      </Show>
    </div>
  )
}
