// Loopback only. Count actual connections and verify the terminal frame before
// reporting times. No provider, proxy credentials, saved sessions or warm-up.
import { WebSocketExecutor } from "@redcode-ai/llm/route"
import { Effect, Stream } from "effect"
import { Headers } from "effect/http"

const ports = new Set<number>()
let upgrades = 0
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch(request, server) {
    const port = server.requestIP(request)?.port
    if (port) ports.add(port)
    if (server.upgrade(request)) return
    const close = new URL(request.url).pathname === "/cold"
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("first"))
        setTimeout(() => {
          controller.enqueue(new TextEncoder().encode("|end"))
          controller.close()
        }, 5)
      },
    }), { headers: { connection: close ? "close" : "keep-alive" } })
  },
  websocket: {
    open() { upgrades++ },
    message(socket) {
      socket.send("first")
      socket.send("|end")
    },
  },
})
const url = "127.0.0.1:" + server.port
const elapsed = (start: number) => Math.round((performance.now() - start) * 100) / 100

async function sample(route: "cold" | "default" | "ws") {
  const start = performance.now()
  let firstMs: number | undefined
  let body = ""
  const onText = (text: string) => {
    firstMs ??= elapsed(start)
    body += text
  }
  if (route === "ws") {
    await Effect.runPromise(Effect.scoped(Effect.gen(function* () {
      const ws = yield* Effect.acquireRelease(
        WebSocketExecutor.open({ url: "ws://" + url, headers: Headers.empty }),
        (socket) => socket.close,
      )
      yield* ws.sendText("probe")
      yield* ws.messages.pipe(Stream.take(2), Stream.runForEach((part) => Effect.sync(() =>
        onText(typeof part === "string" ? part : new TextDecoder().decode(part)))))
    })).pipe(Effect.timeout("5 seconds")))
  } else {
    const response = await fetch("http://" + url + "/" + route, { signal: AbortSignal.timeout(5000) })
    if (!response.body) throw new Error("No response stream")
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        onText(decoder.decode(chunk.value))
      }
    } finally {
      reader.releaseLock()
    }
  }
  if (body !== "first|end") throw new Error("Incomplete stream")
  return { firstMs, endMs: elapsed(start) }
}

try {
  for (const route of ["cold", "default", "ws"] as const) {
    ports.clear()
    upgrades = 0
    const times = []
    for (let i = 0; i < 5; i++) times.push(await sample(route))
    console.log(JSON.stringify({ route, requests: times.length, connections: ports.size, upgrades, times }))
  }
} finally {
  await server.stop(true)
}
