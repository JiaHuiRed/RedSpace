import { anthropic } from "@ai-sdk/anthropic"
import { openai } from "@ai-sdk/openai"
import type { Tool } from "ai"
import type { Auth } from "@/auth"
import type { Provider } from "@/provider/provider"
import { gptAtLeast } from "@/provider/gpt-version"
import { ToolDiscovery } from "../tool-discovery"

// An OpenAI-compatible model ID alone says nothing about tool_search support.
// Subscription transports and custom gateways keep the local protocol.
export function providerFor(model: Provider.Model, auth: Auth.Info | undefined, baseURL?: string) {
  if (auth?.type === "oauth") return
  const { id, npm, url } = model.api
  const base = (baseURL || url || "").replace(/\/+$/, "")
  if (model.providerID === "openai" && npm === "@ai-sdk/openai" && base === "https://api.openai.com/v1" &&
    gptAtLeast(id, 5, 4) && !id.includes("-chat")) return "openai"
  if (model.providerID === "anthropic" && npm === "@ai-sdk/anthropic" &&
    (base === "https://api.anthropic.com/v1" || base === "https://api.anthropic.com") &&
    /^claude-(?:opus|sonnet|haiku|fable|mythos)-(?:4-[5-9]|[5-9])(?:-|$)/.test(id)) return "anthropic"
}

export type SearchProvider = ReturnType<typeof providerFor>

// The SDK maps the provider tool to a dedicated local name. Its result must
// replay as structured data, distinct from a previous client-side search.
export function nativeTools(tools: Record<string, Tool>, provider: SearchProvider) {
  if (!provider) return tools
  const directory = ToolDiscovery.directoryFor(tools.call_tool)
  if (!directory || !tools.search_tools || tools.run_code || tools.redspace_tool_search) return tools
  if (directory.targets.has("redspace_tool_search")) return tools
  const result = { ...tools }
  delete result.call_tool
  delete result.search_tools
  result.redspace_tool_search = provider === "openai"
    ? openai.tools.toolSearch()
    : anthropic.tools.toolSearchBm25_20251119()
  for (const name of [...directory.targets.keys()].sort()) {
    const target = directory.targets.get(name)!
    result[name] = {
      ...target,
      providerOptions: { ...target.providerOptions, [provider]: { ...target.providerOptions?.[provider], deferLoading: true } },
    }
  }
  return result
}
