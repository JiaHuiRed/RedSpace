import type { AssistantMessage, Message, OpencodeClient, Part } from "@redcode-ai/sdk/v2/client"
import { getFilename } from "@redcode-ai/core/util/path"
import { Icon } from "@redcode-ai/ui/icon"
import { dataUrlFromMediaValue } from "@redcode-ai/ui/pierre/media"
import { createEffect, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js"
import { pathKey } from "@/utils/path-key"
import { ImageDialog } from "./image-dialog"
import { collectTurnDeliverables } from "./turn-deliverables"
import { loadHomeSessions } from "./workbench-home-data"
import { responseStatus } from "./session-error"
import { workbenchHomeImagesT as imagesCopy } from "./workbench-home-images.strings"
import "./workbench-home-images.css"

export type RecentImage = { directory: string; path: string; bytes?: number }

// 只读最近 6 个根会话、每个最后 16 条消息；最多 3 张。已知大小超过上限的图片
// 不在打开时取缩略图，必须用户点击才发请求。
export const RECENT_IMAGE_LIMIT = 3
export const RECENT_IMAGE_SESSION_LIMIT = 6
export const RECENT_IMAGE_MESSAGE_LIMIT = 16
export const RECENT_IMAGE_LIST_LIMIT = 24
export const IMAGE_AUTO_LIMIT = 768 * 1024

const IMAGE_EXTENSION = /\.(png|jpe?g|webp|gif|avif)$/i

// 首页与阅读器共用成果判定；这里只遍历显式拉取的最近消息。
export function imagesFromTranscript(
  directory: string,
  entries: readonly { info: Message; parts: Part[] }[],
): { path: string; bytes?: number }[] {
  const parts = new Map(entries.map((entry) => [entry.info.id, entry.parts]))
  const messages = entries
    .map((entry) => entry.info)
    .filter((message): message is AssistantMessage => message.role === "assistant")
  const found: { path: string; bytes?: number }[] = []
  for (const message of messages.toReversed()) {
    const outputs = collectTurnDeliverables({
      userMessageID: message.parentID,
      directory,
      messages: [message],
      parts: (id) => parts.get(id) ?? [],
    })
    for (const output of outputs.toReversed()) {
      if (output.kind !== "image" || !IMAGE_EXTENSION.test(output.path)) continue
      const part = (parts.get(message.id) ?? []).find((item) => item.id === output.partID)
      const bytes = part?.type === "tool" && part.state.status === "completed" ? part.state.metadata.bytes : undefined
      found.push({ path: output.path, bytes: typeof bytes === "number" ? bytes : undefined })
    }
  }
  return found
}

export function WorkbenchHomeImages(props: {
  client: OpencodeClient
  projectID: string
  directory: string
  onUnauthorized?: () => void
}) {
  const panelID = createUniqueId()
  const [open, setOpen] = createSignal(false)
  const [phase, setPhase] = createSignal<"idle" | "loading" | "ready" | "error">("idle")
  const [images, setImages] = createSignal<RecentImage[]>([])
  const tiles = new Map<RecentImage, () => void>()
  const activate = (image?: RecentImage) => image ? () => tiles.get(image)?.() : undefined
  let controller: AbortController | undefined

  async function load(signal: AbortSignal) {
    try {
      const sessions = (
        await loadHomeSessions(
          props.client,
          {
            directory: props.directory,
            projectID: props.projectID,
            archived: false,
            limit: RECENT_IMAGE_LIST_LIMIT,
          },
          signal,
        )
      ).slice(0, RECENT_IMAGE_SESSION_LIMIT)
      const picked: RecentImage[] = []
      const seen = new Set<string>()
      for (const session of sessions) {
        if (signal.aborted) return
        const result = await props.client.session.messages(
          {
            sessionID: session.id, directory: session.directory, limit: RECENT_IMAGE_MESSAGE_LIMIT,
            view: "display", attachments: "reference",
          },
          { signal, throwOnError: true },
        )
        if (signal.aborted) return
        const entries = (result.data ?? []).slice(-RECENT_IMAGE_MESSAGE_LIMIT)
        for (const image of imagesFromTranscript(session.directory, entries)) {
          const key = JSON.stringify([pathKey(session.directory), image.path])
          if (seen.has(key)) continue
          seen.add(key)
          picked.push({ directory: session.directory, ...image })
          if (picked.length === RECENT_IMAGE_LIMIT) break
        }
        if (picked.length === RECENT_IMAGE_LIMIT) break
      }
      if (signal.aborted) return
      setImages(picked)
      setPhase("ready")
    } catch (error) {
      if (signal.aborted) return
      if (responseStatus(error) === 401) return props.onUnauthorized?.()
      setPhase("error")
    }
  }

  function start() {
    controller?.abort()
    const run = new AbortController()
    controller = run
    setPhase("loading")
    void load(run.signal)
  }

  function toggle() {
    if (open()) {
      if (phase() === "loading") {
        controller?.abort()
        controller = undefined
        setPhase("idle")
      }
      setOpen(false)
      return
    }
    setOpen(true)
    if (phase() === "idle") start()
  }

  // 换项目/目录时收起旧结果；只有用户已经展开时才重新取。
  createEffect(
    on(
      () => [props.client, props.projectID, props.directory] as const,
      () => {
        controller?.abort()
        controller = undefined
        setImages([])
        setPhase("idle")
        if (open()) start()
      },
    ),
  )
  onCleanup(() => controller?.abort())

  return (
    <section class="workbench-home-images" data-component="workbench-home-images" aria-label={imagesCopy("title")}>
      <button
        type="button"
        class="workbench-home-images-toggle"
        data-action="home-images-toggle"
        aria-expanded={open()}
        aria-controls={open() ? panelID : undefined}
        data-v2-tooltip={open() ? imagesCopy("close") : imagesCopy("open")}
        onClick={toggle}
      >
        <Icon name="photo" />
        <span>{imagesCopy("title")}</span>
        <Icon name="chevron-down" class="workbench-home-images-chevron" />
      </button>
      <Show when={open()}>
        <div id={panelID} class="workbench-home-images-body">
          <Show
            when={phase() === "error"}
            fallback={
              <Show
                when={phase() === "ready"}
                fallback={
                  <p class="workbench-home-images-message" role="status">
                    {imagesCopy("loading")}
                  </p>
                }
              >
                <Show
                  when={images().length}
                  fallback={
                    <p class="workbench-home-images-message" data-state="empty">
                      {imagesCopy("empty")}
                    </p>
                  }
                >
                  <div class="workbench-home-images-grid">
                    <For each={images()}>{(image, i) => (
                      <ImageTile client={props.client} image={image}
                        register={(show) => {
                          tiles.set(image, show)
                          onCleanup(() => tiles.delete(image))
                        }}
                        group={images().length > 1 ? {
                          previous: activate(images()[i() - 1]),
                          next: activate(images()[i() + 1]),
                        } : undefined} />
                    )}</For>
                  </div>
                </Show>
              </Show>
            }
          >
            <p class="workbench-home-images-message" role="alert">
              <span>{imagesCopy("loadError")}</span>
              <button type="button" data-action="home-images-retry" onClick={start}>
                {imagesCopy("retry")}
              </button>
            </p>
          </Show>
        </div>
      </Show>
    </section>
  )
}

function ImageTile(props: {
  client: OpencodeClient
  image: RecentImage
  group?: Parameters<typeof ImageDialog>[0]["group"]
  register: (show: () => void) => void
}) {
  let tile!: HTMLButtonElement
  const [requested, setRequested] = createSignal(false)
  const [preview, setPreview] = createSignal(false)
  const [attempt, setAttempt] = createSignal(0)
  const [source, setSource] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  const auto = () => (props.image.bytes ?? Infinity) <= IMAGE_AUTO_LIMIT
  const enabled = () => auto() || requested()
  const label = () => getFilename(props.image.path)

  createEffect(
    on([enabled, attempt, () => props.image.directory, () => props.image.path] as const, ([active]) => {
      if (!active) return
      const abort = new AbortController()
      onCleanup(() => abort.abort())
      setFailed(false)
      void props.client.file
        .read({ directory: props.image.directory, path: props.image.path }, { signal: abort.signal })
        .then(
          (result) => {
            if (abort.signal.aborted) return
            const url = dataUrlFromMediaValue(result.data, "image")
            if (url) setSource(url)
            else setFailed(true)
          },
          () => {
            if (!abort.signal.aborted) setFailed(true)
          },
        )
    }),
  )

  props.register(() => {
    if (!tile.isConnected) return
    tile.focus()
    reveal()
  })

  function reveal() {
    setPreview(true)
    if (failed()) setAttempt((value) => value + 1)
    else if (!enabled()) setRequested(true)
  }

  return (
    <>
      <button
        type="button"
        ref={tile}
        class="workbench-home-image-tile"
        data-slot="home-image-tile"
        data-v2-tooltip={props.image.path}
        aria-label={label()}
        aria-haspopup="dialog"
        onClick={reveal}
        onBlur={() => {
          // Do not steal focus when a slow read completes after the user moved on.
          if (!source()) setPreview(false)
        }}
      >
        <span class="workbench-home-image-frame">
          <Show
            when={source()}
            fallback={
              <Show
                when={enabled()}
                fallback={<Icon name="photo" class="workbench-home-image-placeholder" aria-hidden="true" />}
              >
                <Show when={failed()} fallback={<span class="workbench-home-image-spinner" aria-hidden="true" />}>
                  <span class="workbench-home-image-error">{imagesCopy("imageError")}</span>
                </Show>
              </Show>
            }
          >
            {(src) => <img src={src()} alt="" loading="lazy" decoding="async" />}
          </Show>
        </span>
        <span class="workbench-home-image-name">{label()}</span>
      </button>
      <Show when={preview() && source()}>
        {(src) => <ImageDialog src={src()} filename={label()} group={props.group} onClose={() => {
          setPreview(false)
          tile.focus({ preventScroll: true })
        }} />}
      </Show>
    </>
  )
}
