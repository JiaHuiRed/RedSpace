import launch from "cross-spawn"
import type { ChildProcess } from "node:child_process"
import { stop, bindAbort } from "./process.js"

export type ServerOptions<Config> = {
  hostname?: string
  port?: number
  signal?: AbortSignal
  timeout?: number
  config?: Config
}

export type TuiOptions<Config> = {
  project?: string
  model?: string
  session?: string
  agent?: string
  signal?: AbortSignal
  config?: Config
}

export async function createOpencodeServer<Config extends { logLevel?: string }>(options: ServerOptions<Config> = {}) {
  const { hostname = "127.0.0.1", port = 4096, timeout = 5000, signal, config } = options
  const args = ["serve", `--hostname=${hostname}`, `--port=${port}`]
  if (config?.logLevel) args.push(`--log-level=${config.logLevel}`)
  const proc = launch("redcode", args, {
    env: { ...process.env, REDCODE_CONFIG_CONTENT: JSON.stringify(config ?? {}) },
  })
  return waitForServer(proc, timeout, signal)
}

// Serve prints a complete line. Pipe chunks can split anywhere, even within the port.
// Keep draining both pipes after startup without retaining the server's lifetime log.
const maxStartupChars = 16 * 1024

export function waitForServer(proc: ChildProcess, timeout: number, signal?: AbortSignal) {
  return new Promise<{ url: string; close(): void }>((resolve, reject) => {
    let pending = ""
    let output = ""
    let settled = false
    let clear = () => {}
    const timer = setTimeout(() => {
      fail(new Error(`Timeout waiting for server to start after ${timeout}ms`))
      stop(proc)
    }, timeout)

    function finish() {
      clearTimeout(timer)
      settled = true
      output = ""
      pending = ""
    }

    function fail(error: unknown) {
      if (settled) return
      finish()
      clear()
      reject(error)
    }

    proc.stdout?.on("data", (chunk) => {
      if (settled) return
      const text = chunk.toString()
      output = (output + text).slice(-maxStartupChars)
      const lines = (pending + text).split("\n")
      pending = lines.pop()!.slice(-maxStartupChars)
      for (const line of lines) {
        if (!line.startsWith("redcode server listening")) continue
        const match = line.match(/on\s+(https?:\/\/[^\s]+)/)
        if (!match) {
          fail(new Error(`Failed to parse server url from output: ${line.slice(0, maxStartupChars)}`))
          stop(proc)
          return
        }
        finish()
        resolve({
          url: match[1]!,
          close() {
            clear()
            stop(proc)
          },
        })
        return
      }
    })
    proc.stderr?.on("data", (chunk) => {
      if (!settled) output = (output + chunk.toString()).slice(-maxStartupChars)
    })
    proc.on("exit", (code) => {
      if (settled) return
      const details = output.trim() ? `\nServer output: ${output}` : ""
      fail(new Error(`Server exited with code ${code}${details}`))
    })
    proc.on("error", fail)
    clear = bindAbort(proc, signal, () => fail(signal?.reason))
  })
}

export function createOpencodeTui<Config>(options?: TuiOptions<Config>) {
  const args = []

  if (options?.project) {
    args.push(`--project=${options.project}`)
  }
  if (options?.model) {
    args.push(`--model=${options.model}`)
  }
  if (options?.session) {
    args.push(`--session=${options.session}`)
  }
  if (options?.agent) {
    args.push(`--agent=${options.agent}`)
  }

  const proc = launch(`redcode`, args, {
    stdio: "inherit",
    env: {
      ...process.env,
      REDCODE_CONFIG_CONTENT: JSON.stringify(options?.config ?? {}),
    },
  })

  const clear = bindAbort(proc, options?.signal)

  return {
    close() {
      clear()
      stop(proc)
    },
  }
}
