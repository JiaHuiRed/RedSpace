import { expect, test } from "bun:test"
import { validateCustomProvider } from "@/components/dialog-custom-provider-form"
import {
  buildProviderSave,
  initProviderForm,
  prepareProviderForm,
  providerDisconnectMode,
  providerRows,
  withDisabledProvider,
} from "./workspace-settings-provider-form"

// Pure payload/validation tests for the V2 providers pane. They pin the
// properties that must not regress: untouched provider fields survive an edit,
// native adapters keep their npm, and the API key never enters the config
// payload.

const t = (key: string) => key

const catalog = {
  providers: [
    { id: "custom-a", name: "Custom A", models: { "model-a": { name: "A" } }, source: "config" },
    { id: "openai", name: "OpenAI", models: { gpt: { name: "GPT" } }, source: "env" },
  ],
}

const existing = {
  name: "Old name",
  npm: "@ai-sdk/openai-compatible",
  options: { baseURL: "https://old.example/v1", apiKey: "old-secret", headers: { "x-team": "red" } },
  models: { "model-a": { name: "Old A", cost: { input: 1 } } },
  limit: { context: 128000 },
}

function form(overrides: Partial<Record<string, string>> = {}) {
  return {
    providerID: "custom-a",
    name: "Custom A",
    baseURL: "https://new.example/v1",
    apiKey: "",
    models: [{ row: "r1", id: "model-a", name: "A", err: {} }],
    headers: [{ row: "r2", key: "", value: "", err: {} }],
    err: {},
    ...overrides,
  }
}

test("editing a provider preserves fields the V2 form does not render", () => {
  const output = validateCustomProvider({
    form: form({ apiKey: "sk-new" }),
    t,
    disabledProviders: [],
    existingProviderIDs: new Set(["custom-a", "openai"]),
    editProviderID: "custom-a",
  })
  expect(output.result).toBeDefined()

  const payload = buildProviderSave({
    providerID: "custom-a",
    existing,
    config: output.result!.config,
    disabledProviders: ["other"],
    replacingKey: true,
  })
  const saved = payload.provider["custom-a"] as Record<string, unknown>
  expect(saved.limit).toEqual({ context: 128000 })
  expect((saved.options as Record<string, unknown>).headers).toEqual({ "x-team": "red" })
  // A newly entered key goes through auth.set and is dropped from config.
  expect((saved.options as Record<string, unknown>).apiKey).toBeUndefined()
  // Existing model metadata survives; the edited name wins.
  expect(saved.models).toEqual({ "model-a": { name: "A", cost: { input: 1 } } })
  // Only this provider is removed from the disabled list.
  expect(payload.disabled_providers).toEqual(["other"])
})

test("editing a native adapter keeps its npm, env placeholder and model extras", () => {
  const nativeConfig = {
    name: "Anthropic",
    npm: "@ai-sdk/anthropic",
    env: ["ANTHROPIC_API_KEY"],
    options: { apiKey: "{env:ANTHROPIC_API_KEY}", headers: { "x-api-key": "{env:ANTHROPIC_API_KEY}" } },
    models: { "claude-sonnet": { cost: { input: 3 }, limit: { context: 200000 } } },
  }
  const current = initProviderForm("anthropic", nativeConfig)
  // Only the display name changes; the form has no base URL to enter.
  current.name = "My Anthropic"
  const prepared = prepareProviderForm(current, nativeConfig)
  expect(prepared.omitBaseURL).toBe(true)

  const output = validateCustomProvider({
    form: prepared.form,
    t,
    disabledProviders: [],
    existingProviderIDs: new Set(["anthropic"]),
    editProviderID: "anthropic",
  })
  expect(output.result).toBeDefined()

  const payload = buildProviderSave({
    providerID: "anthropic",
    existing: nativeConfig,
    config: output.result!.config,
    disabledProviders: [],
    replacingKey: false,
    omitBaseURL: prepared.omitBaseURL,
  })
  const saved = payload.provider.anthropic as Record<string, unknown>
  expect(saved.npm).toBe("@ai-sdk/anthropic")
  expect(saved.env).toEqual(["ANTHROPIC_API_KEY"])
  // Empty key field means "unchanged", not "delete the env placeholder".
  expect((saved.options as Record<string, unknown>).apiKey).toBe("{env:ANTHROPIC_API_KEY}")
  expect((saved.options as Record<string, unknown>).baseURL).toBeUndefined()
  // Model extras survive, and the id stand-in is not written as a name.
  expect(saved.models).toEqual({ "claude-sonnet": { cost: { input: 3 }, limit: { context: 200000 } } })
})

test("a new provider does not reuse another provider's id and keeps env keys out of the key field", () => {
  const output = validateCustomProvider({
    form: form({ providerID: "custom-b", name: "Custom B", apiKey: "{env:MY_KEY}" }),
    t,
    disabledProviders: [],
    existingProviderIDs: new Set(["custom-a", "openai"]),
    editProviderID: undefined,
  })
  expect(output.result).toBeDefined()
  const payload = buildProviderSave({
    providerID: "custom-b",
    existing: undefined,
    config: output.result!.config,
    disabledProviders: [],
  })
  expect(payload.provider["custom-b"]).toMatchObject({
    env: ["MY_KEY"],
    options: { baseURL: "https://new.example/v1" },
  })
  expect(output.result!.key).toBeUndefined()

  const duplicate = validateCustomProvider({
    form: form({ providerID: "openai", name: "Dup" }),
    t,
    disabledProviders: [],
    existingProviderIDs: new Set(["custom-a", "openai"]),
  })
  expect(duplicate.result).toBeUndefined()
  expect(duplicate.err.providerID).toBe("provider.custom.error.providerID.exists")
})

test("provider rows mark only config-declared providers editable", () => {
  expect(providerRows(catalog, { provider: { "custom-a": existing }, disabled_providers: [] })).toEqual([
    { id: "custom-a", name: "Custom A", models: ["model-a"], source: "config", editable: true },
    { id: "openai", name: "OpenAI", models: ["gpt"], source: "env", editable: false },
  ])
  // Disabled providers stay hidden without touching other rows.
  expect(providerRows(catalog, { disabled_providers: ["openai"] }).map((row) => row.id)).toEqual(["custom-a"])
})

test("disconnect mode never touches environment credentials and prefers config disable", () => {
  expect(providerDisconnectMode({ source: "env", declared: true })).toBe("environment")
  expect(providerDisconnectMode({ source: "env", declared: false })).toBe("environment")
  expect(providerDisconnectMode({ source: "config", declared: true })).toBe("config")
  expect(providerDisconnectMode({ source: "custom", declared: true })).toBe("config")
  expect(providerDisconnectMode({ source: "api", declared: true })).toBe("config")
  expect(providerDisconnectMode({ source: "api", declared: false })).toBe("credentials")
  expect(providerDisconnectMode({ source: "custom", declared: false })).toBe("credentials")
  expect(providerDisconnectMode({ source: undefined, declared: false })).toBe("credentials")
})

test("disabled_providers is appended without dropping existing entries or duplicating", () => {
  expect(withDisabledProvider(undefined, "anthropic")).toEqual(["anthropic"])
  expect(withDisabledProvider([], "openai")).toEqual(["openai"])
  expect(withDisabledProvider(["anthropic"], "openai")).toEqual(["anthropic", "openai"])
  expect(withDisabledProvider(["anthropic", "openai"], "openai")).toEqual(["anthropic", "openai"])
})

test("the form initializes from the stored config without exposing the saved key", () => {
  const initialized = initProviderForm("custom-a", existing)
  expect(initialized.providerID).toBe("custom-a")
  expect(initialized.name).toBe("Old name")
  expect(initialized.baseURL).toBe("https://old.example/v1")
  expect(initialized.apiKey).toBe("")
  expect(initialized.models[0]).toMatchObject({ id: "model-a", name: "Old A" })
  expect(initialized.headers[0]).toMatchObject({ key: "x-team", value: "red" })
})
