import { describe, expect } from "bun:test"
import { DateTime, Effect, Layer, Option } from "effect"
import { Catalog } from "@redcode-ai/core/catalog"
import { Location } from "@redcode-ai/core/location"
import { ModelV2 } from "@redcode-ai/core/model"
import { PluginV2 } from "@redcode-ai/core/plugin"
import { OpencodePlugin } from "@redcode-ai/core/plugin/provider/redcode"
import { ProviderV2 } from "@redcode-ai/core/provider"
import { it, model, provider, withEnv } from "./provider-helper"

const cost = (input: number, output = 0) => [{ input, output, cache: { read: 0, write: 0 } }]
const locationLayer = Layer.succeed(Location.Service, Location.Service.of({ directory: "test" }))

function loadModel(
  providerID: string,
  id: string,
  price: ReturnType<typeof cost>,
  config?: Partial<Pick<ProviderV2.Info, "env" | "options" | "enabled">>,
) {
  return Effect.gen(function* () {
    const plugin = yield* PluginV2.Service
    const catalog = yield* Catalog.Service
    yield* plugin.add(OpencodePlugin)
    const load = yield* catalog.loader()
    yield* load((catalog) => {
      const item = provider(providerID, config)
      catalog.provider.update(item.id, (draft) => {
        if (config?.env) draft.env = [...item.env]
        if (config?.options) draft.options = item.options
        if (config?.enabled !== undefined) draft.enabled = item.enabled
      })
      const entry = model(providerID, id, { cost: price })
      catalog.model.update(item.id, entry.id, (draft) => {
        draft.cost = [...entry.cost]
      })
    })
    return catalog
  })
}

describe("OpencodePlugin", () => {
  for (const { title, id, input, output, enabled } of [
    {
      title: "uses a public key and disables paid models without credentials",
      id: "paid", input: 1, output: 0, enabled: false,
    },
    { title: "keeps free models without credentials", id: "free", input: 0, output: 0, enabled: true },
    {
      title: "treats output-only cost as free without credentials",
      id: "output-only", input: 0, output: 1, enabled: true,
    },
  ]) {
    it.effect(title, () =>
      withEnv({ REDCODE_API_KEY: undefined }, () =>
        Effect.gen(function* () {
          const catalog = yield* loadModel("redcode", id, cost(input, output))
          expect((yield* catalog.provider.get(ProviderV2.ID.RedCode)).options.aisdk.provider.apiKey).toBe("public")
          expect((yield* catalog.model.get(ProviderV2.ID.RedCode, ModelV2.ID.make(id))).enabled).toBe(enabled)
        }),
      ),
    )
  }

  it.effect("uses REDCODE_API_KEY as credentials", () =>
    withEnv({ REDCODE_API_KEY: "secret" }, () =>
      Effect.gen(function* () {
        const catalog = yield* loadModel("redcode", "paid", cost(1))
        expect((yield* catalog.provider.get(ProviderV2.ID.RedCode)).options.aisdk.provider.apiKey).toBeUndefined()
        expect((yield* catalog.model.get(ProviderV2.ID.RedCode, ModelV2.ID.make("paid"))).enabled).toBe(true)
      }),
    ),
  )

  it.effect("uses configured provider env vars as credentials", () =>
    withEnv({ REDCODE_API_KEY: undefined, CUSTOM_REDCODE_API_KEY: "secret" }, () =>
      Effect.gen(function* () {
        const catalog = yield* loadModel("redcode", "paid", cost(1), { env: ["CUSTOM_REDCODE_API_KEY"] })
        expect((yield* catalog.provider.get(ProviderV2.ID.RedCode)).options.aisdk.provider.apiKey).toBeUndefined()
        expect((yield* catalog.model.get(ProviderV2.ID.RedCode, ModelV2.ID.make("paid"))).enabled).toBe(true)
      }),
    ),
  )

  it.effect("uses configured apiKey as credentials", () =>
    withEnv({ REDCODE_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const catalog = yield* loadModel("redcode", "paid", cost(1), {
          options: { headers: {}, body: {}, aisdk: { provider: { apiKey: "configured" }, request: {} } },
        })
        expect((yield* catalog.provider.get(ProviderV2.ID.RedCode)).options.aisdk.provider.apiKey).toBe("configured")
        expect((yield* catalog.model.get(ProviderV2.ID.RedCode, ModelV2.ID.make("paid"))).enabled).toBe(true)
      }),
    ),
  )

  it.effect("uses auth-enabled providers as credentials", () =>
    withEnv({ REDCODE_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const catalog = yield* loadModel("redcode", "paid", cost(1), {
          enabled: { via: "account", service: "redcode" },
        })
        expect((yield* catalog.provider.get(ProviderV2.ID.RedCode)).options.aisdk.provider.apiKey).toBeUndefined()
        expect((yield* catalog.model.get(ProviderV2.ID.RedCode, ModelV2.ID.make("paid"))).enabled).toBe(true)
      }),
    ),
  )

  it.effect("ignores non-redcode providers and models", () =>
    withEnv({ REDCODE_API_KEY: undefined }, () =>
      Effect.gen(function* () {
        const catalog = yield* loadModel("openai", "paid", cost(1))
        expect((yield* catalog.provider.get(ProviderV2.ID.openai)).options.aisdk.provider.apiKey).toBeUndefined()
        expect((yield* catalog.model.get(ProviderV2.ID.openai, ModelV2.ID.make("paid"))).enabled).toBe(true)
      }),
    ),
  )

  it.effect("prefers gpt-5-nano as the redcode small model", () =>
    Effect.gen(function* () {
      const catalog = yield* Catalog.Service
      const providerID = ProviderV2.ID.RedCode

      const load = yield* catalog.loader()
      yield* load((catalog) => {
        catalog.provider.update(providerID, () => {})
        catalog.model.update(providerID, ModelV2.ID.make("cheap-mini"), (model) => {
          model.capabilities.input = ["text"]
          model.capabilities.output = ["text"]
          model.cost = [...cost(1, 1)]
          model.time.released = DateTime.makeUnsafe(Date.now())
        })
        catalog.model.update(providerID, ModelV2.ID.make("gpt-5-nano"), (model) => {
          model.capabilities.input = ["text"]
          model.capabilities.output = ["text"]
          model.cost = [...cost(10, 10)]
          model.time.released = DateTime.makeUnsafe(Date.now())
        })
      })

      const selected = yield* catalog.model.small(providerID)

      expect(Option.getOrUndefined(selected)?.id).toBe(ModelV2.ID.make("gpt-5-nano"))
    }).pipe(Effect.provide(Catalog.defaultLayer.pipe(Layer.provide(locationLayer)))),
  )
})
