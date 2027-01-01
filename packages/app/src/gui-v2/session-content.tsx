import { Icon } from "@redcode-ai/ui/icon"
import type { QuoteTarget } from "./side-dock"
import { toolAttachmentIndex } from "@redcode-ai/core/util/tool-attachment"
import { toolReceipt } from "@redcode-ai/core/util/tool-receipt"
import { SessionConfirm } from "./session-confirm"
import { bindDraftEscape } from "./workspace-shortcuts"
import { ImageDialog } from "./image-dialog"
import { describeTurnError } from "./turn-failure"
import { formatElapsed } from "@redcode-ai/core/util/session-format"
import { DOCUMENT_REFERENCE_MIME, documentReferenceKind } from "@redcode-ai/core/util/document-reference"
import { CODEX_VIDEO_REFERENCE_MIME, isCodexVideoFile, isMediaReferenceMime, mediaReferenceKind } from "@redcode-ai/core/util/media-reference"
import { readCommentPart } from "@/utils/comment-note"
import { reviewLocation } from "./review-comment-list"
import type {
  AssistantMessage,
  FilePart,
  Message,
  OpencodeClient,
  Part,
  ReasoningPart,
  ToolPart,
} from "@redcode-ai/sdk/v2/client"
import { Markdown } from "@redcode-ai/ui/markdown"
import { Avatar } from "@redcode-ai/ui/avatar"
import { ToolGlyph } from "@redcode-ai/ui/tool-glyph"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show, useContext } from "solid-js"
import { createStore } from "solid-js/store"
import type { SessionEventSource, SessionFeedRow } from "./session-feed"
import { WorkspaceVisitLinks } from "./workspace-visit"
import { recordedVoice, VoicePlayer } from "./session-voice"
import { WorkspaceInspector } from "./workspace-split"
import { computerDetail, computerFrame, previousComputerPart, screenLabels } from "./computer-record"
import { childSessionID } from "./child-session-id"
import { toolHtmlPreviewTargets } from "./html-preview-path"
import { messageFileTarget, workspaceFileLinks } from "./deliverable-preview-target"
import { deliverableAbsolutePath } from "./turn-deliverables-panel"
import { setPartExpanded, type SessionViewState } from "./session-view"
import { guiV2Locale, t, type GuiV2Locale } from "./strings"
import { TurnUsage } from "./turn-usage"
import { groupTiming, toolBatchID } from "./tool-group-timing"
import { workspaceProfile } from "./workspace-settings-profile"
import { SyntaxPre } from "./syntax-code"
import "./session-content.css"
import "./markdown-prose.css"

// 只补这个组件新增的文案；已有 reader.* 键继续走 strings.ts。
const local = {
  en: {
    image: "Image",
    preview: "Preview",
    previewLoading: "Loading preview…",
    original: "View original",
    enlarge: "Enlarge image",
    previewFailed: "Preview unavailable.",
    run: (name: string) => `Run “${name}”?`,
    trust: "Only run software you trust.",
    confirmRun: "Run",
    failed: "Could not open this link:",
    desktop: "Local desktop connection required:",
    previewClose: "Close preview",
    profile: "Edit your profile",
    assistantProfile: "Edit the workspace assistant's name and avatar",
    elapsed: "Elapsed",
    saved: "Est. saved",
    savingHint: "Overlapping tool time, excluding queue and approval waits",
    openChild: "Open subagent",
    openHtml: "Preview HTML",
    tools: (n: number) => n === 1 ? "1 tool" : `${n} tools`,
    reads: (n: number) => `Reads: ${n}`,
    activityRead: "Read",
    activitySearch: "Search",
    childIssue: "Check child calls",
    edits: (n: number) => `Edits: ${n}`,
    failures: (n: number) => `Failed: ${n}`,
  },
  zh: {
    image: "图片",
    preview: "预览",
    previewLoading: "正在加载预览…",
    original: "查看原图",
    enlarge: "放大图片",
    previewFailed: "无法加载预览。",
    run: (name: string) => `要运行“${name}”吗？`,
    trust: "请只运行你信任的程序。",
    confirmRun: "确认运行",
    failed: "无法打开链接：",
    desktop: "请在桌面端连接本机后打开：",
    previewClose: "关闭预览",
    profile: "编辑我的头像和显示名",
    assistantProfile: "编辑工作助手的头像和昵称",
    elapsed: "耗时",
    saved: "预计省",
    savingHint: "按工具实际重叠时间估算，已扣除排队与审批等待",
    openChild: "查看子代理",
    openHtml: "预览网页",
    tools: (n: number) => `${n} 个工具`,
    reads: (n: number) => `读取 ${n} 次`,
    activityRead: "读取",
    activitySearch: "搜索",
    childIssue: "子调用异常",
    edits: (n: number) => `改动 ${n} 次`,
    failures: (n: number) => `${n} 个失败`,
  },
} satisfies Record<GuiV2Locale, Record<string, string | ((count: number) => string) | ((name: string) => string)>>

type LocalStrings = (typeof local)["en"]
type LocalTextKey = { [K in keyof LocalStrings]: LocalStrings[K] extends string ? K : never }[keyof LocalStrings]

function text(key: LocalTextKey) {
  return local[guiV2Locale][key]
}

function visible(part: Part, user: boolean) {
  switch (part.type) {
    case "text":
      // 合成文本默认不展示，但 steering 回执是用户可见的真实历史（与 V1 一致）。
      return (
        (!part.synthetic || part.metadata?.task_steer_record !== undefined || (user && !!readCommentPart(part))) &&
        /\S/.test(part.text)
      )
    case "reasoning":
      return /\S/.test(part.text)
    case "tool":
      // todowrite 是执行器的内部清单；question 只在有结果后出现（与 V1 的投影一致）。
      return (
        part.tool !== "todowrite" &&
        (part.tool !== "question" || part.state.status === "completed" || part.state.status === "error")
      )
    case "file":
    case "compaction":
      return true
    default:
      return false
  }
}

const childLabels = {
  completed: "reader.tool.completed",
  failed: "reader.tool.error",
  blocked: "reader.tool.denied",
  unknown: "reader.tool.unknown",
  "not-started": "reader.tool.queuedCancel",
} as const

function readActivity(tool: string): LocalTextKey | undefined {
  if (tool === "read") return "activityRead"
  if (tool === "grep" || tool === "glob") return "activitySearch"
}

function programChildren(part: ToolPart) {
  if (part.tool !== "run_code" || part.state.status === "pending") return
  const meta = part.state.metadata
  const group = meta?.nestedCalls as { parent?: unknown; children?: unknown } | undefined
  if (!part.callID || group?.parent !== part.callID || !Array.isArray(group.children) || !group.children.length) return
  const prefix = part.callID + ":rc"
  const ids = new Set<string>()
  const children = group.children.slice(0, 64).flatMap((row) => {
    if (!row || typeof row.callID !== "string" || !row.callID.startsWith(prefix) ||
        !/^[1-9]\d*$/.test(row.callID.slice(prefix.length)) || ids.has(row.callID) ||
        typeof row.tool !== "string" || !/^[a-zA-Z0-9_.-]{1,80}$/.test(row.tool) ||
        typeof row.state !== "string" || !Object.hasOwn(childLabels, row.state)) return []
    ids.add(row.callID)
    const state = row.state as keyof typeof childLabels
    // Only the bound built-in can attest a read. A custom tool may have the same name.
    const activity = row.started === true && row.effect === "read" ? readActivity(row.tool) : undefined
    return [{ tool: String(row.tool), state, activity, checked: row.effect === "write-checked" }]
  })
  const completed = children.filter((item) => item.state === "completed").length
  const issue = completed !== group.children.length || (meta?.calls !== undefined && meta.calls !== group.children.length)
  const activity = children[0]?.activity
  const summary = !issue && activity && toolOutcome(part) === "completed" && meta?.calls === children.length &&
    meta.truncated === false && children.every((item) => item.activity === activity)
    ? `${text(activity)} × ${children.length}` : undefined
  const count = `${completed}/${children.length}`
  return { children, issue, count: summary ?? count, label: summary ?? `${t("reader.tool.children")} · ${t("reader.tool.completed")} ${count}` }
}

// A background launch is not a successful check, but waiting for its receipt
// is not a failure either. Cards and collapsed groups use the same distinction.
function toolOutcome(part: ToolPart) {
  const current = part.state
  if (current.status !== "completed") return current.status
  const meta = current.metadata
  const computer = meta?.computer as { outcome?: string } | undefined
  if (computer && ["uncertain", "changed", "unchanged"].includes(computer.outcome ?? "")) return "unknown"
  if (part.tool === "bash" && meta?.backgroundJob && !meta.timedOut && !meta.isError && !meta.blocked && !meta.unavailable) {
    if (meta.backgroundStopped === true && typeof meta.backgroundExit === "string") return "stopped"
    if (meta.exit === null && meta.backgroundExit === undefined) return "background"
  }
  const receipt = toolReceipt(meta)
  return receipt === "failed" ? "error" : receipt
}

function statusLabel(status: ReturnType<typeof toolOutcome>) {
  switch (status) {
    case "background":
      return t("reader.tool.background")
    case "stopped":
      return t("reader.tool.stopped")
    case "blocked":
      return t("reader.tool.blocked")
    case "unknown":
      return t("reader.tool.unknown")
    case "pending":
      return t("reader.tool.pending")
    case "running":
      return t("reader.tool.running")
    case "completed":
      return t("reader.tool.completed")
    case "error":
      return t("reader.tool.error")
  }
}

/**
 * 只有仍在生成的 assistant 消息才走流的增量解析（Markdown 组件按块缓存、heal 未闭合语法）。
 * 历史行固定 streaming=false：同一 part 只解析一次，全局块缓存命中时重挂载不再解析。
 */
function streaming(info: Message) {
  return info.role === "assistant" && typeof (info as AssistantMessage).time.completed !== "number"
}

function messageHeading(anchor: Element, href: string) {
  let slug: string
  try {
    slug = decodeURIComponent(href.slice(1)).toLowerCase()
  } catch {
    return
  }
  const body = anchor.closest("[data-markdown]")
  if (!slug || !body) return
  return Array.from(body.querySelectorAll("h1,h2,h3,h4,h5,h6")).find((heading) => {
    const title = heading.textContent?.trim().toLowerCase()
    return title === slug || title?.replace(/[^\p{L}\p{N}\s_-]/gu, "").replace(/\s+/g, "-") === slug
  })
}

function MarkdownText(props: { text: string; cacheKey: string; streaming: boolean; partID?: string; directory?: string }) {
  const inspector = useContext(WorkspaceInspector)
  const [preview, setPreview] = createStore<{
    image?: { href: string; alt: string }
    unavailable?: string
    launchError?: string
    run?: { path: string; launch: () => Promise<void> }
  }>({})
  let request = 0
  // deferMedia keeps image references inert until a click.
  const previewable = async (event: MouseEvent) => {
    const target = event.target
    if (!(target instanceof Element)) return
    const anchor = target.closest("a")
    if (!(anchor instanceof HTMLAnchorElement)) return
    // A workspace-relative link may already have opened the inspector in the capture phase.
    const id = ++request
    setPreview("unavailable", undefined)
    setPreview("launchError", undefined)
    if (event.defaultPrevented) return
    const href = anchor.dataset.workspacePath ?? anchor.getAttribute("href") ?? ""
    if (!anchor.dataset.localImage && !/^(?:https?:\/\/|mailto:)/i.test(href)) {
      event.preventDefault()
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      const heading = href.startsWith("#") && messageHeading(anchor, href)
      if (heading) return heading.scrollIntoView({ block: "start" })
      const directory = props.directory
      const file = directory && messageFileTarget(directory, href)
      if (!directory || !file) return setPreview("launchError", `${text("failed")} ${href || anchor.textContent}`)
      if (file.kind === "file" && inspector?.file) return inspector.file(directory, file.path, file.line)
      if (file.kind === "html" && inspector) return inspector.html(directory, file.target)
      if (file.kind === "file" || file.kind === "html") return setPreview("unavailable", href)
      const path = file.kind === "external" ? file.path : deliverableAbsolutePath(directory, file.path)
      const open = file.kind === "reveal" ? inspector?.revealPath : inspector?.openPath
      if (!open) return setPreview("launchError", `${text("desktop")} ${path}`)
      const launch = async () => {
        try {
          await open(path)
        } catch {
          if (id === request) setPreview("launchError", `${text("failed")} ${path}`)
        }
      }
      if (file.kind === "run") {
        setPreview("run", { path, launch })
        return
      }
      return launch()
    }
    const local = anchor.dataset.localImage
    if (local) {
      event.preventDefault()
      if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
      // Only assistant prose has a directory. Never give tool output (e.g. webfetch) a local opener.
      const opened = props.directory && (await inspector?.localImage?.(props.directory, local).catch(() => false))
      if (id === request && !opened) setPreview("unavailable", local)
      return
    }
    if (!anchor.hasAttribute("data-image-preview")) return
    let url: URL
    try {
      url = new URL(anchor.getAttribute("href") ?? "", location.href)
    } catch {
      return
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return
    event.preventDefault()
    setPreview("image", { href: url.toString(), alt: anchor.dataset.imageAlt ?? "" })
  }

  return (
    <div
      class="session-reader-text gui-v2-markdown-prose"
      data-slot="text"
      data-part-id={props.partID}
      data-markdown=""
      onClick={previewable}
    >
      <Markdown text={props.directory ? workspaceFileLinks(props.directory, props.text) : props.text}
        cacheKey={props.cacheKey} streaming={props.streaming} />
      <Show when={preview.run} keyed>
        {(file) => (
          <SessionConfirm
            action="run-file"
            title={local[guiV2Locale].run(file.path.split("\\").at(-1)!)}
            confirm={text("confirmRun")}
            onCancel={() => setPreview("run", undefined)}
            onConfirm={() => {
              setPreview("run", undefined)
              void file.launch()
            }}
          >
            {text("trust")}
            <bdi dir="ltr" class="session-reader-confirm-path">{file.path}</bdi>
          </SessionConfirm>
        )}
      </Show>
      <Show when={preview.launchError}>{(error) => <p role="alert">{error()}</p>}</Show>
      <Show when={preview.unavailable}>
        {(path) => <p role="alert">{text("previewFailed")} <code>{path()}</code></p>}
      </Show>
      <Show when={preview.image}>
        {(current) => (
          <figure class="session-content-preview" data-slot="image-preview">
            {/* 只在用户点击引用后加载；no-referrer 不把页面地址带给远端。 */}
            <img
              src={current().href}
              alt={current().alt || text("image")}
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              class="session-content-preview-image"
            />
            <button type="button" class="session-content-preview-close" onClick={() => setPreview("image", undefined)}>
              {text("previewClose")}
            </button>
          </figure>
        )}
      </Show>
    </div>
  )
}

function PlainText(props: { text: string; partID?: string }) {
  return (
    <p class="session-reader-text" data-slot="text" data-part-id={props.partID}>
      {props.text}
    </p>
  )
}

function elapsed(start: number | undefined, end: number | undefined) {
  if (start === undefined || end === undefined) return
  const ms = end - start
  if (!Number.isFinite(ms) || ms < 0) return
  return formatElapsed(ms)
}

function ReasoningFold(props: { part: ReasoningPart; streaming: boolean; timingNow?: () => number; view?: SessionViewState }) {
  const { open, toggle } = foldState(props.view, props.part.id, false)
  const streaming = () => props.streaming && props.part.time?.end === undefined
  const duration = createMemo(() =>
    elapsed(props.part.time?.start, props.part.time?.end ?? (streaming() ? props.timingNow?.() : undefined)),
  )
  const preview = createMemo(() => {
    if (open()) return
    const text = props.part.text.trim()
    const title = /^\*\*([^*\n]+)\*\*/.exec(text)?.[1]?.trim()
    if (!streaming()) return title
    const line = text.slice(text.lastIndexOf("\n") + 1).replace(/\*\*/g, "").replace(/^#+\s*/, "").trim()
    return title && line && line !== title ? `${title} — ${line}` : title || line
  })
  return (
    <div class="session-reader-fold" data-slot="reasoning">
      <button type="button" class="session-reader-toggle" aria-expanded={open()} onClick={toggle}>
        <span class="session-reader-fold-label">{t("reader.reasoning")}</span>
        <Show when={duration()}>
          {(value) => <span class="session-reader-elapsed" data-slot="reasoning-elapsed">{value()}</span>}
        </Show>
        <span class="session-reader-chevron" aria-hidden="true">
          ▸
        </span>
        <Show when={preview()}>
          <span class="session-reader-reasoning-preview" data-slot="reasoning-preview">
            {preview()}
          </span>
        </Show>
      </button>
      <Show when={open()}>
        <div class="session-reader-fold-body">
          <MarkdownText text={props.part.text} cacheKey={`reasoning:${props.part.id}`} streaming={streaming()} />
        </div>
      </Show>
    </div>
  )
}

type ToolAttachment = { sessionID: string; messageID: string; partID: string; index: number }

function attachmentSource(file: FilePart): "data" | "tool" | undefined {
  if (!file.mime?.startsWith("image/")) return
  if (file.metadata?.trust === "untrusted") return
  if (file.url.startsWith("data:image/")) return "data"
  if (file.url.startsWith("redcode-attachment:")) return "tool"
}

/**
 * 附件只渲染引用本身。图片预览必须由用户点击触发：
 * - tool 附件走可信 API（服务端嗅探内容类型、缩略图有界、untrusted 尾部拒绝）；
 * - 内联 data:image 附件本来就在本地，也只会在点击后进入 <img>。
 */
function AttachmentReference(props: {
  file: FilePart
  client: OpencodeClient
  directory: string
  sessionID: string
  tool?: ToolAttachment
  screen?: { label: string; target?: { x: number; y: number } }
}) {
  const label = () => props.screen?.label || props.file.filename?.trim() || t("reader.file")
  const mime = () => props.file.mime === DOCUMENT_REFERENCE_MIME
    ? documentReferenceKind(props.file.filename ?? "") === "markdown" ? "Markdown" : label().split(".").at(-1)?.toUpperCase()
    : isMediaReferenceMime(props.file.mime)
      ? isCodexVideoFile(label())
        ? `${t("reader.video")} · ${t(props.file.mime === CODEX_VIDEO_REFERENCE_MIME ? "reader.videoCodex" : "reader.videoLocal")}`
        : t(mediaReferenceKind(label()) === "audio" ? "reader.audio" : "reader.video")
      : props.file.mime?.trim() || ""
  // A keyed row may survive a store reconciliation. Bind the preview and its
  // dialog to the exact route and reference, even when the DOM is reused.
  const owner = createMemo(() => {
    const file = props.file
    const tool = props.tool
    const source = attachmentSource(file)
    if (tool) {
      // On older forks the nested file can still carry the parent's IDs.
      // The enclosing tool is authoritative for the session attachment API.
      if (tool.sessionID !== props.sessionID || source !== "tool" || toolAttachmentIndex(file.url) !== tool.index) return
    } else if (file.sessionID !== props.sessionID || source !== "data") return
    return {
      client: props.client, directory: props.directory, sessionID: props.sessionID,
      tool, fileID: file.id, messageID: file.messageID, mime: file.mime, url: file.url,
    }
  })
  const available = () => !!owner()
  const [state, setState] = createSignal<"idle" | "loading" | "ready" | "failed">("idle")
  const [src, setSrc] = createSignal<string>()
  const [enlarged, setEnlarged] = createSignal(false)
  let objectUrl: string | undefined
  let controller: AbortController | undefined

  function close() {
    setEnlarged(false)
    controller?.abort()
    controller = undefined
    if (objectUrl !== undefined && typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(objectUrl)
    objectUrl = undefined
    setSrc(undefined)
    setState("idle")
  }

  onCleanup(close)

  createEffect(on(owner, (current) => {
    close()
    // Pairs are mounted only after the user opens the screenshot history.
    if (current && props.screen) void toggle()
  }))

  async function readImage(signal: AbortSignal, variant?: "thumbnail") {
    const route = owner()
    const tool = route?.tool
    if (!route || !tool || signal.aborted) return
    const result = await route.client.session
      .toolAttachment(
        {
          sessionID: route.sessionID,
          messageID: tool.messageID,
          partID: tool.partID,
          index: String(tool.index),
          directory: route.directory,
          ...(variant ? { variant } : {}),
        },
        { throwOnError: false, signal },
      )
      // 网络拒绝与“没有可用数据”同路：落到 failed，可一步重试。
      .catch(() => undefined)
    if (signal.aborted || route !== owner()) return
    const data = result?.data
    return data instanceof Blob && data.type.startsWith("image/") ? data : undefined
  }

  // 这里只持有缩略图。大图随对话框释放，避免撑开工具记录或改变阅读位置。
  async function toggle() {
    if (!available()) return
    if (state() === "loading" || state() === "ready") return close()
    if (!props.tool) {
      setSrc(props.file.url)
      setState("ready")
      return
    }
    const pending = new AbortController()
    controller = pending
    setState("loading")
    const data = await readImage(pending.signal, "thumbnail")
    if (pending.signal.aborted || controller !== pending) return
    controller = undefined
    if (!data || typeof URL.createObjectURL !== "function") return setState("failed")
    objectUrl = URL.createObjectURL(data)
    setSrc(objectUrl)
    setState("ready")
  }

  return (
    <span class="session-content-attachment" data-slot="file" data-v2-tooltip={mime() ? `${label()} · ${mime()}` : label()}>
      <span class="session-reader-file">
        <span class="session-reader-file-name">{label()}</span>
        <Show when={!props.screen && mime()}>
          <span class="session-reader-file-mime">{mime()}</span>
        </Show>
        <Show when={props.screen && state() === "loading"}>
          <span role="status">{text("previewLoading")}</span>
        </Show>
        <Show when={available() && (!props.screen || state() === "failed")}>
          <button
            type="button"
            class="session-content-attachment-toggle"
            data-action="preview-attachment"
            aria-expanded={state() === "ready"}
            onClick={() => void toggle()}
          >
            {state() === "loading" ? text("previewLoading") : text("preview")}
          </button>
        </Show>
        <Show when={props.tool && state() === "ready"}>
          <button
            type="button"
            class="session-content-attachment-toggle"
            data-action="original-attachment"
            aria-haspopup="dialog"
            onClick={() => setEnlarged(true)}
          >
            {text("original")}
          </button>
        </Show>
      </span>
      <Show when={state() === "failed"}>
        <span class="session-content-attachment-error" role="status">
          {text("previewFailed")}
        </span>
      </Show>
      <Show when={src()}>
        {(url) => (
          <button
            type="button"
            class="session-content-image-frame"
            data-action="enlarge-attachment"
            aria-haspopup="dialog"
            aria-label={text("enlarge") + " · " + label()}
            onClick={() => setEnlarged(true)}
          >
            <img
              class="session-content-attachment-image"
              data-slot="attachment-preview"
              src={url()}
              alt={label()}
              loading="lazy"
              decoding="async"
              referrerpolicy="no-referrer"
              onError={(event) => {
                if (event.currentTarget.getAttribute("src") !== src()) return
                close()
                setState("failed")
              }}
            />
            <Show when={props.screen?.target}>
              {(point) => (
                <span
                  data-slot="computer-target"
                  aria-hidden="true"
                  style={{ left: (point().x / 999) * 100 + "%", top: (point().y / 999) * 100 + "%" }}
                />
              )}
            </Show>
          </button>
        )}
      </Show>
      <Show when={enlarged() && src()}>
        {(url) => (
          <ImageDialog
            src={url()}
            filename={label()}
            original={props.tool ? readImage : undefined}
            target={props.screen?.target}
            onClose={() => setEnlarged(false)}
          />
        )}
      </Show>
    </span>
  )
}

// 折叠状态归属用户的视图状态（审计 F02）：离开再回来沿用上次的开合，没有记录时用组件默认值。
function foldState(view: SessionViewState | undefined, partID: string, fallback: boolean) {
  const [open, setOpen] = createSignal(view?.expanded.get(partID) ?? fallback)
  // 用户点开或收起才记账；组件自己改默认值（运行中失败）不算用户操作。
  const toggle = () =>
    setOpen((value) => {
      const next = !value
      if (view) setPartExpanded(view, partID, next)
      return next
    })
  return { open, setOpen, toggle }
}

function ComputerHistory(props: {
  part: ToolPart
  detail: NonNullable<ReturnType<typeof computerDetail>>
  rows: readonly SessionFeedRow[]
  client: OpencodeClient
  directory: string
  sessionID: string
}) {
  const [visible, setVisible] = createSignal(false)
  const before = createMemo(() => previousComputerPart(props.rows, props.part, props.detail.beforeID))
  const frame = (part: ToolPart | undefined, label: string, mark = false) => (
    <Show when={part && computerFrame(part)} keyed fallback={<span>{label} · {screenLabels.missing}</span>}>
      {(file) => (
        <AttachmentReference
          file={file}
          screen={{ label, target: mark ? props.detail.target : undefined }}
          client={props.client}
          directory={props.directory}
          sessionID={props.sessionID}
          tool={{ sessionID: part!.sessionID, messageID: part!.messageID, partID: part!.id, index: 0 }}
        />
      )}
    </Show>
  )

  return (
    <div class="computer-history" data-slot="computer-record">
      <strong>{props.detail.title}</strong>
      <span>{props.detail.facts}</span>
      <Show when={props.detail.outcome}>
        <span data-slot="computer-outcome">{[props.detail.outcome, props.detail.reason].filter(Boolean).join(" · ")}</span>
      </Show>
      <Show when={props.detail.done}>
        <Show when={computerFrame(props.part) || computerFrame(before())} fallback={<span>{screenLabels.missing}</span>}>
          <div class="computer-history-controls">
            <button
              type="button"
              class="gui-v2-tool-open"
              data-action="computer-screenshots"
              aria-expanded={visible()}
              onClick={() => setVisible((value) => !value)}
            >
              {visible() ? screenLabels.hide : screenLabels.show}
            </button>
            {screenLabels.privacy}
          </div>
          <Show when={visible()}>
            <div class="computer-history-images">
              <Show when={!props.detail.observe}>{frame(before(), screenLabels.before, true)}</Show>
              {frame(props.part, props.detail.observe ? screenLabels.observed : screenLabels.after)}
            </div>
          </Show>
        </Show>
      </Show>
    </div>
  )
}

function ToolFold(props: {
  rows: readonly SessionFeedRow[]
  part: ToolPart
  client: OpencodeClient
  directory: string
  sessionID: string
  view?: SessionViewState
  source?: SessionEventSource
}) {
  const inspector = useContext(WorkspaceInspector)
  const child = () => inspector && props.source && childSessionID(props.part)
  const pages = createMemo(() => (inspector ? toolHtmlPreviewTargets(props.directory, props.part) : []))
  const { open, setOpen, toggle } = foldState(props.view, props.part.id, props.part.state.status === "error")

  // 本次视图里运行中才失败的卡片默认展开；恢复回来的开合是用户的显式操作，不再覆盖。
  createEffect(
    on(
      () => props.part.state.status,
      (status) => {
        if (status === "error") setOpen(true)
      },
      { defer: true },
    ),
  )

  const state = () => props.part.state
  const nested = createMemo(() => programChildren(props.part))
  const outcome = createMemo(() => toolOutcome(props.part))
  const backgroundExit = () => {
    const current = state()
    if (props.part.tool === "bash" && current.status === "completed" && typeof current.metadata?.backgroundExit === "string")
      return current.metadata.backgroundExit
  }
  const status = () => outcome() === "blocked" || outcome() === "unknown" ? "error" : outcome()
  const statusText = () => {
    const current = state()
    const label = statusLabel(outcome())
    if (current.status !== "running") return label
    const data = current.metadata?.mcpProgress
    if (!data || typeof data !== "object" || !("completed" in data) ||
      typeof data.completed !== "number" || !Number.isFinite(data.completed)) return label
    const total = "total" in data && typeof data.total === "number" && data.total > 0 ? "/" + data.total : ""
    return label + " " + data.completed + total
  }
  const computer = createMemo(() => computerDetail(props.part))
  const title = () => {
    const detail = computer()
    if (detail) return open() ? "" : detail.outcome ?? detail.title
    const current = state()
    if (current.status === "completed" || current.status === "running") return current.title?.trim() || ""
    return ""
  }
  const attachments = createMemo(() => {
    if (computer()) return []
    const current = state()
    return current.status === "completed" ? (current.attachments ?? []) : []
  })
  // 只有展开后才会调用，折叠状态不构造工具输入/输出正文。
  const command = () => {
    const current = state()
    if (current.status === "pending" || !["bash", "shell"].includes(props.part.tool)) return
    const value = current.input.command
    return typeof value === "string" ? value : undefined
  }
  const input = () => {
    if (computer()) return
    const current = state()
    if (current.status === "pending") return current.raw.trim()
    const values = command() === undefined
      ? current.input
      : Object.fromEntries(Object.entries(current.input).filter(([name]) => name !== "command"))
    return Object.keys(values).length ? JSON.stringify(values, null, 2) : ""
  }
  const output = () => {
    if (computer()) return
    const current = state()
    if (current.status === "completed") return current.output
    if (current.status === "error") return current.error
    return ""
  }

  const outputSyntax = (value: string) => {
    const current = state()
    if (current.status !== "completed" || value.length > 96 * 1024) return
    const path = current.input.filePath ?? current.metadata?.readPath
    if (props.part.tool === "read" && typeof path === "string" && value.includes("<type>file</type>\n"))
      return { path }
    if (/^(?:diff --git |--- [^\n]+\n\+\+\+ )/.test(value)) return { language: "diff" }
    if (/^[{\[]/.test(value.trimStart())) {
      try {
        JSON.parse(value)
        return { language: "json" }
      } catch {
        // Shell output and snippets that merely start with a bracket stay plain.
      }
    }
  }

  const isMarkdownOutput = () => {
    const current = state()
    return (
      props.part.tool === "webfetch" &&
      current.status === "completed" &&
      (current.input.format === undefined || current.input.format === "markdown")
    )
  }

  return (
    <div class="session-reader-fold" data-slot="tool" data-part-id={props.part.id} data-status={status()}>
      <div class="gui-v2-tool-head">
        <button type="button" class="session-reader-toggle" data-nested-issue={nested()?.issue || undefined}
          aria-expanded={open()} onClick={toggle}>
          <ToolGlyph tool={props.part.tool} />
          <span class="session-reader-tool-name">
            {props.part.tool === "workspace_visit" ? (guiV2Locale === "zh" ? "查看工作区" : "Visit workspace") : props.part.tool}
          </span>
          <Show when={props.part.tool !== "workspace_visit" && title()}>
            <span class="session-reader-tool-title">{title()}</span>
          </Show>
          <Show when={nested()}>
            {(program) => <>
              <Show when={program().children.length}>
                <span class="session-reader-tool-count" data-slot="nested-count" aria-label={program().label}>
                  {program().count}
                </span>
              </Show>
              <Show when={program().issue}>
                <span class="session-reader-status" data-status="error" data-slot="nested-issue">{text("childIssue")}</span>
              </Show>
            </>}
          </Show>
          <Show when={attachments().length > 0}>
            <span class="session-reader-tool-count">
              {t("reader.tool.attachments")}: {attachments().length}
            </span>
          </Show>
          <Show when={status() !== "completed"}>
            <span class="session-reader-status" data-status={status()}>{statusText()}</span>
          </Show>
          <span class="session-reader-chevron" aria-hidden="true">
            ▸
          </span>
        </button>
        <Show when={child()}>
          {(id) => (
            <button
              type="button"
              class="gui-v2-tool-open"
              data-action="open-child-session"
              onClick={() =>
                inspector!.child({
                  directory: props.directory,
                  parentID: props.sessionID,
                  childID: id(),
                  source: props.source!,
                  title: title(),
                })
              }
            >
              {text("openChild")} ↗
            </button>
          )}
        </Show>
      </div>
      <Show when={props.part.tool === "workspace_visit" && status() === "completed" && output()}>
        {(json) => <WorkspaceVisitLinks output={json()} visited={props.part.state.status === "completed" ? props.part.state.time.end : undefined} />}
      </Show>
      <Show when={pages().length}>
        <div class="gui-v2-tool-pages">
          <For each={pages()}>
            {(target) => (
              <button
                type="button"
                class="gui-v2-tool-open"
                data-action="open-html-preview"
                data-v2-tooltip={target.path}
                onClick={() => inspector!.html(props.directory, target)}
              >
                {text("openHtml")} · {target.path.split("/").at(-1)}
              </button>
            )}
          </For>
        </div>
      </Show>
      <Show when={open()}>
        <div class="session-reader-fold-body">
          <Show when={nested()?.children.length}>
            <ol class="gui-v2-program-children" aria-label={t("reader.tool.children")}>
              <For each={nested()?.children}>
                {(item, index) => (
                  <li data-slot="nested-call" data-state={item.state}>
                    <span>{index() + 1}</span>
                    <code>{item.tool}</code>
                    <span>{t(childLabels[item.state])}{item.checked && " · " + t("reader.tool.checked")}</span>
                  </li>
                )}
              </For>
            </ol>
          </Show>
          <Show when={computer()}>
            {(detail) => (
              <ComputerHistory
                part={props.part}
                detail={detail()}
                rows={props.rows}
                client={props.client}
                directory={props.directory}
                sessionID={props.sessionID}
              />
            )}
          </Show>
          <Show when={command() || input()}>
            <h4 class="session-reader-fold-title">{t("reader.tool.input")}</h4>
            <Show when={command()}>
              {(value) => <SyntaxPre text={value()} target={{ language: "bash" }} />}
            </Show>
            <Show when={input()}>
              {(value) => <SyntaxPre text={value()} target={status() === "pending" ? undefined : { language: "json" }} />}
            </Show>
          </Show>
          <Show when={output()}>
            {(value) => (
              <>
                <h4 class="session-reader-fold-title">
                  {t("reader.tool.output")}
                  <Show when={backgroundExit()}>{(exit) => ` · ${exit()}`}</Show>
                </h4>
                <Show
                  when={isMarkdownOutput()}
                  fallback={
                    <SyntaxPre
                      text={value()}
                      target={outputSyntax(value())}
                      numberedRead={props.part.tool === "read" && value().includes("<type>file</type>\n")}
                      output
                    />
                  }
                >
                  <div data-slot="tool-output">
                    <MarkdownText text={value()} cacheKey={`tool-output:${props.part.id}`} streaming={false} />
                  </div>
                </Show>
              </>
            )}
          </Show>
          <Show when={attachments().length > 0}>
            <h4 class="session-reader-fold-title">{t("reader.tool.attachments")}</h4>
            <ul class="session-reader-file-list">
              <For each={attachments()}>
                {(file, index) => (
                  <li>
                    <AttachmentReference
                      file={file}
                      client={props.client}
                      directory={props.directory}
                      sessionID={props.sessionID}
                      tool={{
                        sessionID: props.part.sessionID,
                        messageID: props.part.messageID,
                        partID: props.part.id,
                        index: index(),
                      }}
                    />
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </div>
      </Show>
    </div>
  )
}

function PartBlock(props: {
  rows: readonly SessionFeedRow[]
  compactingSince?: number
  part: Part
  info: Message
  timingNow?: () => number
  client: OpencodeClient
  directory: string
  sessionID: string
  view?: SessionViewState
  source?: SessionEventSource
}) {
  const part = props.part
  switch (part.type) {
    case "text": {
      const note = createMemo(() => props.info.role === "user" && readCommentPart(part))
      return (
        <Show
          when={note()}
          fallback={
            props.info.role === "assistant" ? (
              <MarkdownText
                partID={part.id}
                directory={props.directory}
                text={part.text}
                cacheKey={`text:${part.id}`}
                streaming={streaming(props.info)}
              />
            ) : (
              <PlainText partID={part.id} text={part.text} />
            )
          }
        >
          {(comment) => {
            const place = () => {
              const { path, selection, revision } = comment()
              return selection
                ? reviewLocation({
                    path,
                    source: revision?.source ?? "file",
                    side: revision?.side ?? "additions",
                    start: selection.startLine,
                    end: selection.endLine,
                  })
                : path
            }
            return (
              <div class="gui-v2-review-sent" data-slot="sent-review-comment" data-part-id={part.id}>
                <strong>{place()}</strong>
                <PlainText text={comment().comment} />
              </div>
            )
          }}
        </Show>
      )
    }
    case "reasoning":
      return <ReasoningFold part={part} streaming={streaming(props.info)} timingNow={props.timingNow} view={props.view} />
    case "tool":
      return (
        <ToolFold
          rows={props.rows}
          part={part}
          client={props.client}
          directory={props.directory}
          sessionID={props.sessionID}
          view={props.view}
          source={props.source}
        />
      )
    case "file":
      return (
        <Show
          when={props.info.role === "user" && recordedVoice(part, props.sessionID, props.info.id)}
          keyed
          fallback={<AttachmentReference file={part} client={props.client} directory={props.directory} sessionID={props.sessionID} />}
        >
          {(wav) => <VoicePlayer wav={wav} />}
        </Show>
      )
    case "compaction": {
      const label = createMemo(() => {
        // The marker is created before the request. Even a completed summary
        // can still fail validation or commit; only the receipt proves success.
        if (part.tokens_after !== undefined) return t("reader.compaction")
        const summary = props.rows.findLast(({ info }) =>
          info.role === "assistant" && info.summary && info.parentID === part.messageID,
        )?.info
        if (summary?.role === "assistant" && summary.error)
          return t(summary.error.name === "MessageAbortedError" ? "reader.compaction.cancelled" : "reader.compaction.failed")
        const start = props.compactingSince
        if (start === undefined || (summary && summary.time.created < start)) return t("reader.compaction.incomplete")
        if (!summary && props.rows.findLast((row) => row.parts.some((p) => p.type === "compaction"))?.info.id !== part.messageID)
          return t("reader.compaction.incomplete")
        return t(summary?.role === "assistant" && summary.time.completed ? "reader.compaction.validating" : "reader.compaction.running")
      })
      return (
        <div class="session-reader-divider" data-slot="compaction" role="separator">
          {label()}
        </div>
      )
    }
    default:
      return null
  }
}

// Group consecutive visible tools within a message; keep message/part IDs intact
// for paging, virtual scroll height, attachment references and search targets.
function groupMessageParts(parts: readonly Part[]) {
  const order: string[] = []
  const blocks = new Map<string, Part[]>()
  let run: ToolPart[] | undefined
  let batch: string | undefined
  for (const part of parts) {
    const next = part.type === "tool" ? toolBatchID(part) : undefined
    if (part.type === "tool" && run && (!batch || !next || batch === next)) {
      batch ??= next
      run.push(part)
      continue
    }
    order.push(part.id)
    batch = next
    if (part.type === "tool") {
      run = [part]
      blocks.set(part.id, run)
    } else {
      run = undefined
      blocks.set(part.id, [part])
    }
  }
  return { order, blocks }
}

const FILE_EDIT_TOOLS = new Set(["apply_patch", "edit", "write", "multiedit"])

function ToolGroup(props: { parts: readonly ToolPart[]; id: string; render: (part: ToolPart) => ReturnType<typeof PartBlock>; view?: SessionViewState }) {
  const group = foldState(props.view, `tool-group:${props.id}`, false)
  const bundled = () => props.parts.length > 1
  const timing = createMemo(() => groupTiming(props.parts))
  const labels = () => local[guiV2Locale]
  const counts = createMemo(() => {
    let reads = 0
    let edits = 0
    let failures = 0
    let childIssue = false
    let background = 0
    let stopped = 0
    for (const part of props.parts) {
      const outcome = toolOutcome(part)
      if (bundled() && part.tool === "run_code") childIssue ||= !!programChildren(part)?.issue
      if (outcome === "background") background++
      if (outcome === "stopped") stopped++
      if (outcome === "error" || outcome === "blocked" || outcome === "unknown") failures++
      if (outcome !== "completed") continue
      if (part.tool === "read") reads++
      if (FILE_EDIT_TOOLS.has(part.tool)) edits++
    }
    return { reads, edits, failures, background, stopped, childIssue }
  })
  return (
    <div class="session-reader-tool-group" data-slot="tool-group" data-grouped={bundled() ? "" : undefined}>
      <Show when={bundled()}>
        <button
          type="button"
          class="session-reader-toggle session-reader-tool-summary"
          data-action="toggle-tool-group"
          aria-expanded={group.open()}
          onClick={group.toggle}
        >
          <span class="session-reader-chevron" aria-hidden="true">▸</span>
          <strong>{labels().tools(props.parts.length)}</strong>
          <Show when={counts().reads}><span>· {labels().reads(counts().reads)}</span></Show>
          <Show when={counts().edits}><span>· {labels().edits(counts().edits)}</span></Show>
          <Show when={counts().background}><span>· {t("reader.tool.background")} {counts().background}</span></Show>
          <Show when={counts().stopped}><span>· {t("reader.tool.stopped")} {counts().stopped}</span></Show>
          <Show when={timing()}>
            {(span) => (
              <>
                <span data-slot="tool-group-elapsed">· {text("elapsed")} {elapsed(0, span().elapsed)}</span>
                <Show when={span().saved}>
                  {(ms) => (
                    <span class="session-reader-tool-saving" data-slot="tool-group-saving" data-v2-tooltip={text("savingHint")}>
                      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true">
                        <path d="M2 5h8M6 11h8" />
                      </svg>
                      {text("saved")} {elapsed(0, ms())}
                    </span>
                  )}
                </Show>
              </>
            )}
          </Show>
          <Show when={counts().failures}>
            <span class="session-reader-tool-failures" data-slot="tool-group-failures">{labels().failures(counts().failures)}</span>
          </Show>
          <Show when={counts().childIssue}>
            <span class="session-reader-tool-failures" data-slot="tool-group-nested-issue">{text("childIssue")}</span>
          </Show>
        </button>
      </Show>
      <div class="session-reader-tool-items" hidden={bundled() && !group.open()}>
        <For each={props.parts}>{props.render}</For>
      </div>
    </div>
  )
}

export type SessionVersionNav = { index: number; count: number; prev: () => void; next: () => void }

// 行级会话动作由阅读器提供：回滚会改工作树，切版本会换分支，组件只发意图。
// 在途标记用取值函数，让每行读取当前状态，而不依赖外层每次重建的 props 对象。
export type SessionMessageActions = {
  edit?: (row: SessionFeedRow) => (() => void) | undefined
  files?: (row: SessionFeedRow) => (() => void) | undefined
  revert?: (messageID: string) => void
  reverting?: () => string | undefined
  rewindable?: (row: SessionFeedRow) => boolean
  versions?: (messageID: string) => SessionVersionNav | undefined
  switching?: () => string | undefined
  fork?: (messageID: string) => void
  forking?: () => boolean
}

export type SessionMessageContentProps = {
  rows?: readonly SessionFeedRow[]
  compactingSince?: number
  row: SessionFeedRow
  timingNow?: () => number
  client: OpencodeClient
  directory: string
  sessionID: string
  assistant?: { name: string; src?: string }
  editAssistant?: boolean
  source?: SessionEventSource
  // 会话的视图状态：折叠开合记在这里，阅读器卸载后保留。
  view?: SessionViewState
  actions?: SessionMessageActions
  compactUsage?: boolean
  onQuote?: (text: string) => void
  crossQuote?: QuoteTarget
  onSideQuote?: (text: string) => void
  sideQuoteLabel?: string
}

function ReplyActions(props: {
  body: () => HTMLElement
  raw: () => string
  onQuote?: (text: string) => void
  crossQuote?: QuoteTarget
  onSideQuote?: (text: string) => void
  sideQuoteLabel?: string
}) {
  const [result, setResult] = createSignal<"ok" | "failed">()
  const [more, setMore] = createSignal(false)
  createEffect(() => {
    if (more()) bindDraftEscape(props.body, () => setMore(false))
  })
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  function reply(selection = false) {
    const body = props.body()
    const picked = selection && window.getSelection()
    if (picked && body.contains(picked.anchorNode) && body.contains(picked.focusNode) && picked.toString().trim()) return picked.toString()
    const blocks = body.querySelectorAll<HTMLElement>(":scope > [data-slot=text]")
    return Array.from(blocks, (block) => {
      const copy = block.cloneNode(true) as HTMLElement
      copy.querySelectorAll("button, [aria-hidden=true], [role=tooltip], [data-slot=code-toolbar]").forEach((node) => node.remove())
      for (const table of copy.querySelectorAll("table")) {
        const rows = Array.from(table.rows, (row) =>
          Array.from(row.cells, (cell) => cell.textContent?.trim()).join(" | "),
        )
        table.replaceWith(rows.join("\n"))
      }
      for (const node of copy.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, pre, br")) node.after("\n")
      return copy.textContent?.trimEnd()
    }).filter(Boolean).join("\n\n") || props.raw()
  }
  async function copy(markdown: boolean, selection = false) {
    setMore(false)
    try {
      await navigator.clipboard.writeText(markdown ? props.raw() : reply(selection))
      setResult("ok")
    } catch {
      setResult("failed")
    }
    clearTimeout(timer)
    timer = setTimeout(() => setResult(undefined), 2600)
  }
  return (
    <footer class="session-reader-row-actions reader-reply-actions" data-result={result()}
      onMouseDown={(event) => event.preventDefault()}
      onMouseLeave={() => setMore(false)}
      onFocusOut={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setMore(false) }}
      onKeyDown={(event) => { if (event.key === "Escape" && more()) { event.preventDefault(); setMore(false) } }}>
      <button type="button" class="session-reader-row-action" data-action="copy-reply"
        data-v2-tooltip={t("compose.copy") + " · Shift + " + (guiV2Locale === "zh" ? "点击复制 Markdown" : "click for Markdown")}
        onClick={(event) => {
          const selection = window.getSelection()
          const selected = selection && !selection.isCollapsed && props.body().contains(selection.anchorNode) &&
            props.body().contains(selection.focusNode)
          void copy(event.shiftKey && !selected, event.shiftKey && !!selected)
        }}>
        {t(result() === "ok" ? "compose.copied" : result() === "failed" ? "compose.failed" : "compose.copy")}
      </button>
      <Show when={props.onQuote}>
        <button type="button" class="session-reader-row-action" data-action="quote-reply"
          onClick={() => props.onQuote?.(reply(true))}>{t("compose.quoted")}</button>
      </Show>
      <Show when={props.crossQuote}>
        {(target) => (
          <button type="button" class="session-reader-row-action" data-action="quote-across"
            onClick={() => target().insert(reply(true))}>
            <Icon name="arrow-undo-down" size="small" />{target().label}
          </button>
        )}
      </Show>
      <Show when={props.onSideQuote}>
        <button type="button" class="session-reader-row-action" data-action="quote-side"
          onClick={() => props.onSideQuote?.(reply(true))}>{props.sideQuoteLabel ?? (props.crossQuote ? t("compose.temporaryQuote") : t("compose.sideQuote"))}</button>
      </Show>
      <button type="button" class="session-reader-row-action" aria-label={t("compose.more")} aria-expanded={more()}
        data-action="reply-more" onClick={() => setMore(!more())}>⋯</button>
      <Show when={more()}>
        <button type="button" class="session-reader-row-action" data-action="copy-markdown" onClick={() => void copy(true)}>
          {t("compose.raw")}
        </button>
      </Show>
    </footer>
  )
}

export function TurnErrorNotice(props: {
  slot: "message-error" | "session-error"
  error: ReturnType<typeof describeTurnError>
}) {
  return (
    <p class="session-reader-error" data-slot={props.slot} role="alert">
      <Show when={props.error.failure} fallback={props.error.message}>
        {(failure) => <><strong>{failure().title}</strong> <span>{failure().hint}</span></>}
      </Show>
    </p>
  )
}

export function SessionMessageContent(props: SessionMessageContentProps) {
  let body!: HTMLDivElement
  const user = () => props.row.info.role === "user"
  const undone = () => props.row.info.role === "user" && props.row.info.filesUndone
  const duration = createMemo(() => {
    const message = props.row.info
    if (message.role !== "assistant") return
    return elapsed(message.time.created, message.time.completed ?? props.timingNow?.())
  })
  const name = () =>
    user() ? workspaceProfile.displayName() || t("reader.user") : props.assistant?.name || t("reader.assistant")
  const image = () => (user() ? workspaceProfile.avatar() : props.assistant?.src)
  const avatar = () => (
    <Show when={image()} keyed fallback={<Avatar fallback={name()} />}>
      {(src) => <Avatar src={src} fallback={name()} />}
    </Show>
  )
  const editProfile = () => (
    <button
      type="button"
      class="gui-v2-byline-avatar"
      data-action={user() ? "edit-user-profile" : "edit-assistant-profile"}
      aria-label={text(user() ? "profile" : "assistantProfile")}
      onClick={() => window.dispatchEvent(new CustomEvent("gui-v2:settings", { detail: { section: "general" } }))}
    >
      {avatar()}
    </button>
  )
  const parts = createMemo(() => props.row.parts.filter((part) => visible(part, user())))
  const blocks = createMemo(() => groupMessageParts(parts()))
  const renderPart = (part: Part) => (
    <PartBlock
      rows={props.rows ?? [props.row]}
      compactingSince={props.compactingSince}
      part={part}
      info={props.row.info}
      timingNow={props.timingNow}
      client={props.client}
      directory={props.directory}
      sessionID={props.sessionID}
      view={props.view}
      source={props.source}
    />
  )
  // 未送达的用户消息：queued 等本轮结束，steer 等下一步；pending_steer 是忙碌引导的
  // 待领取形态，对读者与 steer 同义。送达后不再标记，与普通消息一致。
  const undelivered = createMemo(() => {
    const info = props.row.info
    if (info.role !== "user") return
    if (info.delivery === "queued") return "queued"
    return info.delivery === "steer" || info.delivery === "pending_steer" ? "steer" : undefined
  })
  // provider 失败可能只留下 assistant 行上的 error，没有可显示的 part；不能因此整行空白。
  const error = createMemo(() => {
    const info = props.row.info
    return info.role === "assistant" && info.error ? describeTurnError(info.error) : undefined
  })
  const version = createMemo(() =>
    user() && props.actions?.versions ? props.actions.versions(props.row.info.id) : undefined,
  )
  const reverting = () => props.actions?.reverting?.() === props.row.info.id
  const canRewind = () => user() && props.actions?.rewindable?.(props.row)
  return (
    <Show when={parts().length > 0 || !!error()}>
      <article
        class="session-reader-row"
        data-slot="row"
        data-row-id={props.row.info.id}
        data-role={props.row.info.role}
        data-delivery={undelivered()}
      >
        <header class="session-reader-row-head">
          <Show when={undelivered()}>
            {(state) => (
              <span class="session-reader-delivery" data-slot="delivery" data-state={state()}>
                {t(state() === "queued" ? "reader.queue" : "reader.queue.next")}
              </span>
            )}
          </Show>
          <Show when={!user()}>
            <Show when={props.editAssistant} fallback={<span class="gui-v2-byline-avatar" aria-hidden="true">{avatar()}</span>}>
              {editProfile()}
            </Show>
          </Show>
          <span class="session-reader-role" title={name()}>{name()}</span>
          <Show when={!props.compactUsage && duration()}>
            {(value) => (
              <span class="session-reader-elapsed" data-slot="message-elapsed">{text("elapsed")} {value()}</span>
            )}
          </Show>
          <Show when={user()}>{editProfile()}</Show>
          <TurnUsage message={props.row.info} client={props.client} directory={props.directory} compact={props.compactUsage} elapsed={duration() && `${text("elapsed")} ${duration()}`} />
        </header>
        <div class="session-reader-row-body" ref={body}>
          <For each={blocks().order}>
            {(id) => {
              const items = () => blocks().blocks.get(id) ?? []
              const tool = () => items()[0]?.type === "tool"
              return (
                <Show when={tool()} fallback={<Show when={items()[0]} keyed>{renderPart}</Show>}>
                  <ToolGroup parts={items() as ToolPart[]} id={id} render={renderPart} view={props.view} />
                </Show>
              )
            }}
          </For>
          <Show when={error()}>
            {(notice) => <TurnErrorNotice slot="message-error" error={notice()} />}
          </Show>
        </div>
        <Show when={!user() && parts().some((item) => item.type === "text" && !item.synthetic)}>
          <ReplyActions body={() => body} onQuote={props.onQuote} crossQuote={props.crossQuote} onSideQuote={props.onSideQuote}
            sideQuoteLabel={props.sideQuoteLabel}
            raw={() => parts().flatMap((item) => item.type === "text" && !item.synthetic ? [item.text] : []).join("\n\n")} />
        </Show>
        <Show when={version() || (canRewind() && (props.actions?.revert || props.actions?.fork))}>
          <footer class="session-reader-row-actions">
            <Show when={version()}>
              {(nav) => (
                <span class="session-reader-versions" data-slot="versions">
                  <button
                    type="button"
                    class="session-reader-version-step"
                    data-action="version-prev"
                    aria-label={t("reader.version.prev")}
                    disabled={!!props.actions?.switching?.() || nav().index <= 1}
                    onClick={() => nav().prev()}
                  >
                    ‹
                  </button>
                  <span class="session-reader-version-count" aria-live="polite">
                    {nav().index}/{nav().count}
                  </span>
                  <button
                    type="button"
                    class="session-reader-version-step"
                    data-action="version-next"
                    aria-label={t("reader.version.next")}
                    disabled={!!props.actions?.switching?.() || nav().index >= nav().count}
                    onClick={() => nav().next()}
                  >
                    ›
                  </button>
                </span>
              )}
            </Show>
            <Show when={canRewind() && props.actions?.edit?.(props.row)}>
              {(edit) => (
                <button type="button" class="session-reader-row-action" data-action="edit-message" onClick={() => edit()()}>
                  {t("reader.revise.edit")}
                </button>
              )}
            </Show>
            <Show when={canRewind() && props.actions?.files?.(props.row)}>
              {(files) => (
                <button
                  type="button"
                  class="session-reader-row-action"
                  data-action={undone() ? "restore-files" : "undo-files"}
                  onClick={() => files()()}
                >
                  {undone() ? t("reader.revise.restore") : t("reader.revise.undo")}
                </button>
              )}
            </Show>
            <Show when={props.actions?.revert && canRewind()}>
              <button
                type="button"
                class="session-reader-row-action"
                data-action="revert-message"
                aria-label={t("reader.revert.label")}
                disabled={!!props.actions?.reverting?.()}
                onClick={() => props.actions?.revert?.(props.row.info.id)}
              >
                {reverting() ? t("reader.revert.busy") : t("reader.revert")}
              </button>
            </Show>
            <Show when={props.actions?.fork && canRewind()}>
              <button
                type="button"
                class="session-reader-row-action"
                data-action="fork-message"
                aria-label={t("reader.fork")}
                disabled={!!props.actions?.forking?.()}
                onClick={() => props.actions?.fork?.(props.row.info.id)}
              >
                {t("reader.fork")}
              </button>
            </Show>
          </footer>
        </Show>
      </article>
    </Show>
  )
}
