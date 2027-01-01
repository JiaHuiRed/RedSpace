import { describe, expect } from "bun:test"
import { Effect } from "effect"
import { Catalog } from "@redcode-ai/core/catalog"
import { PluginV2 } from "@redcode-ai/core/plugin"
import { AmazonBedrockPlugin } from "@redcode-ai/core/plugin/provider/amazon-bedrock"
import { ProviderV2 } from "@redcode-ai/core/provider"
import { fakeSelectorSdk, it, model, provider, withEnv } from "./provider-helper"

function bedrockBaseURL(sdk: unknown, modelID = "anthropic.claude-sonnet-4-5") {
  const language = (sdk as { languageModel: (id: string) => unknown }).languageModel(modelID)
  return (language as { config: { baseUrl: () => string } }).config.baseUrl()
}

function bedrockFetch(sdk: unknown, modelID = "anthropic.claude-sonnet-4-5") {
  const language = (sdk as { languageModel: (id: string) => unknown }).languageModel(modelID)
  return (
    language as { config: { fetch: (input: Parameters<typeof fetch>[0], init?: RequestInit) => Promise<Response> } }
  ).config.fetch
}

function withoutAwsCredentials() {
  return { AWS_BEARER_TOKEN_BEDROCK: undefined, AWS_PROFILE: undefined, AWS_ACCESS_KEY_ID: undefined }
}

function bedrockSdk(options: Record<string, unknown> = {}) {
  return Effect.gen(function* () {
    const plugin = yield* PluginV2.Service
    yield* plugin.add(AmazonBedrockPlugin)
    return yield* plugin.trigger(
      "aisdk.sdk",
      {
        model: model("amazon-bedrock", "anthropic.claude-sonnet-4-5"),
        package: "@ai-sdk/amazon-bedrock",
        options: { name: "amazon-bedrock", ...options },
      },
      {},
    )
  })
}

function captureAuthorization(headers: Array<string | null>) {
  return async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    headers.push(new Headers(init?.headers).get("Authorization"))
    return new Response("{}")
  }
}

function languageCalls(cases: { modelID: string; region?: string }[]) {
  return Effect.gen(function* () {
    const plugin = yield* PluginV2.Service
    const calls: string[] = []
    yield* plugin.add(AmazonBedrockPlugin)
    for (const { modelID, region } of cases) {
      yield* plugin.trigger(
        "aisdk.language",
        {
          model: model("amazon-bedrock", modelID),
          sdk: { languageModel: fakeSelectorSdk(calls).languageModel },
          options: region === undefined ? {} : { region },
        },
        {},
      )
    }
    return calls
  })
}

describe("AmazonBedrockPlugin", () => {
  it.effect("moves endpoint option to endpoint URL", () =>
    Effect.gen(function* () {
      const plugin = yield* PluginV2.Service
      const catalog = yield* Catalog.Service
      yield* plugin.add(AmazonBedrockPlugin)
      const load = yield* catalog.loader()
      yield* load((catalog) => {
        const bedrock = provider("amazon-bedrock", {
          endpoint: { type: "aisdk", package: "@ai-sdk/amazon-bedrock" },
          options: { headers: {}, body: {}, aisdk: { provider: { endpoint: "https://bedrock.example" }, request: {} } },
        })
        catalog.provider.update(bedrock.id, (item) => {
          item.endpoint = bedrock.endpoint
          item.options = bedrock.options
        })
      })
      const result = yield* catalog.provider.get(ProviderV2.ID.amazonBedrock)
      expect(result.endpoint).toEqual({
        type: "aisdk", package: "@ai-sdk/amazon-bedrock", url: "https://bedrock.example",
      })
      expect(result.options.aisdk.provider.endpoint).toBeUndefined()
    }),
  )

  for (const { title, options, expected } of [
    {
      title: "prefers endpoint over baseURL for SDK base URL",
      options: { endpoint: "https://endpoint.example" },
      expected: "https://endpoint.example",
    },
    { title: "uses baseURL as SDK base URL", options: {}, expected: "https://base.example" },
  ]) {
    it.effect(title, () =>
      withEnv(withoutAwsCredentials(), () =>
        Effect.gen(function* () {
          const result = yield* bedrockSdk({
            bearerToken: "token", baseURL: "https://base.example", ...options, region: "us-east-1",
          })
          expect(bedrockBaseURL(result.sdk)).toBe(expected)
        }),
      ),
    )
  }

  it.effect("creates SDK without explicit credential env so the default AWS chain can resolve credentials", () =>
    withEnv(
      {
        AWS_ACCESS_KEY_ID: undefined, AWS_BEARER_TOKEN_BEDROCK: undefined,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: undefined, AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: undefined,
        AWS_PROFILE: undefined, AWS_REGION: undefined, AWS_WEB_IDENTITY_TOKEN_FILE: undefined,
      },
      () =>
        Effect.gen(function* () {
          const result = yield* bedrockSdk()
          expect(result.sdk).toBeDefined()
          expect(bedrockBaseURL(result.sdk)).toBe("https://bedrock-runtime.us-east-1.amazonaws.com")
        }),
    ),
  )

  for (const { title, region, options, expected } of [
    {
      title: "uses config region over AWS_REGION for SDK base URL",
      region: "us-east-1", options: { region: "eu-west-1" },
      expected: "https://bedrock-runtime.eu-west-1.amazonaws.com",
    },
    {
      title: "uses AWS_REGION for SDK base URL when config region is absent",
      region: "eu-west-1", options: {},
      expected: "https://bedrock-runtime.eu-west-1.amazonaws.com",
    },
    {
      title: "defaults SDK region to us-east-1",
      region: undefined, options: {},
      expected: "https://bedrock-runtime.us-east-1.amazonaws.com",
    },
  ]) {
    it.effect(title, () =>
      withEnv({ AWS_BEARER_TOKEN_BEDROCK: "token", AWS_REGION: region }, () =>
        Effect.gen(function* () {
          const result = yield* bedrockSdk(options)
          expect(bedrockBaseURL(result.sdk)).toBe(expected)
        }),
      ),
    )
  }

  for (const { title, env, expected } of [
    {
      title: "loads bearer token option into env and uses bearer auth",
      env: withoutAwsCredentials(), expected: "option-token",
    },
    {
      title: "prefers bearer token env over bearer token option",
      env: { AWS_BEARER_TOKEN_BEDROCK: "env-token" }, expected: "env-token",
    },
  ]) {
    it.effect(title, () =>
      withEnv(env, () =>
        Effect.gen(function* () {
          const headers: Array<string | null> = []
          const result = yield* bedrockSdk({ bearerToken: "option-token", fetch: captureAuthorization(headers) })
          yield* Effect.promise(() => bedrockFetch(result.sdk)("https://bedrock.example", { method: "POST" }))
          expect(process.env.AWS_BEARER_TOKEN_BEDROCK).toBe(expected)
          expect(headers).toEqual([`Bearer ${expected}`])
        }),
      ),
    )
  }

  it.effect("uses SigV4 credential env when bearer token is absent", () =>
    withEnv(
      {
        AWS_ACCESS_KEY_ID: "test-access-key", AWS_BEARER_TOKEN_BEDROCK: undefined, AWS_REGION: "us-east-1",
        AWS_SECRET_ACCESS_KEY: "test-secret-key", AWS_SESSION_TOKEN: "test-session-token",
      },
      () =>
        Effect.gen(function* () {
          const headers: Array<string | null> = []
          const result = yield* bedrockSdk({ fetch: captureAuthorization(headers) })
          yield* Effect.promise(() =>
            bedrockFetch(result.sdk)("https://bedrock-runtime.us-east-1.amazonaws.com/model/test/invoke", {
              body: "{}", method: "POST",
            }),
          )
          expect(headers[0]?.startsWith("AWS4-HMAC-SHA256 ")).toBe(true)
        }),
    ),
  )

  it.effect("applies legacy cross-region inference prefixes", () =>
    Effect.gen(function* () {
      const calls = yield* languageCalls([
        { modelID: "anthropic.claude-sonnet-4-5" },
        { modelID: "anthropic.claude-sonnet-4-5", region: "eu-west-1" },
        { modelID: "global.anthropic.claude-sonnet-4-5", region: "eu-west-1" },
        { modelID: "anthropic.claude-sonnet-4-5", region: "ap-northeast-1" },
        { modelID: "anthropic.claude-sonnet-4-5", region: "ap-southeast-2" },
      ])
      expect(calls).toEqual([
        "languageModel:us.anthropic.claude-sonnet-4-5",
        "languageModel:eu.anthropic.claude-sonnet-4-5",
        "languageModel:global.anthropic.claude-sonnet-4-5",
        "languageModel:jp.anthropic.claude-sonnet-4-5",
        "languageModel:au.anthropic.claude-sonnet-4-5",
      ])
    }),
  )

  it.effect("uses AWS_REGION for language prefixes when region option is absent", () =>
    withEnv({ AWS_REGION: "eu-west-1" }, () =>
      Effect.gen(function* () {
        const calls = yield* languageCalls([{ modelID: "anthropic.claude-sonnet-4-5" }])
        expect(calls).toEqual(["languageModel:eu.anthropic.claude-sonnet-4-5"])
      }),
    ),
  )

  it.effect("applies the full legacy cross-region prefix matrix", () =>
    Effect.gen(function* () {
      const cases = [
        { region: "us-east-1", modelID: "amazon.nova-micro-v1:0", expected: "us.amazon.nova-micro-v1:0" },
        { region: "us-east-1", modelID: "amazon.nova-lite-v1:0", expected: "us.amazon.nova-lite-v1:0" },
        { region: "us-east-1", modelID: "amazon.nova-pro-v1:0", expected: "us.amazon.nova-pro-v1:0" },
        { region: "us-east-1", modelID: "amazon.nova-premier-v1:0", expected: "us.amazon.nova-premier-v1:0" },
        { region: "us-east-1", modelID: "amazon.nova-2-lite-v1:0", expected: "us.amazon.nova-2-lite-v1:0" },
        { region: "us-east-1", modelID: "anthropic.claude-sonnet-4-5", expected: "us.anthropic.claude-sonnet-4-5" },
        { region: "us-east-1", modelID: "deepseek.r1-v1:0", expected: "us.deepseek.r1-v1:0" },
        { region: "us-gov-west-1", modelID: "anthropic.claude-sonnet-4-5", expected: "anthropic.claude-sonnet-4-5" },
        { region: "us-east-1", modelID: "cohere.command-r-plus-v1:0", expected: "cohere.command-r-plus-v1:0" },
        { region: "eu-west-1", modelID: "anthropic.claude-sonnet-4-5", expected: "eu.anthropic.claude-sonnet-4-5" },
        { region: "eu-west-2", modelID: "amazon.nova-lite-v1:0", expected: "eu.amazon.nova-lite-v1:0" },
        { region: "eu-west-3", modelID: "amazon.nova-micro-v1:0", expected: "eu.amazon.nova-micro-v1:0" },
        {
          region: "eu-north-1", modelID: "meta.llama3-70b-instruct-v1:0",
          expected: "eu.meta.llama3-70b-instruct-v1:0",
        },
        { region: "eu-central-1", modelID: "mistral.pixtral-large-v1:0", expected: "eu.mistral.pixtral-large-v1:0" },
        { region: "eu-south-1", modelID: "anthropic.claude-sonnet-4-5", expected: "eu.anthropic.claude-sonnet-4-5" },
        { region: "eu-south-2", modelID: "anthropic.claude-sonnet-4-5", expected: "eu.anthropic.claude-sonnet-4-5" },
        { region: "eu-central-2", modelID: "anthropic.claude-sonnet-4-5", expected: "anthropic.claude-sonnet-4-5" },
        { region: "eu-west-1", modelID: "cohere.command-r-plus-v1:0", expected: "cohere.command-r-plus-v1:0" },
        {
          region: "ap-southeast-2", modelID: "anthropic.claude-sonnet-4-5",
          expected: "au.anthropic.claude-sonnet-4-5",
        },
        {
          region: "ap-southeast-4", modelID: "anthropic.claude-haiku-v1:0",
          expected: "au.anthropic.claude-haiku-v1:0",
        },
        { region: "ap-southeast-2", modelID: "anthropic.claude-opus-4", expected: "apac.anthropic.claude-opus-4" },
        {
          region: "ap-northeast-1", modelID: "anthropic.claude-sonnet-4-5",
          expected: "jp.anthropic.claude-sonnet-4-5",
        },
        { region: "ap-northeast-1", modelID: "amazon.nova-pro-v1:0", expected: "jp.amazon.nova-pro-v1:0" },
        { region: "ap-south-1", modelID: "anthropic.claude-sonnet-4-5", expected: "apac.anthropic.claude-sonnet-4-5" },
        { region: "ap-south-1", modelID: "amazon.nova-lite-v1:0", expected: "apac.amazon.nova-lite-v1:0" },
        { region: "ca-central-1", modelID: "anthropic.claude-sonnet-4-5", expected: "anthropic.claude-sonnet-4-5" },
        {
          region: "us-east-1", modelID: "global.anthropic.claude-sonnet-4-5",
          expected: "global.anthropic.claude-sonnet-4-5",
        },
        { region: "us-east-1", modelID: "us.anthropic.claude-sonnet-4-5", expected: "us.anthropic.claude-sonnet-4-5" },
        { region: "eu-west-1", modelID: "eu.anthropic.claude-sonnet-4-5", expected: "eu.anthropic.claude-sonnet-4-5" },
        {
          region: "ap-northeast-1", modelID: "jp.anthropic.claude-sonnet-4-5",
          expected: "jp.anthropic.claude-sonnet-4-5",
        },
        {
          region: "ap-south-1", modelID: "apac.anthropic.claude-sonnet-4-5",
          expected: "apac.anthropic.claude-sonnet-4-5",
        },
        {
          region: "ap-southeast-2", modelID: "au.anthropic.claude-sonnet-4-5",
          expected: "au.anthropic.claude-sonnet-4-5",
        },
      ]
      const calls = yield* languageCalls(cases)
      expect(calls).toEqual(cases.map((item) => `languageModel:${item.expected}`))
    }),
  )

  it.effect("ignores non-Bedrock providers for language selection", () =>
    Effect.gen(function* () {
      const plugin = yield* PluginV2.Service
      const calls: string[] = []
      yield* plugin.add(AmazonBedrockPlugin)
      const result = yield* plugin.trigger(
        "aisdk.language",
        {
          model: model("openai", "anthropic.claude-sonnet-4-5"),
          sdk: { languageModel: fakeSelectorSdk(calls).languageModel }, options: { region: "eu-west-1" },
        },
        {},
      )
      expect(calls).toEqual([])
      expect(result.language).toBeUndefined()
    }),
  )
})
