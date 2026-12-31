import { createEffect, createSignal, on, onCleanup } from "solid-js"
import type { OpencodeClient, SessionWebQaPreviewResponses } from "@redcode-ai/sdk/v2/client"
import type { SessionEventSource } from "./session-event-source"

type Scope = { directory: string; sessionID: string }

export function createWebQaLive(
  client: () => OpencodeClient | undefined,
  source: () => SessionEventSource | undefined,
  target: () => Scope | undefined,
  hasProjectPage: () => boolean = () => false,
) {
  type Snapshot = NonNullable<SessionWebQaPreviewResponses[200]["snapshot"]>
  const [snapshot, setSnapshot] = createSignal<Snapshot & { freshCapture?: boolean }>()
  let refresh = () => Promise.resolve()
  createEffect(
    on([client, source, target], ([sdk, events, scope]) => {
      setSnapshot(undefined)
      if (!sdk || !scope || typeof sdk.session?.webQaPreview !== "function") return
      const controller = new AbortController()
      let timer: ReturnType<typeof setTimeout> | undefined
      let pending: Promise<void> | undefined
      let after: number | undefined
      let keepUntil = 0
      let active = false
      let misses = 0
      let quiet = 0
      let interactive = false
      let unavailable = false
      const read = async () => {
        if (unavailable || controller.signal.aborted) return
        try {
          const { data } = await sdk.session.webQaPreview(
            { ...scope, after: after?.toString() },
            {
              signal: controller.signal,
              cache: "no-store",
              throwOnError: true,
            },
          )
          const value = data.snapshot
          if (controller.signal.aborted) return
          if (!value) {
            if (++misses >= 6 && keepUntil <= Date.now()) active = false
            return
          }
          misses = 0
          active = value.active
          if (after === value.revision) {
            quiet++
            return
          }
          quiet = 0
          after = value.revision
          // A cached frame fetched on bind must never replace the live project page.
          setSnapshot({ ...value, freshCapture: !interactive && keepUntil > Date.now() })
        } catch (error) {
          const code = (error as { status?: number } | undefined)?.status
          if (code === 404 || code === 405 || code === 401) unavailable = true
          active = false
        }
      }
      const request = () => {
        if (pending) return pending
        clearTimeout(timer)
        pending = read().finally(() => {
          pending = undefined
          if (!unavailable && !controller.signal.aborted && !(interactive && hasProjectPage()) && (active || keepUntil > Date.now())) {
            timer = setTimeout(request, quiet >= 5 ? 1120 : quiet >= 3 ? 560 : 280)
          }
        })
        return pending
      }
      refresh = () => {
        quiet = 0
        return request()
      }
      const stop = events?.listen(
        scope.directory,
        (event) => {
          if (event.type !== "message.part.updated") return
          const part = event.properties.part
          if (part.type !== "tool" || part.sessionID !== scope.sessionID) return
          if (part.tool !== "webqa_webqa_interact" && part.tool !== "webqa_webqa_screenshot") return
          interactive = part.tool === "webqa_webqa_interact"
          if (interactive && hasProjectPage()) {
            clearTimeout(timer)
            return
          }
          keepUntil = Date.now() + 1800
          void refresh()
        },
        () => void refresh(),
      )
      // A single probe also recovers an already-running call after switching back.
      void request()
      onCleanup(() => {
        refresh = () => Promise.resolve()
        controller.abort()
        clearTimeout(timer)
        stop?.()
      })
    }),
  )
  return { snapshot, refresh: () => refresh() }
}
