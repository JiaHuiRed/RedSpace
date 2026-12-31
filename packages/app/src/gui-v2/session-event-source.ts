import type { Event, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createEffect, on, onCleanup } from "solid-js"
import { pathKey } from "@/utils/path-key"

// SDK 默认无限重试，会挡住上层的断线提示、退避和补读。失败一次就交还给调用方。
export const SSE_MAX_RETRY_ATTEMPTS = 1
const STREAM_YIELD_MS = 8
const RECONNECT_BASE_MS = 256
const RECONNECT_MAX_MS = 2000
// /global/event sends a frame every 10s. Allow for long sidecar stalls.
const HEARTBEAT_TIMEOUT_MS = 90_000

export type SessionEventSource = {
  listen(directory: string, event: (value: Event) => void, connected: () => void): () => void
}

export type WorkspaceEventSource = SessionEventSource & {
  listenGlobal(
    event: (value: Event, directory?: string) => void,
    // One shared signal per connection, aborted before subscribers see a disconnect.
    connected: (signal?: AbortSignal) => void,
    disconnected?: () => void,
  ): () => void
}

// The shell shares transport. Each reader still owns its journal and filters by directory.
export function createEventSource(client: OpencodeClient, generation?: () => number | undefined): WorkspaceEventSource {
  type Observer = { event(value: Event): void; connected(): void }
  const directories = new Map<string, Set<Observer>>()
  type GlobalObserver = {
    event(value: Event, directory?: string): void
    connected(signal?: AbortSignal): void
    disconnected?(): void
  }
  const global = new Set<GlobalObserver>()
  let transport: AbortController | undefined
  let timer: ReturnType<typeof setTimeout>
  let delay = RECONNECT_BASE_MS
  let lastFrame = 0

  function disconnected() {
    for (const listener of global) listener.disconnected?.()
  }
  function start() {
    if (transport || (!directories.size && !global.size)) return
    const attempt = new AbortController()
    transport = attempt
    const { signal } = attempt
    lastFrame = Date.now()

    // A stuck iterator need not finish for its replacement to start. Keep ownership during
    // backoff so adding another listener cannot open a second stream.
    function retry() {
      if (signal.aborted) return
      clearTimeout(timer)
      attempt.abort()
      if (transport !== attempt) return
      timer = setTimeout(() => {
        if (transport !== attempt) return
        transport = undefined
        start()
      }, delay)
      delay = Math.min(delay * 2, RECONNECT_MAX_MS)
      disconnected()
    }

    // On busy streams only update a timestamp per frame, never churn one timer per delta.
    function check() {
      if (signal.aborted) return
      const elapsed = Math.max(0, Date.now() - lastFrame)
      if (elapsed >= HEARTBEAT_TIMEOUT_MS) return retry()
      clearTimeout(timer)
      timer = setTimeout(check, HEARTBEAT_TIMEOUT_MS - elapsed)
    }
    if (typeof window !== "undefined") {
      document.addEventListener("visibilitychange", check, { signal })
      window.addEventListener("online", check, { signal })
      window.addEventListener("pageshow", check, { signal })
    }
    check()
    void run(signal).then(retry, retry)
  }
  function stop() {
    clearTimeout(timer)
    delay = RECONNECT_BASE_MS
    const current = transport
    transport = undefined
    if (!current || current.signal.aborted) return
    current.abort()
    disconnected()
  }
  function idle() {
    if (!directories.size && !global.size) stop()
  }
  async function run(signal: AbortSignal) {
    const events = await client.global.event({
      headers: { Accept: "text/event-stream; attachments=reference; sync=omit; view=display" },
      signal,
      sseMaxRetryAttempts: SSE_MAX_RETRY_ATTEMPTS,
    })
    if (signal.aborted) return
    let sliceStart: number | undefined
    for await (const event of events.stream) {
      if (signal.aborted) return
      lastFrame = Date.now()
      delay = RECONNECT_BASE_MS
      const now = performance.now()
      sliceStart ??= now
      if (now - sliceStart >= STREAM_YIELD_MS) {
        await new Promise<void>((resume) => setTimeout(resume, 0))
        if (signal.aborted) return
        sliceStart = performance.now()
      }
      if (event.payload.type === "server.connected") {
        for (const group of directories.values()) for (const listener of group) listener.connected()
        for (const listener of global) listener.connected(signal)
        continue
      }
      const directory = event.directory ?? "global"
      // 额度由同一服务的账号共享。其他全局事件仍然只交给全局订阅者。
      if (directory === "global" && event.payload.type === "provider.quota.updated") {
        for (const group of directories.values()) for (const listener of group) listener.event(event.payload)
      } else {
        const group = directories.get(pathKey(directory))
        if (group) for (const listener of group) listener.event(event.payload as Event)
      }
      for (const listener of global) listener.event(event.payload as Event, event.directory)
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
