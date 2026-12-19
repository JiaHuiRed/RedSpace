export const MAX_SUGGESTION_INPUT_TOKENS = 1200
export const MAX_SUGGESTION_OUTPUT_TOKENS = 64

const boundedAdapters = new Set(["@ai-sdk/openai", "@ai-sdk/openai-compatible", "@ai-sdk/deepseek"])
type Cost = { input: number; output: number; currency?: string }
type Model = {
  api: { npm: string }
  capabilities: { input: { text: boolean }; output: { text: boolean } }
  cost: Cost
}

// Cheap enough to run automatically after opt-in. An unknown price is not a free model.
export function canSuggestWith(model: Model) {
  const { cost } = model
  if (!boundedAdapters.has(model.api.npm) || !model.capabilities.input.text || !model.capabilities.output.text)
    return false
  if (!Number.isFinite(cost.input) || !Number.isFinite(cost.output) || cost.input < 0 || cost.output < 0) return false
  if (cost.input === 0 && cost.output === 0) return false
  if (cost.currency && cost.currency !== "USD" && cost.currency !== "CNY") return false
  return (
    (MAX_SUGGESTION_INPUT_TOKENS * cost.input + MAX_SUGGESTION_OUTPUT_TOKENS * cost.output) / 1e6 <=
    (cost.currency === "CNY" ? 0.05 : 0.01)
  )
}

export function suggestionEffort(variant?: Record<string, unknown>) {
  const fields = Object.entries(variant ?? {})
  // Do not accept a preset that introduces an additional thinking budget or tools.
  if (
    !fields.length ||
    fields.some(
      ([key, value]) => !["reasoningEffort", "reasoning_effort", "effort"].includes(key) || typeof value !== "string",
    )
  )
    return
  return Object.fromEntries(fields)
}

type SuggestionConfig = {
  provider?: Record<string, unknown>
  plugin?: readonly unknown[]
}

// Project overrides may disable suggestions, but cannot redirect a global model.
export function sameSuggestionProvider(id: string, project: SuggestionConfig, global: SuggestionConfig) {
  return (
    JSON.stringify(project.provider?.[id]) === JSON.stringify(global.provider?.[id]) &&
    JSON.stringify(project.plugin ?? []) === JSON.stringify(global.plugin ?? [])
  )
}

export function deferSuggestion(text: string) {
  return /先让我看|看完再说|先别(?:做|动|改)|不要继续|只(?:做)?(?:审查|审计|复审)|(?:不要|别)(?:改代码|跑测试)|\b(?:hold off|wait for my|(?:do not|don't) (?:run tests?|edit|modify)|(?:only review|review only))\b/i.test(text)
}

// Compound commands have one exit code for several operations.
export function singleCommand(command: string) {
  return !/[;&|\r\n]/.test(command)
}
