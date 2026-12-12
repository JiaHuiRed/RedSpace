import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { parse } from "jsonc-parser"

const root = join(import.meta.dir, "..")
const seed = parse(readFileSync(join(root, "seed", "redcode.home.jsonc"), "utf8"), [], { allowTrailingComma: true })

function check(overrides: Record<string, unknown>) {
  const temp = join(root, ".redcode", "temp")
  mkdirSync(temp, { recursive: true })
  const home = mkdtempSync(join(temp, "shadowing-"))
  try {
    mkdirSync(join(home, ".redcode"))
    writeFileSync(join(home, ".redcode", "redcode.jsonc"), JSON.stringify({ ...seed, ...overrides }), "utf8")
    const result = Bun.spawnSync([process.execPath, join(import.meta.dir, "check-config-shadowing.ts")], {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      timeout: 10_000,
    })
    return { code: result.exitCode, output: result.stdout.toString() }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
}

const pair = { light: "a/fast", strong: "b/deep" }

test("工程页保存本机 Shell、双档模型和可选推理强度不阻断推送", () => {
  const result = check({
    shell: "C:\\Program Files\\Git\\bin\\bash.exe",
    shellRouting: { agentDefault: "git-bash" },
    subagent_models: { explore: pair, execute: { ...pair, light_variant: "default", strong_variant: "high" } },
  })
  expect(result.code).toBe(0)
  expect(result.output).toContain("无未登记差异")
})

test("两个角色恢复继承仍能通过", () => {
  expect(check({ subagent_models: { explore: "inherit", execute: "inherit" } }).code).toBe(0)
})

test("不完整的双档配置和未知的继承值不算个人偏好", () => {
  const result = check({ subagent_models: { explore: { light: pair.light }, execute: "auto" } })
  expect(result.code).toBe(1)
  expect(result.output).toContain("只在 jsonc：subagent_models.explore.light")
  expect(result.output).toContain("只在 jsonc：subagent_models.execute")
})

test("同一配置段内的未知键和缺失的模板键仍阻断推送", () => {
  const result = check({
    shell: undefined,
    shellRouting: { agentDefaut: "git-bash" },
    subagent_models: { explore: { ...pair, light_varaint: "low" }, other: pair },
  })
  expect(result.code).toBe(1)
  expect(result.output).toContain("只在 seed：shell")
  expect(result.output).toContain("只在 jsonc：shellRouting.agentDefaut")
  expect(result.output).toContain("只在 jsonc：subagent_models.explore.light_varaint")
  expect(result.output).toContain("只在 jsonc：subagent_models.other.light")
})
