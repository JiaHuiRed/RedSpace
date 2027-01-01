import {
  DOCUMENT_REFERENCE_MIME,
  DOCUMENT_REFERENCE_NAME_BYTES,
  DOCUMENT_REFERENCE_PATH_BYTES,
  documentReferenceKind,
} from "@redcode-ai/core/util/document-reference"
import {
  CODEX_VIDEO_REFERENCE_MIME,
  MEDIA_REFERENCE_EXTENSIONS,
  MEDIA_REFERENCE_MIME,
  isCodexVideoFile,
  isMediaReferenceMime,
  mediaReferenceKind,
} from "@redcode-ai/core/util/media-reference"
import { readDraftValue, windowDrafts, writeDraftValue } from "./draft-storage"
import {
  MAX_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENTS,
  MAX_PROMPT_ATTACHMENT_BYTES,
  attachmentFits,
  type PendingBudget,
} from "@/components/prompt-input/attachment-budget"
import { ACCEPTED_FILE_TYPES, attachmentMime, extName, isArchiveFile } from "@/components/prompt-input/files"
import { Identifier } from "@/utils/id"
import { pathKey } from "@/utils/path-key"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { For, Show, createSignal, getOwner, onCleanup, onMount } from "solid-js"
import { guiV2Locale, t } from "./strings"
import { IntegerField } from "./integer-field"
import { ImageDialog } from "./image-dialog"
import { createV2Tooltip } from "./v2-tooltip"
import { attachShortcut, matchesWorkspaceShortcut, shortcutAria, workspaceBinding } from "./workspace-shortcuts"
import "./composer-files.css"

export type ComposerFile = {
  id: string
  filename: string
  mime: string
  // 桌面附件默认落在 .attachments；workspace / selected 只记原路径，Web 内联记录只有 dataUrl。
  path?: string
  dataUrl?: string
  size: number
  source?: "workspace" | "selected"
}

export type WriteAttachment = (directory: string, filename: string, data: Uint8Array) => Promise<string>

export type ComposerFilesOptions = {
  directory: string
  workspace?: string
  storageKey: string
  draftKey?: string
  writeAttachment?: WriteAttachment
  client?: OpencodeClient
  localDocumentReferences?: () => boolean
  code?: () => boolean
  codexVideoModel?: () => boolean
  pathForSelectedFile?: (file: File) => string
}

type FailureReason = "size" | "inline" | "reference" | "media" | "unsupported" | "read"

const partID = /^prt_[0-9A-Za-z]+$/

// 图片、普通文本、PDF 保持旧链路；文档和音视频仅持久化引用，不走 data URL。
const SUPPORTED_MIMES = new Set([
  "image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain", DOCUMENT_REFERENCE_MIME,
  MEDIA_REFERENCE_MIME,
  CODEX_VIDEO_REFERENCE_MIME,
])

const MIME_EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "application/pdf": "pdf",
  "text/plain": "txt",
}

// 与 files.ts 的归档判定共用同一入口，避免选择器放行、存储层拒绝的两套名单。
const PICKER_ACCEPT = ACCEPTED_FILE_TYPES.filter((type) =>
  type.startsWith(".") ? !isArchiveFile({ name: `file${type}`, type: "" }) : !isArchiveFile({ name: "file", type }),
).join(",")
const DOCUMENT_PICKER_ACCEPT = `${PICKER_ACCEPT},.markdown,.xlsx,.docx,.pptx`
const MEDIA_PICKER_ACCEPT = [DOCUMENT_PICKER_ACCEPT, ...MEDIA_REFERENCE_EXTENSIONS].join(",")

const encoder = new TextEncoder()
function validReference(mime: string, filename: string, path: string, original = false) {
  if (encoder.encode(path).length > DOCUMENT_REFERENCE_PATH_BYTES ||
    encoder.encode(filename).length > DOCUMENT_REFERENCE_NAME_BYTES) return false
  if (mime === DOCUMENT_REFERENCE_MIME) {
    const kind = documentReferenceKind(filename)
    if (!kind || kind !== documentReferenceKind(path)) return false
    if (!original) return true
  } else {
    if (mime === CODEX_VIDEO_REFERENCE_MIME && !isCodexVideoFile(filename)) return false
    if (!mediaReferenceKind(filename) || extName(filename) !== extName(path) || /[\0\\/]/.test(filename)) return false
  }
  // encodeFilePath 会把反斜线变成分隔符；不接受相对路径、UNC、设备路径或目录跳转。
  const absolute = /^[a-z]:[\\/]/i.test(path) ? path.slice(2).replaceAll("\\", "/") : path
  if (!absolute.startsWith("/") || /[\0\\:]/.test(absolute)) return false
  const parts = absolute.slice(1).split("/")
  if (original && parts.at(-1) !== filename) return false
  return parts.every((part) => part && part !== "." && part !== "..")
}

// core（packages/redspace/src/session/image-tokens.ts）按 MAX_ATTACHMENT_BASE64_BYTES = 5 MiB
// 反算读盘闸门：floor(5 MiB × 3 / 4) = 3.75 MiB。非 PNG 图片与 PDF 等二进制超过它就不再内联，
// 只留一句提示；这里在选择时预判并直接报错，避免用户以为附件进了消息。
// 该常量没有跨包导出到 app，镜像同一算式；core 不动。
const CORE_INLINE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4)

// Web 没有落盘通道，附件正文只能以 data URL 随记录进出 localStorage。浏览器配额按
// UTF-16 计（常见 5 MiB），base64 还会放大 4/3，所以整份草稿只保存 1 MiB 原始字节；
// 超出部分当窗可用、刷新或切换会话不恢复，由界面明确提示，绝不虚报已保存。
export const MAX_WEB_PERSIST_BYTES = 1 * 1024 * 1024

/** 只留下总量在上限内的 Web 正文；桌面/工作区记录原样保留。 */
export function boundComposerFiles(files: readonly ComposerFile[]) {
  let bytes = 0
  const kept: ComposerFile[] = []
  let dropped = 0
  for (const file of files) {
    if (file.dataUrl === undefined) {
      kept.push(file)
      continue
    }
    if (bytes + file.size > MAX_WEB_PERSIST_BYTES) {
      dropped++
      continue
    }
    bytes += file.size
    kept.push(file)
  }
  return { files: kept, dropped }
}

// data URL 头的 base64 部分只允许标准字母表；size 与解码字节严格对齐，
// 防止手改存储放大配额或把声明 mime 与正文脱节。
function validDataUrl(value: unknown, mime: string, size: number) {
  if (typeof value !== "string") return
  const comma = value.indexOf(",")
  if (comma < 0) return
  if (value.slice(0, comma) !== `data:${mime};base64`) return
  const payload = value.slice(comma + 1)
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload)) return
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0
  if (Math.floor((payload.length * 3) / 4) - padding !== size) return
  return value
}

const text = {
  en: {
    attach: "Attach files",
    picker: "Images, text, and PDF",
    documentPicker: "Images, text, PDF, and DOCX / PPTX / XLSX / Markdown references",
    mediaPicker: "Images, text, PDF, and references to DOCX, PPTX, XLSX, Markdown, audio, or video files",
    media: "Use a local desktop Chat or Code main session for audio and video.",
    codexModel: "Codex Cloud requires a Code session with an OpenAI GPT-6.3 Astra subscription. Switch to Local in Chat.",
    codexNotice: "Codex Cloud requires an OpenAI GPT-6.3 Astra subscription. The server asks for one-time confirmation before uploading the entire video to OpenAI.",
    reference: "Use @ to reference a Markdown, DOCX, PPTX or XLSX file already in the workspace. Importing local files as references requires the local desktop server.",
    referenceBadge: "Reference",
    remove: "Remove",
    preview: "Preview",
    list: "Attachments",
    busy: "Adding attachments…",
    tooLarge: `Each attachment must be ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB or smaller.`,
    inline: `JPEG, GIF, WebP, and PDF files over ${CORE_INLINE_BYTES / (1024 * 1024)} MiB are not inlined. Use PNG or a smaller file.`,
    unsupported: "Only images, text, and PDF files can be attached.",
    unreadable: "Couldn't read or save this file.",
    windowOnly: (count: number) =>
      `${count} attached file${count === 1 ? "" : "s"} can't be saved in this browser; reloading or switching sessions will lose ${count === 1 ? "it" : "them"}. You can still send ${count === 1 ? "it" : "them"} from this window.`,
    partial: (failed: number, total: number) => `${failed} of ${total} files were not attached.`,
  },
  zh: {
    attach: "添加附件",
    picker: "图片、文本或 PDF",
    documentPicker: "图片、文本、PDF 或 DOCX / PPTX / XLSX / Markdown 引用",
    mediaPicker: "图片、文本、PDF，或引用 DOCX、PPTX、XLSX、Markdown、音频和视频",
    media: "音视频引用仅支持桌面端的本地日常或 Code 主会话。",
    codexModel: "Codex 云端仅限使用 OpenAI GPT-6.3 Astra 订阅的 Code 主会话。日常聊天请用本地通道。",
    codexNotice: "Codex 云端需要 OpenAI GPT-6.3 Astra 订阅。服务端会另行请求单次确认，确认后将整片上传至 OpenAI。",
    reference: "请用 @ 引用工作区里已有的 Markdown、DOCX、PPTX 或 XLSX。直接添加本机文件需要桌面本地服务。",
    referenceBadge: "引用",
    remove: "移除",
    preview: "预览",
    list: "附件",
    busy: "正在添加附件…",
    tooLarge: `单个附件不能超过 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB。`,
    inline: `超过 ${CORE_INLINE_BYTES / (1024 * 1024)} MiB 的非 PNG 图片或 PDF 不会内联，请改用 PNG 或更小的文件。`,
    unsupported: "仅支持图片、文本和 PDF 附件。",
    unreadable: "无法读取或保存这个文件。",
    windowOnly: (count: number) =>
      `${count} 个附件无法保存在浏览器本地，刷新或切换会话后会丢失；本次仍可从当前窗口发送。`,
    partial: (failed: number, total: number) => `${total} 个文件中有 ${failed} 个未能添加。`,
  },
}[guiV2Locale]

const windowsPath = (value: string) => value[1] === ":" || value.startsWith("\\\\") || value.startsWith("//")

// 路径比较只用于判断“是否在本会话的 .attachments 下”：
// Windows 盘符/UNC 大小写不敏感，统一小写；其余平台保持原样。
function comparablePath(value: string) {
  const key = pathKey(value)
  return windowsPath(value) ? key.toLowerCase() : key
}

function attachmentPathInside(path: string, directory: string) {
  if (!path) return false
  const root = comparablePath(directory)
  const prefix = root.endsWith("/") ? `${root}.attachments/` : `${root}/.attachments/`
  const full = comparablePath(path)
  if (!full.startsWith(prefix)) return false
  const name = full.slice(prefix.length)
  return name.length > 0 && !name.includes("/") && !name.includes("\\") && name !== "." && name !== ".."
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

/**
 * 恢复校验：除工作区引用与原生选择的媒体路径外，桌面记录只允许本会话 .attachments 下的小记录，
 * 即使记录里夹带 dataUrl 也剥掉；Web 记录的正文必须是与声明 mime/大小严格对齐的
 * data URL。调用方传 JSON 原文或已解析值都可以；非法项逐条丢弃而不是整份作废。
 */
function workspacePathInside(path: string, directory: string) {
  const root = comparablePath(directory)
  const prefix = root.endsWith("/") ? root : root + "/"
  const full = comparablePath(path)
  if (!root || !full.startsWith(prefix)) return false
  const relative = full.slice(prefix.length)
  return !relative.includes("\0") && relative.split("/").every((part) => part && part !== "." && part !== "..")
}

export function readComposerFiles(value: unknown, directory: string): ComposerFile[] {
  let input = value
  if (typeof value === "string") {
    try {
      input = JSON.parse(value)
    } catch {
      return []
    }
  }
  if (!Array.isArray(input)) return []

  const files: ComposerFile[] = []
  const ids = new Set<string>()
  let bytes = 0
  for (const item of input) {
    if (files.length >= MAX_PROMPT_ATTACHMENTS) break
    if (!isRecord(item)) continue
    const { id, filename, mime, path, size, source, dataUrl } = item
    if (typeof id !== "string" || !partID.test(id) || ids.has(id)) continue
    if (typeof filename !== "string" || !filename.trim()) continue
    if (typeof mime !== "string" || !SUPPORTED_MIMES.has(mime)) continue
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) continue
    const reference = mime === DOCUMENT_REFERENCE_MIME || isMediaReferenceMime(mime)
    if (reference && (typeof path !== "string" || !validReference(mime, filename, path, source !== undefined))) continue
    if (source === "workspace" || source === "selected") {
      if (size !== 0 || (mime !== "text/plain" && !reference) || typeof path !== "string") continue
      if (source === "workspace" && !workspacePathInside(path, directory)) continue
      if (source === "selected" && !isMediaReferenceMime(mime) && !(mime === DOCUMENT_REFERENCE_MIME && documentReferenceKind(filename) === "pdf")) continue
      if (bytes + size > MAX_PROMPT_ATTACHMENT_BYTES) continue
      ids.add(id)
      bytes += size
      files.push({ id, filename, mime, path, size, source })
      continue
    }
    if (source !== undefined) continue
    if (typeof path === "string" && attachmentPathInside(path, directory)) {
      // 桌面记录以磁盘文件为准；历史或手改记录里的 dataUrl 不予恢复。
      if (bytes + size > MAX_PROMPT_ATTACHMENT_BYTES) continue
      ids.add(id)
      bytes += size
      files.push({ id, filename, mime, path, size })
      continue
    }
    if (reference) continue
    // Web 记录没有落盘路径，正文就是记录里的 data URL；mime 与字节数必须对得上。
    const body = validDataUrl(dataUrl, mime, size)
    if (!body) continue
    if (bytes + size > MAX_PROMPT_ATTACHMENT_BYTES) continue
    ids.add(id)
    bytes += size
    files.push({ id, filename, mime, dataUrl: body, size })
  }
  return files
}

function restore(options: ComposerFilesOptions) {
  return readComposerFiles(readDraftValue(options.storageKey), options.directory)
}

// 只把总量在上限内的 Web 正文写进存储；其余记录当窗可用，返回无法恢复的件数。
function persist(storageKey: string, files: readonly ComposerFile[]) {
  const { files: kept, dropped } = boundComposerFiles(files)
  const saved = writeDraftValue(storageKey, kept.length ? JSON.stringify(kept) : "", true)
  return dropped + (saved ? 0 : kept.length)
}

function fileExtension(file: File, mime: string) {
  const original = extName(file.name)
  if (/^[a-z0-9]{1,10}$/.test(original)) return original
  return MIME_EXTENSION[mime] ?? "bin"
}

function diskName(id: string, file: File, mime: string) {
  return `${id}.${fileExtension(file, mime)}`
}

// Web 附件正文以 data URL 随记录走；重写前缀，避免 FileReader 用浏览器嗅探出的 mime
// 与这里校验过的 mime 不一致。
export function readDataUrl(file: Blob, mime: string) {
  return new Promise<string>((resolve) => {
    const reader = new FileReader()
    reader.addEventListener("error", () => resolve(""))
    reader.addEventListener("load", () => {
      const value = typeof reader.result === "string" ? reader.result : ""
      const comma = value.indexOf(",")
      resolve(comma < 0 ? "" : `data:${mime};base64,${value.slice(comma + 1)}`)
    })
    reader.readAsDataURL(file)
  })
}

function failureMessage(reason: FailureReason, failed: number, total: number) {
  const detail =
    reason === "size" ? text.tooLarge : reason === "inline" ? text.inline : reason === "reference" ? text.reference : reason === "media" ? text.media : reason === "unsupported" ? text.unsupported : text.unreadable
  return failed < total ? `${text.partial(failed, total)} ${detail}` : detail
}

const FAILURE_PRIORITY: FailureReason[] = ["size", "inline", "reference", "media", "unsupported", "read"]

function pickFailure(current: FailureReason | undefined, next: FailureReason) {
  if (!current) return next
  return FAILURE_PRIORITY.indexOf(current) <= FAILURE_PRIORITY.indexOf(next) ? current : next
}

// Keep only in-flight selections. A hidden reader may finish its read but cannot write
// to draft storage. A different client, worktree or replaced draft never adopts it.
const pendingSelections = windowDrafts<{
  state: ReturnType<typeof fileState>
  text: string
  files: string
}>(8)

export function createComposerFiles(options: ComposerFilesOptions) {
  const { client, draftKey, directory, workspace, storageKey } = options
  const pending = client && draftKey ? pendingSelections(client, JSON.stringify([directory, workspace, storageKey])) : undefined
  const previous = pending?.read()
  pending?.write()
  const restore = previous && previous.files === readDraftValue(storageKey) && previous.text === readDraftValue(draftKey!)
  if (previous && !restore) previous.state.dispose()
  const state = restore ? previous.state : fileState(options)
  if (restore) state.resume(options)
  if (getOwner()) onCleanup(() => {
    if (!pending || !state.busy()) return state.dispose()
    state.suspend()
    pending.write({ state, text: readDraftValue(draftKey!), files: readDraftValue(storageKey) })
  })
  return state
}

function fileState(options: ComposerFilesOptions) {
  const [files, setFiles] = createSignal<readonly ComposerFile[]>(restore(options))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  // 无法持久化的附件件数：只在界面提示刷新会丢，不阻止当窗发送，也不虚报已保存。
  const [unsaved, setUnsaved] = createSignal(0)
  const localImages = new Map<string, Blob>()
  // replace/remove 是显式的新稿边界；旧 add 的迟到结果不得混进新稿。
  let generation = 0
  let active = 0
  let pending: PendingBudget = { inlineBytes: 0, archiveBytes: 0, count: 0 }
  let disposed = false
  let suspended = false

  // 预算检查与预占必须在同一段同步代码里：粘贴和拖放会并发调用 add，
  // 中间隔一个 await 就会让两个入口各自读到同一份未占用额度。
  function reserve(size: number) {
    const existing = files().map((file) => ({ size: file.size, dataUrl: "" }))
    if (!attachmentFits(size, existing, existing.length, pending)) return false
    pending = {
      inlineBytes: pending.inlineBytes + size,
      archiveBytes: pending.archiveBytes,
      count: pending.count + 1,
    }
    return true
  }

  function release(size: number, forGeneration: number) {
    // replace 已把 pending 归零并开启新一代，旧预占不能再从此处扣。
    if (forGeneration !== generation) return
    pending = {
      inlineBytes: Math.max(0, pending.inlineBytes - size),
      archiveBytes: pending.archiveBytes,
      count: Math.max(0, pending.count - 1),
    }
  }

  // 列表与存储一起落地：persist 返回无法恢复的件数，界面据此报刷新会丢的部分。
  function commit(next: readonly ComposerFile[]) {
    setFiles(next)
    if (!suspended) setUnsaved(persist(options.storageKey, next))
  }

  const localDocuments = () => !!options.writeAttachment && !!options.localDocumentReferences?.()
  const localMedia = () => localDocuments() && !!options.code?.()
  const codexVideo = () => localMedia() && !!options.codexVideoModel?.()
  const hasCodexVideo = () => files().some((file) => file.mime === CODEX_VIDEO_REFERENCE_MIME)

  function setVideoChannel(id: string, cloud: boolean) {
    if (disposed || !localMedia() || (cloud && !codexVideo())) return
    const file = files().find((item) => item.id === id)
    if (!file || !isMediaReferenceMime(file.mime) || !isCodexVideoFile(file.filename)) return
    const mime = cloud ? CODEX_VIDEO_REFERENCE_MIME : MEDIA_REFERENCE_MIME
    if (file.mime !== mime) commit(files().map((item) => item === file ? { ...item, mime } : item))
  }

  // 已恢复的草稿也可能随服务切换而失去本地磁盘访问权；保留附件供移除，不发送路径。
  function submitError() {
    if (!localMedia() && files().some((file) => isMediaReferenceMime(file.mime))) return text.media
    if (hasCodexVideo() && !codexVideo()) return text.codexModel
  }

  async function attach(file: File, forGeneration: number): Promise<FailureReason | undefined> {
    const kind = documentReferenceKind(file.name.trim())
    const document = kind === "pdf" && (!localDocuments() || file.size <= CORE_INLINE_BYTES) ? undefined : kind
    if (document && !localDocuments()) return "reference"
    if (!document && isArchiveFile(file)) return "unsupported"
    const media = mediaReferenceKind(file.name)
    if (media && !localMedia()) return "media"
    // Windows 可能把 TypeScript 标为 MPEG-TS。仍交给 attachmentMime 验内容，不凭后缀认定是源码。
    const ambiguousTS = /^video\/mp2t(?:;|$)/i.test(file.type) && /\.[cm]?ts$/i.test(file.name)
    if (!media && !ambiguousTS && /^(audio|video)\//i.test(file.type)) return "unsupported"
    const reference = document ? DOCUMENT_REFERENCE_MIME : media ? MEDIA_REFERENCE_MIME : undefined
    let selected: string | undefined
    if (media || document === "pdf") {
      try {
        selected = options.pathForSelectedFile?.(file)
      } catch {
        return "read"
      }
    }
    if (document === "pdf" && !selected) return "inline"
    const size = selected ? 0 : file.size
    if (!reserve(size)) return "size"

    try {
      const mime = reference ?? await attachmentMime(file)
      if (forGeneration !== generation) return
      if (!mime || !SUPPORTED_MIMES.has(mime)) return "unsupported"
      const writeAttachment = options.writeAttachment
      // 与 core 的 oversizedNonPng / 二进制读盘闸门一致：PNG 与文本不受这条线影响。
      // Web 走 data URL 直传，core 没有对应读盘闸门，因此这条只约束桌面落盘分支。
      if (!reference && writeAttachment && file.size > CORE_INLINE_BYTES && mime !== "image/png" && mime !== "text/plain")
        return "inline"

      const id = Identifier.ascending("part")
      // 截图/部分拖入的 File 可能没有名字；记录需要一个可展示、可持久化的名字。
      const filename = media ? file.name : file.name.trim() || `attachment.${fileExtension(file, mime)}`

      if (selected) {
        if (!validReference(mime, filename, selected, true)) return "read"
        commit([...files(), { id, filename, mime, path: selected, size, source: "selected" }])
        return
      }

      if (writeAttachment) {
        const disk = document ? `${id}.${extName(filename)}` : diskName(id, file, mime)
        if (reference && !validReference(mime, filename, `${options.directory}/.attachments/${disk}`)) return "read"
        const data = new Uint8Array(await file.arrayBuffer())
        if (forGeneration !== generation) return
        // Keep OOXML intact. Extraction belongs to the on-demand reader.
        if (document && document !== "markdown" && !(data[0] === 0x50 && data[1] === 0x4b && data[2] === 3 && data[3] === 4)) return "unsupported"
        const path = await writeAttachment(options.directory, disk, data)
        if (forGeneration !== generation) return
        // 宿主返回的路径也必须落回本会话 .attachments，避免把记录指到别处。
        if (!attachmentPathInside(path, options.directory) || (reference && !validReference(mime, filename, path))) return "read"
        if (mime.startsWith("image/")) localImages.set(id, file.slice(0, file.size, mime))
        commit([...files(), { id, filename, mime, path, size: file.size }])
        return
      }

      // Web：没有落盘通道，正文只能作为 data URL 进请求；空间不足时仍留在内存里可发送。
      const dataUrl = await readDataUrl(file, mime)
      if (forGeneration !== generation) return
      if (!dataUrl) return "read"
      if (mime.startsWith("image/")) localImages.set(id, file.slice(0, file.size, mime))
      commit([...files(), { id, filename, mime, dataUrl, size: file.size }])
    } catch {
      return "read"
    } finally {
      release(size, forGeneration)
    }
  }

  // @ 引用直接把工作区路径挂进附件，不读盘也不复制：服务端按 file:// 自己取内容。
  // 同一路径重复选只保留一条，避免同一份文件被读两遍。
  function attachPath(entry: { filename: string; mime: string; path: string }) {
    if (disposed || !workspacePathInside(entry.path, options.directory) || entry.mime !== "text/plain") return
    const document = documentReferenceKind(entry.filename)
    const media = mediaReferenceKind(entry.filename)
    if (media && !localMedia()) {
      setError(text.media)
      return
    }
    const mime = document ? DOCUMENT_REFERENCE_MIME : media ? MEDIA_REFERENCE_MIME : entry.mime
    if ((document || media) && !validReference(mime, entry.filename, entry.path, true)) {
      setError(text.unreadable)
      return
    }
    const existing = files()
    if (existing.some((file) => file.path && comparablePath(file.path) === comparablePath(entry.path))) return true
    if (existing.length + pending.count >= MAX_PROMPT_ATTACHMENTS) {
      setError(t("compose.fileError"))
      return
    }
    setError(undefined)
    commit([
      ...existing,
      { id: Identifier.ascending("part"), filename: entry.filename, mime, path: entry.path, size: 0, source: "workspace" as const },
    ])
    return true
  }

  async function add(selection: File[]): Promise<void> {
    if (disposed || selection.length === 0) return
    const forGeneration = generation
    active += 1
    setBusy(true)
    setError(undefined)
    let failed = 0
    let reason: FailureReason | undefined

    try {
      for (const file of selection) {
        const failure = await attach(file, forGeneration)
        if (forGeneration !== generation) return
        if (!failure) continue
        failed += 1
        reason = pickFailure(reason, failure)
      }
      if (failed > 0 && forGeneration === generation) setError(failureMessage(reason!, failed, selection.length))
    } finally {
      if (forGeneration === generation) {
        active -= 1
        if (active === 0) setBusy(false)
      }
    }
  }

  async function readImage(file: ComposerFile, signal: AbortSignal) {
    const local = localImages.get(file.id)
    if (local) return local
    if (file.dataUrl) {
      // Web 记录自带正文；与落盘读取同一条 10 MiB 上限，解码前先看 base64 长度。
      if (file.dataUrl.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 128) return
      const comma = file.dataUrl.indexOf(",")
      if (comma < 0) return
      const decoded = atob(file.dataUrl.slice(comma + 1))
      const bytes = new Uint8Array(decoded.length)
      for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i)
      return new Blob([bytes], { type: file.mime })
    }
    if (!options.client || !file.path || !attachmentPathInside(file.path, options.directory)) return
    const path = `.attachments/${file.path.split(/[\\/]/).at(-1)}`
    const { data } = await options.client.file.read(
      { directory: options.directory, workspace: options.workspace, path },
      { signal, throwOnError: true },
    )
    if (data.encoding !== "base64" || data.mimeType !== file.mime || !data.content) return
    if (data.content.length > Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4) return
    const decoded = atob(data.content)
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i)
    return new Blob([bytes], { type: file.mime })
  }

  function remove(id: string) {
    const current = files()
    const next = current.filter((file) => file.id !== id)
    if (next.length === current.length) return
    localImages.delete(id)
    commit(next)
  }

  function resetPending() {
    generation += 1
    pending = { inlineBytes: 0, archiveBytes: 0, count: 0 }
    active = 0
    setBusy(false)
  }

  function replace(next: readonly ComposerFile[]) {
    resetPending()
    for (const id of localImages.keys()) {
      if (!next.some((file) => file.id === id)) localImages.delete(id)
    }
    commit(next)
    setError(undefined)
  }

  // onCleanup 只撤销在途读写：不删已落盘附件，也不清持久草稿（草稿归 reader / localStorage）。
  function dispose() {
    if (disposed) return
    disposed = true
    localImages.clear()
    resetPending()
  }


  function suspend() {
    suspended = true
    // 不把旧阅读器的模型、工作区等响应式闭包留在缓存中。
    const documents = localDocuments()
    const code = localMedia()
    options = { ...options, localDocumentReferences: () => documents, code: () => code, codexVideoModel: undefined }
  }

  function resume(current: ComposerFilesOptions) {
    options = current
    suspended = false
    setUnsaved(persist(options.storageKey, files()))
  }

  return {
    files,
    busy,
    error,
    localDocuments,
    localMedia,
    codexVideo,
    hasCodexVideo,
    setVideoChannel,
    submitError,
    canSubmit: () => !submitError(),
    warning: () => (unsaved() > 0 ? text.windowOnly(unsaved()) : undefined),
    add,
    attachPath,
    remove,
    replace,
    readImage,
    dispose,
    suspend,
    resume,
  }
}

function ComposerImage(props: { file: ComposerFile; read: ReturnType<typeof createComposerFiles>["readImage"] }) {
  const [url, setURL] = createSignal<string>()
  const [open, setOpen] = createSignal(false)
  const request = new AbortController()
  let created: string | undefined
  onMount(() => {
    void props
      .read(props.file, request.signal)
      .then((blob) => {
        if (!blob || request.signal.aborted) return
        created = URL.createObjectURL(blob)
        setURL(created)
      })
      .catch(() => {})
  })
  onCleanup(() => {
    request.abort()
    if (created) URL.revokeObjectURL(created)
  })
  return (
    <Show when={url()} keyed>
      {(src) => (
        <>
          <button
            type="button"
            class="composer-files-thumbnail"
            data-action="preview-attachment"
            aria-label={`${text.preview} ${props.file.filename}`}
            onClick={() => setOpen(true)}
          >
            <img src={src} alt="" />
          </button>
          <Show when={open()}>
            <ImageDialog src={src} filename={props.file.filename} onClose={() => setOpen(false)} />
          </Show>
        </>
      )}
    </Show>
  )
}

/**
 * 挂在编辑框旁：按钮打开桌面文件选择，列表可逐项移除；部分失败保留成功项并就地提示。
 * Web 不提供桌面选文件，但 @ 引用仍须能逐条移除。
 */
export function ComposerFilesButton(props: { files: ReturnType<typeof createComposerFiles>; canPick?: boolean; separateTray?: boolean }) {
  let picker: HTMLInputElement | undefined
  const pickerLabel = () => props.files.localMedia() ? text.mediaPicker : props.files.localDocuments() ? text.documentPicker : text.picker
  const pickerTip = createV2Tooltip({ label: pickerLabel })
  onMount(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!picker?.isConnected || props.canPick === false || props.files.busy() || !(event.target instanceof Node)) return
      // A child task or settings field must not attach to the main draft behind it.
      if (!picker.closest(".session-reader-composer")?.contains(event.target)) return
      if (!matchesWorkspaceShortcut(attachShortcut, event)) return
      event.preventDefault()
      picker.click()
    }
    document.addEventListener("keydown", keydown)
    onCleanup(() => document.removeEventListener("keydown", keydown))
  })

  return (
    <div class="composer-files" data-component="composer-files" aria-busy={props.files.busy()}>
      <Show when={props.canPick !== false}>
        <button
          type="button"
          class="gui-v2-button composer-files-attach"
          data-action="attach-files"
          aria-label={text.attach}
          aria-keyshortcuts={shortcutAria(workspaceBinding(attachShortcut))}
          {...pickerTip.trigger}
          disabled={props.files.busy()}
          onClick={() => picker?.click()}
        >
          <span aria-hidden="true">+</span>
        </button>
        {pickerTip.tooltip()}
        <input
          ref={picker}
          class="composer-files-picker"
          data-slot="attachment-picker"
          type="file"
          multiple
          accept={props.files.localMedia() ? MEDIA_PICKER_ACCEPT : props.files.localDocuments() ? DOCUMENT_PICKER_ACCEPT : PICKER_ACCEPT}
          aria-label={pickerLabel()}
          tabIndex={-1}
          onChange={(event) => {
            const selected = Array.from(event.currentTarget.files ?? [])
            // 清空 value 才能再次选中同一个文件。
            event.currentTarget.value = ""
            if (selected.length > 0) void props.files.add(selected)
          }}
        />
      </Show>
      <Show when={!props.separateTray}><ComposerFileTray files={props.files} /></Show>
    </div>
  )
}

export function ComposerFileTray(props: { files: ReturnType<typeof createComposerFiles>; onRange?: (text: string) => void }) {
  const [range, setRange] = createSignal<ComposerFile>()
  const zh = guiV2Locale === "zh"
  const [expanded, setExpanded] = createSignal(false)
  const shown = () => props.files.files().filter((file, i) => i < 2 || isCodexVideoFile(file.filename))
  const more = () => props.files.files().length - shown().length
  let list: HTMLUListElement | undefined
  function chooseChannel(id: string, cloud: boolean) {
    props.files.setVideoChannel(id, cloud)
    // Changing MIME replaces the keyed chip. Keep keyboard focus on its selected button.
    list?.querySelector<HTMLButtonElement>(`li[data-id="${id}"] button[aria-pressed="true"]`)?.focus({ preventScroll: true })
  }
  return (
    <div class="composer-files composer-file-tray" data-slot="attachment-tray">
      <Show when={props.files.busy()}>
        <span class="composer-files-busy" role="status">
          {text.busy}
        </span>
      </Show>
      <Show when={props.files.files().length > 0}>
        <ul ref={list} class="composer-files-list" aria-label={text.list}>
          <For each={expanded() ? props.files.files() : shown()}>
            {(file) => (
              <li class="composer-files-item" data-slot="attachment" data-id={file.id}>
                <Show when={file.mime.startsWith("image/")}>
                  <ComposerImage file={file} read={props.files.readImage} />
                </Show>
                <span class="composer-files-name" data-v2-tooltip={file.source === "workspace" ? file.path : file.filename}>{file.filename}</span>
                <Show when={file.mime === DOCUMENT_REFERENCE_MIME}>
                  <span class="composer-files-reference" data-slot="document-reference">{text.referenceBadge}</span>
                </Show>
                <Show when={props.onRange && (isMediaReferenceMime(file.mime) || (file.mime === DOCUMENT_REFERENCE_MIME && /\.pdf$/i.test(file.filename)))}>
                  <button type="button" class="gui-v2-button" aria-expanded={range() === file}
                    onClick={() => setRange(range() === file ? undefined : file)}>
                    {file.mime === DOCUMENT_REFERENCE_MIME ? (zh ? "选页" : "Pages") : (zh ? "片段" : "Clip")}
                  </button>
                </Show>
                <Show when={isMediaReferenceMime(file.mime)}>
                  <span class="composer-files-reference" data-slot="media-reference">
                    {t(mediaReferenceKind(file.filename) === "audio" ? "reader.audio" : "reader.video")}
                  </span>
                  <Show when={props.files.localMedia() && isCodexVideoFile(file.filename)}>
                    <span class="composer-video-channel" role="group" aria-label={file.filename}>
                      <button
                        type="button"
                        data-action="video-local"
                        aria-pressed={file.mime === MEDIA_REFERENCE_MIME}
                        onClick={() => chooseChannel(file.id, false)}
                      >{t("reader.videoLocal")}</button>
                      <button
                        type="button"
                        data-action="video-codex"
                        aria-pressed={file.mime === CODEX_VIDEO_REFERENCE_MIME}
                        disabled={!props.files.codexVideo()}
                        data-v2-tooltip={props.files.codexVideo() ? text.codexNotice : text.codexModel}
                        onClick={() => chooseChannel(file.id, true)}
                      >{t("reader.videoCodex")}</button>
                    </span>
                  </Show>
                </Show>
                <button
                  type="button"
                  class="composer-files-remove"
                  data-action="remove-attachment"
                  data-id={file.id}
                  aria-label={`${text.remove} ${file.filename}`}
                  onClick={() => props.files.remove(file.id)}
                >
                  ×
                </button>
              </li>
            )}
          </For>
        </ul>
        <Show when={more() > 0}>
          <button type="button" class="gui-v2-button" data-action="toggle-attachments" aria-expanded={expanded()}
            onClick={() => setExpanded(!expanded())}>
            {expanded() ? t("compose.hide") : t("compose.moreFiles", { count: more() })}
          </button>
        </Show>
      </Show>
      <Show when={props.files.files().find((item) => item === range())} keyed>
        {(file) => {
          const pdf = file.mime === DOCUMENT_REFERENCE_MIME
          const start = pdf ? 1 : 0
          const limit = pdf ? 10 : mediaReferenceKind(file.filename) === "audio" ? 60 : 30
          const unit = pdf ? (zh ? "页" : "pages") : (zh ? "秒" : "seconds")
          const [from, setFrom] = createSignal(start)
          const [to, setTo] = createSignal(limit)
          const valid = () => Number.isInteger(from()) && Number.isInteger(to()) && from() >= start &&
            to() - from() >= (pdf ? 0 : 1) && to() - from() <= limit - start
          return (
            <div class="composer-read-range" onKeyDown={(event) => event.stopPropagation()}>
              <span>{file.filename} · {unit}</span>
              <span class="composer-range-fields">
                <IntegerField label={zh ? "从" : "From"} live min={start} value={from()} onValue={setFrom} />
                –
                <IntegerField label={zh ? "到" : "To"} live min={start} value={to()} onValue={setTo} />
              </span>
              <button type="button" class="gui-v2-button" disabled={!valid()} onClick={() => {
                props.onRange?.(file.filename + " · " + from() + "–" + to() + " " + unit)
                setRange(undefined)
              }}>{zh ? "填入草稿" : "Add to draft"}</button>
              <span>{zh ? "每次最多 " : "Limit "}{limit} {unit}</span>
            </div>
          )
        }}
      </Show>
      <Show when={props.files.hasCodexVideo() && props.files.codexVideo()}>
        <p class="composer-video-notice" role="status" data-slot="codex-video-notice">
          {text.codexNotice}
        </p>
      </Show>
      <Show when={props.files.submitError() ?? props.files.error()}>
        {(message) => (
          <p class="composer-files-error" data-slot="attachment-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <Show when={props.files.warning()}>
        {(message) => (
          <p class="composer-files-warning" data-slot="attachment-warning" role="status">
            {message()}
          </p>
        )}
      </Show>
    </div>
  )
}
