// 260603 Red 版本一致性自检：编译前自动扫描
// 260814 Red 版本线合并改造：TUI/GUI 不再分线，全仓单一版本号（以 packages/redspace 为准）
// 检查范围：全部 @redcode-ai/* 包 + sdk 同号、README 双语徽章、CHANGELOG 条目、GUI 标题栏徽章
import { readFileSync } from "fs"
import { join, dirname } from "path"
import { fileURLToPath } from "url"
import { TOKEN_BABY_VERSION } from "../packages/ui/src/pet/token-baby"

const __dirname = dirname(fileURLToPath(import.meta.url))
const root = join(__dirname, "..")

function read(path: string): string {
  try {
    return readFileSync(join(root, path), "utf-8")
  } catch {
    return ""
  }
}

function extractPkgVersion(file: string): string {
  try {
    const json = JSON.parse(readFileSync(join(root, file), "utf-8"))
    return json.version || ""
  } catch {
    return ""
  }
}

// 版本号权威来源：TUI 包（合并线从 TUI 的 0.8.16 起递增）
const version = extractPkgVersion("packages/redspace/package.json")

// 全仓需同号的 package.json（storybook/script 无 version 字段，不列）
const VERSIONED_PACKAGES = [
  "packages/desktop/package.json",
  "packages/app/package.json",
  "packages/core/package.json",
  "packages/ui/package.json",
  "packages/web/package.json",
  "packages/llm/package.json",
  "packages/plugin/package.json",
  "packages/slack/package.json",
  "packages/http-recorder/package.json",
  "packages/effect-drizzle-sqlite/package.json",
  "packages/sdk/js/package.json",
]

const readmeZH = read("README.md")
const readmeEN = read("README.en.md")
const changelog = read("CHANGELOG.md")
// Token Baby 单独发版。核对最新功能条目，避免只改玩法、漏掉小本子的版本。
const babyRelease = /^- \*\*\[?Token Baby v(\d+(?:\.\d+)+)\b/m.exec(changelog)?.[1]

// GUI 入口不是固定文件名（V1 的 index.html 已退役，现由 rendererEntry() 决定）。
// 从 desktop 源码取入口名而不是 import 桌面包：script/ 的类型检查不该把 electron 侧代码拖进来。
// 取不到入口名时下面会明确报错，不会像写死路径那样静默失败。
const guiEntry = /return\s+"([^"]+\.html)"/.exec(read("packages/desktop/src/main/renderer-url.ts"))?.[1]
const guiHtml = guiEntry ? read(`packages/desktop/src/renderer/${guiEntry}`) : ""
const guiBadgeOk = guiHtml.includes("%REDCODE_VERSION%") || guiHtml.includes(`v${version}`)

const mismatched = VERSIONED_PACKAGES.map((file) => ({ file, v: extractPkgVersion(file) })).filter(
  (p) => p.v !== version,
)

const checks = [
  {
    name: `全仓同号（${VERSIONED_PACKAGES.length} 包）`,
    ok: mismatched.length === 0,
    detail: mismatched.length === 0 ? version : mismatched.map((p) => `${p.file}=${p.v || "(空)"}`).join(", "),
  },
  {
    name: "README 中文徽章",
    ok: readmeZH.includes(`版本/${version}`),
    detail: version,
  },
  {
    name: "README 英文徽章",
    ok: readmeEN.includes(`Version/${version}`),
    detail: version,
  },
  {
    name: "CHANGELOG 条目",
    ok: changelog.includes(`[${version}]`),
    detail: version,
  },
  {
    name: "Token Baby 功能版本",
    ok: babyRelease === TOKEN_BABY_VERSION,
    detail: `小本子 v${TOKEN_BABY_VERSION} / 更新日志 ${babyRelease ? "v" + babyRelease : "缺少版本条目"}`,
  },
  {
    // %REDCODE_VERSION% 占位符 = 构建时自动注入，永远跟随 package.json，视为一致
    name: "GUI 标题栏徽章",
    ok: guiBadgeOk,
    detail: !guiEntry
      ? "renderer-url.ts 里找不到入口 html"
      : guiHtml
        ? guiBadgeOk
          ? version
          : `${guiEntry} 无 %REDCODE_VERSION%`
        : `缺 packages/desktop/src/renderer/${guiEntry}`,
  },
]

console.log("")
console.log("=== 版本一致性自检（单一版本线）===")
console.log("")
console.log(`  版本 v${version}`)
for (const c of checks) {
  console.log(`    ${c.name.padEnd(14)} ${c.ok ? "✅ " : "❌ "}${c.detail}`)
}
console.log("")

if (checks.every((c) => c.ok)) {
  console.log("  ✅ 版本一致，可以发布")
} else {
  console.log("  ❌ 版本不一致！上面标记 ❌ 的需要补")
  process.exit(1)
}
