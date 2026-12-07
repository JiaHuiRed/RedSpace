// V2 的发行说明：版本比对、拉取 changelog 与「新功能」弹窗。
// 已看版本沿用 V1 的持久化键 highlights.v1（desktop 在 default.dat，web 是裸 localStorage 键），
// 值仍是 { version } 的 JSON；用户在 V1 看过之后再进 V2 不会重弹。
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import { releaseHighlightsT } from "./release-highlights.strings"
import "./gui-v2-release-highlights.css"

const CHANGELOG_URL = "https://redcode.dev/changelog.json"
const STORAGE_NAME = "default.dat"
const STORAGE_KEY = "highlights.v1"
const REVEAL_DELAY_MS = 500
const MAX_NOTES = 5

export type ReleaseNote = {
  title: string
  description: string
  media?: {
    type: "image" | "video"
    src: string
    alt?: string
  }
}

export type ReleaseHighlightsState = "idle" | "pending" | "ready" | "failed"

/** 已看版本的读写。缺省实现走 V2 的 workspace storage 桥，测试与宿主可显式注入。 */
export type ReleaseHighlightsStorage = {
  read(): Promise<string | null>
  write(value: string): Promise<void>
}

export type ReleaseHighlightsOptions = {
  /** 当前应用版本，由宿主注入（V1 用 platform.version）。 */
  version: string
  /** 缺省用全局 fetch；桌面宿主应传 platform.fetch。 */
  fetch?: typeof fetch
  /** 在读取已看版本之后才求值；false 表示用户关掉了「新功能」开关。 */
  enabled: () => boolean
  now?: () => number
  setTimeout?: (callback: () => void, delay: number) => unknown
  clearTimeout?: (handle: unknown) => void
  /** 仅供测试或宿主替换持久化后端；缺省是 workspace storage 桥。 */
  storage?: ReleaseHighlightsStorage
}

export type ReleaseHighlightsController = {
  state: () => ReleaseHighlightsState
  notes: () => ReleaseNote[]
  /** 用户看完本轮亮点：把当前版本记为已看。 */
  dismiss(): void
  /** 用户点了「不再显示」：沿用 dismiss 的记账，开关由宿主写回设置。 */
  disable(): void
  /** 宿主卸载或换版本时调用；请求与延迟展示都会被取消。 */
  dispose(): void
}

type ParsedRelease = {
  tag?: string
  highlights: ReleaseNote[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function getText(value: unknown): string | undefined {
  if (typeof value === "string") {
    const text = value.trim()
    return text.length > 0 ? text : undefined
  }

  if (typeof value === "number") return String(value)
  return
}

function normalizeVersion(value: string | undefined) {
  const text = value?.trim()
  if (!text) return
  return text.startsWith("v") || text.startsWith("V") ? text.slice(1) : text
}

function parseMedia(value: unknown, alt: string): ReleaseNote["media"] | undefined {
  if (!isRecord(value)) return
  const type = getText(value.type)?.toLowerCase()
  const src = getText(value.src) ?? getText(value.url)
  if (!src) return
  if (type !== "image" && type !== "video") return

  return { type, src, alt }
}

function parseHighlight(value: unknown): ReleaseNote | undefined {
  if (!isRecord(value)) return

  const title = getText(value.title)
  if (!title) return

  const description = getText(value.description) ?? getText(value.shortDescription)
  if (!description) return

  const media = parseMedia(value.media, title)
  return { title, description, media }
}

function parseRelease(value: unknown): ParsedRelease | undefined {
  if (!isRecord(value)) return
  const tag = getText(value.tag) ?? getText(value.tag_name) ?? getText(value.name)

  if (!Array.isArray(value.highlights)) {
    return { tag, highlights: [] }
  }

  const highlights = value.highlights.flatMap((group) => {
    if (!isRecord(group)) return []

    const source = getText(group.source)
    if (!source) return []
    // 只取桌面端的亮点；Web 等其它 source 不混进桌面弹窗。
    if (!source.toLowerCase().includes("desktop")) return []

    if (Array.isArray(group.items)) {
      return group.items
        .map((item) => parseHighlight(item))
        .filter((item): item is ReleaseNote => item !== undefined)
    }

    const item = parseHighlight(group)
    if (!item) return []
    return [item]
  })

  return { tag, highlights }
}

// 顶层既不是数组也不是 { releases: [] } 时返回 undefined：宿主据此进入 failed，
// 不把「看不懂的响应」当成「本次没有亮点」而记成已看。
function parseChangelog(value: unknown): ParsedRelease[] | undefined {
  if (Array.isArray(value)) {
    return value.map(parseRelease).filter((release): release is ParsedRelease => release !== undefined)
  }

  if (!isRecord(value)) return
  if (!Array.isArray(value.releases)) return

  return value.releases.map(parseRelease).filter((release): release is ParsedRelease => release !== undefined)
}

function dedupeKey(note: ReleaseNote) {
  return [note.title, note.description, note.media?.type ?? "", note.media?.src ?? ""].join("\n")
}

// 与 V1 相同：从当前版本所在 release 开始，到上一个已看版本之前为止；再按内容去重并截到 5 条。
function sliceHighlights(input: { releases: ParsedRelease[]; current?: string; previous?: string }) {
  const current = normalizeVersion(input.current)
  const previous = normalizeVersion(input.previous)
  const releases = input.releases

  const start = (() => {
    if (!current) return 0
    const index = releases.findIndex((release) => normalizeVersion(release.tag) === current)
    return index === -1 ? 0 : index
  })()

  const end = (() => {
    if (!previous) return releases.length
    const index = releases.findIndex((release, i) => i >= start && normalizeVersion(release.tag) === previous)
    return index === -1 ? releases.length : index
  })()

  const notes = releases.slice(start, end).flatMap((release) => release.highlights)
  const seen = new Set<string>()
  const unique = notes.filter((note) => {
    const key = dedupeKey(note)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return unique.slice(0, MAX_NOTES)
}

function readSeenVersion(raw: string | null): string | undefined {
  if (!raw) return
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return
    const version = parsed.version
    return typeof version === "string" && version.trim() ? version : undefined
  } catch {
    // 损坏的记录按「没有记录」处理，下次启动重新记当前版本，不重复弹旧版本。
    return
  }
}

function defaultStorage(): ReleaseHighlightsStorage {
  const storage = workspaceSettingsPlatform().storage?.(STORAGE_NAME)
  if (storage) {
    return {
      async read() {
        return (await storage.getItem(STORAGE_KEY)) ?? null
      },
      async write(value) {
        await storage.setItem(STORAGE_KEY, value)
      },
    }
  }

  return {
    async read() {
      if (typeof localStorage === "undefined") throw new Error("release highlights storage unavailable")
      return localStorage.getItem(STORAGE_KEY)
    },
    async write(value) {
      if (typeof localStorage === "undefined") throw new Error("release highlights storage unavailable")
      localStorage.setItem(STORAGE_KEY, value)
    },
  }
}

export function createReleaseHighlights(options: ReleaseHighlightsOptions): ReleaseHighlightsController {
  const version = options.version?.trim()
  const storage = options.storage ?? defaultStorage()
  const fetcher = options.fetch ?? fetch
  const clock = options.now ?? Date.now
  const setTimer = options.setTimeout ?? ((callback: () => void, delay: number) => setTimeout(callback, delay))
  const clearTimer =
    options.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>))

  const [state, setState] = createSignal<ReleaseHighlightsState>("pending")
  const [notes, setNotes] = createSignal<ReleaseNote[]>([])

  let disposed = false
  let request: AbortController | undefined
  let timer: unknown = undefined
  let revealAt: number | undefined

  function stop() {
    if (disposed) return
    disposed = true
    request?.abort()
    request = undefined
    if (timer !== undefined) {
      clearTimer(timer)
      timer = undefined
    }
  }

  onCleanup(stop)

  async function markSeen(): Promise<boolean> {
    try {
      await storage.write(JSON.stringify({ version }))
      return true
    } catch {
      return false
    }
  }

  function settle(ok: boolean) {
    if (disposed) return
    setNotes([])
    setState(ok ? "idle" : "failed")
  }

  function scheduleReveal(next: ReleaseNote[]) {
    revealAt = clock() + REVEAL_DELAY_MS
    const reveal = () => {
      timer = undefined
      if (disposed) return
      // 注入的定时器可能提前触发；以内建时钟为准补足剩余等待。
      const remaining = (revealAt ?? 0) - clock()
      if (remaining > 0) {
        timer = setTimer(reveal, remaining)
        return
      }
      setNotes(next)
      setState("ready")
    }
    timer = setTimer(reveal, REVEAL_DELAY_MS)
  }

  async function start() {
    if (disposed) return
    if (!version) {
      setState("idle")
      return
    }

    let previous: string | undefined
    try {
      previous = readSeenVersion(await storage.read())
    } catch {
      if (!disposed) setState("failed")
      return
    }
    if (disposed) return

    if (!previous) {
      // 首次启动只记下当前版本，不拉 changelog、不弹窗。
      settle(await markSeen())
      return
    }

    if (previous === version) {
      setState("idle")
      return
    }

    if (!options.enabled()) {
      // 与 V1 一致：开关关闭时静默把当前版本记为已看，之后重新开启不会补弹旧版本。
      settle(await markSeen())
      return
    }

    const controller = new AbortController()
    request = controller

    let json: unknown
    try {
      const response = await fetcher(CHANGELOG_URL, {
        signal: controller.signal,
        headers: { Accept: "application/json" },
      })
      if (!response.ok) throw new Error(`changelog request failed: ${response.status}`)
      json = await response.json()
    } catch {
      // 失败不写已看版本：下次启动会再试一次。主动取消（卸载/换版本）不算失败。
      if (!disposed && !controller.signal.aborted) setState("failed")
      return
    } finally {
      if (request === controller) request = undefined
    }
    if (disposed || controller.signal.aborted) return

    const releases = parseChangelog(json)
    if (!releases) {
      setState("failed")
      return
    }

    const highlights = sliceHighlights({ releases, current: version, previous })
    if (highlights.length === 0) {
      // 这一区间没有桌面亮点：按已看处理，避免每次启动重复请求。
      settle(await markSeen())
      return
    }

    scheduleReveal(highlights)
  }

  function dismiss() {
    if (disposed || state() !== "ready") return
    void markSeen().then((ok) => settle(ok))
  }

  function disable() {
    if (disposed || state() !== "ready") return
    void markSeen().then((ok) => settle(ok))
  }

  void start()

  return {
    state,
    notes,
    dismiss,
    disable,
    dispose: stop,
  }
}

export function ReleaseHighlightsDialog(props: {
  notes: ReleaseNote[]
  onDismiss: () => void
  onDisable: () => void
}) {
  const [index, setIndex] = createSignal(0)
  const total = () => props.notes.length
  const last = () => Math.max(0, total() - 1)
  const current = () => props.notes[Math.min(index(), last())]
  const isLast = () => index() >= last()
  const paged = () => total() > 1

  let panel: HTMLElement | undefined
  onMount(() => panel?.focus())

  function advance() {
    if (isLast()) {
      props.onDismiss()
      return
    }
    setIndex(index() + 1)
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault()
      props.onDismiss()
      return
    }

    if (!paged()) return
    if (event.key === "ArrowLeft" && index() > 0) {
      event.preventDefault()
      setIndex(index() - 1)
    }
    if (event.key === "ArrowRight" && !isLast()) {
      event.preventDefault()
      setIndex(index() + 1)
    }
  }

  return (
    <Show when={current()}>
      {(note) => (
        <div class="gui-v2-release-overlay">
          <section
            ref={panel}
            class="gui-v2-release-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={releaseHighlightsT("dialog.label")}
            data-slot="release-highlights"
            tabIndex={-1}
            onKeyDown={onKeyDown}
          >
            <div class="gui-v2-release-copy">
              <div class="gui-v2-release-feature">
                <h2 class="gui-v2-release-title" data-slot="release-title">
                  {note().title}
                </h2>
                <p class="gui-v2-release-description">{note().description}</p>
              </div>
              <div class="gui-v2-release-footer">
                <div class="gui-v2-release-actions">
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="release-continue"
                    data-tone={isLast() ? "primary" : undefined}
                    onClick={advance}
                  >
                    {isLast() ? releaseHighlightsT("action.getStarted") : releaseHighlightsT("action.next")}
                  </button>
                  <button
                    type="button"
                    class="gui-v2-release-hide"
                    data-action="release-hide-future"
                    onClick={() => props.onDisable()}
                  >
                    {releaseHighlightsT("action.hideFuture")}
                  </button>
                </div>
                <Show when={paged()}>
                  <div class="gui-v2-release-dots" data-slot="release-dots">
                    <For each={props.notes}>
                      {(item, i) => (
                        <button
                          type="button"
                          data-action="release-dot"
                          aria-label={releaseHighlightsT("dots", { current: i() + 1, total: total() })}
                          aria-current={i() === index() ? "true" : undefined}
                          onClick={() => setIndex(i())}
                        >
                          <span aria-hidden="true" />
                        </button>
                      )}
                    </For>
                  </div>
                </Show>
              </div>
            </div>
            <Show when={note().media}>
              {(media) => (
                <div class="gui-v2-release-media" data-slot="release-media">
                  <Show
                    when={media().type === "image"}
                    fallback={
                      <video
                        src={media().src}
                        autoplay
                        loop
                        muted
                        playsinline
                        aria-label={media().alt ?? note().title}
                      />
                    }
                  >
                    <img
                      src={media().src}
                      alt={media().alt ?? note().title}
                      data-slot="release-image"
                    />
                  </Show>
                </div>
              )}
            </Show>
          </section>
        </div>
      )}
    </Show>
  )
}
