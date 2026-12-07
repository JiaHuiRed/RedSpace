import type { ProviderAuthAuthorization, ProviderAuthMethod } from "@redcode-ai/sdk/v2/client"

// Pure helpers behind the V2 provider connect overlay. Prompt traversal, the
// API-key fallback and error extraction mirror V1 DialogConnectProvider; the
// component only owns SDK calls and rendering.

export type AuthPrompt = NonNullable<ProviderAuthMethod["prompts"]>[number]

export function promptMatches(prompt: AuthPrompt, values: Record<string, string>): boolean {
  if (!prompt.when) return true
  const actual = values[prompt.when.key]
  if (actual === undefined) return false
  return prompt.when.op === "eq" ? actual === prompt.when.value : actual !== prompt.when.value
}

// Prompts are shown one at a time; a later prompt whose `when` does not match
// the inputs collected so far is skipped. Returns -1 when the list is done.
export function nextPromptIndex(prompts: readonly AuthPrompt[], values: Record<string, string>, from: number): number {
  for (let index = Math.max(0, from); index < prompts.length; index++) {
    if (promptMatches(prompts[index], values)) return index
  }
  return -1
}

// V1 falls back to a single API-key method when /provider/auth has no entry
// for the provider, so custom/proxy providers stay connectable.
export function providerAuthMethods(
  methods: Record<string, ProviderAuthMethod[]> | undefined,
  providerID: string,
  apiKeyLabel: string,
): ProviderAuthMethod[] {
  const value = methods?.[providerID]
  if (value?.length) return value
  return [{ type: "api", label: apiKeyLabel }]
}

export function authMethodLabel(method: ProviderAuthMethod | undefined, apiKeyLabel: string): string {
  if (!method) return ""
  if (method.type === "api") return apiKeyLabel
  return method.label
}

// The auto flow receives the confirmation code in the instructions text; V1
// takes everything after the first colon when there is one.
export function authorizationCode(authorization: ProviderAuthAuthorization | undefined): string {
  const instructions = authorization?.instructions
  if (!instructions) return ""
  if (!instructions.includes(":")) return instructions
  return instructions.split(":")[1]?.trim() ?? ""
}

// SDK errors reach us either as `{ data: { message } }`, `{ error }`,
// `{ message }` or a thrown value; show the most specific message available.
export function formatAuthError(value: unknown, fallback: string): string {
  if (typeof value === "string" && value) return value
  if (value instanceof Error && value.message) return value.message
  if (value && typeof value === "object") {
    const data = (value as { data?: { message?: unknown } }).data
    if (typeof data?.message === "string" && data.message) return data.message
    const nested = (value as { error?: unknown }).error
    if (nested !== undefined) {
      const message = formatAuthError(nested, "")
      if (message) return message
    }
    const message = (value as { message?: unknown }).message
    if (typeof message === "string" && message) return message
  }
  return fallback
}
