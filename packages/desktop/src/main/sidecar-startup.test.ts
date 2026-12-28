import { expect, test } from "bun:test"
import { describeStartup, startupFailure, trackStartup } from "./sidecar-startup"

test("distinguishes wrapped Node SQLite lock errors from invalid databases without exposing SQL", () => {
  const failure = (errcode: number) => startupFailure(new Error("private query", {
    cause: Object.assign(new Error("private database path"), { code: "ERR_SQLITE_ERROR", errcode }),
  }))
  for (const code of [5, 6, 517]) expect(failure(code)).toBe("database-busy")
  for (const code of [11, 26, 779]) expect(failure(code)).toBe("database-invalid")
  expect(failure(19)).toBe("startup-error")
  expect(startupFailure({ errcode: 5, message: "SQLITE_BUSY" })).toBe("startup-error")
  const detail = trackStartup().failure(failure(26)).details
  expect(describeStartup(detail, "zh")).toContain("数据库格式异常")
  expect(describeStartup(detail, "en")).not.toContain("private")
})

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
