import { expect, test } from "bun:test"
import { createRoot, createSignal } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createComposerNextStep, setSuggestionMode, suggestionMode, type Intent, type Turn } from "./composer-next-step"

test("a canceled optional model request stays invisible and is not retried when the draft clears", async () => {
  const pending = Promise.withResolvers<Intent>()
  const requested = Promise.withResolvers<AbortSignal>()
  const [available, setAvailable] = createSignal(true)
  const [tail, setTail] = createSignal<Turn | null | undefined>({ id: "hydrated-history" })
  let calls = 0
  const view = createRoot((dispose) => ({
    dispose,
    ...createComposerNextStep({
      tail,
      available,
      mode: async () => "model",
      rule: () => undefined,
      model: (_turn, signal) => {
        calls++
        requested.resolve(signal)
        return pending.promise
      },
    }),
  }))
  try {
    expect(view.text()).toBeUndefined()
    expect(calls).toBe(0)
    setTail({ id: "fresh-turn" })
    const signal = await requested.promise
    setAvailable(false)
    setAvailable(true)
    expect(signal.aborted).toBe(true)
    pending.resolve("verify")
    await pending.promise
    expect(view.text()).toBeUndefined()
    expect(calls).toBe(1)
  } finally {
    view.dispose()
  }
})

test("global settings readback is immediately visible to the next composer attempt", async () => {
  const client = { global: { config: { get: async () => ({ data: {} }) } } } as unknown as OpencodeClient
  expect(await suggestionMode(client)).toBe("rules")
  setSuggestionMode(client, "model")
  expect(await suggestionMode(client)).toBe("model")
  setSuggestionMode(client, "off")
  expect(await suggestionMode(client)).toBe("off")
})
