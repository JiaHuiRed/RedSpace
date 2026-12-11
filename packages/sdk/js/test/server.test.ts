import { expect, test } from "bun:test"
import { EventEmitter } from "node:events"
import type { ChildProcess } from "node:child_process"
import { PassThrough } from "node:stream"
import { waitForServer } from "../src/server-process.js"

function child() {
  return Object.assign(new EventEmitter(), {
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
    killed: false,
    kill() {
      this.killed = true
    },
  })
}

test("split startup lines keep the full port and ignore interleaved stderr", async () => {
  const proc = child()
  const controller = new AbortController()
  const server = waitForServer(proc as unknown as ChildProcess, 1000, controller.signal)
  proc.stdout.write("starting\nredcode server listening on http://127.0.0.1:40")
  proc.stderr.write("warning\n")
  proc.stdout.write("96\r\n")
  expect((await server).url).toBe("http://127.0.0.1:4096")
  controller.abort()
  expect(proc.killed).toBe(true)
})

test("early exit includes the diagnostic tail without accumulating unbounded output", async () => {
  const proc = child()
  const server = waitForServer(proc as unknown as ChildProcess, 1000)
  proc.stderr.write("old log" + "x".repeat(50000) + "port in use")
  proc.emit("exit", 1)
  const error = await server.catch((error: Error) => error)
  expect(error).toBeInstanceOf(Error)
  expect((error as Error).message).toContain("port in use")
  expect((error as Error).message).not.toContain("old log")
})

test("aborting before readiness stops the child and rejects the pending startup", async () => {
  const proc = child()
  const controller = new AbortController()
  controller.abort(new Error("cancelled"))
  const server = waitForServer(proc as unknown as ChildProcess, 1000, controller.signal)
  await expect(server).rejects.toThrow("cancelled")
  expect(proc.killed).toBe(true)
})
