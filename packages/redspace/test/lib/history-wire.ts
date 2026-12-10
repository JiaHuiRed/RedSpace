import { createOpenAI } from "@ai-sdk/openai"
import { createOpenAICompatible } from "@ai-sdk/openai-compatible"
import { expect } from "bun:test"
import { streamText } from "ai"
import type { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "@/provider/schema"
import { MessageV2 } from "@/session/message-v2"

const model: Provider.Model = {
  id: ModelID.make("history-fixture"),
  providerID: ProviderID.make("fixture"),
  api: { id: "history-fixture", npm: "@ai-sdk/openai-compatible", url: "https://history.test/v1" },
  name: "History Fixture",
  capabilities: {
    temperature: true,
    reasoning: false,
    attachment: false,
    toolcall: true,
    input: { text: true, audio: false, image: false, video: false, pdf: false },
    output: { text: true, audio: false, image: false, video: false, pdf: false },
    interleaved: false,
  },
  cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
  limit: { context: 128_000, input: 128_000, output: 32_000 },
  status: "active",
  options: {},
  headers: {},
  release_date: "2026-01-01",
}

async function capture(history: MessageV2.WithParts[], api: "chat" | "responses") {
  const bodies: string[] = []
  const fetchWire = Object.assign(
    async (_input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      if (typeof init?.body === "string") bodies.push(init.body)
      // Stop at fetch; nothing leaves the process.
      return new Response(JSON.stringify({ error: { message: "fixture captured body", type: "fixture" } }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })
    },
    { preconnect: () => undefined },
  ) satisfies typeof fetch
  const options = { apiKey: "fixture", baseURL: model.api.url, fetch: fetchWire }
  const result = streamText({
    model:
      api === "chat"
        ? createOpenAICompatible({ ...options, name: "fixture" }).chatModel(model.id)
        : createOpenAI(options).responses(model.id),
    messages: await MessageV2.toModelMessages(history, model),
    system: "Fixed history fixture.",
    maxRetries: 0,
    onError: () => {},
  })
  for await (const _ of result.fullStream) {
    // Pull the request through the SDK's actual stream serializer.
  }
  expect(bodies).toHaveLength(1)
  return bodies[0]!
}

export async function expectSameHistoryWire(baseline: MessageV2.WithParts[], incremental: MessageV2.WithParts[]) {
  for (const api of ["chat", "responses"] as const) {
    const [before, after] = await Promise.all([capture(baseline, api), capture(incremental, api)])
    expect(after).toBe(before)
  }
}
