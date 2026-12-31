import { afterEach, expect, test } from "bun:test"
import type { OpencodeClient, ProviderAuthAuthorization, ProviderAuthMethod } from "@redcode-ai/sdk/v2/client"
import type { JSX } from "solid-js"
import { render } from "solid-js/web"
import { LanguageProvider } from "@/context/language"
import { PlatformProvider } from "@/context/platform"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import {
  authorizationCode,
  formatAuthError,
  nextPromptIndex,
  promptMatches,
  providerAuthMethods,
} from "./workspace-settings-oauth"
import { ProviderConnectOverlay } from "./workspace-settings-oauth-panel"
import { ProvidersSection } from "./workspace-settings-providers"

// V2 provider connect/disconnect: prompt traversal and error extraction are
// unit tested directly; the OAuth phases run against a fake SDK client so the
// authorize -> callback -> catalog refresh order and the callback error path stay put.

const cleanups: Array<() => void> = []

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  localStorage.clear()
})

async function waitFor(check: () => boolean, label: string, timeout = 3000) {
  const limit = Date.now() + timeout
  while (!check()) {
    if (Date.now() >= limit) throw new Error(`timed out waiting for ${label}`)
    await Bun.sleep(5)
  }
}

function mount(ui: () => JSX.Element) {
  cleanups.push(render(ui, document.body))
}

function typeInto(input: HTMLInputElement, value: string) {
  input.value = value
  input.dispatchEvent(new InputEvent("input", { bubbles: true, data: value, inputType: "insertText" }))
}

test("prompt matching and traversal follow the V1 when/op rules", () => {
  const prompts: NonNullable<ProviderAuthMethod["prompts"]> = [
    { type: "text", key: "workspace", message: "Workspace" },
    { type: "text", key: "region", message: "Region" },
    { type: "text", key: "token", message: "Token", when: { key: "region", op: "eq", value: "eu" } },
    { type: "text", key: "fallback", message: "Fallback", when: { key: "region", op: "neq", value: "eu" } },
  ]
  expect(promptMatches(prompts[0], {})).toBe(true)
  expect(promptMatches(prompts[2], { region: "eu" })).toBe(true)
  expect(promptMatches(prompts[2], { region: "us" })).toBe(false)
  expect(promptMatches(prompts[2], {})).toBe(false)
  expect(promptMatches(prompts[3], { region: "us" })).toBe(true)
  expect(nextPromptIndex(prompts, {}, 0)).toBe(0)
  expect(nextPromptIndex(prompts, { region: "eu" }, 2)).toBe(2)
  expect(nextPromptIndex(prompts, { region: "us" }, 2)).toBe(3)
  expect(nextPromptIndex(prompts, { region: "eu" }, 4)).toBe(-1)
})

test("auth methods fall back to a single API-key method", () => {
  const api: ProviderAuthMethod = { type: "api", label: "API key" }
  expect(providerAuthMethods({ p: [api] }, "p", "API key")).toEqual([api])
  expect(providerAuthMethods({}, "p", "API key")).toEqual([{ type: "api", label: "API key" }])
  expect(providerAuthMethods(undefined, "p", "API key")).toEqual([{ type: "api", label: "API key" }])
})

test("the auto flow reads the confirmation code out of the instructions", () => {
  expect(authorizationCode({ url: "u", method: "auto", instructions: "Code: ABCD-1234" })).toBe("ABCD-1234")
  expect(authorizationCode({ url: "u", method: "auto", instructions: "ABCD-1234" })).toBe("ABCD-1234")
  expect(authorizationCode(undefined)).toBe("")
})

test("auth errors use the most specific SDK message", () => {
  expect(formatAuthError({ data: { message: "denied" } }, "fallback")).toBe("denied")
  expect(formatAuthError({ error: { data: { message: "nested" } } }, "fallback")).toBe("nested")
  expect(formatAuthError({ message: "plain" }, "fallback")).toBe("plain")
  expect(formatAuthError(new Error("boom"), "fallback")).toBe("boom")
  expect(formatAuthError("text", "fallback")).toBe("text")
  expect(formatAuthError({}, "fallback")).toBe("fallback")
})

type OauthOptions = {
  methods?: Record<string, ProviderAuthMethod[]>
  authorization?: ProviderAuthAuthorization
  callback?: () => { data?: boolean; error?: unknown }
  list?: { all: Array<{ id: string; name: string }>; connected: string[] }
}

function oauthClient(options: OauthOptions = {}) {
  const calls = {
    list: 0,
    auth: 0,
    authorize: [] as Array<{ providerID: string; method: number; inputs?: Record<string, string> }>,
    callback: [] as Array<{ providerID: string; method: number; code?: string }>,
    dispose: 0,
    authSet: [] as Array<{
      providerID: string
      auth: { type: "api"; key: string; metadata?: Record<string, string> }
    }>,
  }
  const client = {
    provider: {
      list: async () => {
        calls.list++
        return { data: options.list ?? { all: [{ id: "test-oauth", name: "Test OAuth" }], connected: [] } }
      },
      auth: async () => {
        calls.auth++
        return { data: options.methods ?? { "test-oauth": [{ type: "oauth", label: "Login" }] } }
      },
      oauth: {
        authorize: async (params: { providerID: string; method: number; inputs?: Record<string, string> }) => {
          calls.authorize.push(params)
          return {
            data: options.authorization ?? {
              url: "https://example.test/auth",
              method: "auto" as const,
              instructions: "Enter code: ABCD-1234",
            },
          }
        },
        callback: async (params: { providerID: string; method: number; code?: string }) => {
          calls.callback.push(params)
          return options.callback ? options.callback() : { data: true }
        },
      },
    },
    global: {
      dispose: async () => {
        calls.dispose++
        return { data: true }
      },
    },
    auth: {
      set: async (params: {
        providerID: string
        auth: { type: "api"; key: string; metadata?: Record<string, string> }
      }) => {
        calls.authSet.push(params)
        return { data: true }
      },
    },
  }
  return { client: client as unknown as OpencodeClient, calls }
}

function overlay(client: OpencodeClient, onConnected: (name: string) => void = () => {}) {
  mount(() => (
    <ProviderConnectOverlay client={client} providerID="test-oauth" onClose={() => {}} onConnected={onConnected} />
  ))
}

test("auto OAuth authorizes, calls back immediately, and refreshes the catalog without disposing workspaces", async () => {
  const { client, calls } = oauthClient()
  let connected: string | undefined
  overlay(client, (name) => {
    connected = name
  })
  await waitFor(() => connected !== undefined, "auto callback")
  expect(calls.auth).toBe(1)
  expect(calls.authorize).toEqual([{ providerID: "test-oauth", method: 0 }])
  expect(calls.callback).toEqual([{ providerID: "test-oauth", method: 0 }])
  expect(connected).toBe("Test OAuth")
  await Bun.sleep(20)
  expect(calls.dispose).toBe(0)
})

test("code OAuth waits for the pasted code before calling back", async () => {
  const { client, calls } = oauthClient({
    authorization: { url: "https://example.test/auth", method: "code", instructions: "Paste the code" },
  })
  overlay(client)
  await waitFor(() => !!document.querySelector('[data-action="oauth-submit-code"]'), "code view")
  expect(calls.callback).toEqual([])

  const form = document.querySelector<HTMLFormElement>(".gui-v2-settings-oauth-form")!
  const input = form.querySelector<HTMLInputElement>('input[type="text"]')!
  typeInto(input, "  abcd-1234  ")
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))

  await waitFor(() => calls.callback.length === 1, "code callback")
  expect(calls.dispose).toBe(0)
  expect(calls.callback).toEqual([{ providerID: "test-oauth", method: 0, code: "abcd-1234" }])
})

test("a callback error is surfaced and does not dispose the instance", async () => {
  const { client, calls } = oauthClient({
    callback: () => ({ error: { data: { message: "Access denied" } } }),
  })
  overlay(client)
  await waitFor(
    () => document.querySelector('[role="alert"]')?.textContent?.includes("Access denied") === true,
    "callback error",
  )
  expect(calls.dispose).toBe(0)
})

test("prompts run in order and skip when conditions are false", async () => {
  const prompts: NonNullable<ProviderAuthMethod["prompts"]> = [
    { type: "text", key: "workspace", message: "Workspace" },
    {
      type: "select",
      key: "region",
      message: "Region",
      options: [
        { label: "EU", value: "eu" },
        { label: "US", value: "us" },
      ],
    },
    { type: "text", key: "token", message: "EU token", when: { key: "region", op: "eq", value: "eu" } },
  ]
  const { client, calls } = oauthClient({
    methods: { "test-oauth": [{ type: "oauth", label: "Login", prompts }] },
    authorization: { url: "https://example.test/auth", method: "code", instructions: "Paste" },
  })
  overlay(client)
  await waitFor(() => !!document.querySelector('[data-action="oauth-continue"]'), "workspace prompt")

  const form = document.querySelector<HTMLFormElement>(".gui-v2-settings-oauth-form")!
  typeInto(form.querySelector<HTMLInputElement>('input[type="text"]')!, "acme")
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))

  await waitFor(() => document.querySelectorAll('[data-action="oauth-prompt-option"]').length === 2, "region options")
  // Choosing US skips the EU-only token prompt.
  document.querySelectorAll<HTMLButtonElement>('[data-action="oauth-prompt-option"]')[1]!.click()
  await waitFor(() => calls.authorize.length === 1, "authorize after prompts")
  expect(calls.authorize[0]!.inputs).toEqual({ workspace: "acme", region: "us" })
})

test("providers without auth methods fall back to the API key form", async () => {
  const { client, calls } = oauthClient({ methods: {} })
  overlay(client)
  await waitFor(() => !!document.querySelector('[data-action="oauth-save-key"]'), "api key form")

  const form = document.querySelector<HTMLFormElement>(".gui-v2-settings-oauth-form")!
  typeInto(form.querySelector<HTMLInputElement>('input[type="password"]')!, "sk-test")
  form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }))

  await waitFor(() => calls.authSet.length === 1, "API key set")
  expect(calls.dispose).toBe(0)
  expect(calls.authSet).toEqual([{ providerID: "test-oauth", auth: { type: "api", key: "sk-test" } }])
})

test("the picker hides connected providers and filters the directory", async () => {
  const { client } = oauthClient({
    list: {
      all: [
        { id: "anthropic", name: "Anthropic" },
        { id: "openai", name: "OpenAI" },
      ],
      connected: ["openai"],
    },
  })
  mount(() => <ProviderConnectOverlay client={client} onClose={() => {}} onConnected={() => {}} />)
  await waitFor(() => document.querySelectorAll("[data-provider-id]").length === 1, "picker directory")
  expect(document.querySelector("[data-provider-id]")?.getAttribute("data-provider-id")).toBe("anthropic")

  const search = document.querySelector<HTMLInputElement>('[data-slot="settings-provider-connect"] input')!
  typeInto(search, "zzz")
  await waitFor(() => document.querySelectorAll("[data-provider-id]").length === 0, "empty filter")
  typeInto(search, "anth")
  await waitFor(() => document.querySelectorAll("[data-provider-id]").length === 1, "filtered match")
  expect(document.querySelector("[data-provider-id]")?.getAttribute("data-provider-id")).toBe("anthropic")
})

function providersClient() {
  const calls = {
    providers: 0,
    remove: [] as string[],
    dispose: 0,
    update: [] as Array<Record<string, unknown>>,
  }
  const catalog = {
    providers: [
      { id: "cred", name: "Credential Only", source: "api", models: { m: { name: "M" } } },
      { id: "declared", name: "Declared", source: "config", models: { m: { name: "M" } } },
      { id: "env", name: "Env Provider", source: "env", models: { m: { name: "M" } } },
    ],
  }
  const client = {
    config: {
      providers: async () => {
        calls.providers++
        return { data: catalog }
      },
    },
    provider: {
      list: async () => ({ data: { all: [{ id: "free", name: "Free Provider" }], connected: [] } }),
    },
    global: {
      config: {
        get: async () => ({ data: { provider: { declared: { name: "Declared" } }, disabled_providers: ["old"] } }),
        update: async (params: { config: Record<string, unknown> }) => {
          calls.update.push(params.config)
          return { data: params.config }
        },
      },
      dispose: async () => {
        calls.dispose++
        return { data: true }
      },
    },
    auth: {
      remove: async (params: { providerID: string }) => {
        calls.remove.push(params.providerID)
        return { data: true }
      },
    },
  }
  return { client: client as unknown as OpencodeClient, calls }
}

test("connectIntent opens the OAuth provider picker", async () => {
  const { client } = providersClient()
  let handled = 0
  mount(() => (
    <PlatformProvider value={workspaceSettingsPlatform()}>
      <LanguageProvider locale="en">
        <ProvidersSection client={client} connectIntent={true} onConnectHandled={() => handled++} />
      </LanguageProvider>
    </PlatformProvider>
  ))
  await waitFor(() => !!document.querySelector('[data-slot="settings-provider-connect"]'), "connect overlay")
  await waitFor(() => handled === 1, "connect intent consumed")
  await waitFor(
    () => !!document.querySelector('[data-slot="settings-provider-connect"] [data-action="connect-provider-option"]'),
    "picker options",
  )
})

test("disconnect removes credentials for auth-only providers and disables config providers", async () => {
  const { client, calls } = providersClient()
  mount(() => (
    <PlatformProvider value={workspaceSettingsPlatform()}>
      <LanguageProvider locale="en">
        <ProvidersSection client={client} connectIntent={false} onConnectHandled={() => {}} />
      </LanguageProvider>
    </PlatformProvider>
  ))
  await waitFor(() => !!document.querySelector('[data-provider-id="cred"]'), "provider rows")

  let events = 0
  const listener = () => events++
  window.addEventListener("gui-v2:catalog-changed", listener)
  cleanups.push(() => window.removeEventListener("gui-v2:catalog-changed", listener))

  document.querySelector<HTMLButtonElement>('[data-provider-id="cred"] [data-action="disconnect-provider"]')!.click()
  await waitFor(() => calls.remove.length === 1 && events > 0, "credential disconnect")
  expect(calls.remove).toEqual(["cred"])
  expect(calls.update).toEqual([])
  expect(events).toBeGreaterThan(0)
  await waitFor(() => calls.providers >= 2, "reload after disconnect")

  await waitFor(() => !!document.querySelector('[data-provider-id="declared"]'), "rows after reload")
  document
    .querySelector<HTMLButtonElement>('[data-provider-id="declared"] [data-action="disconnect-provider"]')!
    .click()
  await waitFor(() => calls.update.length === 1, "config disable")
  expect(calls.update[0]).toEqual({ disabled_providers: ["old", "declared"] })
  expect(calls.dispose).toBe(0)

  expect(document.querySelector('[data-provider-id="env"] [data-action="disconnect-provider"]')).toBeNull()
  expect(document.querySelector('[data-provider-id="env"]')?.textContent).toContain("environment variables")
})
