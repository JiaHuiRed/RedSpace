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
