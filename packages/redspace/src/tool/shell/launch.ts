import { spawn } from "node:child_process"
import { closeSync, openSync, renameSync, writeFileSync } from "node:fs"
import { trackSidecarChild } from "@redcode-ai/core/sidecar-child"
import { WindowsShell } from "@redcode-ai/core/windows-shell"
import * as Log from "@redcode-ai/core/util/log"
import type { BackgroundShellExit } from "../tool"

const log = Log.create({ service: "shell-background" })

type Options = {
  file: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
  logPath: string
  statusPath: string
  managed: boolean
}

export async function launch(options: Options) {
  const shell = WindowsShell.identify(options.file)
  const env = shell ? WindowsShell.environment(shell, options.env) : options.env
  const { promise: exited, resolve } = Promise.withResolvers<BackgroundShellExit>()
  const onError = (error: unknown) => log.warn("background.status.failed", { error })
  try {
    // Bun requires CREATE_NO_WINDOW and an explicit handle list. Node sidecars
    // must never load bun:ffi and can detach normally.
    if (process.platform === "win32" && typeof Bun !== "undefined") {
      const { spawnWindowsBackground } = await import("./background")
      const child = await spawnWindowsBackground({ ...options, env, onExit: resolve, onError })
      return { ...child, shell, exited }
    }
    // Git Bash drops output on inherited O_APPEND handles.
    const fd = openSync(options.logPath, "w")
    try {
      const before = Date.now()
      const child = spawn(options.file, options.args, {
        cwd: options.cwd,
        env,
        stdio: ["ignore", fd, fd],
        detached: true,
        windowsHide: true,
      })
      if (options.managed) trackSidecarChild(child, "managed", before)
      child.once("error", (error) => {
        log.warn("background.spawn.failed", { error })
        resolve(null)
      })
      child.once("exit", (code, signal) => {
        resolve(signal ?? code)
        const status = signal ? "signal " + signal : "exit " + (code ?? "unknown")
        try {
          writeFileSync(options.statusPath + ".tmp", status + "\n")
          renameSync(options.statusPath + ".tmp", options.statusPath)
        } catch (error) {
          onError(error)
        }
      })
      if (child.pid === undefined) throw new Error("Missing process ID")
      child.unref()
      return { pid: child.pid, alive: () => child.exitCode === null && child.signalCode === null, exited, shell }
    } finally {
      closeSync(fd)
    }
  } catch (error) {
    throw new Error(
      `Failed to start background command with ${options.file}: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}
