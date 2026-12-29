// Request timeout covers the entire call. Chunk timeout only runs while reading SSE bytes.
export function requestTimeouts(
  signal: AbortSignal | null | undefined,
  timeout: number | false | undefined,
  chunkTimeout: number | undefined,
) {
  const chunk = typeof chunkTimeout === "number" && chunkTimeout > 0 ? { controller: new AbortController(), ms: chunkTimeout } : undefined
  const signals: AbortSignal[] = []
  if (signal) signals.push(signal)
  if (chunk) signals.push(chunk.controller.signal)
  if (typeof timeout === "number") signals.push(AbortSignal.timeout(timeout))
  return {
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    response: (res: Response) => (chunk ? wrapSSE(res, chunk.ms, chunk.controller) : res),
  }
}

export function wrapSSE(res: Response, ms: number, ctl: AbortController) {
  if (typeof ms !== "number" || ms <= 0) return res
  if (!res.body) return res
  if (!res.headers.get("content-type")?.includes("text/event-stream")) return res

  const reader = res.body.getReader()
  const body = new ReadableStream<Uint8Array>({
    async pull(ctrl) {
      const part = await new Promise<Awaited<ReturnType<typeof reader.read>>>((resolve, reject) => {
        const id = setTimeout(() => {
          const err = new Error("SSE read timed out")
          reject(err)
          ctl.abort(err)
          // The timeout already owns the failure. A closed transport can reject cleanup too.
          void reader.cancel(err).catch(() => {})
        }, ms)

        reader.read().then(
          (part) => {
            clearTimeout(id)
            resolve(part)
          },
          (err) => {
            clearTimeout(id)
            reject(err)
          },
        )
      })

      if (part.done) {
        ctrl.close()
        return
      }

      ctrl.enqueue(part.value)
    },
    async cancel(reason) {
      ctl.abort(reason)
      await reader.cancel(reason)
    },
  })

  return new Response(body, {
    headers: new Headers(res.headers),
    status: res.status,
    statusText: res.statusText,
  })
}
