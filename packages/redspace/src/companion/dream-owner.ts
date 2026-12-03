// 261203 Red Desktop-only dream owner. The packaged desktop sidecar is the single place that measures
// online time: it counts while the app runs (minimized or showing Code included), stops on quit,
// sleep or suspend, and never credits a gap it did not observe. Dreaming needs a quiet companion
// (no real message for REST_IDLE_MS) plus accumulated awake time, at most one attempt per companion
// per rolling 24h. Ownership is a filesystem lease so a crashed sidecar cannot double-run, and a
// leftover in-flight attempt is marked interrupted instead of replayed.
// Decisions: docs/notes/proposed/architecture/2026-11-19-companion-heartbeat-dreams.md
import { Flock } from "@redcode-ai/core/util/flock"
import * as Log from "@redcode-ai/core/util/log"
import {
  advanceDreamTime,
  claimDream,
  finishDream,
  hasDreamsEnabled,
  interruptDreams,
  onDreamInvalidation,
} from "./dream-state"
import { runDream, type DreamOutcome } from "./dream-generation"

const log = Log.create({ service: "companion.dream" })

export const TICK_MS = 20_000
// A tick delayed by sleep, suspend or a stalled event loop must not turn into extra awake time.
const MAX_DELTA_MS = 2 * 60_000
const OWNER_KEY = "companion-dreams-owner"

export type DreamOwner = {
  setSuspended: (value: boolean) => void
  stop: () => Promise<void>
}

export function startDesktopDreams(initiallySuspended = false): DreamOwner {
  let suspended = initiallySuspended
  let stopped = false
  let last = performance.now()
  let timer: NodeJS.Timeout | undefined
  let lease: Flock.Lease | undefined
  let pumping: Promise<void> | undefined
  const inFlight = new Map<string, AbortController>()

  // Abort the matching generation as soon as a real message or a settings change lands. The attempt
  // stays recorded, so an aborted dream is reported as interrupted rather than charged and retried.
  const unsubscribe = onDreamInvalidation((id) => inFlight.get(id)?.abort())

  const pump = () => {
    if (pumping || stopped || suspended || !hasDreamsEnabled()) return
    pumping = (async () => {
      try {
        while (!stopped && !suspended) {
          const claim = claimDream(Date.now())
          if (!claim) return
          const controller = new AbortController()
          inFlight.set(claim.id, controller)
          const outcome = await runDream(claim, controller.signal).catch((error: unknown): DreamOutcome => {
            log.error("dream failed", { companionID: claim.id, runID: claim.runID, error: String(error) })
            return { result: "failed" as const } satisfies DreamOutcome
          })
          inFlight.delete(claim.id)
          finishDream(claim, outcome.result, outcome.usage)
          log.info("dream finished", {
            companionID: claim.id,
            runID: claim.runID,
            result: outcome.result,
            input: outcome.usage?.input,
            output: outcome.usage?.output,
          })
        }
      } finally {
        pumping = undefined
      }
    })().catch((error: unknown) => {
      // A database hiccup must never escape the interval callback and take the whole sidecar down.
      log.error("dream pump failed", { error: String(error) })
    })
  }

  const tick = () => {
    if (stopped) return
    const now = performance.now()
    const delta = now - last
    last = now
    try {
      if (!suspended && delta > 0) advanceDreamTime(Math.min(delta, MAX_DELTA_MS))
      pump()
    } catch (error) {
      log.error("dream clock tick failed", { error: String(error) })
    }
  }

  const ready = (async () => {
    try {
      // Single attempt, no waiting: another live owner (or a TUI side) means this one stays passive.
      lease = await Flock.tryAcquire(OWNER_KEY)
      if (!lease) {
        log.info("dream owner already held; not scheduling dreams in this process")
        return
      }
      interruptDreams()
      last = performance.now()
      timer = setInterval(tick, TICK_MS)
      timer.unref?.()
      tick()
    } catch (error) {
      log.warn("dream owner unavailable", { error: String(error) })
    }
  })()

  return {
    setSuspended(value: boolean) {
      if (stopped || suspended === value) return
      suspended = value
      last = performance.now()
      if (value) for (const controller of inFlight.values()) controller.abort()
    },
    async stop() {
      if (stopped) return
      stopped = true
      if (timer) clearInterval(timer)
      timer = undefined
      unsubscribe()
      for (const controller of inFlight.values()) controller.abort()
      await ready.catch(() => undefined)
      await pumping?.catch(() => undefined)
      const current = lease
      lease = undefined
      await current?.release().catch(() => undefined)
    },
  }
}



