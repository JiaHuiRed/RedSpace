import { afterEach, describe, expect, test } from "bun:test"
import { get, type IncomingMessage } from "node:http"
import { buffer } from "node:stream/consumers"
import { deflateSync, gunzipSync, gzipSync, inflateSync } from "node:zlib"
import * as Log from "@redcode-ai/core/util/log"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { disposeAllInstances, tmpdir } from "../fixture/fixture"

void Log.init({ print: false })

afterEach(async () => {
  await disposeAllInstances()
  await resetDatabase()
})

function app() {
  return Server.Default().app
}

// /config echoes the config back. Padding the config pushes the response body
// well past the 1024 B threshold so we can observe compression behavior.
function fatConfig() {
  const instructions: string[] = []
  for (let i = 0; i < 50; i++) {
    instructions.push(`padding-instruction-${i}-${"x".repeat(40)}`)
  }
  return {
    formatter: false,
    lsp: false,
    username: "compression-test-user",
    instructions,
  }
}

describe("HttpApi compression", () => {
  describe("encodes responses", () => {
    test("applies the listener's compression level to gzip and deflate", async () => {
      await using tmp = await tmpdir({ config: fatConfig() })
      const listener = await Server.listen({ hostname: "127.0.0.1", port: 0, compressionLevel: 3 })
      try {
        for (const [encoding, compress, decompress] of [
          ["gzip", gzipSync, gunzipSync],
          ["deflate", deflateSync, inflateSync],
        ] as const) {
          const response = await new Promise<IncomingMessage>((resolve, reject) => {
            get(
              new URL("/config", listener.url),
              { headers: { "x-redcode-directory": tmp.path, "accept-encoding": encoding } },
              resolve,
            ).on("error", reject)
          })
          const compressed = await buffer(response)
          expect(response.statusCode).toBe(200)
          expect(response.headers["content-encoding"]).toBe(encoding)
          const decoded = decompress(compressed)
          expect(compressed).toEqual(compress(decoded, { level: 3 }))
          expect(compressed).not.toEqual(compress(decoded))
        }
      } finally {
        await listener.stop(true)
      }
    })

    test("gzips large JSON responses and keeps Content-Length consistent", async () => {
      await using tmp = await tmpdir({ config: fatConfig() })
      const response = await app().request("/config", {
        headers: { "x-redcode-directory": tmp.path, "accept-encoding": "gzip" },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("content-encoding")).toBe("gzip")
      const compressed = new Uint8Array(await response.arrayBuffer())
      const decompressed = gunzipSync(compressed)
      const json = JSON.parse(new TextDecoder().decode(decompressed))
      expect(json).toMatchObject({ username: "compression-test-user" })
      expect(compressed.byteLength).toBeLessThan(decompressed.byteLength)
      const declared = response.headers.get("content-length")
      if (declared !== null) expect(Number(declared)).toBe(compressed.byteLength)
    })

    test("uses deflate when only deflate is acceptable", async () => {
      await using tmp = await tmpdir({ config: fatConfig() })
      const response = await app().request("/config", {
        headers: { "x-redcode-directory": tmp.path, "accept-encoding": "deflate" },
      })
      expect(response.status).toBe(200)
      expect(response.headers.get("content-encoding")).toBe("deflate")
      const compressed = new Uint8Array(await response.arrayBuffer())
      const decompressed = inflateSync(compressed)
      const json = JSON.parse(new TextDecoder().decode(decompressed))
      expect(json).toMatchObject({ username: "compression-test-user" })
    })

    test("prefers gzip when both gzip and deflate are acceptable", async () => {
      await using tmp = await tmpdir({ config: fatConfig() })
      const response = await app().request("/config", {
        headers: { "x-redcode-directory": tmp.path, "accept-encoding": "gzip, deflate" },
      })
      expect(response.headers.get("content-encoding")).toBe("gzip")
    })
  })

  describe("skips", () => {
    test("when Accept-Encoding is absent or only allows unsupported encodings", async () => {
      await using tmp = await tmpdir({ config: fatConfig() })
      const headers = new Headers({ "x-redcode-directory": tmp.path })
      const absent = await app().request("/config", { headers })
      expect(absent.headers.get("content-encoding")).toBeNull()

      headers.set("accept-encoding", "br")
      const unsupported = await app().request("/config", { headers })
      expect(unsupported.headers.get("content-encoding")).toBeNull()
    })

    test("when the response body is below the 1024-byte threshold", async () => {
      // A bare config produces a tiny response (~few hundred bytes).
      await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })
      const response = await app().request("/config", {
        headers: { "x-redcode-directory": tmp.path, "accept-encoding": "gzip" },
      })
      expect(response.status).toBe(200)
      const body = new Uint8Array(await response.arrayBuffer())
      expect(body.byteLength).toBeLessThan(1024)
      expect(response.headers.get("content-encoding")).toBeNull()
    })

    test("HEAD requests", async () => {
      await using tmp = await tmpdir({ config: fatConfig() })
      const response = await app().request("/config", {
        method: "HEAD",
        headers: { "x-redcode-directory": tmp.path, "accept-encoding": "gzip" },
      })
      expect(response.headers.get("content-encoding")).toBeNull()
    })
  })

  describe("streaming exclusions", () => {
    test("/event SSE is not compressed", async () => {
      await using tmp = await tmpdir({ config: { formatter: false, lsp: false } })
      const controller = new AbortController()
      const response = await app().request("/event", {
        headers: { "x-redcode-directory": tmp.path, "accept-encoding": "gzip" },
        signal: controller.signal,
      })
      try {
        expect(response.status).toBe(200)
        expect(response.headers.get("content-encoding")).toBeNull()
      } finally {
        controller.abort()
        await response.body?.cancel().catch(() => {})
      }
    })

    test("/global/event SSE is not compressed", async () => {
      const controller = new AbortController()
      const response = await app().request("/global/event", {
        headers: { "accept-encoding": "gzip" },
        signal: controller.signal,
      })
      try {
        expect(response.status).toBe(200)
        expect(response.headers.get("content-encoding")).toBeNull()
      } finally {
        controller.abort()
        await response.body?.cancel().catch(() => {})
      }
    })
  })
})
