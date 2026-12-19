import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import { deferSuggestion, sameSuggestionProvider } from "@redcode-ai/core/composer-suggestion-policy"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { readModelCatalog } from "./model-catalog"
import { createComposerNextStep, failureSuggestion, setSuggestionMode, suggestionMode, type Intent, type Turn } from "./composer-next-step"

test("a canceled optional model request stays invisible and is not retried when the draft clears", async () => {
  const pending = Promise.withResolvers<Intent>()
  const requested = Promise.withResolvers<AbortSignal>()
  const [available, setAvailable] = createSignal(true)
  const [tail, setTail] = createSignal<Turn | null | undefined>({ id: "hydrated-history" })
  let calls = 0
  const view = createRoot((dispose) => ({
    dispose,
    ...createComposerNextStep({
      tail,
      available,
      mode: async () => "model",
      rule: () => undefined,
      model: (_turn, signal) => {
        calls++
        requested.resolve(signal)
        return pending.promise
      },
    }),
  }))
  try {
    expect(view.text()).toBeUndefined()
    expect(calls).toBe(0)
    setTail({ id: "fresh-turn" })
    const signal = await requested.promise
    setAvailable(false)
    setAvailable(true)
    expect(signal.aborted).toBe(true)
    pending.resolve("verify")
    await pending.promise
    expect(view.text()).toBeUndefined()
    expect(calls).toBe(1)
  } finally {
    view.dispose()
  }
})

test("global settings readback is immediately visible to the next composer attempt", async () => {
  const client = { global: { config: { get: async () => ({ data: {} }) } } } as unknown as OpencodeClient
  expect(await suggestionMode(client)).toBe("rules")
  setSuggestionMode(client, "model")
  expect(await suggestionMode(client)).toBe("model")
  setSuggestionMode(client, "off")
  expect(await suggestionMode(client)).toBe("off")
})

test("a pass clears only its own target and multiple failures do not single out the last one", () => {
  const run = (path: string, pass = false) => ({
    id: path, messageID: "m", runner: "bun" as const, command: "bun test " + path,
    status: pass ? "passed" as const : "failed" as const,
    counts: { failed: pass ? 0 : 1 },
    failures: pass ? [] : [{ name: "example", path }],
  })
  const a = run("A.test.ts")
  const b = run("B.test.ts")
  expect(failureSuggestion([a, b])).toBeDefined()
  expect(failureSuggestion([a, b])).not.toContain("B.test.ts")
  expect(failureSuggestion([a, b, run("B.test.ts", true)])).toContain("A.test.ts")
  expect(failureSuggestion([a, run("A.test.ts", true)])).toBeUndefined()
  expect(failureSuggestion([a, { ...b, partial: true }])).toBeUndefined()
})

test("unavailable preferences cannot re-enable suggestions", async () => {
  const client = { global: { config: { get: () => Promise.reject(new Error("offline")) } } } as unknown as OpencodeClient
  expect(await suggestionMode(client)).toBe("off")
})

test("project-specific routes and explicit pause requests cannot trigger optional suggestions", () => {
  const global = { provider: { app: { options: { baseURL: "https://example.invalid" } } } }
  expect(sameSuggestionProvider("app", global, global)).toBe(true)
  expect(sameSuggestionProvider("app", global, {})).toBe(false)
  expect(sameSuggestionProvider("app", { ...global, plugin: ["local"] }, global)).toBe(false)
  expect(deferSuggestion("只做审查，不要改代码，也别跑测试")).toBe(true)
  expect(deferSuggestion("Please only review. Do not run tests.")).toBe(true)
  expect(deferSuggestion("修复并验证")).toBe(false)
})

test("the suggestion picker excludes project routes without hiding normal project models", async () => {
  const provider = (id: string) => ({
    id,
    name: id,
    source: "config",
    models: {
      mini: {
        id: "mini",
        name: "Mini",
        api: { npm: "@ai-sdk/openai" },
        capabilities: { input: { text: true }, output: { text: true } },
        cost: { input: 1, output: 1 },
      },
    },
  })
  const shared = { options: { baseURL: "https://shared.invalid" } }
  const local = { options: { baseURL: "https://project.invalid" } }
  const client = {
    config: {
      providers: async () => ({ data: { providers: ["shared", "project", "redirect"].map(provider), default: {} } }),
      get: async () => ({ data: { provider: { shared, project: local, redirect: local } } }),
    },
    global: { config: { get: async () => ({ data: { provider: { shared, redirect: shared } } }) } },
  } as unknown as OpencodeClient
  const normal = await readModelCatalog(client, "/project")
  const optional = await readModelCatalog(client, "/project", undefined, "composer-suggestion")
  expect(normal.models.map((model) => model.providerID)).toEqual(["shared", "project", "redirect"])
  expect(optional.providers.map((item) => item.id)).toEqual(["shared"])
  expect(optional.models.map((model) => model.providerID)).toEqual(["shared"])
})
