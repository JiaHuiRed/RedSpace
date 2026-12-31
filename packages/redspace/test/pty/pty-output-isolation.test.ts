import { expect } from "bun:test"
import { Deferred, Effect, Layer } from "effect"
import { Bus } from "../../src/bus"
import { Config } from "../../src/config/config"
import { Plugin } from "../../src/plugin"
import { Pty } from "../../src/pty"
import { testEffect } from "../lib/effect"

type Socket = Parameters<Pty.Interface["connect"]>[1]

const it = testEffect(
  Pty.layer.pipe(
    Layer.provideMerge(Bus.layer),
    Layer.provideMerge(Config.defaultLayer),
    Layer.provideMerge(Plugin.defaultLayer),
  ),
)
const ptyTest = process.platform === "win32" ? it.instance.skip : it.instance
const marker = "AAA"

const createPty = Effect.fn(function* (title: string) {
  const pty = yield* Pty.Service
  return yield* Effect.acquireRelease(pty.create({ command: "cat", title }), (info) =>
    pty.remove(info.id).pipe(Effect.ignore),
  )
})

const makeSocket = Effect.fn(function* (data: object) {
  const received = yield* Deferred.make<void>()
  let output = ""
  const socket: Socket = {
    readyState: 1,
    data,
    send(chunk) {
      output += typeof chunk === "string" ? chunk : Buffer.from(new Uint8Array(chunk)).toString()
      if (output.includes(marker)) Deferred.doneUnsafe(received, Effect.void)
    },
    close() {},
  }
  return { socket, output: () => output, received: Deferred.await(received).pipe(Effect.timeout("5 seconds")) }
})

for (const phase of ["before", "after"]) {
  ptyTest(`recycling a socket isolates output ${phase} reconnecting to another PTY`, function* () {
    const pty = yield* Pty.Service
    const a = yield* createPty("a")
    const { socket } = yield* makeSocket({ connection: "a" })
    yield* pty.connect(a.id, socket)
    const next = yield* makeSocket({ connection: "b" })
    Object.assign(socket, next.socket)
    if (phase === "after") {
      const b = yield* createPty("b")
      yield* pty.connect(b.id, socket)
    }

    // PTY dispatches synchronously. This last subscriber sees the marker after the recycled socket was checked.
    const observer = yield* makeSocket({ connection: "observer" })
    yield* pty.connect(a.id, observer.socket)
    yield* pty.write(a.id, marker + "\n")
    yield* observer.received
    expect(next.output()).not.toContain(marker)
  })
}

ptyTest("mutating socket data in place keeps the same connection", function* () {
  const pty = yield* Pty.Service
  const a = yield* createPty("a")
  const data = { connId: 1 }
  const client = yield* makeSocket(data)
  yield* pty.connect(a.id, client.socket)
  data.connId = 2
  yield* pty.write(a.id, marker + "\n")
  yield* client.received
})
