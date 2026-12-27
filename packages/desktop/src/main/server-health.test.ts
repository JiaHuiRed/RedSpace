import { describe, expect, test } from "bun:test"
import { waitForSidecarHealth } from "./server-health"

describe("sidecar health contract", () => {
  test("resolves only after a health probe succeeds", async () => {
    let now = 0
    let checks = 0

    await waitForSidecarHealth({
      timeoutMs: 250,
      check: async () => ++checks >= 2,
      now: () => now,
      sleep: async (ms) => {
        now += ms
      },
    })

    expect(checks).toBe(2)
  })

  test("rejects when the health deadline expires", async () => {
    let now = 0

    await expect(
      waitForSidecarHealth({
        timeoutMs: 250,
        check: async () => false,
        now: () => now,
        sleep: async (ms) => {
          now += ms
        },
      }),
    ).rejects.toThrow("Sidecar health check timed out after 250ms")
  })

  test("rejects when the sidecar exits before becoming healthy", async () => {
    let now = 0
    let exited = false

    await expect(
      waitForSidecarHealth({
        timeoutMs: 250,
        check: async () => false,
        getFailure: () => (exited ? new Error("sidecar exited") : undefined),
        now: () => now,
        sleep: async (ms) => {
          exited = true
          now += ms
        },
      }),
    ).rejects.toThrow("sidecar exited")
  })
})

test("rechecks process exit and deadline even if a late probe reports success", async () => {
  for (const mode of ["exit", "timeout"]) {
    let now = 0
    let failure: Error | undefined
    await expect(waitForSidecarHealth({
      timeoutMs: 250,
      now: () => now,
      getFailure: () => failure,
      check: async () => {
        if (mode === "exit") failure = new Error("sidecar exited")
        else now = 250
        return true
      },
    })).rejects.toThrow(mode === "exit" ? "sidecar exited" : "timed out")
  }
})

test("stop cancels the in-flight probe and ignores its late success", async () => {
  const lifetime = new AbortController()
  const probe = Promise.withResolvers<boolean>()
  let active: AbortSignal | undefined
  const waiting = waitForSidecarHealth({
    timeoutMs: 30_000,
    signal: lifetime.signal,
    check: (signal) => {
      active = signal
      return probe.promise
    },
  })
  lifetime.abort(new Error("stopped"))
  probe.resolve(true)
  await expect(waiting).rejects.toThrow("stopped")
  expect(active?.aborted).toBe(true)
})

test("a probe that ignores cancellation cannot hold readiness past the deadline", async () => {
  const hung = Promise.withResolvers<boolean>()
  await expect(waitForSidecarHealth({ timeoutMs: 20, check: () => hung.promise })).rejects.toThrow("timed out")
  hung.resolve(true)
}, 1_000)
