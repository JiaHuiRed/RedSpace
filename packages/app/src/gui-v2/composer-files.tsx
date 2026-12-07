import { readDraftValue, writeDraftValue } from "./draft-storage"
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
import { guiV2Locale } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { attachShortcut, matchesWorkspaceShortcut, shortcutAria, workspaceBinding } from "./workspace-shortcuts"
import "./composer-files.css"

export type ComposerFile = {
  id: string
  filename: string
  mime: string
  path: string
  size: number
  source?: "workspace"
}

export type WriteAttachment = (directory: string, filename: string, data: Uint8Array) => Promise<string>

export type ComposerFilesOptions = {
  directory: string
  storageKey: string
  writeAttachment?: WriteAttachment
  client?: OpencodeClient
}

type FailureReason = "size" | "inline" | "unsupported" | "desktop" | "read"

const partID = /^prt_[0-9A-Za-z]+$/

// 261205 Red V2 附件只收图片、纯文本与 PDF：压缩包在 V2 没有消费链路，
// 二进制嗅探失败的文件同样拒绝，避免把打不开的 part 写进会话。
const SUPPORTED_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "application/pdf", "text/plain"])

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

// core（packages/redspace/src/session/image-tokens.ts）按 MAX_ATTACHMENT_BASE64_BYTES = 5 MiB
// 反算读盘闸门：floor(5 MiB × 3 / 4) = 3.75 MiB。非 PNG 图片与 PDF 等二进制超过它就不再内联，
// 只留一句提示；这里在选择时预判并直接报错，避免用户以为附件进了消息。
// 该常量没有跨包导出到 app，镜像同一算式；core 不动。
const CORE_INLINE_BYTES = Math.floor((5 * 1024 * 1024 * 3) / 4)

const text = {
  en: {
    attach: "Attach files",
    picker: "Images, text, and PDF",
    remove: "Remove",
    preview: "Preview",
    close: "Close preview",
    list: "Attachments",
    busy: "Adding attachments…",
    tooLarge: `Each attachment must be ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB or smaller.`,
    inline: `JPEG, GIF, WebP, and PDF files over ${CORE_INLINE_BYTES / (1024 * 1024)} MiB are not inlined. Use PNG or a smaller file.`,
    unsupported: "Only images, text, and PDF files can be attached.",
    desktop: "Attaching files is available in the desktop app only.",
    unreadable: "Couldn't read or save this file.",
    partial: (failed: number, total: number) => `${failed} of ${total} files were not attached.`,
  },
  zh: {
    attach: "添加附件",
    picker: "图片、文本或 PDF",
    remove: "移除",
    preview: "预览",
    close: "关闭预览",
    list: "附件",
    busy: "正在添加附件…",
    tooLarge: `单个附件不能超过 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB。`,
    inline: `超过 ${CORE_INLINE_BYTES / (1024 * 1024)} MiB 的非 PNG 图片或 PDF 不会内联，请改用 PNG 或更小的文件。`,
    unsupported: "仅支持图片、文本和 PDF 附件。",
    desktop: "仅桌面版支持添加附件。",
    unreadable: "无法读取或保存这个文件。",
    partial: (failed: number, total: number) => `${total} 个文件中有 ${failed} 个未能添加。`,
  },
  ja: {
    attach: "ファイルを添付",
    picker: "画像・テキスト・PDF",
    remove: "削除",
    preview: "プレビュー",
    close: "プレビューを閉じる",
    list: "添付ファイル",
    busy: "添付を追加中…",
    tooLarge: `添付は 1 件 ${MAX_ATTACHMENT_BYTES / (1024 * 1024)} MB までです。`,
    inline: `${CORE_INLINE_BYTES / (1024 * 1024)} MiB を超える PNG 以外の画像や PDF はインライン化されません。PNG か小さいファイルを使ってください。`,
    unsupported: "画像・テキスト・PDF のみ添付できます。",
    desktop: "ファイルの添付はデスクトップ版でのみ利用できます。",
    unreadable: "このファイルを読み込むか保存できませんでした。",
    partial: (failed: number, total: number) => `${total} 件中 ${failed} 件を添付できませんでした。`,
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
 * 恢复校验：持久化里只允许本会话 .attachments 下的小记录（id/文件名/mime/路径/大小），
 * 绝不恢复 data URL。调用方传 JSON 原文或已解析值都可以；非法项逐条丢弃而不是整份作废。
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
    const { id, filename, mime, path, size, source } = item
    if (typeof id !== "string" || !partID.test(id) || ids.has(id)) continue
    if (typeof filename !== "string" || !filename.trim()) continue
    if (typeof mime !== "string" || !SUPPORTED_MIMES.has(mime)) continue
    if (typeof path !== "string") continue
    if (source === "workspace") {
      if (size !== 0 || mime !== "text/plain" || !workspacePathInside(path, directory)) continue
    } else if (source !== undefined || !attachmentPathInside(path, directory)) continue
    if (typeof size !== "number" || !Number.isSafeInteger(size) || size < 0 || size > MAX_ATTACHMENT_BYTES) continue
    if (bytes + size > MAX_PROMPT_ATTACHMENT_BYTES) continue
    ids.add(id)
    bytes += size
    files.push({ id, filename, mime, path, size, ...(source === "workspace" ? { source } : {}) })
  }
  return files
}

function restore(options: ComposerFilesOptions) {
  return readComposerFiles(readDraftValue(options.storageKey), options.directory)
}

function persist(storageKey: string, files: readonly ComposerFile[]) {
  writeDraftValue(storageKey, files.length ? JSON.stringify(files) : "", true)
}

function fileExtension(file: File, mime: string) {
  const original = extName(file.name)
  if (/^[a-z0-9]{1,10}$/.test(original)) return original
  return MIME_EXTENSION[mime] ?? "bin"
}

function diskName(id: string, file: File, mime: string) {
  return `${id}.${fileExtension(file, mime)}`
}

function failureMessage(reason: FailureReason, failed: number, total: number) {
  const detail =
    reason === "size"
      ? text.tooLarge
      : reason === "inline"
        ? text.inline
        : reason === "desktop"
          ? text.desktop
          : reason === "unsupported"
            ? text.unsupported
            : text.unreadable
  return failed < total ? `${text.partial(failed, total)} ${detail}` : detail
}

const FAILURE_PRIORITY: FailureReason[] = ["size", "inline", "desktop", "unsupported", "read"]

function pickFailure(current: FailureReason | undefined, next: FailureReason) {
  if (!current) return next
  return FAILURE_PRIORITY.indexOf(current) <= FAILURE_PRIORITY.indexOf(next) ? current : next
}

export function createComposerFiles(options: ComposerFilesOptions) {
  const [files, setFiles] = createSignal<readonly ComposerFile[]>(restore(options))
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal<string>()
  const localImages = new Map<string, Blob>()
  // replace/remove 是显式的新稿边界；旧 add 的迟到结果不得混进新稿。
  let generation = 0
  let active = 0
  let pending: PendingBudget = { inlineBytes: 0, archiveBytes: 0, count: 0 }
  let disposed = false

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

  async function attach(file: File, forGeneration: number): Promise<FailureReason | undefined> {
    const writeAttachment = options.writeAttachment
    if (!writeAttachment) return "desktop"
    if (isArchiveFile(file)) return "unsupported"
    if (!reserve(file.size)) return "size"

    try {
      const mime = await attachmentMime(file)
      if (forGeneration !== generation) return
      if (!mime || !SUPPORTED_MIMES.has(mime)) return "unsupported"
      // 与 core 的 oversizedNonPng / 二进制读盘闸门一致：PNG 与文本不受这条线影响。
      if (file.size > CORE_INLINE_BYTES && mime !== "image/png" && mime !== "text/plain") return "inline"

      const id = Identifier.ascending("part")
      // 截图/部分拖入的 File 可能没有名字；记录需要一个可展示、可持久化的名字。
      const filename = file.name.trim() || `attachment.${fileExtension(file, mime)}`
      const data = new Uint8Array(await file.arrayBuffer())
      if (forGeneration !== generation) return

      const path = await writeAttachment(options.directory, diskName(id, file, mime), data)
      if (forGeneration !== generation) return
      // 宿主返回的路径也必须落回本会话 .attachments，避免把记录指到别处。
      if (!attachmentPathInside(path, options.directory)) return "read"

      if (mime.startsWith("image/")) localImages.set(id, file.slice(0, file.size, mime))
      const next = [...files(), { id, filename, mime, path, size: file.size }]
      setFiles(next)
      persist(options.storageKey, next)
    } catch {
      return "read"
    } finally {
      release(file.size, forGeneration)
    }
  }

  // @ 引用直接把工作区路径挂进附件，不读盘也不复制：服务端按 file:// 自己取内容。
  // 同一路径重复选只保留一条，避免同一份文件被读两遍。
  function attachPath(entry: { filename: string; mime: string; path: string }) {
    if (disposed || !workspacePathInside(entry.path, options.directory) || entry.mime !== "text/plain") return
    const existing = files()
    if (existing.some((file) => file.path === entry.path) || existing.length >= MAX_PROMPT_ATTACHMENTS) return
    const next = [
      ...existing,
      { id: Identifier.ascending("part"), filename: entry.filename, mime: entry.mime, path: entry.path, size: 0, source: "workspace" as const },
    ]
    setFiles(next)
    persist(options.storageKey, next)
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
      active -= 1
      if (active === 0) setBusy(false)
    }
  }

  async function readImage(file: ComposerFile, signal: AbortSignal) {
    const local = localImages.get(file.id)
    if (local) return local
    if (!options.client || !attachmentPathInside(file.path, options.directory)) return
    const path = `.attachments/${file.path.split(/[\\/]/).at(-1)}`
    const { data } = await options.client.file.read(
      { directory: options.directory, path },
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
    setFiles(next)
    persist(options.storageKey, next)
  }

  function replace(next: readonly ComposerFile[]) {
    generation += 1
    pending = { inlineBytes: 0, archiveBytes: 0, count: 0 }
    for (const id of localImages.keys()) {
      if (!next.some((file) => file.id === id)) localImages.delete(id)
    }
    setFiles([...next])
    persist(options.storageKey, next)
    setError(undefined)
  }

  // onCleanup 只撤销在途读写：不删已落盘附件，也不清持久草稿（草稿归 reader / localStorage）。
  function dispose() {
    if (disposed) return
    disposed = true
    localImages.clear()
    generation += 1
    pending = { inlineBytes: 0, archiveBytes: 0, count: 0 }
  }

  // 组件卸载即失效旧 generation；无 owner 的场景（测试/缓存实例）由调用方显式 dispose()。
  if (getOwner()) onCleanup(dispose)

  return { files, busy, error, add, attachPath, remove, replace, readImage, dispose }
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
            <ComposerImageDialog src={src} filename={props.file.filename} onClose={() => setOpen(false)} />
          </Show>
        </>
      )}
    </Show>
  )
}

function ComposerImageDialog(props: { src: string; filename: string; onClose: () => void }) {
  let dialog!: HTMLDialogElement
  onMount(() => dialog.showModal())
  return (
    <dialog class="composer-files-preview" ref={dialog} aria-label={props.filename} onClose={props.onClose}>
      <div class="composer-files-preview-header">
        <span>{props.filename}</span>
        <button type="button" class="gui-v2-button" autofocus onClick={() => dialog.close()}>
          {text.close}
        </button>
      </div>
      <img alt={props.filename} src={props.src} />
    </dialog>
  )
}

/**
 * 挂在编辑框旁：按钮打开桌面文件选择，列表可逐项移除；部分失败保留成功项并就地提示。
 * Web 不提供桌面选文件，但 @ 引用仍须能逐条移除。
 */
export function ComposerFilesButton(props: { files: ReturnType<typeof createComposerFiles>; canPick?: boolean }) {
  let picker: HTMLInputElement | undefined
  const pickerTip = createV2Tooltip({ label: () => text.picker })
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
          accept={PICKER_ACCEPT}
          aria-label={text.picker}
          tabIndex={-1}
          onChange={(event) => {
            const selected = Array.from(event.currentTarget.files ?? [])
            // 清空 value 才能再次选中同一个文件。
            event.currentTarget.value = ""
            if (selected.length > 0) void props.files.add(selected)
          }}
        />
      </Show>
      <Show when={props.files.busy()}>
        <span class="composer-files-busy" role="status">
          {text.busy}
        </span>
      </Show>
      <Show when={props.files.files().length > 0}>
        <ul class="composer-files-list" aria-label={text.list}>
          <For each={props.files.files()}>
            {(file) => (
              <li class="composer-files-item" data-slot="attachment" data-id={file.id}>
                <Show when={file.mime.startsWith("image/")}>
                  <ComposerImage file={file} read={props.files.readImage} />
                </Show>
                <span class="composer-files-name">{file.filename}</span>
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
      </Show>
      <Show when={props.files.error()}>
        {(message) => (
          <p class="composer-files-error" data-slot="attachment-error" role="alert">
            {message()}
          </p>
        )}
      </Show>
    </div>
  )
}
