import { identityChanged } from "./account-change"
import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ProviderIcon } from "@redcode-ai/ui/provider-icon"
import { batch, createEffect, createMemo, createSignal, For, lazy, on, onCleanup, Show, Suspense } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { headerRow, modelRow, validateCustomProvider, type FormState } from "@/components/dialog-custom-provider-form"
import { useLanguage } from "@/context/language"
import { SettingsPanel, SettingsSwitch } from "./workspace-settings-ui"
import { createModelPreferences } from "./workspace-settings-models"
import { readConfig } from "./workspace-settings-resource"
import {
  buildProviderSave,
  initProviderForm,
  prepareProviderForm,
  providerDisconnectMode,
  providerRows,
  savedKeyShadowedByConfig,
  withDisabledProvider,
  type ProviderCatalog,
  type RawConfig,
} from "./workspace-settings-provider-form"
import { formatAuthError } from "./workspace-settings-oauth"
import { oauthT } from "./workspace-settings-oauth.strings"
import { t } from "./strings"

const ProviderConnectOverlay = lazy(() =>
  import("./workspace-settings-oauth-panel").then(({ ProviderConnectOverlay: panel }) => ({ default: panel })),
)

type LoadState = "idle" | "loading" | "ready" | "error"

// Both settings panes use the shell's SDK client, without a second event stream.
function useProviderData(props: { client?: OpencodeClient }) {
  const [catalog, setCatalog] = createSignal<ProviderCatalog>()
  const [config, setConfig] = createSignal<RawConfig>()
  const [state, setState] = createSignal<LoadState>("idle")
  let generation = 0
  let disposed = false

  async function load() {
    const client = props.client
    const current = ++generation
    if (!client) {
      setState("idle")
      return
    }
    setState("loading")
    try {
      const [providers, global] = await Promise.all([
        client.config.providers({}, { throwOnError: true }),
        readConfig(client),
      ])
      if (disposed || current !== generation) return
      setCatalog((providers.data ?? undefined) as ProviderCatalog | undefined)
      setConfig(global)
      setState("ready")
    } catch {
      if (!disposed && current === generation) setState("error")
    }
  }

  createEffect(
    on(
      () => props.client,
      () => void load(),
    ),
  )

  const dispose = () => {
    disposed = true
    generation++
  }
  onCleanup(dispose)

  return {
    catalog,
    config,
    state,
    load,
    dispose,
  }
}

function NoClient() {
  const language = useLanguage()
  return (
    <p class="gui-v2-settings-note" role="status">
      {language.t("settings.providers.connected.empty")}
    </p>
  )
}

function LoadFailure(props: { onRetry: () => void }) {
  const language = useLanguage()
  return (
    <div class="gui-v2-settings-note" role="alert">
      {language.t("common.requestFailed")}
      <button type="button" class="gui-v2-settings-link" onClick={props.onRetry}>
        {language.t("common.retry")}
      </button>
    </div>
  )
}

// Whitelist the identification fields. URLs, keys and headers never leave the editor.
export type NewProviderDraft = { entry?: { providerID: string; name: string } }

export function ProvidersSection(props: {
  draft?: NewProviderDraft
  client?: OpencodeClient
  connectIntent: boolean
  onConnectHandled: () => void
}) {
  const language = useLanguage()
  const data = useProviderData(props)
  const [editing, setEditing] = createSignal<string | undefined>(props.draft?.entry && !props.connectIntent ? "new" : undefined)
  const [connecting, setConnecting] = createSignal<string | "select">()
  const [notice, setNotice] = createSignal<{ tone: "ok" | "warn"; text: string }>()
  const [disconnectState, setDisconnectState] = createStore<{ busy?: string; error?: string }>({})
  const rows = createMemo(() => providerRows(data.catalog(), data.config()))

  createEffect(() => {
    if (!props.connectIntent || data.state() !== "ready" || editing() || connecting()) return
    setConnecting("select")
    props.onConnectHandled()
  })

  const reset = () => {
    if (props.draft) props.draft.entry = undefined
    setEditing(undefined)
    setNotice(undefined)
  }

  const closeEditor = () => {
    setEditing(undefined)
    void data.load()
  }

  const refreshCatalog = () => {
    window.dispatchEvent(new Event("gui-v2:catalog-changed"))
    void data.load()
  }

  const connected = (name: string) => {
    setConnecting(undefined)
    setNotice({ tone: "ok", text: oauthT("connected", { provider: name }) })
    refreshCatalog()
  }

  const disconnect = async (row: { id: string; name: string; source?: string; editable: boolean }) => {
    const client = props.client
    if (!client || disconnectState.busy) return
    setDisconnectState({ busy: row.id, error: undefined })
    try {
      const mode = providerDisconnectMode({ source: row.source, declared: row.editable })
      if (mode === "config") {
        // disabled_providers is replaced as a whole by the server; merge into
        // the freshly read list instead of the snapshot this pane loaded.
        const latest = await readConfig(client)
        const next = withDisabledProvider(latest.disabled_providers, row.id)
        await client.global.config.update({ config: { disabled_providers: next } as Config }, { throwOnError: true })
      }
      if (mode === "credentials") {
        // auth.remove is idempotent for providers without credentials; the
        // dispose is what makes the running instance rebuild without them.
        const removed = await client.auth.remove({ providerID: row.id })
        if (removed.error) throw removed.error
        identityChanged()
        const disposed = await client.global.dispose()
        if (disposed.error) throw disposed.error
      }
      if (mode !== "environment") {
        setNotice({ tone: "ok", text: oauthT("disconnect.done", { provider: row.name }) })
        refreshCatalog()
      }
    } catch (cause) {
      setDisconnectState({
        error: oauthT("disconnect.failed", {
          provider: row.name,
          error: formatAuthError(cause, oauthT("request.failed")),
        }),
      })
    } finally {
      setDisconnectState("busy", undefined)
    }
  }

  return (
    <SettingsPanel
      title={language.t("settings.providers.section.connected")}
      slot="settings-providers"
      actions={
        <Show when={props.client && !editing() && !connecting()}>
          <div class="gui-v2-settings-provider-actions">
            <button
              type="button"
              class="gui-v2-settings-button"
              data-action="connect-provider"
              onClick={() => {
                setNotice(undefined)
                setConnecting("select")
              }}
            >
              <Icon name="plus-small" />
              {oauthT("connect.action")}
            </button>
            <button
              type="button"
              class="gui-v2-settings-button"
              data-action="add-provider"
              onClick={() => {
                setNotice(undefined)
                setEditing("new")
              }}
            >
              <Icon name="plus-small" />
              {language.t("provider.custom.title")}
            </button>
          </div>
        </Show>
      }
    >
      <Show when={notice()}>
        {(value) => (
          <p class="gui-v2-settings-note" data-tone={value().tone} role={value().tone === "warn" ? "alert" : "status"}>
            {value().text}
          </p>
        )}
      </Show>
      <Show when={disconnectState.error}>
        {(message) => (
          <p class="gui-v2-settings-note" data-tone="warn" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <Show when={props.client} fallback={<NoClient />}>
        <Show
          when={connecting()}
          fallback={
            <Show
              when={editing()}
              fallback={
                <Show
                  when={data.state() === "ready"}
                  fallback={
                    <Show
                      when={data.state() === "error"}
                      fallback={
                        <p class="gui-v2-settings-note" role="status">
                          {language.t("common.loading")}
                          {language.t("common.loading.ellipsis")}
                        </p>
                      }
                    >
                      <LoadFailure onRetry={() => void data.load()} />
                    </Show>
                  }
                >
                  <Show
                    when={rows().length}
                    fallback={
                      <p class="gui-v2-settings-note" role="status">
                        {language.t("settings.providers.connected.empty")}
                      </p>
                    }
                  >
                    <ul class="gui-v2-settings-provider-list">
                      <For each={rows()}>
                        {(row) => (
                          <li data-provider-id={row.id}>
                            <ProviderIcon id={row.id} class="gui-v2-settings-provider-icon" />
                            <span class="gui-v2-settings-provider-name">{row.name}</span>
                            <small data-v2-tooltip={language.t("dialog.model.section.models")}>{row.models.length}</small>
                            <Show when={row.editable}>
                              <button
                                type="button"
                                class="gui-v2-settings-link"
                                data-action="edit-provider"
                                onClick={() => {
                                  setNotice(undefined)
                                  setEditing(row.id)
                                }}
                              >
                                {language.t("common.edit")}
                              </button>
                            </Show>
                            <Show
                              when={
                                providerDisconnectMode({ source: row.source, declared: row.editable }) !== "environment"
                              }
                              fallback={
                                <small class="gui-v2-settings-oauth-environment">
                                  {oauthT("disconnect.environment")}
                                </small>
                              }
                            >
                              <button
                                type="button"
                                class="gui-v2-settings-link"
                                data-action="disconnect-provider"
                                disabled={disconnectState.busy === row.id}
                                onClick={() => void disconnect(row)}
                              >
                                {disconnectState.busy === row.id
                                  ? oauthT("disconnect.busy")
                                  : oauthT("disconnect.action")}
                              </button>
                            </Show>
                          </li>
                        )}
                      </For>
                    </ul>
                  </Show>
                </Show>
              }
            >
              {(target) => (
                <ProviderEditor
                  client={props.client!}
                  providerID={target() === "new" ? undefined : target()}
                  draft={target() === "new" ? props.draft : undefined}
                  rawConfig={data.config() ?? {}}
                  catalog={data.catalog()}
                  onCancel={reset}
                  onSaved={(name, shadowed) => {
                    setNotice({
                      tone: shadowed ? "warn" : "ok",
                      text: shadowed
                        ? `${language.t("provider.custom.save.saved", { provider: name })} ${language.t("provider.custom.save.shadowed.title")}. ${language.t("provider.custom.save.shadowed.description", { provider: name })}`
                        : language.t("provider.custom.save.saved", { provider: name }),
                    })
                    closeEditor()
                  }}
                />
              )}
            </Show>
          }
        >
          {(target) => (
            <Suspense fallback={<p role="status">{t("loading")}</p>}>
              <ProviderConnectOverlay
                client={props.client!}
                providerID={target() === "select" ? undefined : target()}
                onClose={() => setConnecting(undefined)}
                onConnected={connected}
              />
            </Suspense>
          )}
        </Show>
      </Show>
    </SettingsPanel>
  )
}

function ProviderEditor(props: {
  draft?: NewProviderDraft
  client: OpencodeClient
  providerID?: string
  rawConfig: RawConfig
  catalog?: ProviderCatalog
  onCancel: () => void
  onSaved: (name: string, shadowed: boolean) => void
}) {
  const language = useLanguage()
  const existing = () => (props.providerID ? props.rawConfig.provider?.[props.providerID] : undefined)
  const scratch = props.draft
  const [form, setForm] = createStore<FormState>({ ...initProviderForm(props.providerID, existing()), ...scratch?.entry })
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()

  const setField = (key: "providerID" | "name" | "baseURL" | "apiKey", value: string) => {
    setForm(key, value)
    if (scratch && (key === "providerID" || key === "name"))
      scratch.entry = { providerID: form.providerID, name: form.name }
    if (key !== "apiKey") setForm("err", key, undefined)
  }

  const setModel = (index: number, key: "id" | "name", value: string) => {
    batch(() => {
      setForm("models", index, key, value)
      setForm("models", index, "err", key, undefined)
    })
  }

  const setHeader = (index: number, key: "key" | "value", value: string) => {
    batch(() => {
      setForm("headers", index, key, value)
      setForm("headers", index, "err", key, undefined)
    })
  }

  const save = async (event: SubmitEvent) => {
    event.preventDefault()
    if (busy()) return
    const submitted = scratch?.entry
    const disabledProviders = props.rawConfig.disabled_providers ?? []
    const existingIDs = new Set([
      ...(props.catalog?.providers ?? []).map((provider) => provider.id),
      ...Object.keys(props.rawConfig.provider ?? {}),
    ])
    const prepared = prepareProviderForm(form, existing())
    const output = validateCustomProvider({
      form: prepared.form,
      t: language.t,
      disabledProviders,
      existingProviderIDs: existingIDs,
      editProviderID: props.providerID,
    })
    batch(() => {
      setForm("err", output.err)
      output.models.forEach((err, index) => setForm("models", index, "err", err))
      output.headers.forEach((err, index) => setForm("headers", index, "err", err))
    })
    if (!output.result) return
    const result = output.result
    setBusy(true)
    setError(undefined)
    try {
      // Secret handling follows V1: the key goes to auth.set only and is never
      // written to config, localStorage or a log line.
      if (result.key) {
        await props.client.auth.set({ providerID: result.providerID, auth: { type: "api", key: result.key } }, { throwOnError: true })
        identityChanged()
      }
      const payload = buildProviderSave({
        providerID: result.providerID,
        existing: existing(),
        config: result.config,
        disabledProviders,
        replacingKey: !!result.key,
        omitBaseURL: prepared.omitBaseURL,
      })
      await props.client.global.config.update({ config: payload as Config }, { throwOnError: true })
      // Same-window signal for the model picker: it re-reads the provider
      // catalog instead of guessing when a save has settled.
      window.dispatchEvent(new Event("gui-v2:catalog-changed"))
      if (scratch && scratch.entry === submitted) scratch.entry = undefined
      props.onSaved(result.name, savedKeyShadowedByConfig(existing(), result.key))
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form class="gui-v2-settings-provider-form" autocomplete="off" onSubmit={(event) => void save(event)}>
      <label class="gui-v2-settings-field">
        <span>{language.t("provider.custom.field.providerID.label")}</span>
        <input
          type="text"
          value={form.providerID}
          disabled={!!props.providerID}
          aria-invalid={!!form.err.providerID}
          placeholder={language.t("provider.custom.field.providerID.placeholder")}
          spellcheck={false}
          onInput={(event) => setField("providerID", event.currentTarget.value)}
        />
        <Show when={form.err.providerID}>
          <small role="alert">{form.err.providerID}</small>
        </Show>
      </label>
      <label class="gui-v2-settings-field">
        <span>{language.t("provider.custom.field.name.label")}</span>
        <input
          type="text"
          value={form.name}
          aria-invalid={!!form.err.name}
          placeholder={language.t("provider.custom.field.name.placeholder")}
          onInput={(event) => setField("name", event.currentTarget.value)}
        />
        <Show when={form.err.name}>
          <small role="alert">{form.err.name}</small>
        </Show>
      </label>
      <label class="gui-v2-settings-field">
        <span>{language.t("provider.custom.field.baseURL.label")}</span>
        <input
          type="url"
          value={form.baseURL}
          aria-invalid={!!form.err.baseURL}
          placeholder={language.t("provider.custom.field.baseURL.placeholder")}
          spellcheck={false}
          onInput={(event) => setField("baseURL", event.currentTarget.value)}
        />
        <Show when={form.err.baseURL}>
          <small role="alert">{form.err.baseURL}</small>
        </Show>
      </label>
      <label class="gui-v2-settings-field">
        <span>{language.t("provider.custom.field.apiKey.label")}</span>
        <input
          type="password"
          value={form.apiKey}
          placeholder={language.t("provider.custom.field.apiKey.placeholder")}
          autocomplete="off"
          spellcheck={false}
          onInput={(event) => setField("apiKey", event.currentTarget.value)}
        />
        <small>{language.t("provider.custom.field.apiKey.description")}</small>
      </label>

      <fieldset class="gui-v2-settings-models">
        <legend>{language.t("provider.custom.models.label")}</legend>
        <For each={form.models}>
          {(model, index) => (
            <div class="gui-v2-settings-pair" data-row={model.row}>
              <input
                type="text"
                aria-label={language.t("provider.custom.models.id.label")}
                value={model.id}
                placeholder={language.t("provider.custom.models.id.placeholder")}
                spellcheck={false}
                onInput={(event) => setModel(index(), "id", event.currentTarget.value)}
              />
              <input
                type="text"
                aria-label={language.t("provider.custom.models.name.label")}
                value={model.name}
                placeholder={language.t("provider.custom.models.name.placeholder")}
                onInput={(event) => setModel(index(), "name", event.currentTarget.value)}
              />
              <button
                type="button"
                class="gui-v2-settings-icon-button"
                aria-label={language.t("provider.custom.models.remove")}
                data-v2-tooltip={language.t("provider.custom.models.remove")}
                disabled={form.models.length <= 1}
                onClick={() =>
                  setForm(
                    "models",
                    produce((rows) => {
                      rows.splice(index(), 1)
                    }),
                  )
                }
              >
                <Icon name="trash" />
              </button>
              <Show when={model.err.id ?? model.err.name}>
                <small role="alert">{model.err.id ?? model.err.name}</small>
              </Show>
            </div>
          )}
        </For>
        <button
          type="button"
          class="gui-v2-settings-link"
          onClick={() =>
            setForm(
              "models",
              produce((rows) => {
                rows.push(modelRow())
              }),
            )
          }
        >
          {language.t("provider.custom.models.add")}
        </button>
      </fieldset>

      <fieldset class="gui-v2-settings-models">
        <legend>{language.t("provider.custom.headers.label")}</legend>
        <For each={form.headers}>
          {(header, index) => (
            <div class="gui-v2-settings-pair" data-row={header.row}>
              <input
                type="text"
                aria-label={language.t("provider.custom.headers.key.label")}
                value={header.key}
                placeholder={language.t("provider.custom.headers.key.placeholder")}
                spellcheck={false}
                onInput={(event) => setHeader(index(), "key", event.currentTarget.value)}
              />
              <input
                type="password"
                aria-label={language.t("provider.custom.headers.value.label")}
                value={header.value}
                placeholder={language.t("provider.custom.headers.value.placeholder")}
                autocomplete="off"
                spellcheck={false}
                onInput={(event) => setHeader(index(), "value", event.currentTarget.value)}
              />
              <button
                type="button"
                class="gui-v2-settings-icon-button"
                aria-label={language.t("provider.custom.headers.remove")}
                data-v2-tooltip={language.t("provider.custom.headers.remove")}
                disabled={form.headers.length <= 1}
                onClick={() =>
                  setForm(
                    "headers",
                    produce((rows) => {
                      rows.splice(index(), 1)
                    }),
                  )
                }
              >
                <Icon name="trash" />
              </button>
              <Show when={header.err.key ?? header.err.value}>
                <small role="alert">{header.err.key ?? header.err.value}</small>
              </Show>
            </div>
          )}
        </For>
        <button
          type="button"
          class="gui-v2-settings-link"
          onClick={() =>
            setForm(
              "headers",
              produce((rows) => {
                rows.push(headerRow())
              }),
            )
          }
        >
          {language.t("provider.custom.headers.add")}
        </button>
      </fieldset>

      <Show when={error()}>
        {(message) => (
          <p class="gui-v2-settings-note" data-tone="warn" role="alert">
            {message()}
          </p>
        )}
      </Show>

      <div class="gui-v2-settings-actions">
        <button type="button" class="gui-v2-settings-button" onClick={props.onCancel} disabled={busy()}>
          {language.t("common.cancel")}
        </button>
        <button type="submit" class="gui-v2-settings-button" data-tone="primary" disabled={busy()}>
          {busy() ? language.t("common.saving") : language.t("common.save")}
        </button>
      </div>
    </form>
  )
}

export function ModelsSection(props: { client?: OpencodeClient }) {
  const language = useLanguage()
  const data = useProviderData(props)
  const preferences = createModelPreferences()
  const groups = createMemo(() => {
    const catalog = data.catalog()
    if (!catalog) return []
    return catalog.providers
      .filter((provider) => provider?.id)
      .map((provider) => ({
        id: provider.id,
        name: provider.name || provider.id,
        models: Object.values(provider.models ?? {}).map((model) => {
          const value = model as { id?: string; name?: string }
          return { id: value.id ?? "", name: value.name || value.id || "" }
        }),
      }))
      .filter((group) => group.models.length)
      .sort((a, b) => a.name.localeCompare(b.name))
  })

  return (
    <SettingsPanel
      title={language.t("settings.models.title")}
      description={language.t("settings.modern.models.visibility.description")}
      slot="settings-models"
    >
      <Show when={props.client} fallback={<NoClient />}>
        <Show
          when={data.state() === "ready"}
          fallback={
            <Show
              when={data.state() === "error"}
              fallback={
                <p class="gui-v2-settings-note" role="status">
                  {language.t("common.loading")}
                  {language.t("common.loading.ellipsis")}
                </p>
              }
            >
              <LoadFailure onRetry={() => void data.load()} />
            </Show>
          }
        >
          <Show
            when={groups().length}
            fallback={
              <p class="gui-v2-settings-note" role="status">
                {language.t("settings.providers.connected.empty")}
              </p>
            }
          >
            <div class="gui-v2-settings-model-groups">
              <For each={groups()}>
                {(group) => (
                  <section class="gui-v2-settings-model-group" data-provider-id={group.id}>
                    <header>
                      <h3>
                        <span class="gui-v2-model-mark">
                          <ProviderIcon id={group.id} class="gui-v2-settings-provider-icon" />
                        </span>
                        {group.name}
                      </h3>
                      <span class="gui-v2-model-count">
                        {language.t("settings.modern.models.visibleCount", {
                          visible: group.models.filter((model) => preferences.visibility(group.id, model.id) !== "hide").length,
                          total: group.models.length,
                        })}
                      </span>
                    </header>
                    <div class="gui-v2-model-options">
                      <For each={group.models}>
                        {(model) => (
                          <label class="gui-v2-settings-check">
                            <span>{model.name || model.id}</span>
                            <SettingsSwitch
                              checked={preferences.visibility(group.id, model.id) !== "hide"}
                              disabled={!preferences.ready()}
                              onChange={(checked) => {
                                preferences.setVisibility(group.id, model.id, checked)
                                window.dispatchEvent(new Event("gui-v2:catalog-changed"))
                              }}
                            />
                          </label>
                        )}
                      </For>
                    </div>
                  </section>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </Show>
    </SettingsPanel>
  )
}
