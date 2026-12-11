import { expect, test } from "bun:test"
import { wrapSSE } from "../../src/util/sse"

const headers = { "content-type": "text/event-stream; charset=utf-8" }

test("SSE timeout aborts the upstream even when transport cleanup fails", async () => {
  const controller = new AbortController()
  let cancelled: unknown
  const body = new ReadableStream<Uint8Array>({
    async cancel(reason) {
      cancelled = reason
      throw new Error("transport closed")
    },
  })
  const response = wrapSSE(new Response(body, { headers }), 10, controller)
  await expect(response.text()).rejects.toThrow("SSE read timed out")
  expect(controller.signal.aborted).toBe(true)
  expect(cancelled).toBe(controller.signal.reason)
})

test("SSE passes through data and status, and leaves ordinary responses untouched", async () => {
  const controller = new AbortController()
  const plain = new Response("ok")
  expect(wrapSSE(plain, 1, controller)).toBe(plain)
  const source = new Response("data: ok\n\n", { headers, status: 201 })
  const response = wrapSSE(source, 1000, controller)
  expect(response.status).toBe(201)
  expect(await response.text()).toBe("data: ok\n\n")
  expect(controller.signal.aborted).toBe(false)
})
