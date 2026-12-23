import type { ChildProcess } from "node:child_process"

export type ChildIdentity = {
  pid: number
  before: number
  after: number
  kind: "mcp" | "managed"
}

export type ChildEvent = { type: "sidecar-child"; child: ChildIdentity; state: "started" | "exited" }

// Private utility-process channel only. Never propagate a tracking file or an
// IPC token through the environment of a shell or an MCP server.
export function trackSidecarChild(proc: ChildProcess, kind: ChildIdentity["kind"], before: number) {
  if (process.platform !== "win32" || !proc.pid) return
  const port = (process as NodeJS.Process & { parentPort?: { postMessage(event: ChildEvent): void } }).parentPort
  if (!port) return
  const child = { pid: proc.pid, kind, before, after: Date.now() }
  function post(state: ChildEvent["state"]) {
    try {
      port?.postMessage({ type: "sidecar-child", child, state })
    } catch {
      // The desktop host may already be gone. Never fail a successful spawn.
    }
  }
  post("started")
  proc.once("exit", () => post("exited"))
}
