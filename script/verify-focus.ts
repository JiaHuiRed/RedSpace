import { realpathSync, statSync } from "node:fs"
import { relative, resolve } from "node:path"
import { parseArgs } from "node:util"
import { processBound } from "../packages/redspace/script/lane-inventory"

const root = resolve(import.meta.dir, "..")
const { values, positionals } = parseArgs({
  args: process.argv.slice(2),
  allowPositionals: true,
  options: {
    types: { type: "boolean" },
    parallel: { type: "boolean" },
    isolate: { type: "boolean" },
    plan: { type: "boolean" },
  },
})
if (!positionals.length || (values.parallel && !values.types)) {
  throw new Error("bun run verify:focus [--types [--parallel]] [--isolate] [--plan] packages/…")
}

// app、desktop 和 ui 的全量脚本自带 src，追加路径也会跑全包。
const runners = new Map([
  ["redspace", ["run", "test"]],
  ["core", ["run", "test"]],
  ["llm", ["run", "test"]],
  ["app", ["run", "test:one"]],
  ["desktop", ["test", "--preload", "./bun-preload.ts"]],
  ["ui", ["test", "--conditions=browser"]],
])

const selected = new Map<string, Set<string>>()
for (const arg of positionals) {
  const input = realpathSync(resolve(root, arg.replaceAll("\\", "/")))
  const file = relative(root, input).replaceAll("\\", "/")
  const match = /^packages\/([^/]+)\/((?:src|test|script)\/.+)\.tsx?$/.exec(file)
  if (!match || !runners.has(match[1]) || !statSync(input).isFile()) {
    throw new Error(`不支持的路径，请按包级指南验证 ${arg}`)
  }
  const [, pkg, stem] = match
  const tests = selected.get(pkg) ?? new Set<string>()
  selected.set(pkg, tests)
  if (stem.endsWith(".test")) {
    tests.add(file)
    continue
  }

  // 只推导同名测试。跨模块、不同名的行为回归由调用方显式补选。
  const mirror = stem.replace(/^src\//, "test/")
  const roots = new Set([stem, mirror, mirror.replace(/\/([^/]+)\/index$/, "/$1/$1")])
  const matches = [...roots]
    .flatMap((name) => ["ts", "tsx"].map((ext) => `packages/${pkg}/${name}.test.${ext}`))
    .filter((candidate) => statSync(resolve(root, candidate), { throwIfNoEntry: false })?.isFile())
  if (!matches.length) throw new Error(`${arg} 没有同名测试，请改传相关 .test.ts 或 .test.tsx 路径`)
  for (const path of matches) tests.add(path)
}

type Job = { cwd: string; args: string[] }
const tests: Job[] = []
const types: Job[] = []
for (const [pkg, files] of selected) {
  const cwd = `packages/${pkg}`
  const runner = runners.get(pkg)!
  const batch = []
  for (const file of files) {
    const path = `.${file.slice(cwd.length)}`
    if (values.isolate || processBound(resolve(root, file))) tests.push({ cwd, args: [...runner, path] })
    else batch.push(path)
  }
  if (batch.length) tests.push({ cwd, args: [...runner, ...batch] })
  if (values.types) types.push({ cwd, args: ["run", "typecheck"] })
}

async function run(jobs: Job[]) {
  for (const { cwd, args } of jobs) {
    console.log(`${values.plan ? "[plan] " : ""}[${cwd}] bun ${args.join(" ")}`)
    if (values.plan) continue
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: resolve(root, cwd),
      stdout: "inherit",
      stderr: "inherit",
    })
    if ((await child.exited) !== 0) process.exitCode = 1
  }
}

// 最多一个类型检查与一个测试进程并行，避免多个大包同时占用编译内存。
if (values.parallel) await Promise.all([run(types), run(tests)])
else await run([...tests, ...types])
