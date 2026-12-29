import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, onCleanup, Show } from "solid-js"
import { previewTargetFromLink, workspaceFileLinks } from "./deliverable-preview-target"
import { t } from "./strings"

export type VisualDelivery = { path: string; label: string }

// Only explicit, standalone Markdown image references in the final reply.
// Do not fetch URLs, quoted examples, fenced code, or every image edited by a tool.
export function visualDeliveries(directory: string, text: string): VisualDelivery[] {
  const found = new Map<string, VisualDelivery>()
  let fence: string | undefined
  for (const line of workspaceFileLinks(directory, text).split(/\r?\n/)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (marker) {
      if (!fence) fence = marker
      else if (marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = undefined
      continue
    }
    if (fence) continue
    const match = /^ {0,3}!\[([^\]\r\n]{1,80})\]\(([^\s()]{1,1000})\)\s*$/.exec(line)
    if (!match) continue
    const target = previewTargetFromLink(directory, match[2]!)
    if (target?.kind !== "file" || !/\.(png|jpe?g|webp)$/i.test(target.path)) continue
    if (!found.has(target.path)) found.set(target.path, { path: target.path, label: match[1]! })
    if (found.size >= 4) break
  }
  return [...found.values()]
}

// Rows may remount as the reader virtualizes. Keep a small, per-connection cache
// keyed by the delivery turn, not a global path cache that could serve stale edits.
const thumbnails = new WeakMap<OpencodeClient, Map<string, Promise<string | undefined>>>()

function thumbnail(client: OpencodeClient, directory: string, turn: string, path: string) {
  let cached = thumbnails.get(client)
  if (!cached) thumbnails.set(client, (cached = new Map()))
  const key = JSON.stringify([directory, turn, path])
  const existing = cached.get(key)
  if (existing) return existing
  const request = client.file
    .read({ directory, path, variant: "thumbnail" }, { signal: AbortSignal.timeout(10_000) })
    .then(({ data }) => {
      if (
        !data ||
        data.encoding !== "base64" ||
        !data.mimeType ||
        !/^image\/(?:png|jpeg|webp)$/.test(data.mimeType) ||
        !data.content ||
        data.content.length > 131_072 ||
        !/^[A-Za-z0-9+/]+=*$/.test(data.content)
      )
        return
      return `data:${data.mimeType};base64,${data.content}`
    })
    .catch(() => undefined) // The caption remains a fall-back link to the original.
  cached.set(key, request)
  if (cached.size > 20) cached.delete(cached.keys().next().value!)
  return request
}

function Thumb(props: {
  client: OpencodeClient
  directory: string
  turn: string
  image: VisualDelivery
  open: (path: string) => void
}) {
  const [src, setSrc] = createSignal<string | null>()
  let disposed = false
  let observation: IntersectionObserver | undefined
  function observe(node: HTMLElement) {
    if (typeof IntersectionObserver === "undefined") return void setSrc(null)
    observation = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return
        observation?.disconnect()
        void thumbnail(props.client, props.directory, props.turn, props.image.path).then((value) => {
          if (!disposed) setSrc(value ?? null)
        })
      },
      { rootMargin: "120px" },
    )
    observation.observe(node)
  }
  onCleanup(() => {
    disposed = true
    observation?.disconnect()
  })
  return (
    <button
      ref={observe}
      type="button"
      class="gui-v2-visual-delivery"
      data-action="open-visual-original"
      onClick={() => props.open(props.image.path)}
    >
      <Show when={src() !== null}>
        <span class="gui-v2-visual-thumbnail">
          <Show when={src()}>{(value) => <img src={value()} alt="" decoding="async" onError={() => setSrc(null)} />}</Show>
        </span>
      </Show>
      <span>{props.image.label}</span>
    </button>
  )
}

export function VisualDeliveries(props: {
  client: OpencodeClient
  directory: string
  turn: string
  images: VisualDelivery[]
  open: (path: string) => void
}) {
  return (
    <Show when={props.images.length}>
      <div class="gui-v2-visual-deliveries" aria-label={t("visual.deliveries")} data-component="visual-deliveries">
        <For each={props.images}>
          {(image) => (
            <Thumb
              client={props.client}
              directory={props.directory}
              turn={props.turn}
              image={image}
              open={props.open}
            />
          )}
        </For>
      </div>
    </Show>
  )
}
