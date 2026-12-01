#!/usr/bin/env bun
// 260811 cc：typecheck 兜底包装。catalog 钉的 typescript 7.0.2（tsgo，Go 版）在本仓
// 会 OOM 崩溃——packages/redspace 上是稳定复现，可用内存 5.8GB 时照崩，且不带任何本地
// 改动的基线同样崩，与改了什么无关。崩溃表现是 Go runtime panic 而非类型错误，于是
// pre-push 的全仓 typecheck 门禁被它一格拖红，正常改动也推不上去。
//
// 261031 Red 小内存机器跳过 tsgo：16GB 机器上 tsgo 100% OOM（多次实测），每次 typecheck
// 都要先等 tsgo 跑到崩溃再回退，纯白等。按**总**物理内存门控而不是可用内存——总内存是
// 机器属性不会波动，行为确定；可用内存会导致同一次改动有时试 tsgo 有时不试。32GB 以下
// 直接用 TS5，32GB 及以上保留 tsgo 快路径（OOM 仍有回退兜底）。
// 261108 Red 32GB 机器 os.totalmem() 报 31.8GB（固件/集显硬件保留），精确字节比较把它判成
// 小内存。物理内存按 4GB 粒度装，先取整到标称容量再比。
//
// 261201 Red 修正 261031 的取舍：tsgo 的瓶颈不是时间而是**提交内存**。
//   在 packages/redspace 实测（本机 31.8GB + 固定 32GB 页面文件，提交上限 63.8GB）：
//     tsgo            16.0s  工作集 4.8GB  提交 24.3GB
//     TS5 冷跑        114s   工作集 4.3GB  提交 4.4GB
//     TS5 增量热跑    11.8s  工作集 2.7GB  提交 2.7GB
//   tsgo 只省几秒，却让一次门禁占掉提交上限的三分之一。Windows 在提交耗尽时记
//   Resource-Exhaustion-Detector 2004 并关闭失去响应的程序（12/01 实测 tsc 18GB 与
//   NBA2K27 9.6GB 同时在场），与游戏或大任务并行会直接闪退。
//   因此默认改走 TS5 + 增量：热跑比 tsgo 还快，冷跑慢一次。需要 tsgo 时设
//   REDCODE_TYPECHECK_TSGO=1 显式开启，它崩溃仍回退 TS5。
import { createHash } from "node:crypto"
import { spawnSync } from "child_process"
import { existsSync, mkdirSync, readdirSync } from "fs"
import os from "os"
import path from "path"

const CRASH = /panic\(|runtime\.goexit|MemoryExhaustion|out of memory|fatal error: /i
const TSGO_MIN_TOTAL_MEM_GB = 32
const totalMemGb = Math.ceil(os.totalmem() / 1024 ** 3 / 4) * 4

function repoRoot(start: string) {
  let dir = start
  for (;;) {
    if (existsSync(path.join(dir, "node_modules", ".bun"))) return dir
    const parent = path.dirname(dir)
    if (parent === dir) return undefined
    dir = parent
  }
}

const root = repoRoot(process.cwd())
const exe = process.platform === "win32" ? ".exe" : ""
const args = ["--noEmit", "--pretty", "false", ...process.argv.slice(2)]

function typescript5() {
  if (!root) return undefined
  const dir = path.join(root, "node_modules", ".bun")
  const candidates = readdirSync(dir)
    .filter((name) => /^typescript@5\./.test(name))
    .sort()
    .reverse()
  for (const name of candidates) {
    const bin = path.join(dir, name, "node_modules", "typescript", "bin", "tsc")
    if (existsSync(bin)) return bin
  }
  return undefined
}

function runTs5() {
  const bin = typescript5()
  if (!bin) {
    process.stderr.write("typecheck: 找不到 TypeScript 5.x；catalog 需保留一份 5.x 供 tsgo 兜底\n")
    process.exit(2)
  }
  // 增量缓存按 cwd 分桶：多包并发 typecheck 各自一份，互不覆盖。
  const cache = root ? path.join(root, "node_modules", ".cache", "redcode-typecheck") : undefined
  if (cache) mkdirSync(cache, { recursive: true })
  const info = cache && path.join(cache, `${createHash("sha256").update(process.cwd()).digest("hex").slice(0, 12)}.tsbuildinfo`)
  const executed = spawnSync("node", [bin, ...args, ...(info ? ["--incremental", "--tsBuildInfoFile", info] : [])], {
    encoding: "utf8",
    shell: false,
  })
  process.stdout.write(`${executed.stdout ?? ""}`)
  process.stderr.write(`${executed.stderr ?? ""}`)
  process.exit(executed.status ?? 1)
}

if (process.env.REDCODE_TYPECHECK_TSGO !== "1" || totalMemGb < TSGO_MIN_TOTAL_MEM_GB) runTs5()

const primaryBin = path.join(root!, "node_modules", ".bin", `tsc${exe}`)
const primary = spawnSync(primaryBin, args, { encoding: "utf8", shell: false })
const primaryOut = `${primary.stdout ?? ""}${primary.stderr ?? ""}`

if (primary.status === 0) process.exit(0)

if (!CRASH.test(primaryOut) && primary.error === undefined) {
  // 真类型错误：原样输出，别回退
  process.stdout.write(primaryOut)
  process.exit(primary.status ?? 1)
}

// 261201 Red tsgo 是可选快路径；它崩了就交回 TS5，结论以后者为准。
console.warn("[typecheck] tsgo 崩溃，回退到 TypeScript 5.x 重跑")
runTs5()
