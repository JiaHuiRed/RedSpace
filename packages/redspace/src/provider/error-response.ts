// The first-event watchdog owns connection/header waits and normal streams.
// An error response already has a useful status and retry policy. Do not let
// a stalled or never-ending error body turn it into a generic stream timeout.
export async function boundedFailure(response: Response, signal?: AbortSignal | null, ms = 8000, limit = 128 * 1024) {
  if (response.status < 400 || !response.body || response.bodyUsed || response.body.locked) return response
  const reader = response.body.getReader()
  let stopped = false
  const stop = () => {
    stopped = true
    void reader.cancel().catch(() => {})
  }
  const timer = setTimeout(stop, ms)
  signal?.addEventListener("abort", stop, { once: true })
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    if (signal?.aborted) stop()
    while (!stopped) {
      const next = await reader.read()
      if (next.done || stopped) break
      const bytes = next.value.subarray(0, limit - length)
      if (bytes.length) chunks.push(bytes)
      length += bytes.length
      if (length >= limit) stop()
    }
  } catch {
    // A broken body does not invalidate headers already received.
    stopped = true
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", stop)
    reader.releaseLock()
  }
  signal?.throwIfAborted()
  const headers = new Headers(response.headers)
  for (const name of ["content-length", "content-encoding", "transfer-encoding"]) headers.delete(name)
  if (stopped) headers.set("x-redspace-body-incomplete", "1")
  return new Response(Buffer.concat(chunks, length), { status: response.status, statusText: response.statusText, headers })
}
