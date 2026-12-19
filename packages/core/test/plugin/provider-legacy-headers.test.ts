import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Catalog } from "@redcode-ai/core/catalog"
import { PluginV2 } from "@redcode-ai/core/plugin"
import { ProviderPlugins } from "@redcode-ai/core/plugin/provider"
import { KiloPlugin } from "@redcode-ai/core/plugin/provider/kilo"
import { LLMGatewayPlugin } from "@redcode-ai/core/plugin/provider/llmgateway"
import { NvidiaPlugin } from "@redcode-ai/core/plugin/provider/nvidia"
import { ZenmuxPlugin } from "@redcode-ai/core/plugin/provider/zenmux"
import { expectPluginRegistered, it, provider } from "./provider-helper"

const common = { "HTTP-Referer": "https://redcode.dev/", "X-Title": "redcode" }
const supplied = { Existing: "value" }
const overridden = { "HTTP-Referer": "https://example.com/", "X-Title": "custom-title" }
const gatewayEnabled = { via: "env", name: "LLMGATEWAY_API_KEY" } as const
type Probe = {
  name: string
  headers?: Record<string, string>
  enabled?: NonNullable<Parameters<typeof provider>[1]>["enabled"]
  package?: string
  expected: Record<string, string>
}

test("registers all legacy header transforms", () => {
  const ids = ProviderPlugins.map((item) => item.id)
  for (const id of ["kilo", "llmgateway", "nvidia", "zenmux"]) expectPluginRegistered(ids, id)
})

// Each plugin gets its own service instance, so another plugin cannot
// accidentally satisfy its assertions by supplying the same default headers.
const scenarios: { implementation: Parameters<PluginV2.Interface["add"]>[0]; url: string; cases: Probe[] }[] = [
  {
    implementation: KiloPlugin,
    url: "https://api.kilo.ai/api/gateway",
    cases: [
      { name: "defaults", expected: common },
      { name: "preserve unrelated headers", headers: supplied, expected: { ...supplied, ...common } },
      { name: "wrong adapter package", package: "kilo", expected: {} },
    ],
  },
  {
    implementation: LLMGatewayPlugin,
    url: "https://api.llmgateway.io/v1",
    cases: [
      {
        name: "enabled preserves unrelated headers",
        enabled: gatewayEnabled,
        headers: supplied,
        expected: { ...supplied, ...common, "X-Source": "redcode" },
      },
      { name: "disabled", enabled: false, expected: {} },
    ],
  },
  {
    implementation: NvidiaPlugin,
    url: "https://integrate.api.nvidia.com/v1",
    cases: [
      { name: "defaults", expected: { ...common, "X-BILLING-INVOKE-ORIGIN": "RedCode" } },
      {
        name: "preserve unrelated headers",
        headers: supplied,
        expected: { ...supplied, ...common, "X-BILLING-INVOKE-ORIGIN": "RedCode" },
      },
      {
        name: "preserve billing override",
        headers: { "X-BILLING-INVOKE-ORIGIN": "CustomOrigin" },
        expected: { ...common, "X-BILLING-INVOKE-ORIGIN": "CustomOrigin" },
      },
    ],
  },
  {
    implementation: ZenmuxPlugin,
    url: "https://zenmux.ai/api/v1",
    cases: [
      { name: "defaults", expected: common },
      { name: "preserve unrelated headers", headers: supplied, expected: { ...supplied, ...common } },
      { name: "preserve referer and title overrides", headers: overridden, expected: overridden },
    ],
  },
]

for (const { implementation, url, cases } of scenarios) {
  const id = implementation.id
  it.effect(`${id} applies exact headers and leaves unrelated endpoints alone`, () =>
    Effect.gen(function* () {
      const plugin = yield* PluginV2.Service
      const catalog = yield* Catalog.Service
      yield* plugin.add(implementation)
      const load = yield* catalog.loader()
      for (const probe of cases) {
        const target = provider(id, {
          enabled: probe.enabled ?? false,
          endpoint: { type: "aisdk", package: probe.package ?? "@ai-sdk/openai-compatible", url },
          options: { headers: { ...probe.headers }, body: {}, aisdk: { provider: {}, request: {} } },
        })
        const expectedOther = id === "zenmux" ? overridden : {}
        const other = provider("openrouter", {
          enabled: { via: "env", name: "OPENROUTER_API_KEY" },
          endpoint: { type: "aisdk", package: "@ai-sdk/openai-compatible", url: "https://openrouter.ai/api/v1" },
          options: {
            headers: { ...expectedOther },
            body: {},
            aisdk: { provider: {}, request: {} },
          },
        })
        yield* load((state) => {
          for (const item of [target, other])
            state.provider.update(item.id, (draft) => {
              draft.enabled = item.enabled
              draft.endpoint = item.endpoint
              draft.options = item.options
            })
        })
        const result = yield* catalog.provider.get(target.id)
        expect(result.options.headers, probe.name).toEqual(probe.expected)
        if (probe.enabled === false) expect(result.enabled).toBe(false)
        expect((yield* catalog.provider.get(other.id)).options.headers, probe.name).toEqual(expectedOther)
      }
    }),
  )
}
