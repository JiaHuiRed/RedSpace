import { describe, expect, test } from "bun:test"
import { snapshot, stopSidecarRoot, terminate, validPid } from "./sidecar-process"

describe("forced sidecar shutdown", () => {
  test("uses the specific utility handle, including on synchronous host exit", () => {
    let calls = 0
    stopSidecarRoot({ kill: () => ++calls === 1 })
    expect(calls).toBe(1)
    expect(() =>
      stopSidecarRoot({
        kill() {
          throw new Error("exited")
        },
      }),
    ).not.toThrow()
  })

  test("refuses invalid identities before invoking a process command", async () => {
    for (const pid of [NaN, Infinity, -1, 0, 1, 1.5, 2 ** 32]) {
      expect(validPid(pid)).toBe(false)
      expect(await snapshot(pid)).toEqual([])
    }
    await expect(terminate([{ pid: process.pid, parent: 2, created: 1, descendants: true }])).rejects.toThrow()
    await expect(terminate([{ pid: 10, parent: 2, created: NaN, descendants: false }])).rejects.toThrow()
  })
})
