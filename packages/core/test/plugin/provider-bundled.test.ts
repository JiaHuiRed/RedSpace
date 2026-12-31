import * as cohere from "@ai-sdk/cohere"
import * as deepinfra from "@ai-sdk/deepinfra"
import { AISDK } from "@redcode-ai/core/aisdk"
import { ModelV2 } from "@redcode-ai/core/model"
import { PluginV2 } from "@redcode-ai/core/plugin"
import { AlibabaPlugin } from "@redcode-ai/core/plugin/provider/alibaba"
import { CoherePlugin } from "@redcode-ai/core/plugin/provider/cohere"
import { DeepInfraPlugin } from "@redcode-ai/core/plugin/provider/deepinfra"
import { GooglePlugin } from "@redcode-ai/core/plugin/provider/google"
import { GroqPlugin } from "@redcode-ai/core/plugin/provider/groq"
import { MistralPlugin } from "@redcode-ai/core/plugin/provider/mistral"
import { PerplexityPlugin } from "@redcode-ai/core/plugin/provider/perplexity"
import { TogetherAIPlugin } from "@redcode-ai/core/plugin/provider/togetherai"
import { VenicePlugin } from "@redcode-ai/core/plugin/provider/venice"
import { expect, spyOn } from "bun:test"
import { Layer } from "effect"
import { testEffect } from "../lib/effect"
import { fakeSelectorSdk, model } from "./provider-helper"

const it = testEffect(AISDK.layer.pipe(Layer.provideMerge(PluginV2.defaultLayer)))

// Only providers that delegate model selection to AISDK.language belong here.
const providers = [
  { plugin: AlibabaPlugin, apiID: "qwen-plus", provider: "alibaba.chat" },
  { plugin: CoherePlugin, apiID: "command-r-plus", provider: "cohere.chat" },
  { plugin: DeepInfraPlugin, apiID: "meta-llama/Llama-3.3-70B-Instruct", provider: "deepinfra.chat" },
  { plugin: GooglePlugin, apiID: "gemini-api", provider: "google", custom: "custom-google" },
  { plugin: GroqPlugin, apiID: "llama-api", provider: "groq.chat" },
  { plugin: MistralPlugin, apiID: "mistral-large", provider: "mistral.chat" },
  { plugin: PerplexityPlugin, apiID: "sonar", provider: "perplexity" },
  { plugin: TogetherAIPlugin, apiID: "meta-llama/Llama-3.3-70B-Instruct-Turbo", provider: "togetherai.chat" },
  { plugin: VenicePlugin, apiID: "model", provider: "venice.chat", custom: "custom-venice.chat" },
]

const similarPackages: Record<string, string[]> = {
  deepinfra: ["unmatched-package", "@ai-sdk/deepinfra-compatible", "file:///tmp/@ai-sdk/deepinfra-provider.js"],
  google: ["@ai-sdk/google-vertex"],
  groq: ["@ai-sdk/openai-compatible", "@ai-sdk/groq/compat"],
  perplexity: ["@ai-sdk/perplexity-compatible"],
  togetherai: ["file:///tmp/@ai-sdk/togetherai-provider.js"],
  venice: ["file:///tmp/venice-ai-sdk-provider.js", "@ai-sdk/openai-compatible"],
}

for (const { plugin, apiID, provider, custom } of providers) {
  const id = plugin.id
  const pkg = id === "venice" ? "venice-ai-sdk-provider" : `@ai-sdk/${id}`

  it.effect(`${id} only handles the exact package ${pkg}`, function* () {
    const plugins = yield* PluginV2.Service
    yield* plugins.add(plugin)
    for (const name of similarPackages[id] ?? ["@ai-sdk/openai-compatible"]) {
      const input = { model: model(id, apiID), package: name, options: { name: id } }
      expect((yield* plugins.trigger("aisdk.sdk", input, {})).sdk, name).toBeUndefined()
    }
  })

  it.effect(`${id} leaves language selection to AISDK`, function* () {
    const plugins = yield* PluginV2.Service
    yield* plugins.add(plugin)
    const calls: string[] = []
    const input = { model: model(id, apiID), sdk: fakeSelectorSdk(calls), options: {} }
    const result = yield* plugins.trigger("aisdk.language", input, {})
    expect(result.language).toBeUndefined()
    expect(calls).toEqual([])
  })

  it.effect(`${id} resolves aliases through the bundled SDK for default and custom IDs`, function* () {
    const plugins = yield* PluginV2.Service
    const aisdk = yield* AISDK.Service
    yield* plugins.add(plugin)

    // These SDKs report fixed provider names, so inspect the actual factory arguments too.
    using factory =
      id === "cohere"
        ? spyOn(cohere, "createCohere")
        : id === "deepinfra"
          ? spyOn(deepinfra, "createDeepInfra")
          : undefined
    const baseURL = `https://${id}.example`
    for (const providerID of [id, `custom-${id}`]) {
      const language = yield* aisdk.language(
        model(providerID, "alias", {
          apiID: ModelV2.ID.make(apiID),
          endpoint: { type: "aisdk", package: pkg, url: baseURL },
          options: { headers: {}, body: {}, aisdk: { provider: { apiKey: "test" }, request: {} } },
        }),
      )
      expect(language.modelId, providerID).toBe(apiID)
      expect(language.provider, providerID).toBe(providerID === id ? provider : (custom ?? provider))
      if (factory) expect(factory.mock.calls.at(-1)?.[0]).toMatchObject({ name: providerID, apiKey: "test", baseURL })
    }
  })
}
