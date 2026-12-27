import { PassThrough, type Stream, type Writable } from "node:stream"
import { getDefaultEnvironment, type StdioServerParameters } from "@modelcontextprotocol/sdk/client/stdio.js"
import { serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js"
import type { Transport, TransportSendOptions } from "@modelcontextprotocol/sdk/shared/transport.js"
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js"
import type { ChildProcess } from "node:child_process"
import spawn from "cross-spawn"
import { trackSidecarChild } from "@redcode-ai/core/sidecar-child"
import { StdioBuffer } from "./stdio-buffer"
import { Process } from "@/util/process"
import { isMalformedMcpResponse } from "./response-error"

export class LocalStdioClientTransport implements Transport {
  private readonly server: StdioServerParameters
  private readonly readBuffer: StdioBuffer
  private readonly stderrStream: PassThrough | null
  private process: ChildProcess | undefined
  private closing: Promise<void> | undefined
  private readonly writes = new AbortController()

  onclose?: () => void
  onerror?: (error: Error) => void
  onmessage?: (message: JSONRPCMessage) => void

  constructor(server: StdioServerParameters) {
    this.server = server
    this.readBuffer = new StdioBuffer(server.maxBufferSize)
    this.stderrStream = server.stderr === "pipe" || server.stderr === "overlapped" ? new PassThrough() : null
  }

  async start() {
    if (this.process || this.closing) throw new Error("LocalStdioClientTransport already started!")

    const before = Date.now()
    const { command, args = [], cwd, env, stderr } = this.server
    // Keep the SDK environment allowlist and cross-spawn behavior on Node
    // and POSIX. Windows Bun still owns its native Job Object.
    const child = this.ownsJob
      ? Process.spawn([command, ...args], {
          cwd,
          env,
          stdin: "pipe",
          stdout: "pipe",
          stderr: this.stderrStream ? "pipe" : stderr === "ignore" ? "ignore" : "inherit",
        })
      : spawn(command, args, {
          cwd,
          env: { ...getDefaultEnvironment(), ...env },
          stdio: ["pipe", "pipe", stderr ?? "inherit"],
          shell: false,
          windowsHide: process.platform === "win32",
        })
    trackSidecarChild(child, "mcp", before)
    this.process = child

    child.on("error", (error) => this.onerror?.(error))
    child.on("close", () => {
      this.writes.abort()
      this.readBuffer.clear()
      if (this.process === child) this.process = undefined
      this.onclose?.()
    })
    child.stdin?.on("error", (error) => this.onerror?.(error))
    child.stdout?.on("error", (error) => this.onerror?.(error))
    let failed = false
    child.stdout?.on("data", (chunk: Buffer) => {
      if (failed || this.closing) return
      try {
        this.readBuffer.push(chunk, (message) => this.onmessage?.(message))
      } catch (error) {
        failed = true
        this.readBuffer.clear()
        // Malformed responses and overflow are terminal. Do not echo server data.
        this.onerror?.(
          isMalformedMcpResponse(error)
            ? new Error("MCP stdio transport received a malformed message.")
            : error instanceof Error
              ? error
              : new Error(String(error)),
        )
        void this.close().catch(() => {})
      }
    })
    if (this.stderrStream && child.stderr) child.stderr.pipe(this.stderrStream)
    if ("exited" in child && child.exited instanceof Promise) {
      void child.exited.catch((error: unknown) =>
        this.onerror?.(error instanceof Error ? error : new Error(String(error))),
      )
    }

    await new Promise<void>((resolve, reject) => {
      const onSpawn = () => {
        child.removeListener("error", onError)
        resolve()
      }
      const onError = (error: Error) => {
        child.removeListener("spawn", onSpawn)
        reject(error)
      }
      child.once("spawn", onSpawn)
      child.once("error", onError)
    })
  }

  get stderr(): Stream | null {
    return this.stderrStream ?? this.process?.stderr ?? null
  }

  get stdin(): Writable | null {
    return this.process?.stdin ?? null
  }

  get pid(): number | null {
    const child = this.process
    return child?.exitCode === null && child.signalCode === null ? (child.pid ?? null) : null
  }

  get ownsJob() {
    return process.platform === "win32" && typeof Bun !== "undefined"
  }

  async close() {
    if (this.closing) return this.closing
    this.writes.abort()
    const child = this.process
    if (!child) {
      this.readBuffer.clear()
      return
    }

    this.closing = (async () => {
      const close = new Promise<void>((resolve) => child.once("close", resolve))
      child.stdin?.end()
      await Promise.race([close, delay(2_000)])
      if (child.exitCode === null && child.signalCode === null) {
        await Process.stop(child)
        await Promise.race([close, delay(2_000)])
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL")
      await Promise.race([close, delay(2_000)])
      this.readBuffer.clear()
    })()
    return this.closing
  }

  send(message: JSONRPCMessage, _options?: TransportSendOptions): Promise<void> {
    const stdin = this.process?.stdin
    if (!stdin || this.closing) return Promise.reject(new Error("Not connected"))
    return writeFrame(stdin, serializeMessage(message), this.writes.signal)
  }
}

// Waiting for drain must gate subsequent writes to the *same* pipe only.
const pending = new WeakMap<Writable, Promise<void>>()
export function writeFrame(stream: Writable, frame: string, signal: AbortSignal) {
  const previous = pending.get(stream)
  const send = () => sendFrame(stream, frame, signal)
  const current = previous ? previous.then(send) : send()
  pending.set(stream, current)
  const clear = () => {
    if (pending.get(stream) === current) pending.delete(stream)
  }
  current.then(clear, clear)
  return current
}

async function sendFrame(stream: Writable, frame: string, signal: AbortSignal) {
  const closed = () => !stream.writable || stream.destroyed || stream.writableEnded || signal.aborted
  if (closed()) throw new Error("MCP input closed")
  if (stream.write(frame)) return
  // A failed write may already have reached the server. Never resend the frame.
  await new Promise<void>((resolve, reject) => {
    const finish = (error?: Error) => {
      stream.off("drain", drain)
      stream.off("error", finish)
      stream.off("close", stop)
      stream.off("finish", stop)
      signal.removeEventListener("abort", stop)
      if (error) reject(error)
      else resolve()
    }
    const stop = () => finish(new Error("MCP input closed before drain"))
    const drain = () => finish()
    stream.once("drain", drain)
    stream.once("error", finish)
    stream.once("close", stop)
    stream.once("finish", stop)
    signal.addEventListener("abort", stop, { once: true })
    if (closed()) stop()
  })
}

export function createStdioClientTransport(server: StdioServerParameters) {
  return new LocalStdioClientTransport(server)
}

function delay(ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    timer.unref?.()
  })
}

export * as McpStdio from "./stdio"
