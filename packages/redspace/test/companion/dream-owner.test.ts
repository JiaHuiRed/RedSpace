import { expect, spyOn, test } from "bun:test"
import { Flock } from "@redcode-ai/core/util/flock"
import * as generation from "@/companion/dream-generation"
import { startDesktopDreams, TICK_MS } from "@/companion/dream-owner"
import * as dreams from "@/companion/dream-state"

const lease = { release: async () => {}, [Symbol.asyncDispose]: async () => {} }

for (const first of ["idle", "error"]) {
  test(`dream owner keeps polling after an ${first} first claim, without overlapping attempts`, async () => {
    const id = "dream-owner-" + first
    const lock = spyOn(Flock, "tryAcquire").mockResolvedValue(lease)
    const timers = spyOn(globalThis, "setInterval")
    const claim = spyOn(dreams, "claimDream")
    if (first === "idle") claim.mockReturnValueOnce(undefined)
    if (first === "error") claim.mockImplementationOnce(() => { throw new Error("temporary failure") })
    const pending = Promise.withResolvers<generation.DreamOutcome>()
    const run = spyOn(generation, "runDream").mockReturnValue(pending.promise)
    dreams.configureDream(id, { providerID: "test", modelID: "dream" })
    dreams.recordDreamActivity({ companionID: id, sessionID: "ses_owner", messageID: "msg_owner", createdAt: Date.now() })
    dreams.advanceDreamTime(dreams.MIN_ONLINE_MS)
    const owner = startDesktopDreams()
    try {
      await Bun.sleep(0)
      const tick = timers.mock.calls.find(([, interval]) => interval === TICK_MS)?.[0]
      if (typeof tick !== "function") throw new Error("missing dream timer")
      expect(claim).toHaveBeenCalledTimes(1)
      tick()
      tick()
      expect(claim).toHaveBeenCalledTimes(2)
      expect(run).toHaveBeenCalledTimes(1)
      expect(run.mock.calls[0]![0].id).toBe(id)
      owner.setSuspended(true)
      expect(run.mock.calls[0]![1].aborted).toBe(true)
    } finally {
      pending.resolve({ result: "interrupted" })
      await owner.stop()
      dreams.configureDream(id, null)
      for (const spy of [run, claim, timers, lock]) spy.mockRestore()
    }
  })
}

test("stopping before the lease arrives releases it without starting the clock", async () => {
  const release = spyOn(lease, "release")
  const lock = spyOn(Flock, "tryAcquire").mockResolvedValue(lease)
  const timers = spyOn(globalThis, "setInterval")
  try {
    await startDesktopDreams().stop()
    expect(release).toHaveBeenCalledTimes(1)
    expect(timers.mock.calls.some(([, interval]) => interval === TICK_MS)).toBe(false)
  } finally {
    timers.mockRestore()
    lock.mockRestore()
    release.mockRestore()
  }
})
