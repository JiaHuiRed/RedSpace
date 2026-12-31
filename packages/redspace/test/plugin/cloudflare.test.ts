import { expect, test } from "bun:test"
import { CloudflareAIGatewayAuthPlugin } from "@/plugin/cloudflare"
import { testModel } from "../fixture/model"

const gateway = "cloudflare-ai-gateway"
const openai = "openai/gpt-5.2-codex"

test.each([
  ["OpenAI reasoning through the gateway", gateway, openai, true, undefined],
  ["OpenAI without reasoning", gateway, "openai/gpt-4-turbo", false, 32_000],
  ["non-OpenAI reasoning", gateway, "anthropic/claude-sonnet-4-5", true, 32_000],
  ["the same model through another provider", "other-gateway", openai, true, 32_000],
] as const)("Cloudflare maxOutputTokens for %s", async (_, providerID, id, reasoning, expected) => {
  const hooks = await CloudflareAIGatewayAuthPlugin({} as never)
  const model = testModel({
    providerID,
    api: { id, url: "", npm: "ai-gateway-provider" },
    capabilities: { reasoning },
  })
  const input = { sessionID: "s", agent: "a", model, provider: {} as never, message: {} as never }
  const output = { temperature: 0, topP: 1, topK: 0, maxOutputTokens: 32_000 as number | undefined, options: {} }
  await hooks["chat.params"]!(input, output)
  expect(output.maxOutputTokens).toBe(expected)
})
