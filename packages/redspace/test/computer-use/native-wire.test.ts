import { expect, test } from "bun:test"
import { rejects } from "node:assert/strict"
import type { ChildProcessWithoutNullStreams } from "node:child_process"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { nativePipe } from "../../src/computer-use/native-wire"

// Hold the native half just before and just after the commit barrier.
function channel() {
  const sent: string[] = []
  let killed = false
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: () => (killed = true),
  })
  child.stdin.on("data", (chunk) => sent.push(chunk.toString().trim()))
  const pipe = nativePipe(child as unknown as ChildProcessWithoutNullStreams, "watch", () => {}, "invalid")
  const ready = pipe.request(undefined, 3000)
  const hello = JSON.parse(sent[0])
  const reply = (...frames: object[]) => child.stdout.write(frames.map((f) => JSON.stringify(f) + "\r\n").join(""))
  function connect(nonce = hello.nonce) {
    reply({ ...hello, type: "ready", nonce })
    return ready
  }
  return { sent, pipe, connect, reply, killed: () => killed }
}

test("a stale nonce, wrong transaction ID or early success cannot complete an input", async () => {
  const old = channel()
  await rejects(old.connect("wrong"), /invalid/)
  expect(old.killed()).toBe(true)
  for (const frame of [
    { type: "prepare", id: 2 },
    { id: 1, result: "sent" },
  ]) {
    const c = channel()
    await c.connect()
    const pending = c.pipe.request("send click", 3000)
    c.reply(frame)
    await rejects(pending)
    expect(c.sent).toHaveLength(2)
    expect(c.killed()).toBe(true)
  }
})

test("revoking at prepare sends only cancel and ignores a late result batched with the ack", async () => {
  const c = channel()
  await c.connect()
  const pending = c.pipe.request("send click", 3000, 512, "timeout", () => {
    throw new Error("revoked")
  })
  c.reply({ type: "prepare", id: 1 })
  expect(c.sent.slice(2)).toEqual(['{"type":"cancel","id":1}'])
  c.reply({ id: 1, result: "sent" }, { type: "cancelled", id: 1 })
  await rejects(pending, /未派发/)
  expect(c.killed()).toBe(true)
})

test("an uncancellable write is cut off immediately; a stuck read fails as unconfirmed cleanup", async () => {
  const c = channel()
  await c.connect()
  const pending = c.pipe.request("send type", 3000)
  c.reply({ type: "prepare", id: 1 })
  c.pipe.cancel(new Error("stop"))
  expect(c.killed()).toBe(true)
  await rejects(pending, /结果未知/)
  expect(c.sent.slice(2)).toEqual(['{"type":"dispatch","id":1}'])
  const read = channel()
  await read.connect()
  await rejects(read.pipe.request("check", 5), /未确认清理/)
  expect(read.killed()).toBe(true)
  expect(read.sent.slice(2)).toEqual(['{"type":"cancel","id":1}'])
})
