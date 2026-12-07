import { headerRow, mergeProviderOptions, modelRow, type FormState } from "@/components/dialog-custom-provider-form"

// Pure helpers around the real V1 custom-provider form/merge rules. The UI in
// workspace-settings-providers.tsx only supplies the V2 shell and SDK calls;
// validation, payload shape and "keep untouched fields" semantics stay in one
// place with the V1 dialog (dialog-custom-provider-form.ts).
export type ProviderConfig = Record<string, unknown>

export type RawConfig = {
  provider?: Record<string, ProviderConfig>
  disabled_providers?: string[]
}

export type ProviderCatalog = {
  providers: Array<{ id: string; name: string; models: Record<string, unknown>; source?: string }>
}

export type ProviderRow = {
  id: string
  name: string
  models: string[]
  // Runtime origin reported by /config/providers. "env" cannot be disconnected;
  // "config"/"custom"/"api" decide which write the V2 disconnect button performs.
  source?: string
  editable: boolean
}

// The validator requires a base URL. Native adapters declared through config
// (e.g. @ai-sdk/anthropic) may not have one; editing only their display name
// must still be possible without inventing a URL. This sentinel passes
// validation and is stripped again before the config write.
export const PRESERVED_BASE_URL = "https://redcode.invalid/preserve-base-url"

export function initProviderForm(providerID: string | undefined, config: ProviderConfig | undefined): FormState {
  const blank: FormState = {
    providerID: "",
    name: "",
    baseURL: "",
    apiKey: "",
    models: [modelRow()],
    headers: [headerRow()],
    err: {},
  }
  if (!providerID || !config) return blank
  const options = config.options as Record<string, unknown> | undefined
  const models = Object.entries((config.models as Record<string, Record<string, unknown>>) ?? {}).map(
    ([id, model]) => ({
      ...modelRow(),
      id,
      // A model without a saved name still needs a valid form row; the id is the
      // honest stand-in and buildProviderSave keeps the original "no name".
      name: (model.name as string) || id,
    }),
  )
  const headers = Object.entries((options?.headers as Record<string, string>) ?? {}).map(([key, value]) => ({
    ...headerRow(),
    key,
    value,
  }))
  return {
    providerID,
    name: (config.name as string) ?? providerID,
    baseURL: (options?.baseURL as string) ?? "",
    apiKey: "",
    models: models.length ? models : [modelRow()],
    headers: headers.length ? headers : [headerRow()],
    err: {},
  }
}

// Returns the form the validator should see plus whether the placeholder URL
// has to be removed from the saved payload. New providers and providers that
// already declare a base URL are untouched.
export function prepareProviderForm(form: FormState, existing: ProviderConfig | undefined) {
  const existingOptions = existing?.options as Record<string, unknown> | undefined
  const existingBaseURL = typeof existingOptions?.baseURL === "string" ? existingOptions.baseURL : ""
  if (!existing || existingBaseURL || form.baseURL.trim()) return { form, omitBaseURL: false }
  return { form: { ...form, baseURL: PRESERVED_BASE_URL }, omitBaseURL: true }
}

export function providerRows(catalog: ProviderCatalog | undefined, config: RawConfig | undefined): ProviderRow[] {
  if (!catalog) return []
  const declared = config?.provider ?? {}
  const disabled = new Set(config?.disabled_providers ?? [])
  return (
    catalog.providers
      .filter((provider) => provider?.id && !disabled.has(provider.id))
      // Mirror the V1 connected list: the built-in "redcode" provider only shows
      // up when its catalog carries priced models.
      .filter(
        (provider) =>
          provider.id !== "redcode" ||
          Object.values(provider.models ?? {}).some((model) => !!(model as { cost?: { input?: number } })?.cost?.input),
      )
      .map((provider) => ({
        id: provider.id,
        name: provider.name || provider.id,
        models: Object.keys(provider.models ?? {}),
        source: typeof provider.source === "string" ? provider.source : undefined,
        editable: Object.hasOwn(declared, provider.id),
      }))
      .sort((a, b) => a.name.localeCompare(b.name))
  )
}

// Mirrors DialogCustomProvider.saveMutation: spread the existing provider
// block first so fields this form never renders (limits, flags, adapter, ...)
// are preserved. Two V1 hazards are narrowed for the V2 edit flow:
//   · the existing adapter wins over the form's OpenAI-compatible default;
//   · a newly entered key is the only reason to drop a config-level apiKey
//     placeholder (env-style auth keeps working when the key field is empty).
export function buildProviderSave(input: {
  providerID: string
  existing: ProviderConfig | undefined
  config: {
    npm: string
    name: string
    env?: string[]
    options: Record<string, unknown>
    models: Record<string, { name: string }>
  }
  disabledProviders: readonly string[]
  replacingKey?: boolean
  omitBaseURL?: boolean
}) {
  const existing = input.existing
  const existingOptions = (existing?.options as Record<string, unknown> | undefined) ?? {}
  const existingModels = (existing?.models as Record<string, Record<string, unknown>> | undefined) ?? {}
  const formOptions = { ...input.config.options }
  if (input.omitBaseURL) delete formOptions.baseURL
  // mergeProviderOptions is the V1 rule for "key goes through auth.set": it
  // drops the stale literal apiKey. Without a new key there is nothing to
  // suppress, so keep placeholders/env declarations intact.
  const options = input.replacingKey
    ? mergeProviderOptions(existingOptions, formOptions)
    : { ...existingOptions, ...formOptions }
  const npm = typeof existing?.npm === "string" && existing.npm.trim() ? existing.npm : input.config.npm
  return {
    provider: {
      [input.providerID]: {
        ...existing,
        ...input.config,
        npm,
        options,
        models: Object.fromEntries(
          Object.entries(input.config.models).map(([id, model]) => {
            const current = existingModels[id] ?? {}
            const savedName = typeof current.name === "string" ? current.name : ""
            // The form used the id as a stand-in name. Writing that back where
            // the config had no name would mutate unrelated configuration.
            const keepNoName = !savedName && model.name === id
            return [id, { ...current, ...(keepNoName ? {} : { name: model.name }) }]
          }),
        ),
      },
    },
    disabled_providers: input.disabledProviders.filter((id) => id !== input.providerID),
  }
}

export function savedKeyShadowedByConfig(existing: ProviderConfig | undefined, key: string | undefined) {
  const options = existing?.options as Record<string, unknown> | undefined
  const configKey = options?.apiKey
  return !!key && typeof configKey === "string" && configKey !== ""
}

// Port of the V1 disconnect rule (components/settings-provider-actions.ts and
// settings-providers.tsx): environment credentials have no user-facing removal;
// a provider declared in the global config disappears by writing
// disabled_providers; everything else is pure stored credentials and needs
// auth.remove + a global dispose so the instance rebuilds.
export type ProviderDisconnectMode = "environment" | "config" | "credentials"

export function providerDisconnectMode(input: { source?: string; declared: boolean }): ProviderDisconnectMode {
  if (input.source === "env") return "environment"
  return input.declared ? "config" : "credentials"
}

// disabled_providers is replaced as a whole by the server, so merge into the
// freshly read list instead of whatever snapshot the pane loaded earlier.
export function withDisabledProvider(current: readonly string[] | undefined, providerID: string): string[] {
  const list = current ?? []
  if (list.includes(providerID)) return [...list]
  return [...list, providerID]
}
