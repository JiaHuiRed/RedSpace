// 261203 Red The dream clock is measured, never inferred from the wall clock. These tests drive both
// the measured online delta and the wall value handed to a claim, so sleep/quit gaps and the 24h
// spend cap are distinguishable without waiting on real time.
// Decisions: docs/notes/proposed/architecture/2026-11-19-companion-heartbeat-dreams.md
import { describe, expect, test } from "bun:test"
import {
  ATTEMPT_WINDOW_MS,
  MIN_ONLINE_MS,
  REST_IDLE_MS,
  advanceDreamTime,
  claimDream,
  configureDream,
  dreamStatus,
  finishDream,
  interruptDreams,
  isDreamCurrent,
  recordDreamActivity,
} from "@/companion/dream-state"

const model = { providerID: "test", modelID: "dream" }
const HOUR = 60 * 60 * 1000

function enabled(id: string) {
  configureDream(id, model)
  return id
}

describe("companion dream clock", () => {
  test("stays off until a model is chosen, and disabling clears the clock", () => {
    const id = "dream-off"
    expect(dreamStatus(id).phase).toBe("off")
    configureDream(id, null)
    expect(dreamStatus(id).phase).toBe("off")

    enabled(id)
    advanceDreamTime(MIN_ONLINE_MS)
    expect(dreamStatus(id).phase).toBe("resting")
    configureDream(id, null)
    const status = dreamStatus(id)
    expect(status.phase).toBe("off")
    expect(status.onlineMs).toBe(0)
    expect(status.model).toBeUndefined()
  })

  test("falls asleep after half an hour quiet, but only a full day of company pays for a dream", () => {
    const id = enabled("dream-threshold")
    advanceDreamTime(2 * HOUR)
    // Quiet time alone already reads as sleeping; awake accumulation is what enables the attempt.
    expect(dreamStatus(id).phase).toBe("resting")
    const createdAt = Date.now()
    recordDreamActivity({ companionID: id, sessionID: "ses_threshold", messageID: "msg_threshold", createdAt })
    expect(dreamStatus(id).phase).toBe("awake")
    advanceDreamTime(REST_IDLE_MS)
    expect(dreamStatus(id).phase).toBe("resting")
    expect(claimDream(Date.now())?.id).toBe(id)
    configureDream(id, null)
  })

  test("a real user message wakes her and restarts the quiet half hour", () => {
    const id = enabled("dream-wake")
    advanceDreamTime(MIN_ONLINE_MS)
    expect(dreamStatus(id).phase).toBe("resting")

    const createdAt = Date.now()
    recordDreamActivity({ companionID: id, sessionID: "ses_wake", messageID: "msg_wake", createdAt })
    expect(dreamStatus(id).idleMs).toBe(0)
    expect(dreamStatus(id).phase).toBe("awake")

    // A retried submit of the same message cannot wake her twice.
    recordDreamActivity({ companionID: id, sessionID: "ses_wake", messageID: "msg_wake", createdAt })
    expect(dreamStatus(id).idleMs).toBe(0)

    advanceDreamTime(REST_IDLE_MS - 1)
    expect(dreamStatus(id).phase).toBe("awake")
    advanceDreamTime(1)
    expect(dreamStatus(id).phase).toBe("resting")
    // Release the pending source so later cases do not claim this companion's material.
    configureDream(id, null)
  })

  test("messages from before enrollment or before the last attempt are not material", () => {
    const id = enabled("dream-old")
    const createdAt = Date.now()
    recordDreamActivity({ companionID: id, sessionID: "ses_old", messageID: "msg_old", createdAt: createdAt - 60_000 })
    advanceDreamTime(MIN_ONLINE_MS)
    // She is otherwise eligible; only the missing post-enrollment source keeps her from claiming.
    expect(dreamStatus(id).phase).toBe("resting")
    expect(claimDream(Date.now())?.id).not.toBe(id)
  })

  test("claims each accepted message once and records a durable attempt", () => {
    const id = enabled("dream-claim")
    const now = Date.now()
    recordDreamActivity({ companionID: id, sessionID: "ses_claim", messageID: "msg_claim", createdAt: now })
    advanceDreamTime(MIN_ONLINE_MS)

    const claim = claimDream(now)
    expect(claim).toEqual({
      id,
      runID: expect.any(String),
      sessionID: "ses_claim",
      messageID: "msg_claim",
      model,
    })
    expect(isDreamCurrent(claim!)).toBe(true)
    // While the attempt is recorded as attempted, no second claim may start.
    expect(claimDream(now)).toBeUndefined()

    finishDream(claim!, "written", { input: 800, output: 120 })
    const status = dreamStatus(id)
    expect(status.phase).toBe("awake")
    expect(status.lastResult).toBe("written")
    expect(status.lastDreamAt).toBeGreaterThan(0)
    // The consumed source cannot seed another dream, and the attempt now fences.
    expect(claimDream(now)).toBeUndefined()
    expect(isDreamCurrent(claim!)).toBe(false)
  })

  test("at most one paid attempt per companion in a rolling 24 hours", () => {
    const id = enabled("dream-cap")
    const base = Date.now()
    recordDreamActivity({ companionID: id, sessionID: "ses_cap", messageID: "msg_cap_1", createdAt: base })
    advanceDreamTime(MIN_ONLINE_MS)
    const claim = claimDream(base)
    expect(claim).toBeDefined()
    finishDream(claim!, "written")

    recordDreamActivity({ companionID: id, sessionID: "ses_cap", messageID: "msg_cap_2", createdAt: base + 1 })
    advanceDreamTime(MIN_ONLINE_MS)
    expect(claimDream(base + ATTEMPT_WINDOW_MS - 1)).toBeUndefined()
    expect(claimDream(base + ATTEMPT_WINDOW_MS)).toBeDefined()
  })

  test("a leftover attempt is interrupted, not replayed or recharged", () => {
    const id = enabled("dream-crash")
    recordDreamActivity({ companionID: id, sessionID: "ses_crash", messageID: "msg_crash", createdAt: Date.now() })
    advanceDreamTime(MIN_ONLINE_MS)
    const claim = claimDream(Date.now())
    expect(claim).toBeDefined()

    interruptDreams()
    expect(dreamStatus(id).phase).toBe("awake")
    expect(dreamStatus(id).lastResult).toBe("interrupted")
    expect(isDreamCurrent(claim!)).toBe(false)
    expect(claimDream(Date.now())).toBeUndefined()
  })

  test("re-enabling does not refund the attempt window or reuse stale material", () => {
    const id = enabled("dream-toggle")
    const base = Date.now()
    recordDreamActivity({ companionID: id, sessionID: "ses_toggle", messageID: "msg_toggle_1", createdAt: base })
    advanceDreamTime(MIN_ONLINE_MS)
    const claim = claimDream(base)
    finishDream(claim!, "written")

    configureDream(id, null)
    configureDream(id, model)
    recordDreamActivity({ companionID: id, sessionID: "ses_toggle", messageID: "msg_toggle_2", createdAt: base + 1 })
    advanceDreamTime(MIN_ONLINE_MS)
    expect(claimDream(base + ATTEMPT_WINDOW_MS - 1)).toBeUndefined()
  })

  test("the same configuration is idempotent and keeps the measured clock", () => {
    const id = enabled("dream-idempotent")
    advanceDreamTime(HOUR)
    configureDream(id, model)
    expect(dreamStatus(id).onlineMs).toBe(HOUR)
  })
})

for (const gap of [0, 1]) {
  test(`claims the newest exchange even when messages are ${gap} ms apart and never falls back to older material`, () => {
    const id = enabled("dream-latest-" + gap)
    const source = { companionID: id, sessionID: "ses_latest", createdAt: Date.now() }
    try {
      recordDreamActivity({ ...source, messageID: "msg_b", createdAt: source.createdAt + gap })
      recordDreamActivity({ ...source, messageID: "msg_a" })
      advanceDreamTime(MIN_ONLINE_MS)
      const claim = claimDream(source.createdAt + gap)
      expect(claim?.messageID).toBe("msg_b")
      finishDream(claim!, "unavailable")
      advanceDreamTime(MIN_ONLINE_MS)
      expect(claimDream(source.createdAt + ATTEMPT_WINDOW_MS)).toBeUndefined()
    } finally {
      configureDream(id, null)
    }
  })
}

test("keeps the oldest waiting conversation first without consuming another conversation", () => {
  const id = enabled("dream-order")
  const base = Date.now()
  try {
    for (const [offset, sessionID] of ["ses_first", "ses_other", "ses_first"].entries()) {
      recordDreamActivity({ companionID: id, sessionID, messageID: "msg_" + offset, createdAt: base + offset })
    }
    advanceDreamTime(MIN_ONLINE_MS)
    const first = claimDream(base + 3)!
    expect([first.sessionID, first.messageID]).toEqual(["ses_first", "msg_2"])
    finishDream(first, "unavailable")
    advanceDreamTime(MIN_ONLINE_MS)
    const second = claimDream(base + 4)!
    expect([second.sessionID, second.messageID]).toEqual(["ses_other", "msg_1"])
    finishDream(second, "empty")
  } finally {
    configureDream(id, null)
  }
})
