// 260812 Red GUI dev 一键启动：独立后端端口 + vite 前端，与打包 GUI（exe 占 4096）完全隔离。
// 用法：bun run dev（packages/app 下）。后端端口/前端端口可用 RC_SERVER_PORT / RC_VITE_PORT 覆盖。
import { spawn, spawnSync, which } from "bun"
import { existsSync } from "node:fs"
import { join } from "node:path"

const appRoot = join(import.meta.dir, "..")
const repoRoot = join(appRoot, "..", "..")
// 261119 Red 后端在 packages/redspace（旧引擎目录已删，此前 GUI dev 一直起不来后端）。
const backendDir = join(repoRoot, "packages", "redspace")

const VITE_PORT = process.env.RC_VITE_PORT ?? "5173"
const SERVER_PORT = process.env.RC_SERVER_PORT ?? "4097"
const CORS = `http://localhost:${VITE_PORT}`

const backend = spawn(
  ["bun", "run", "--conditions=browser", "./src/index.ts", "serve", "--port", SERVER_PORT, "--cors", CORS],
  { cwd: backendDir, stdio: ["ignore", "inherit", "inherit"] },
)

// 261209 `bun x vite` 在 Bun 1.3.14 Windows 上与后端并发 spawn 时会 panic
// （index out of bounds），且清理路径的 `stdio: "ignore"` 字符串不被 Bun 接受。
// 这里直接用 node 跑 vite 的 bin：路径确定、不经过 bun x 的解析层。
// node 不在 PATH 时退回 bun x，行为与旧版一致。
const viteBin = join(appRoot, "node_modules", "vite", "bin", "vite.js")
const nodeBin = which("node")
const frontendCommand =
  nodeBin && existsSync(viteBin) ? [nodeBin, viteBin, "--port", VITE_PORT] : ["bun", "x", "vite", "--port", VITE_PORT]

const frontend = spawn(frontendCommand, {
  cwd: appRoot,
  env: { ...process.env, VITE_REDCODE_SERVER_PORT: SERVER_PORT },
  stdio: ["ignore", "inherit", "inherit"],
})

let shuttingDown = false
function cleanup() {
  if (shuttingDown) return
  shuttingDown = true
  for (const p of [backend, frontend]) {
    // Bun 的 spawnSync 只接受数组形式的 stdio；字符串会抛 ERR_INVALID_ARG_TYPE。
    if (p.pid) spawnSync(["taskkill", "/F", "/T", "/PID", String(p.pid)], { stdio: ["ignore", "ignore", "ignore"] })
  }
  process.exit(0)
}

process.on("SIGINT", cleanup)
process.on("SIGTERM", cleanup)
backend.exited.then(cleanup)
frontend.exited.then(cleanup)
