import { describe, expect, test } from "bun:test"
import { submitAcknowledgedChat } from "./chat-send-ack"

describe("Chat transport acknowledgement", () => {
  test("204 without a stored user message is not acceptance; a model error rejects it", async () => {
    let notify!: Parameters<Parameters<typeof submitAcknowledgedChat>[0]["subscribe"]>[0]
    let cleanup = 0
    let accepted = false
    const modelError = new Error("No model configured")
    const pending = submitAcknowledgedChat({
      submit: async () => undefined,
      lookup: async () => false,
      subscribe: (listener) => {
        notify = listener
        return () => {
          cleanup++
        }
      },
      timeoutMessage: "Unconfirmed",
      pollMs: 1,
    }).then(() => {
      accepted = true
    })
    expect(accepted).toBe(false)
    notify({ type: "error", error: modelError })
    await expect(pending).rejects.toThrow("No model configured")
    expect(accepted).toBe(false)
    expect(cleanup).toBe(1)
  })

  test("a database lookup confirms the exact message when its SSE event is missed", async () => {
    let lookups = 0
    let cleanup = 0
    await submitAcknowledgedChat({
      submit: async () => undefined,
      lookup: async () => ++lookups === 2,
      subscribe: () => () => {
        cleanup++
      },
      timeoutMessage: "Unconfirmed",
      pollMs: 1,
    })
    expect(lookups).toBe(2)
    expect(cleanup).toBe(1)
  })

  test("a persisted message can confirm an otherwise lost HTTP response", async () => {
    let cleanup = 0
    await submitAcknowledgedChat({
      submit: async () => {
        throw new Error("Response lost")
      },
      lookup: async () => true,
      subscribe: () => () => {
        cleanup++
      },
      timeoutMessage: "Unconfirmed",
    })
    expect(cleanup).toBe(1)
  })

  test("waiting for a missing message is bounded and removes its event listener", async () => {
    let cleanup = 0
    await expect(
      submitAcknowledgedChat({
        submit: async () => undefined,
        lookup: async () => false,
        subscribe: () => () => {
          cleanup++
        },
        timeoutMessage: "Unconfirmed",
        timeoutMs: 5,
        pollMs: 1,
      }),
    ).rejects.toThrow("Unconfirmed")
    expect(cleanup).toBe(1)
  })

  test("a never-resolving submit is aborted at the same deadline", async () => {
    let signal: AbortSignal | undefined
    let cleanup = 0
    await expect(
      submitAcknowledgedChat({
        submit: (value) => {
          signal = value
          return new Promise(() => {})
        },
        lookup: async () => false,
        subscribe: () => () => {
          cleanup++
        },
        timeoutMessage: "Submit deadline",
        timeoutMs: 5,
      }),
    ).rejects.toThrow("Submit deadline")
    expect(signal?.aborted).toBe(true)
    expect(cleanup).toBe(1)
  })

  test("a never-resolving lookup is aborted at the same deadline", async () => {
    let signal: AbortSignal | undefined
    let cleanup = 0
    await expect(
      submitAcknowledgedChat({
        submit: async () => undefined,
        lookup: (value) => {
          signal = value
          return new Promise(() => {})
        },
        subscribe: () => () => {
          cleanup++
        },
        timeoutMessage: "Lookup deadline",
        timeoutMs: 5,
      }),
    ).rejects.toThrow("Lookup deadline")
    expect(signal?.aborted).toBe(true)
    expect(cleanup).toBe(1)
  })
})
