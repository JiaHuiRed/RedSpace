import { batch, createContext, createSignal, getOwner, onCleanup, useContext } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { MAX_ATTACHMENT_BYTES } from "@/components/prompt-input/attachment-budget"
import { isReviewSource, type ReviewRevision } from "@/utils/comment-note"
import { clipboardStorage, type ClipboardStorage } from "./island-clipboard-storage"

export const CLIPBOARD_LIMIT = 32
export const CLIPBOARD_BYTES = 24 * 1024 * 1024
export const CLIPBOARD_TEXT_BYTES = 64 * 1024
export const CLIPBOARD_MIME = "application/x-redspace-clipboard"

export type ClipboardSource = {
  workspace?: string
  href: string
  title: string
  directory?: string
  sessionID?: string
  messageID?: string
  path?: string
  line?: number
  side?: "additions" | "deletions"
  preview?: string
  revision?: "file" | ReviewRevision["source"]
  patchRow?: number
}
export type ClipboardItem = {
  id: string
  created: number
  text?: string
  file?: File
  source?: ClipboardSource
}
export type ClipboardCapture = { text?: string; files?: readonly File[]; source?: ClipboardSource }
export type ClipboardComposer = {
  available(): boolean
  insert(items: readonly ClipboardItem[]): Promise<boolean>
}

const encoder = new TextEncoder()
const sizeOf = (item: ClipboardItem) => (item.file?.size ?? 0) + encoder.encode(item.text ?? "").length
export function clipboardText(items: readonly ClipboardItem[]) {
  return items
    .filter((item) => item.text?.trim())
    .map((item) => {
      const source = item.source
      const label =
        source &&
        [source.title, source.path && source.path + (source.line ? ":" + source.line : "")].filter(Boolean).join(" · ")
      return (label ? "【" + label + "】\n" : "") + item.text
    })
    .join("\n\n")
}

function valid(item: ClipboardItem): boolean {
  if (!item || typeof item.id !== "string" || item.id.length > 80 || !Number.isFinite(item.created)) return false
  if (
    item.text !== undefined &&
    (typeof item.text !== "string" ||
      item.text.length > CLIPBOARD_TEXT_BYTES ||
      encoder.encode(item.text).length > CLIPBOARD_TEXT_BYTES)
  )
    return false
  if (item.file !== undefined && (!(item.file instanceof File) || item.file.size > MAX_ATTACHMENT_BYTES)) return false
  if (!item.text?.trim() && !item.file) return false
  if (
    item.source &&
    (typeof item.source.title !== "string" ||
      typeof item.source.href !== "string" ||
      !/^#(?:code|chat)(?:\/|$|\?)/.test(item.source.href))
  )
    return false
  const source = item.source
  if (
    source &&
    (source.title.length > 512 ||
      source.href.length > 4096 ||
      [source.directory, source.path].some(
        (value) => value !== undefined && (typeof value !== "string" || value.length > 8192),
      ) ||
      [source.sessionID, source.messageID].some(
        (value) => value !== undefined && (typeof value !== "string" || value.length > 256),
      ) ||
      (source.preview !== undefined && (typeof source.preview !== "string" || source.preview.length > 4096)) ||
      (source.line !== undefined && (!Number.isSafeInteger(source.line) || source.line < 1)) ||
      (source.side !== undefined && source.side !== "additions" && source.side !== "deletions") ||
      (source.patchRow !== undefined && (source.revision !== "latest" || !Number.isSafeInteger(source.patchRow) || source.patchRow < 0)) ||
      (source.revision !== undefined && source.revision !== "file" && !isReviewSource(source.revision)))
  )
    return false
  return true
}

export function createIslandClipboard(options: {
  scope: string
  source?: (element?: Element) => ClipboardSource | undefined
  openSource?: (source: ClipboardSource) => void
  storage?: ClipboardStorage
}) {
  const storage = options.storage ?? clipboardStorage(options.scope)
  const [state, set] = createStore({
    items: [] as ClipboardItem[],
    selection: undefined as ClipboardCapture | undefined,
    dragging: false,
    loaded: false,
    loading: false,
    saving: false,
    windowOnly: false,
    message: undefined as
      | "added"
      | "limit"
      | "inserted"
      | "insertFailed"
      | "noComposer"
      | "copied"
      | "copyFailed"
      | "readFailed"
      | undefined,
    sourceTarget: undefined as (ClipboardSource & { token: string }) | undefined,
  })
  const [composer, setComposer] = createSignal<ClipboardComposer>()
  let initial: Promise<void> | undefined
  let disposed = false
  let writes = Promise.resolve()
  let dragImage: { url: string; name: string; source?: ClipboardSource } | undefined
  function persist(action: () => Promise<void>) {
    writes = writes.then(action).catch(() => {
      if (!disposed) set("windowOnly", true)
    })
  }
  function load() {
    if (state.loaded) return Promise.resolve()
    if (initial) return initial
    set("loading", true)
    initial = storage
      .load()
      .then((items) => {
        if (disposed) return
        let bytes = 0
        const kept = items
          .filter(valid)
          .sort((a, b) => b.created - a.created)
          .filter((item, index) => {
            const size = sizeOf(item)
            if (index >= CLIPBOARD_LIMIT || bytes + size > CLIPBOARD_BYTES) return false
            bytes += size
            return true
          })
        set("items", kept)
      })
      .catch(() => {
        if (!disposed) set("windowOnly", true)
      })
      .finally(() => {
        if (!disposed) set({ loaded: true, loading: false })
      })
    return initial
  }
  async function add(input: ClipboardCapture) {
    await load()
    if (disposed) return 0
    const candidates: ClipboardItem[] = []
    const text = input.text?.trim()
    const source = input.source
    let created = Math.max(Date.now(), ...state.items.map((entry) => entry.created + 1))
    const item = (extra: Pick<ClipboardItem, "text" | "file">): ClipboardItem => ({
      id: crypto.randomUUID(),
      created: created++,
      ...extra,
      ...(source ? { source } : {}),
    })
    if (text) candidates.push(item({ text }))
    for (const file of input.files ?? []) candidates.push(item({ file }))
    let bytes = state.items.reduce((sum, entry) => sum + sizeOf(entry), 0)
    const accepted: ClipboardItem[] = []
    for (const next of candidates) {
      if (!valid(next)) continue
      const size = sizeOf(next)
      if (state.items.length + accepted.length >= CLIPBOARD_LIMIT || bytes + size > CLIPBOARD_BYTES) continue
      accepted.push(next)
      bytes += size
    }
    batch(() => {
      if (accepted.length) set("items", (items) => [...accepted.reverse(), ...items])
      set("message", accepted.length < candidates.length ? "limit" : accepted.length ? "added" : undefined)
    })
    for (const next of accepted) persist(() => storage.put(next))
    return accepted.length
  }
  function remove(id: string) {
    set("items", (items) => items.filter((item) => item.id !== id))
    persist(() => storage.remove(id))
  }
  function selected(ids?: readonly string[]) {
    return unwrap(state.items)
      .filter((item) => !ids || ids.includes(item.id))
      .slice()
      .reverse()
  }
  async function insert(ids?: readonly string[]) {
    const target = composer()
    if (!target?.available()) {
      set("message", "noComposer")
      return false
    }
    if (state.saving) return false
    const items = selected(ids)
    if (!items.length) return false
    set("saving", true)
    try {
      const ok = await target.insert(items)
      if (!disposed) set("message", ok ? "inserted" : "insertFailed")
      return ok
    } catch {
      if (!disposed) set("message", "insertFailed")
      return false
    } finally {
      if (!disposed) set("saving", false)
    }
  }
  function readDrag(transfer: DataTransfer): ClipboardItem[] | undefined {
    const raw = transfer.getData(CLIPBOARD_MIME)
    if (!raw || raw.length > 4000) return
    try {
      const data = JSON.parse(raw)
      if (
        data.scope !== options.scope ||
        !Array.isArray(data.ids) ||
        !data.ids.every((id: unknown) => typeof id === "string")
      )
        return
      const items = selected(data.ids)
      return items.length && items.length === data.ids.length ? items : undefined
    } catch {
      return
    }
  }
  const api = {
    state,
    load,
    add,
    remove,
    async clear() {
      await load()
      set("items", [])
      persist(() => storage.clear())
    },
    source: options.source,
    select(selection?: ClipboardCapture) {
      if (
        selection?.text &&
        (selection.text.length > CLIPBOARD_TEXT_BYTES || encoder.encode(selection.text).length > CLIPBOARD_TEXT_BYTES)
      ) {
        set({ selection: undefined, message: "limit" })
        return false
      }
      set("selection", selection)
      return true
    },
    drag(value: boolean) {
      set("dragging", value)
      if (!value) dragImage = undefined
    },
    imageDrag(url: string, name: string, source?: ClipboardSource) {
      dragImage =
        /^(?:blob:|data:image\/)/i.test(url) && url.length <= Math.ceil(MAX_ATTACHMENT_BYTES / 3) * 4 + 256
          ? { url, name, source }
          : undefined
    },
    canInsert: () => !!composer()?.available() && !state.saving,
    register(target: ClipboardComposer) {
      setComposer(target)
      return () => {
        if (composer() === target) setComposer(undefined)
      }
    },
    insert,
    readDrag,
    async drop(transfer: DataTransfer, source?: ClipboardSource) {
      const image = dragImage
      dragImage = undefined
      set("dragging", false)
      if (readDrag(transfer)) return
      // Read the protected drag store synchronously before awaiting IndexedDB.
      const files = Array.from(transfer.files)
      const text =
        files.length && !transfer.types.includes(CLIPBOARD_MIME)
          ? undefined
          : transfer.getData("text/plain") || transfer.getData("text/uri-list")
      if (!files.length && image) {
        try {
          const blob = await fetch(image.url).then((response) => response.blob())
          if (disposed) return 0
          if (!blob.type.startsWith("image/") || blob.size > MAX_ATTACHMENT_BYTES) {
            set("message", "limit")
            return 0
          }
          const extension = blob.type.split("/")[1]?.replace("jpeg", "jpg") ?? "png"
          return add({
            files: [new File([blob], image.name || "image." + extension, { type: blob.type })],
            source: image.source,
          })
        } catch {
          if (!disposed) set("message", "readFailed")
          return 0
        }
      }
      return add({ text, files, source })
    },
    startDrag(event: DragEvent, ids: readonly string[]) {
      const transfer = event.dataTransfer
      if (!transfer) return
      transfer.effectAllowed = "copy"
      transfer.setData(CLIPBOARD_MIME, JSON.stringify({ scope: options.scope, ids }))
      const items = selected(ids)
      transfer.setData("text/plain", clipboardText(items))
      for (const item of items)
        if (item.file) {
          try {
            transfer.items.add(item.file)
          } catch {
            /* Internal drops also carry stable entry IDs. */
          }
        }
    },
    async copy(id: string) {
      try {
        await navigator.clipboard.writeText(clipboardText(selected([id])))
        if (!disposed) set("message", "copied")
      } catch {
        if (!disposed) set("message", "copyFailed")
      }
    },
    openSource(source: ClipboardSource) {
      set("sourceTarget", { ...source, token: crypto.randomUUID() })
      if (options.openSource) options.openSource(source)
      else location.hash = source.href
    },
    located(token: string) {
      if (state.sourceTarget?.token === token) set("sourceTarget", undefined)
    },
    async settled() {
      await writes
    },
    dispose() {
      disposed = true
      void writes.finally(() => storage.close())
    },
  }
  if (getOwner()) onCleanup(api.dispose)
  return api
}

export type IslandClipboard = ReturnType<typeof createIslandClipboard>
export const IslandClipboardContext = createContext<IslandClipboard>()
export const useIslandClipboard = () => useContext(IslandClipboardContext)
