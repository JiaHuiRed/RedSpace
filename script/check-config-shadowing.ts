// 261012 Red 配置遮蔽审计：local / jsonc / seed 三层同名键值冲突报告。
//
// 背景：RedCode 配置是多层合并（remeda mergeDeep，叶子级逐键遮蔽，local 层优先）。
// 261012 实测踩坑：`redcode.local.jsonc` 里残留 trigger_tokens 250000，遮蔽了
// `redcode.jsonc` 里新改的 360000，引擎按旧值触发压缩——「明明改了配置却没生效」。
// 本工具把三层配置扁平化后全键对比，列出所有遮蔽点，供人工裁决哪些是本机有意覆盖、
// 哪些是忘了同步的遗留值。
//
// 用法：bun script/check-config-shadowing.ts
// 退出码：0 = 无漂移；1 = jsonc 与 seed 存在未登记的结构差异；2 = 配置文件解析失败。
// 注意：local 遮蔽 jsonc 的冲突不等于错误（本机 venv 路径、私有 provider 都是有意
// 覆盖），local 层不参与判定。判定只针对 jsonc 与 seed：模板只补缺不覆盖已有，
// live 改了不跟，新机器就少一块能力（261111 实测：MCP 白名单漏同步、
// su-prememory 白名单留空）。确有本机理由的差异登记到 LOCAL_OVERRIDES 并写清原因；
// 不登记就失败——宁可响，不静默跳过。
import { homedir } from "os"
import { join, dirname } from "path"
import { fileURLToPath } from "url"
import { existsSync, readFileSync } from "fs"
import { parse as parseJsonc, printParseErrorCode, type ParseError } from "jsonc-parser"
import { MAX_TOKENS } from "../packages/redspace/src/config/native-compaction"

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, "..")
const home = homedir()

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function flatten(value: unknown, prefix = "", out: Record<string, unknown> = {}) {
  if (!isRecord(value)) return out
  for (const [key, item] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key
    if (isRecord(item)) flatten(item, path, out)
    else out[path] = Array.isArray(item) ? JSON.stringify(item) : item
  }
  return out
}

function diffKeys(a: Record<string, unknown>, b: Record<string, unknown>): string[] {
  return Object.keys(a)
    .filter((k) => k in b && JSON.stringify(a[k]) !== JSON.stringify(b[k]))
    .sort()
}

function display(path: string, value: unknown) {
  return /(?:key|token|secret|password|authorization|credential)/i.test(path.split(".").at(-1) ?? "")
    ? '"[REDACTED]"'
    : JSON.stringify(value)
}

// 261111 Red 允许的本机覆盖：值不同但合法。新增条目必须写清为什么模板不该跟。
const LOCAL_OVERRIDES = new Map<string, string>([
  ["disabled_providers", "本机禁用列表按可用账号调整"],
  ["mcp.web-search.environment.HTTP_PROXY", "本机代理端口，模板不能写死"],
  ["experimental.repeated_tool_failure_limit", "本机显式保留 2 步止损，模板默认已调整为 5 步"],
])

let failed = false
function load(path: string, optional = false): Record<string, unknown> {
  try {
    const errors: ParseError[] = []
    const value = parseJsonc(readFileSync(path, "utf8"), errors, { allowTrailingComma: true })
    if (errors.length) throw new Error(errors.map((error) => printParseErrorCode(error.error)).join(", "))
    if (!isRecord(value)) throw new Error("Expected a JSON object")
    return value
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return {}
    console.error(`[check-config-shadowing] failed to parse ${path}: ${error}`)
    failed = true
    return {}
  }
}

const local = flatten(load(join(home, ".redcode", "redcode.local.jsonc"), true))
// 261111 Red 仓库级门禁不依赖个人环境：全新 clone 没有 ~/.redcode/redcode.jsonc 时，
// 原先 readFileSync 抛 ENOENT → exit 2 → pre-push 因 set -e 拦下 push。缺 live 配置
// 直接跳过本机比对；有配置的开发环境照旧严格检查。
if (!existsSync(join(home, ".redcode", "redcode.jsonc"))) {
  console.log("[check-config-shadowing] 未找到 ~/.redcode/redcode.jsonc，跳过本机配置比对")
  process.exit(0)
}
const config = load(join(home, ".redcode", "redcode.jsonc"))
const main = flatten(config)
const seed = flatten(load(join(root, "seed", "redcode.home.jsonc")))
if (failed) process.exit(2)

console.log("=== local 遮蔽 jsonc（同键不同值，逐条裁决是否有意）===")
const shadowed = diffKeys(local, main)
for (const key of shadowed) {
  console.log(`  ${key}`)
  console.log(`    local: ${display(key, local[key])}`)
  console.log(`    jsonc: ${display(key, main[key])}`)
}
if (shadowed.length === 0) console.log("  (none)")

console.log("=== local 独有（纯本机层，通常无需处理）===")
const localOnly = Object.keys(local).filter((k) => !(k in main)).sort()
for (const key of localOnly) console.log(`  ${key} = ${display(key, local[key])}`)
if (localOnly.length === 0) console.log("  (none)")

console.log("=== jsonc 与 seed 不同（参考：seed 只补缺不覆盖已有）===")
const seedDiff = diffKeys(main, seed)
for (const key of seedDiff) {
  console.log(`  ${key}`)
  console.log(`    jsonc: ${display(key, main[key])}`)
  console.log(`    seed:  ${display(key, seed[key])}`)
}
if (seedDiff.length === 0) console.log("  (none)")

// 工程页把个人偏好写回 jsonc。只登记实际设置的字段，不放行整个配置段或缺失的模板键。
// Validate before flattening turns arrays into strings. Switching off leaves
// the previously selected model and variant in the user's JSONC.
const suggestions = config.composer_suggestions
if (suggestions !== undefined) {
  if (
    !isRecord(suggestions) ||
    (suggestions.mode !== "off" && suggestions.mode !== "rules" && suggestions.mode !== "model") ||
    ((suggestions.mode === "model" || suggestions.model !== undefined) &&
      (typeof suggestions.model !== "string" || !/^[^/]+\/.+/.test(suggestions.model))) ||
    (suggestions.variant !== undefined && typeof suggestions.variant !== "string") ||
    Object.keys(suggestions).some((key) => !["mode", "model", "variant"].includes(key))
  ) {
    console.error("[check-config-shadowing] 无效的 composer_suggestions 配置")
    process.exit(1)
  }
  for (const field of Object.keys(suggestions)) {
    LOCAL_OVERRIDES.set(`composer_suggestions.${field}`, "下一步联想由用户在工程页按账号偏好设置")
  }
}
// 模型 ID 可以含点和斜杠。按原始映射校验并登记，不能从扁平键反推，更不能放行整个 compaction。
const thresholds = isRecord(config.compaction) ? config.compaction.model_thresholds : undefined
if (thresholds !== undefined) {
  if (!isRecord(thresholds)) {
    console.error("[check-config-shadowing] 无效的 compaction.model_thresholds 配置")
    process.exit(1)
  }
  for (const [id, value] of Object.entries(thresholds)) {
    if (!/^[^/\s]+\/\S+$/.test(id) || typeof value !== "number" || !Number.isInteger(value) || value < 0 || value > MAX_TOKENS) {
      console.error("[check-config-shadowing] 压缩阈值应为 provider/model 对应的 0 至 " + MAX_TOKENS + " 整数")
      process.exit(1)
    }
    LOCAL_OVERRIDES.set(`compaction.model_thresholds.${id}`, "模型选择器按个人可用窗口保存压缩阈值，0 表示恢复默认")
  }
}
if (seedDiff.includes("shell") && typeof main.shell === "string") {
  LOCAL_OVERRIDES.set("shell", "终端 Shell 路径取决于本机安装位置，模板保留通用命令")
}
const routing = main["shellRouting.agentDefault"]
if (routing === "git-bash" || routing === "powershell" || routing === "legacy") {
  LOCAL_OVERRIDES.set("shellRouting.agentDefault", "Windows 代理按本机可用的 Shell 选路")
}
for (const role of ["explore", "execute"]) {
  const key = `subagent_models.${role}`
  if (main[key] === "inherit") LOCAL_OVERRIDES.set(key, "工程页恢复继承时按角色写入 inherit")
  if (typeof main[`${key}.light`] !== "string" || typeof main[`${key}.strong`] !== "string") continue
  for (const field of ["light", "strong", "light_variant", "strong_variant"]) {
    const path = `${key}.${field}`
    if (typeof main[path] === "string") LOCAL_OVERRIDES.set(path, "模型档位和推理强度取决于个人账号可用的模型")
  }
}

// 261111 Red 判定：key 集合双向相等 + 值逐条一致，未登记即失败。
const jsoncOnly = Object.keys(main)
  .filter((key) => !(key in seed) && !LOCAL_OVERRIDES.has(key))
  .sort()
const seedOnly = Object.keys(seed)
  .filter((key) => !(key in main) && !LOCAL_OVERRIDES.has(key))
  .sort()
const drifted = seedDiff.filter((key) => !LOCAL_OVERRIDES.has(key))
const stale = [...LOCAL_OVERRIDES.keys()].filter((key) => {
  const inMain = key in main
  const inSeed = key in seed
  if (inMain !== inSeed) return false
  return !inMain || main[key] === seed[key]
})

console.log("=== 门禁：jsonc 与 seed 必须同步（本机定制登记在 LOCAL_OVERRIDES）===")
if (jsoncOnly.length === 0 && seedOnly.length === 0 && drifted.length === 0) {
  console.log(`  ✅ 无未登记差异（已登记本机覆盖 ${LOCAL_OVERRIDES.size} 条）`)
} else {
  for (const key of drifted) console.log(`  ❌ 值不同：${key}`)
  for (const key of jsoncOnly) console.log(`  ❌ 只在 jsonc：${key}`)
  for (const key of seedOnly) console.log(`  ❌ 只在 seed：${key}`)
  console.error(
    `[check-config-shadowing] ${jsoncOnly.length + seedOnly.length + drifted.length} 处未登记的漂移：同步另一边，或确有本机理由则登记到 LOCAL_OVERRIDES。`,
  )
  process.exit(1)
}
if (stale.length) console.log(`  ℹ️ 已失效的本机覆盖登记（可删除）：${stale.join(", ")}`)
