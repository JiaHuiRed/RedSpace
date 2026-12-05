import type { Config, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ProviderIcon } from "@redcode-ai/ui/provider-icon"
import { batch, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createStore, produce } from "solid-js/store"
import { headerRow, modelRow, validateCustomProvider, type FormState } from "@/components/dialog-custom-provider-form"
import { useLanguage } from "@/context/language"
import { createModelPreferences } from "./workspace-settings-models"
import {
  buildProviderSave,
  initProviderForm,
  prepareProviderForm,
  providerRows,
  savedKeyShadowedByConfig,
  type ProviderCatalog,
  type RawConfig,
} from "./workspace-settings-provider-form"

type LoadState = "idle" | "loading" | "ready" | "error"

// Shared by the providers and models panes. Reads the same endpoints the V1
// settings pages read through server-sync, but straight from the SDK client the
// V2 shell already owns (no second event stream, no global store).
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
        client.global.config.get({ throwOnError: true }),
      ])
      if (disposed || current !== generation) return
      setCatalog((providers.data ?? undefined) as ProviderCatalog | undefined)
      setConfig((global.data ?? {}) as RawConfig)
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

export function ProvidersSection(props: {
  client?: OpencodeClient
  connectIntent: boolean
  onConnectHandled: () => void
}) {
  const language = useLanguage()
  const data = useProviderData(props)
  const [editing, setEditing] = createSignal<string | "new">()
  const [notice, setNotice] = createSignal<{ tone: "ok" | "warn"; text: string }>()
  const rows = createMemo(() => providerRows(data.catalog(), data.config()))

  createEffect(() => {
    if (!props.connectIntent || data.state() !== "ready" || editing()) return
    setEditing("new")
    props.onConnectHandled()
  })

  const reset = () => {
    setEditing(undefined)
    setNotice(undefined)
  }

  const closeEditor = () => {
    setEditing(undefined)
    void data.load()
  }

  return (
    <div class="gui-v2-settings-section" data-slot="settings-providers">
      <div class="gui-v2-settings-section-head">
        <h3>{language.t("settings.providers.section.connected")}</h3>
        <Show when={props.client && !editing()}>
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
        </Show>
      </div>
      <Show when={notice()}>
        {(value) => (
          <p class="gui-v2-settings-note" data-tone={value().tone} role={value().tone === "warn" ? "alert" : "status"}>
            {value().text}
          </p>
        )}
      </Show>
      <Show when={props.client} fallback={<NoClient />}>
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
                        <small title={language.t("dialog.model.section.models")}>{row.models.length}</small>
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
      </Show>
    </div>
  )
}

function ProviderEditor(props: {
  client: OpencodeClient
  providerID?: string
  rawConfig: RawConfig
  catalog?: ProviderCatalog
  onCancel: () => void
  onSaved: (name: string, shadowed: boolean) => void
}) {
  const language = useLanguage()
  const existing = () => (props.providerID ? props.rawConfig.provider?.[props.providerID] : undefined)
  const [form, setForm] = createStore<FormState>(initProviderForm(props.providerID, existing()))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()

  const setField = (key: "providerID" | "name" | "baseURL" | "apiKey", value: string) => {
    setForm(key, value)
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
        await props.client.auth.set({ providerID: result.providerID, auth: { type: "api", key: result.key } })
      }
      const payload = buildProviderSave({
        providerID: result.providerID,
        existing: existing(),
        config: result.config,
        disabledProviders,
        replacingKey: !!result.key,
        omitBaseURL: prepared.omitBaseURL,
      })
      await props.client.global.config.update({ config: payload as Config })
      // Same-window signal for the model picker: it re-reads the provider
      // catalog instead of guessing when a save has settled.
      window.dispatchEvent(new Event("gui-v2:catalog-changed"))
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
                title={language.t("provider.custom.models.remove")}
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
                title={language.t("provider.custom.headers.remove")}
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
    <div class="gui-v2-settings-section" data-slot="settings-models">
      <div class="gui-v2-settings-section-head">
        <h3>{language.t("settings.models.title")}</h3>
      </div>
      <p class="gui-v2-settings-note">{language.t("settings.modern.models.visibility.description")}</p>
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
                    <h4>
                      <ProviderIcon id={group.id} class="gui-v2-settings-provider-icon" />
                      {group.name}
                    </h4>
                    <For each={group.models}>
                      {(model) => (
                        <label class="gui-v2-settings-check">
                          <input
                            type="checkbox"
                            checked={preferences.visibility(group.id, model.id) !== "hide"}
                            disabled={!preferences.ready()}
                            onChange={(event) => {
                              preferences.setVisibility(group.id, model.id, event.currentTarget.checked)
                              // The persistent write is debounced by the shared
                              // store; the in-memory preference is already the
                              // new value, which is what the picker reads.
                              window.dispatchEvent(new Event("gui-v2:catalog-changed"))
                            }}
                          />
                          <span>{model.name || model.id}</span>
                        </label>
                      )}
                    </For>
                  </section>
                )}
              </For>
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  )
}
