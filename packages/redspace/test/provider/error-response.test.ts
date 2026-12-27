import { test, expect } from "bun:test"
import { boundedFailure } from "@/provider/error-response"

test("unresponsive error body preserves the status and server cooldown", async () => {
  const closed = Promise.withResolvers<void>()
  const body = new ReadableStream<Uint8Array>({ cancel: () => closed.resolve() })
  const result = await boundedFailure(new Response(body, { status: 429, headers: { "retry-after": "23" } }), undefined, 20)
  await closed.promise
  expect(result.status).toBe(429)
  expect(result.headers.get("retry-after")).toBe("23")
  expect(result.headers.get("x-redspace-body-incomplete")).toBe("1")
  expect(await result.text()).toBe("")
})

test("successful streaming remains untouched, complete and oversize errors stay distinguishable", async () => {
  const live = new Response("event")
  expect(await boundedFailure(live)).toBe(live)
  const complete = await boundedFailure(new Response("denied", { status: 401 }))
  expect(await complete.text()).toBe("denied")
  expect(complete.headers.has("x-redspace-body-incomplete")).toBe(false)
  const big = await boundedFailure(new Response("x".repeat(80), { status: 503 }), undefined, 1000, 32)
  expect((await big.text()).length).toBe(32)
  expect(big.headers.get("x-redspace-body-incomplete")).toBe("1")
})

test("user cancellation wins over HTTP error recovery", async () => {
  const abort = new AbortController()
  const task = boundedFailure(new Response(new ReadableStream(), { status: 503 }), abort.signal)
  abort.abort(new Error("stop waiting"))
  await expect(task).rejects.toThrow("stop waiting")
})
