import { expect, test } from "bun:test"
import { startupFailure, trackStartup } from "./sidecar-startup"

test("reports the last completed startup stage without exception contents or connection strings", () => {
  const startup = trackStartup()
  startup.enter("core")
  startup.enter("storage")
  startup.enter("migration")
  startup.enter("migration")
  const failure = Object.assign(new Error("secret connection details"), { code: "SQLITE_BUSY" })
  const result = startup.failure(startupFailure(failure)).message
  expect(result).toContain("初始化存储")
  expect(result).toContain("迁移数据库")
  expect(result).toContain("database-busy")
  expect(result).not.toContain("secret")
  expect(startupFailure({ code: "secret" })).toBe("startup-error")
})

test("only forward stage and migration progress renew the stall timeout", () => {
  const startup = trackStartup()
  expect(startup.enter("migration")).toBe(true)
  expect(startup.enter("migration")).toBe(false)
  expect(startup.enter("storage")).toBe(false)
  const progress = (value: number) => startup.migration({ type: "InProgress", value })
  expect([progress(0), progress(18), progress(18), progress(4), progress(101), progress(100)])
    .toEqual([true, true, false, false, false, true])
  expect(startup.migration({ type: "Done" })).toBe(true)
  expect(startup.migration({ type: "Done" })).toBe(false)
  expect(startup.enter("listen")).toBe(true)
  expect(progress(55)).toBe(false)
  expect(startup.enter("health")).toBe(true)
  expect(startup.failure("unexpected secret").details)
    .toEqual({ stage: "health", completed: "listen", reason: "startup-error" })
})
