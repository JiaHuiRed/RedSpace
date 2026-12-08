import { base64Encode } from "@redcode-ai/core/util/encode"
import { PersistTesting } from "@/utils/persist"
import { pathKey } from "@/utils/path-key"
import type { ComposerFile } from "./composer-files"
import {
  newDraftFilesKey,
  newDraftKey,
  newDraftTextKey,
  readerDraftKey,
} from "./session-draft"

// V1 删壳前把未发草稿接回 V2：正文在 Persist.scoped(dir, session, "prompt")，
// 图片另存 RedCode.media.dat。这里只读 V1 的存储，不改写、不删除、不发送。
// 目录身份靠 V1 的项目列表反推：工作区存储名由 base64 路由目录的 checksum 决定。

const GLOBAL_STORE = "RedCode.global.dat"
const MEDIA_STORE = "RedCode.media.dat"
const IMPORTED_STORAGE = "RedCode.gui-v2.imported.v1"
const DONE_STORAGE = "RedCode.gui-v2.v1-import.v1"

type RawStore = {
  keys(name: string): Promise<string[]>
  get(name: string, key: string): Promise<string | null>
}

type DesktopStoreApi = {
  storeKeys?: (name: string) => Promise<string[]>
  storeGet?: (name: string, key: string) => Promise<string | null>
}

export type V1DraftImportResult = {
  directories: number
  drafts: number
  conflicts: number
  skipped: number
}

/** 桌面 V1 的 electron-store 桥；web 端没有 window.api.storeGet。 */
export function desktopV1Store(api?: DesktopStoreApi): RawStore | undefined {
  const bridge =
    api ??
    (typeof window === "undefined"
      ? undefined
      : (window as unknown as { api?: DesktopStoreApi }).api)
  if (!bridge?.storeKeys || !bridge?.storeGet) return
  return {
    keys: (name) => bridge.storeKeys!(name),
    get: (name, key) => bridge.storeGet!(name, key),
  }
}

/** Web V1 的 localStorage 形状是 `<storage>:<key>`。 */
export function webV1Store(storage: Storage = localStorage): RawStore {
  const prefix = (name: string) => `${name}:`
  return {
    keys: async (name) => {
      const head = prefix(name)
      const keys: string[] = []
      for (let index = 0; index < storage.length; index++) {
        const key = storage.key(index)
        if (key?.startsWith(head)) keys.push(key.slice(head.length))
      }
      return keys
    },
    get: async (name, key) => storage.getItem(prefix(name) + key),
  }
}

type StoredProjects = { projects?: Record<string, Array<{ worktree?: unknown }>> }

async function knownDirectories(store: RawStore): Promise<string[]> {
  const raw = await store.get(GLOBAL_STORE, "server")
  if (!raw) return []
  try {
    const value = JSON.parse(raw) as StoredProjects
    const directories = new Set<string>()
    for (const list of Object.values(value.projects ?? {})) {
      if (!Array.isArray(list)) continue
      for (const item of list) {
        if (typeof item?.worktree === "string" && item.worktree) directories.add(item.worktree)
      }
    }
    return [...directories]
  } catch {
    return []
  }
}

type V1Part = { type?: unknown; content?: unknown; start?: unknown; path?: unknown; name?: unknown }

/** V1 的富文本 parts 还原成 V2 的纯文本草稿；附件正文另走 files 槽。 */
export function promptText(value: unknown): string {
  if (!value || typeof value !== "object") return ""
  const parts = (value as { prompt?: unknown }).prompt
  if (!Array.isArray(parts)) return ""
  const ordered = parts
    .filter((part): part is V1Part => !!part && typeof part === "object")
    .toSorted((left, right) => Number(left.start ?? 0) - Number(right.start ?? 0))
  let text = ""
  for (const part of ordered) {
    const content = typeof part.content === "string" ? part.content : ""
    if (part.type === "text") {
      text += content
      continue
    }
    if (part.type === "agent") {
      const name = typeof part.name === "string" ? part.name : content
      if (name) text += `${text && !/[\s\n]$/.test(text) ? " " : ""}@${name}`
      continue
    }
    if (part.type === "file") {
      const file = typeof part.path === "string" ? part.path : content
      if (file) text += `${text && !/[\s\n]$/.test(text) ? " " : ""}[${file}]`
      continue
    }
    if (part.type === "quote" && content) {
      text += `${text && !text.endsWith("\n") ? "\n" : ""}> ${content}\n`
    }
  }
  return text.trim()
}

type V1Image = { id?: unknown; filename?: unknown; mime?: unknown; dataUrl?: unknown; size?: unknown; path?: unknown }

/** V1 的图片附件与 V2 的附件记录同形：桌面留路径，web 留 data URL。 */
export function composerFiles(value: unknown): ComposerFile[] {
  if (!value || typeof value !== "object") return []
  const attachments = (value as { attachments?: unknown }).attachments
  if (!Array.isArray(attachments)) return []
  const files: ComposerFile[] = []
  for (const item of attachments) {
    if (!item || typeof item !== "object") continue
    const image = item as V1Image
    if (typeof image.id !== "string" || typeof image.filename !== "string" || typeof image.mime !== "string") continue
    const dataUrl = typeof image.dataUrl === "string" ? image.dataUrl : undefined
    const path = typeof image.path === "string" ? image.path : undefined
    if (!dataUrl && !path) continue
    const payload = dataUrl ? dataUrl.slice(dataUrl.indexOf(",") + 1) : ""
    const size =
      typeof image.size === "number"
        ? image.size
        : payload
          ? Math.floor((payload.length * 3) / 4) - (payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0)
          : 0
    files.push({
      id: image.id,
      filename: image.filename,
      mime: image.mime,
      size,
      ...(path ? { path } : {}),
      ...(dataUrl ? { dataUrl } : {}),
    })
  }
  return files
}

const doneKey = (storage: string, key: string) => `${DONE_STORAGE}:${JSON.stringify([storage, key])}`

const importedKey = (serverKey: string, directory: string, sessionID: string) =>
  `${IMPORTED_STORAGE}:${JSON.stringify([serverKey, pathKey(directory), sessionID])}`

/**
 * 一次性把 V1 未发草稿写进 V2 的同一位置。已有 V2 草稿时不覆盖：
 * 旧稿单独存到 imported 键，V1 原存储也保持原样，两份都还在。
 * 每个 V1 键迁移成功后落标记，二次启动跳过。
 */
export async function importV1Drafts(options: {
  store: RawStore
  serverKey: string
  resolveProjectID: (directory: string) => Promise<string | undefined>
  storage?: Storage
}): Promise<V1DraftImportResult> {
  const result: V1DraftImportResult = { directories: 0, drafts: 0, conflicts: 0, skipped: 0 }
  if (typeof localStorage === "undefined" && !options.storage) return result
  const storage = options.storage ?? localStorage
  const directories = await knownDirectories(options.store)
  for (const directory of directories) {
    const source = PersistTesting.workspaceStorage(pathKey(base64Encode(directory)))
    const keys = await options.store.keys(source)
    let projectID: string | undefined
    for (const key of keys) {
      if (!key.endsWith(":prompt")) continue
      const mark = doneKey(source, key)
      if (storage.getItem(mark)) continue
      const raw = await options.store.get(source, key)
      if (!raw) continue
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        result.skipped++
        continue
      }
      const text = promptText(parsed)
      if (!text) continue
      const media = await options.store.get(MEDIA_STORE, `prompt:${source}:${key}:images.v1`)
      let files: ComposerFile[] = []
      if (media) {
        try {
          files = composerFiles(JSON.parse(media))
        } catch {
          files = []
        }
      }
      const sessionID = key.startsWith("session:") ? key.slice("session:".length, -":prompt".length) : ""
      if (!sessionID && key !== "workspace:prompt") continue
      try {
        if (sessionID) {
          const target = readerDraftKey(options.serverKey, directory, sessionID)
          if ((storage.getItem(target) ?? "").trim()) {
            storage.setItem(importedKey(options.serverKey, directory, sessionID), JSON.stringify({ text, files }))
            result.conflicts++
          } else {
            storage.setItem(target, text)
            if (files.length) storage.setItem(`${target}:files`, JSON.stringify(files))
            result.drafts++
          }
        } else {
          projectID ??= await options.resolveProjectID(directory)
          if (!projectID) {
            result.skipped++
            continue
          }
          const bucket = newDraftKey(options.serverKey, "code", projectID, directory)
          const existingFiles = storage.getItem(newDraftFilesKey(bucket)) ?? ""
          if ((storage.getItem(newDraftTextKey(bucket)) ?? "").trim() || existingFiles) {
            storage.setItem(importedKey(options.serverKey, directory, ""), JSON.stringify({ text, files }))
            result.conflicts++
          } else {
            storage.setItem(newDraftTextKey(bucket), text)
            if (files.length) storage.setItem(newDraftFilesKey(bucket), JSON.stringify(files))
            result.drafts++
          }
        }
        storage.setItem(mark, "1")
      } catch {
        result.skipped++
      }
    }
    result.directories++
  }
  return result
}
