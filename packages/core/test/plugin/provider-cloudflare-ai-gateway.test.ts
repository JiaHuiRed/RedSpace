import { describe, expect, mock } from "bun:test"
import { Effect } from "effect"
import { PluginV2 } from "@redcode-ai/core/plugin"
import { CloudflareAIGatewayPlugin } from "@redcode-ai/core/plugin/provider/cloudflare-ai-gateway"
import { it, model, withEnv } from "./provider-helper"

const aiGatewayCalls: Record<string, unknown>[] = []
const unifiedCalls: string[] = []
const gatewayModelCalls: unknown[] = []

function captureAiGatewayOptions(options: Record<string, unknown>) {
  const nested =
    options.options && typeof options.options === "object" ? (options.options as Record<string, unknown>) : undefined
  return {
    ...options,
    ...(nested
      ? {
          options: {
            ...nested,
            headers:
              nested.headers && typeof nested.headers === "object"
                ? { ...(nested.headers as Record<string, unknown>) }
                : nested.headers,
          },
        }
      : {}),
  }
}

function resetCalls() {
  aiGatewayCalls.length = 0
  unifiedCalls.length = 0
  gatewayModelCalls.length = 0
}

function cloudflareEnv(overrides: Record<string, string | undefined> = {}) {
  return {
    CLOUDFLARE_ACCOUNT_ID: "env-account", CLOUDFLARE_GATEWAY_ID: "env-gateway",
    CLOUDFLARE_API_TOKEN: "env-token", CF_AIG_TOKEN: undefined,
    ...overrides,
  }
}

mock.module("ai-gateway-provider", () => ({
  createAiGateway(options: Record<string, unknown>) {
    aiGatewayCalls.push(captureAiGatewayOptions(options))
    return (input: unknown) => {
      gatewayModelCalls.push(input)
      return { modelId: input, provider: "cloudflare-ai-gateway", specificationVersion: "v3" }
    }
  },
}))

mock.module("ai-gateway-provider/providers/unified", () => ({
  createUnified() {
    return (modelID: string) => {
      unifiedCalls.push(modelID)
      return { unifiedModelID: modelID }
    }
  },
}))

function gatewaySdk(options: Record<string, unknown> = {}, modelID = "openai/gpt-5", pkg = "ai-gateway-provider") {
  return Effect.gen(function* () {
    const plugin = yield* PluginV2.Service
    yield* plugin.add(CloudflareAIGatewayPlugin)
    return yield* plugin.trigger(
      "aisdk.sdk",
      {
        model: model("cloudflare-ai-gateway", modelID),
        package: pkg,
        options: { name: "cloudflare-ai-gateway", ...options },
      },
      {},
    )
  })
}

function withoutGatewayCredentials() {
  return cloudflareEnv({
    CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_GATEWAY_ID: undefined, CLOUDFLARE_API_TOKEN: undefined,
  })
}

describe("CloudflareAIGatewayPlugin", () => {
  it.effect("requires account, gateway, and token before creating the unified SDK", () =>
    withEnv(
      {
        CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_GATEWAY_ID: "gateway", CLOUDFLARE_API_TOKEN: "token",
        CF_AIG_TOKEN: undefined,
      },
      () =>
        Effect.gen(function* () {
          const result = yield* gatewaySdk()
          expect(result.sdk.languageModel("openai/gpt-5")).toBeDefined()
        }),
    ),
  )

  it.effect("passes legacy metadata, cache, log, and User-Agent values under the AI Gateway options key", () =>
    withEnv(cloudflareEnv(), () =>
      Effect.gen(function* () {
        resetCalls()
        yield* gatewaySdk({
          metadata: { invoked_by: "test", project: "redcode" },
          cacheTtl: 300, cacheKey: "cache-key", skipCache: true, collectLog: false,
        })

        expect(aiGatewayCalls).toHaveLength(1)
        expect(aiGatewayCalls[0]).toEqual({
          accountId: "env-account", gateway: "env-gateway", apiKey: "env-token",
          options: {
            metadata: { invoked_by: "test", project: "redcode" }, cacheTtl: 300, cacheKey: "cache-key",
            skipCache: true, collectLog: false, headers: { "User-Agent": expect.stringContaining("RedCode/") },
          },
        })
      }),
    ),
  )

  it.effect("parses legacy cf-aig-metadata header when metadata option is absent", () =>
    withEnv(cloudflareEnv(), () =>
      Effect.gen(function* () {
        resetCalls()
        yield* gatewaySdk({
          headers: { "cf-aig-metadata": JSON.stringify({ invoked_by: "header", project: "redcode" }) },
        })

        expect(aiGatewayCalls[0]?.options).toMatchObject({ metadata: { invoked_by: "header", project: "redcode" } })
      }),
    ),
  )

  it.effect("prefers Cloudflare env values over auth/config-derived options", () =>
    withEnv(cloudflareEnv(), () =>
      Effect.gen(function* () {
        resetCalls()
        yield* gatewaySdk({ accountId: "auth-account", gateway: "auth-gateway", apiKey: "auth-token" })

        expect(aiGatewayCalls[0]).toMatchObject({
          accountId: "env-account", gateway: "env-gateway", apiKey: "env-token",
        })
      }),
    ),
  )

  it.effect("accepts gatewayId metadata copied from auth into provider options", () =>
    withEnv(withoutGatewayCredentials(), () =>
      Effect.gen(function* () {
        resetCalls()
        yield* gatewaySdk({ accountId: "auth-account", gatewayId: "auth-gateway", apiKey: "auth-token" })

        expect(aiGatewayCalls[0]).toMatchObject({
          accountId: "auth-account", gateway: "auth-gateway", apiKey: "auth-token",
        })
      }),
    ),
  )

  it.effect("falls back to CF_AIG_TOKEN when CLOUDFLARE_API_TOKEN is unset", () =>
    withEnv(cloudflareEnv({ CLOUDFLARE_API_TOKEN: undefined, CF_AIG_TOKEN: "cf-aig-token" }), () =>
      Effect.gen(function* () {
        resetCalls()
        yield* gatewaySdk()

        expect(aiGatewayCalls[0]).toMatchObject({ apiKey: "cf-aig-token" })
      }),
    ),
  )

  for (const { title, env, options } of [
    {
      title: "does not create an SDK when account and gateway IDs are missing",
      env: cloudflareEnv({ CLOUDFLARE_ACCOUNT_ID: undefined, CLOUDFLARE_GATEWAY_ID: undefined }),
    },
    {
      title: "does not create an SDK when the token is missing",
      env: cloudflareEnv({ CLOUDFLARE_API_TOKEN: undefined, CF_AIG_TOKEN: undefined }),
    },
    {
      title: "does not replace a configured baseURL with the Cloudflare AI Gateway SDK",
      env: withoutGatewayCredentials(),
      options: { baseURL: "https://proxy.example/v1" },
    },
  ]) {
    it.effect(title, () =>
      withEnv(env, () =>
        Effect.gen(function* () {
          resetCalls()
          const result = yield* gatewaySdk(options)
          expect(result.sdk).toBeUndefined()
          expect(aiGatewayCalls).toHaveLength(0)
        }),
      ),
    )
  }

  it.effect("maps provider/model IDs through the unified Cloudflare provider unchanged", () =>
    withEnv(cloudflareEnv(), () =>
      Effect.gen(function* () {
        resetCalls()
        const result = yield* gatewaySdk({}, "anthropic/claude-sonnet-4-5")

        expect(result.sdk.languageModel("anthropic/claude-sonnet-4-5")).toEqual({
          modelId: { unifiedModelID: "anthropic/claude-sonnet-4-5" }, provider: "cloudflare-ai-gateway",
          specificationVersion: "v3",
        })
        expect(unifiedCalls).toEqual(["anthropic/claude-sonnet-4-5"])
        expect(gatewayModelCalls).toEqual([{ unifiedModelID: "anthropic/claude-sonnet-4-5" }])
      }),
    ),
  )

  it.effect("ignores non Cloudflare AI Gateway packages", () =>
    withEnv(cloudflareEnv(), () =>
      Effect.gen(function* () {
        resetCalls()
        const result = yield* gatewaySdk({}, "openai/gpt-5", "@ai-sdk/openai-compatible")

        expect(result.sdk).toBeUndefined()
        expect(aiGatewayCalls).toHaveLength(0)
      }),
    ),
  )
})
