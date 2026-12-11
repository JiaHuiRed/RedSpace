import type { CliRenderer } from "@opentui/core"

type Level = "log" | "warn" | "error"
const logs: Array<{ type: Level; args: unknown[] }> = []
const maxLogs = 500

type ConsoleFn = (...args: unknown[]) => void

function record(type: Level, args: unknown[]) {
  logs.push({ type, args })
  if (logs.length > maxLogs) logs.shift()
}

let original: {
  log: ConsoleFn
  warn: ConsoleFn
  error: ConsoleFn
} | null = null

export function hijack() {
  if (original) return

  original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  }

  // 260602 Red Console劫持：保护TUI渲染
  console.log = (...args) => record("log", args)
  console.warn = (...args) => record("warn", args)
  console.error = (...args) => record("error", args)
}

export function captureResizeWarnings(renderer: CliRenderer) {
  const emitWarning = process.emitWarning
  // Bun writes its default warning to stderr even with a "warning" listener installed.
  function route(this: NodeJS.Process, warning: string | Error, ...args: unknown[]) {
    if (
      warning instanceof Error &&
      warning.name === "MaxListenersExceededWarning" &&
      "emitter" in warning &&
      warning.emitter === renderer &&
      "type" in warning &&
      warning.type === "resize"
    ) {
      record("warn", [warning.stack ?? warning.message])
      return
    }
    Reflect.apply(emitWarning, this, [warning, ...args])
  }
  process.emitWarning = route
  renderer.once("destroy", () => {
    if (process.emitWarning === route) process.emitWarning = emitWarning
  })
}

export function restore() {
  if (!original) return

  console.log = original.log
  console.warn = original.warn
  console.error = original.error
  original = null
}

export function flush() {
  const snapshot = logs.splice(0)
  if (original) {
    for (const entry of snapshot) {
      original[entry.type](`[TUI]`, ...entry.args)
    }
  }
}

export function getLogs() {
  return [...logs]
}
