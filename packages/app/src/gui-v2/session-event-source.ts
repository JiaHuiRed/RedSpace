import type { Event, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, on, onCleanup } from "solid-js"
import { pathKey } from "@/utils/path-key"
import { SSE_MAX_RETRY_ATTEMPTS } from "@/utils/sse-log"

const STREAM_YIELD_MS = 8
const RECONNECT_BASE_MS = 256
const RECONNECT_MAX_MS = 2000

export type SessionEventSource = {
  listen(directory: string, event: (value: Event) => void, connected: () => void): () => void
}

export type WorkspaceEventSource = SessionEventSource & {
  listenGlobal(
    event: (value: Event, directory?: string) => void,
    connected: () => void,
    disconnected?: () => void,
  ): () => void
}

// The shell shares transport. Each reader still owns its journal and filters by directory.
export function createEventSource(client: OpencodeClient, generation?: () => number | undefined): WorkspaceEventSource {
  type Observer = { event(value: Event): void; connected(): void }
  const directories = new Map<string, Set<Observer>>()
  type GlobalObserver = { event(value: Event, directory?: string): void; connected(): void; disconnected?(): void }
  const global = new Set<GlobalObserver>()
  let transport: AbortController | undefined
  function start() {
    if (transport || (!directories.size && !global.size)) return
    transport = new AbortController()
    void run(transport.signal)
  }
  function stop() {
    transport?.abort()
    transport = undefined
    for (const listener of global) listener.disconnected?.()
  }
  function idle() {
    if (!directories.size && !global.size) stop()
  }
  async function run(signal: AbortSignal) {
    let delay = RECONNECT_BASE_MS
    while (!signal.aborted) {
      const attempt = new AbortController()
      const abort = () => attempt.abort()
      signal.addEventListener("abort", abort)
      try {
        const events = await client.global.event({
          headers: { Accept: "text/event-stream; attachments=reference; sync=omit" },
          signal: attempt.signal,
          sseMaxRetryAttempts: SSE_MAX_RETRY_ATTEMPTS,
        })
        let sliceStart: number | undefined
        for await (const event of events.stream) {
          if (signal.aborted) break
          const now = performance.now()
          sliceStart ??= now
          if (now - sliceStart >= STREAM_YIELD_MS) {
            await new Promise<void>((resume) => setTimeout(resume, 0))
            if (signal.aborted) break
            sliceStart = performance.now()
          }
          if (event.payload.type === "server.connected") {
            for (const group of directories.values()) for (const listener of group) listener.connected()
            for (const listener of global) listener.connected()
            delay = RECONNECT_BASE_MS
            continue
          }
          const group = directories.get(pathKey(event.directory ?? "global"))
          delay = RECONNECT_BASE_MS
          if (group) for (const listener of group) listener.event(event.payload as Event)
          for (const listener of global) listener.event(event.payload as Event, event.directory)
        }
      } catch {
        // A failed SSE iterator retries unless the owner disposed or replaced this transport.
        if (signal.aborted) break
      } finally {
        signal.removeEventListener("abort", abort)
        attempt.abort()
      }
      if (signal.aborted) break
      for (const listener of global) listener.disconnected?.()
      await new Promise<void>((resume) => setTimeout(resume, delay))
      delay = Math.min(delay * 2, RECONNECT_MAX_MS)
    }
  }
  if (generation) {
    createEffect(
      on(
        generation,
        () => {
          stop()
          start()
        },
        { defer: true },
      ),
    )
  }
  onCleanup(() => {
    stop()
    directories.clear()
    global.clear()
  })
  return {
    listen(directory, event, connected) {
      const key = pathKey(directory)
      const group = directories.get(key) ?? new Set<Observer>()
      const observer = { event, connected }
      directories.set(key, group)
      group.add(observer)
      start()
      return () => {
        group.delete(observer)
        if (!group.size) directories.delete(key)
        idle()
      }
    },
    listenGlobal(event, connected, disconnected) {
      const observer = { event, connected, disconnected }
      global.add(observer)
      start()
      return () => {
        global.delete(observer)
        idle()
      }
    },
  }
}
