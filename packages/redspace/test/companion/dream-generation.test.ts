// 261203 Red The dream path must stay bounded and refuse to spend before it can price the request.
// These tests cover the exported guards; the single-request provider behavior is exercised by the
// desktop integration check because a real generateText call would need a paid provider.
// Decisions: docs/notes/proposed/architecture/2026-11-19-companion-heartbeat-dreams.md
import { describe, expect, test } from "bun:test"
import { MAX_SOURCE_BYTES, affordable, dreamSource, runDream } from "@/companion/dream-generation"

const claim = {
  id: "missing-companion",
  runID: "run-test",
  sessionID: "ses-test",
  messageID: "msg-test",
  model: { providerID: "test", modelID: "dream" },
}

describe("companion dream generation guards", () => {
  test("bounds the material and keeps only the accepted exchange", () => {
    const source = dreamSource("x".repeat(4000), "y".repeat(2000))
    expect(Buffer.byteLength(source)).toBeLessThanOrEqual(MAX_SOURCE_BYTES)
    expect(source).toContain("- user:")
    expect(source).toContain("- companion:")
    expect(dreamSource("hello", undefined)).not.toContain("- companion:")
  })

  test("prices the worst case in the model's own currency", () => {
    expect(affordable({ input: 1, output: 2 })).toBe("USD")
    expect(affordable({ input: 1, output: 2, currency: "CNY" })).toBe("CNY")
    expect(affordable({ input: 100, output: 100 })).toBeUndefined()
    expect(affordable({ input: 1, output: 2, currency: "CNY" })).toBe("CNY")
    expect(affordable({ input: 1000, output: 1000, currency: "CNY" })).toBeUndefined()
    expect(affordable({ input: Number.NaN, output: 1 })).toBeUndefined()
    expect(affordable({ input: -1, output: -1 })).toBeUndefined()
  })

  test("a stale or unknown claim never reaches a model", async () => {
    await expect(runDream(claim, new AbortController().signal)).resolves.toEqual({ result: "interrupted" })
  })

  test("an already aborted claim is interrupted without work", async () => {
    const controller = new AbortController()
    controller.abort()
    await expect(runDream(claim, controller.signal)).resolves.toEqual({ result: "interrupted" })
  })
})

