import { existsSync } from "node:fs"
import { win32 as path } from "node:path"

// Snapshot the desktop's installation settings before a workspace can change the process environment.
const { REDSPACE_DSH_PATH, LOCALAPPDATA, APPDATA, ProgramFiles, SystemRoot } = process.env
const absolute = (file: string) => /^[a-z]:[\\/]/i.test(file)

function entry(file: string) {
  if (!absolute(file)) return
  const name = path.basename(file).toLowerCase()
  const dir = path.dirname(file)
  if (name === "dsh.exe" && existsSync(file)) return { command: file, args: [], desktop: false }
  // Resolve the official npm shim directly. Never run a command interpreter or a workspace's .bin/dsh.
  if (name === "dsh.cmd") {
    const cli = path.join(dir, "node_modules/@deepseek-ai/dsh/lib/bin.js")
    const node = [path.join(dir, "node.exe"), ProgramFiles && path.join(ProgramFiles, "nodejs/node.exe")].find(
      (item) => item && absolute(item) && existsSync(item),
    )
    if (node && existsSync(cli)) return { command: node, args: [cli], desktop: false }
  }
  // Equivalent to DeepSeek Harness Desktop's resources/runtime/cli/bin/dsh.cmd.
  const root = name === "dsh.cmd" ? path.resolve(dir, "../../../..") : dir
  const command = path.join(root, "DeepSeek Harness.exe")
  if (
    name !== "deepseek harness.exe" &&
    file.toLowerCase() !== path.join(root, "resources/runtime/cli/bin/dsh.cmd").toLowerCase()
  )
    return
  if (!existsSync(command) || !existsSync(path.join(root, "resources/app.asar"))) return
  const cli = path.join(root, "resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js")
  return { command, args: ["--expose-internals", cli], desktop: true }
}

export function launchDSH() {
  if (process.platform !== "win32" || process.arch !== "x64" || !SystemRoot || !absolute(SystemRoot))
    throw new Error("Computer Use 0.2 需要 Windows 11 x64 桌面。")
  const files = REDSPACE_DSH_PATH
    ? [REDSPACE_DSH_PATH]
    : [
        LOCALAPPDATA && path.join(LOCALAPPDATA, "Programs/DeepSeek Harness/DeepSeek Harness.exe"),
        ProgramFiles && path.join(ProgramFiles, "DeepSeek Harness/DeepSeek Harness.exe"),
        APPDATA && path.join(APPDATA, "npm/dsh.cmd"),
      ]
  for (const file of files) {
    const install = file && entry(path.normalize(file))
    if (!install) continue
    const env: Record<string, string> = {
      PATH: [path.dirname(install.command), path.join(SystemRoot, "System32"), SystemRoot].join(";"),
      SystemRoot,
    }
    if (install.desktop) env.ELECTRON_RUN_AS_NODE = "1"
    return { command: install.command, args: [...install.args, "--profile", "cua-mcp"], env }
  }
  throw new Error("请安装 DeepSeek Harness 桌面版，或将 REDSPACE_DSH_PATH 设置为官方 dsh.cmd 或 dsh.exe 的绝对路径。")
}
