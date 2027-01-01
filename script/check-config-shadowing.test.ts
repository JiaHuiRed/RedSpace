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

test("模型选择器保存和重置个人压缩阈值不阻断推送", () => {
  const model_thresholds = {
    "openai/gpt-6.3-astra": 300_000,
    "openai/gpt-6.3-astra-fast": 300_000,
    "gateway/organization/model": 2_000_000,
    "deepseek/deepseek-flash": 0,
  }
  expect(check({ compaction: { ...seed.compaction, model_thresholds } }).code).toBe(0)
  const result = check({ compaction: { ...seed.compaction, model_thresholds, model_threshholds: 42 } })
  expect(result.code).toBe(1)
  expect(result.output).toContain("只在 jsonc：compaction.model_threshholds")
  expect(result.output).not.toContain("只在 jsonc：compaction.model_thresholds.")
})

test("压缩阈值只认可按供应商和模型保存的整数，不放过畸形键值", () => {
  for (const model_thresholds of [
    { model: 100 }, { "provider/": 100 }, { "provider/id": { nested: 1 } },
    ...[-1, 0.5, 2_000_001, "300000", null, []].map((value) => ({ "provider/id": value })),
  ]) {
    expect(check({ compaction: { ...seed.compaction, model_thresholds } }).code).toBe(1)
  }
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
