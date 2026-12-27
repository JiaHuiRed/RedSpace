import { setTimeout as delay } from "node:timers/promises"

type SidecarHealthWaitInput = {
  timeoutMs: number
  check: (signal: AbortSignal) => Promise<boolean>
  signal?: AbortSignal
  getFailure?: () => Error | undefined
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

// 260916 Red health wait resolves only after a confirmed probe and rejects on exit/timeout.
// See docs/notes/implemented/bug-fix/2026-09-16-sidecar-health-contract.md.
export async function waitForSidecarHealth(input: SidecarHealthWaitInput) {
  const now = input.now ?? Date.now
  const deadline = now() + input.timeoutMs
  const timeout = new Error("Sidecar health check timed out after " + input.timeoutMs + "ms")
  const timer = new AbortController()
  const signal = input.signal ? AbortSignal.any([input.signal, timer.signal]) : timer.signal
  const sleep = input.sleep ?? ((ms: number) => delay(ms, undefined, { signal }))
  const assertActive = () => {
    signal.throwIfAborted()
    const failure = input.getFailure?.()
    if (failure) throw failure
    if (now() >= deadline) throw timeout
  }

  async function poll() {
    while (true) {
      assertActive()
      const healthy = await input.check(signal)
      // A successful HTTP reply may already be queued when this process exits.
      assertActive()
      if (healthy) return
      await sleep(Math.min(100, deadline - now()))
    }
  }

  // Bound even a probe that ignores cancellation. Only one timer/listener per wait.
  signal.throwIfAborted()
  const stopped = Promise.withResolvers<never>()
  const cancel = () => stopped.reject(signal.reason)
  signal.addEventListener("abort", cancel, { once: true })
  const watchdog = setTimeout(() => timer.abort(timeout), input.timeoutMs)
  try {
    await Promise.race([stopped.promise, poll()])
    assertActive()
  } finally {
    clearTimeout(watchdog)
    signal.removeEventListener("abort", cancel)
  }
}
