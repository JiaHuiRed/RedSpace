import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import * as fs from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"

import type { Configuration } from "electron-builder"

const execFileAsync = promisify(execFile)
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")
const signScript = path.join(rootDir, "script", "sign-windows.ps1")

async function signWindows(configuration: { path: string }) {
  if (process.platform !== "win32") return

  if (process.env.GITHUB_ACTIONS === "true") {
    await execFileAsync(
      "pwsh",
      ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", signScript, configuration.path],
      { cwd: rootDir },
    )
    return
  }

  try {
    await execFileAsync("pwsh", [
      "-NoLogo",
      "-NoProfile",
      "-ExecutionPolicy",
      "Bypass",
      "-Command",
      `Set-AuthenticodeSignature -FilePath "${configuration.path}" -Certificate (Get-ChildItem Cert:\\CurrentUser\\My -CodeSigningCert)[0] -TimestampServer http://timestamp.digicert.com -HashAlgorithm SHA256 -Force`,
    ])
  } catch {
    // self-signed cert signing failed, still continue
  }
}

const channel = (() => {
  const raw = process.env.REDCODE_CHANNEL
  if (raw === "dev" || raw === "beta" || raw === "prod") return raw
  return "dev"
})()

const getBase = (): Configuration => ({
  artifactName: "redcode-desktop-${os}-${arch}.${ext}",
  // 260717 Red RedCode 是中文母语产品，之前没设这个，Electron 默认把全部 55 种
  // Chromium UI 语言的 .pak 都打进包（~48MB 纯浪费）。只保留用得上的。
  electronLanguages: ["zh-CN", "en-US"],
  directories: {
    output: "dist",
    buildResources: "resources",
  },
  afterAllArtifactBuild: async (context) => {
    const windows = [...context.platformToTargets.keys()].some((platform) => platform.nodeName === "win32")
    if (channel === "prod" || !windows) return []

    const src = path.join(context.outDir, "win-unpacked")
    const dst = path.join(context.outDir, "win")
    // electron-builder 可能仍持有 win-unpacked 的句柄。先复制到同盘临时目录，完整后再切换。
    const next = await fs.mkdtemp(path.join(context.outDir, ".win-"))
    const previous = `${next}.old`
    const cleanup = (dir: string) =>
      fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch((error) => {
        console.warn(`[afterAllArtifactBuild] 无法清理 ${dir}:`, error)
      })
    let moved = false
    try {
      await fs.cp(src, next, { recursive: true })
      if (existsSync(dst)) {
        try {
          // Windows 允许重命名含运行中 EXE 的目录，但不允许以读写方式打开该 EXE。
          for (const name of await fs.readdir(dst)) {
            if (!name.toLowerCase().endsWith(".exe")) continue
            const file = await fs.open(path.join(dst, name), "r+")
            await file.close()
          }
          await fs.rename(dst, previous)
          moved = true
        } catch (cause) {
          throw new Error(
            `无法替换 ${dst}。请从托盘退出桌面版，关闭使用桌宠的 TUI，并检查残留的 crashpad-handler 进程。新包保留在 ${src}，解除占用后可重跑 bun run package。`,
            { cause },
          )
        }
      }
      await fs.rename(next, dst)
    } catch (error) {
      if (moved) await fs.rename(previous, dst)
      await cleanup(next)
      throw error
    }
    if (moved) await cleanup(previous)
    await cleanup(src)
    return []
  },
  files: ["out/**/*", "resources/**/*"],
  asarUnpack: ["out/main/node_modules/{@ff-labs/fff-*,ffi-rs,@yuuang/ffi-rs-*}/**/*"],
  extraResources: [
    {
      from: "resources/icons",
      to: "icons",
    },
  ],
  mac: {
    category: "public.app-category.developer-tools",
    icon: `resources/icons/icon.icns`,
    extraResources: [
      {
        from: "native/",
        to: "native/",
        filter: ["index.js", "index.d.ts", "build/Release/mac_window.node", "swift-build/**"],
      },
    ],
    hardenedRuntime: true,
    gatekeeperAssess: false,
    entitlements: "resources/entitlements.plist",
    entitlementsInherit: "resources/entitlements.plist",
    notarize: true,
    target: ["dmg", "zip"],
  },
  dmg: {
    sign: true,
  },
  protocols: {
    name: "RedCode",
    schemes: ["redcode"],
  },
  win: {
    icon: `resources/icons/icon.ico`,
    signtoolOptions: {
      sign: signWindows,
    },
    target: ["dir"],
    verifyUpdateCodeSignature: false,
  },
  linux: {
    icon: `resources/icons`,
    category: "Development",
    target: ["AppImage", "deb", "rpm"],
  },
})

function getConfig(): Configuration {
  const base = getBase()

  switch (channel) {
    case "dev": {
      return {
        ...base,
        appId: "ai.redcode.desktop.dev",
        productName: "RedSpace Dev",
        rpm: { packageName: "redcode-dev" },
      }
    }
    case "beta": {
      return {
        ...base,
        appId: "ai.redcode.desktop.beta",
        productName: "RedSpace Beta",
        protocols: { name: "RedSpace Beta", schemes: ["redcode"] },
        publish: { provider: "github", owner: "JiaHuiRed", repo: "RedCode", channel: "latest" },
        rpm: { packageName: "redcode-beta" },
      }
    }
    case "prod": {
      return {
        ...base,
        appId: "ai.redspace.desktop",
        extraMetadata: { name: "redspace" },
        productName: "RedSpace",
        protocols: { name: "RedSpace", schemes: ["redspace"] },
        files: ["out/**/*", "resources/**/*", "!out/renderer/**/*.map"],
        extraResources: [
          ...(base.extraResources as Array<string | import("electron-builder").FileSet>),
          { from: "../../seed/skill/memory/SKILL.md", to: "redspace/skill/memory/SKILL.md" },
          { from: "distribution/memory-reference.md", to: "redspace/skill/memory/references/redspace.md" },
          { from: "../../seed/skill/frontend-design", to: "redspace/skill/frontend-design" },
        ],
        win: {
          ...base.win,
          target: [{ target: "nsis", arch: ["x64"] }],
          artifactName: "RedSpace-Setup-${version}-win-${arch}.${ext}",
          verifyUpdateCodeSignature: true,
          extraResources: [{ from: "node_modules/.cache/redspace-release/bin", to: "redspace/bin" }],
        },
        publish: { provider: "github", owner: "JiaHuiRed", repo: "RedSpace", channel: "latest" },
        rpm: { packageName: "redcode" },
      }
    }
  }
}

export default getConfig()
