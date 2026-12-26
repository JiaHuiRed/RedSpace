import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"

export type ModelOverrides = Partial<Omit<Provider.Model, "id" | "providerID" | "capabilities">> & {
  id?: string
  providerID?: string
  capabilities?: Partial<Provider.Model["capabilities"]>
}

export function testModel({
  id = "test/test-model",
  providerID = "test",
  capabilities,
  ...overrides
}: ModelOverrides = {}): Provider.Model {
  return {
    id: ModelID.make(id),
    providerID: ProviderID.make(providerID),
    api: { id: "test-model", url: "https://api.test.com", npm: "@ai-sdk/openai" },
    name: "Test Model",
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, audio: false, image: true, video: false, pdf: false },
      output: { text: true, audio: false, image: false, video: false, pdf: false },
      interleaved: false,
      ...capabilities,
    },
    cost: { input: 0.001, output: 0.002, cache: { read: 0.0001, write: 0.0002 } },
    limit: { context: 200_000, output: 64_000 },
    status: "active",
    options: {},
    headers: {},
    release_date: "2024-01-01",
    ...overrides,
  }
}
