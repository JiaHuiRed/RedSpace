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
// 正文与图片任一存在都算草稿——V1 允许只带图片发送，纯图片稿也要迁。
// 目录身份靠 V1 的项目列表反推：工作区存储名由 base64 路由目录的 checksum 决定。

const GLOBAL_STORE = "RedCode.global.dat"
const MEDIA_STORE = "RedCode.media.dat"
const IMPORTED_STORAGE = "RedCode.gui-v2.imported.v1"
const DONE_STORAGE = "RedCode.gui-v2.v1-import.v1"
// V1 图片键 = `prompt:<工作区 store>:<prompt 键>:images.v1`，中间就是正文键。
const MEDIA_PREFIX = "prompt:"
const MEDIA_SUFFIX = ":images.v1"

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

/** V2 的附件槽里还有没有条目；损坏值按空处理，与 V2 读取口径一致。 */
function hasFiles(storage: Storage, filesKey: string) {
  const raw = storage.getItem(filesKey)
  if (!raw) return false
  try {
    const value: unknown = JSON.parse(raw)
    return Array.isArray(value) && value.length > 0
  } catch {
    return false
  }
}

/**
 * V2 同位置是否已有草稿。正文或有效附件任一存在即算有稿：
 * V2 允许纯附件草稿（session-reader 也按这个口径判可发送），只判正文会把仅附件稿覆盖掉。
 */
function hasDraft(storage: Storage, textKey: string, filesKey: string) {
  return (storage.getItem(textKey) ?? "").trim().length > 0 || hasFiles(storage, filesKey)
}

type V1DraftCandidate = { key: string; raw: string | null; media: string | null }

/**
 * 候选 = 本工作区的 prompt 键 + 只写成媒体键的草稿。
 * V1 正文与图片分开落盘，正常情况下两边都有；配额满等情况下可能只落成媒体键，
 * 所以把属于本工作区的媒体键也补进候选，避免纯图片草稿漏迁。
 */
async function draftCandidates(
  store: RawStore,
  source: string,
  mediaKeys: string[],
): Promise<V1DraftCandidate[]> {
  const keys = new Set<string>()
  for (const key of await store.keys(source)) {
    if (key.endsWith(":prompt")) keys.add(key)
  }
  const mediaPrefix = `${MEDIA_PREFIX}${source}:`
  for (const key of mediaKeys) {
    if (!key.startsWith(mediaPrefix) || !key.endsWith(MEDIA_SUFFIX)) continue
    keys.add(key.slice(mediaPrefix.length, -MEDIA_SUFFIX.length))
  }
  return Promise.all(
    [...keys].map(async (key) => ({
      key,
      raw: await store.get(source, key),
      media: await store.get(MEDIA_STORE, `${mediaPrefix}${key}${MEDIA_SUFFIX}`),
    })),
  )
}

/**
 * 一次性把 V1 未发草稿写进 V2 的同一位置。已有 V2 草稿时不覆盖（正文或附件任一非空都算有稿）：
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
  const mediaKeys = await options.store.keys(MEDIA_STORE)
  for (const directory of directories) {
    const source = PersistTesting.workspaceStorage(pathKey(base64Encode(directory)))
    let projectID: string | undefined
    for (const candidate of await draftCandidates(options.store, source, mediaKeys)) {
      const key = candidate.key
      if (!candidate.raw && !candidate.media) continue
      const mark = doneKey(source, key)
      if (storage.getItem(mark)) continue
      let parsed: unknown
      if (candidate.raw) {
        try {
          parsed = JSON.parse(candidate.raw)
        } catch {
          result.skipped++
          continue
        }
      }
      const text = promptText(parsed)
      let files: ComposerFile[] = []
      if (candidate.media) {
        try {
          files = composerFiles(JSON.parse(candidate.media))
        } catch {
          files = []
        }
      }
      // V1 允许只带图片就发，正文为空不等于没有内容：任一有效即视为草稿。
      if (!text && !files.length) continue
      const sessionID = key.startsWith("session:") ? key.slice("session:".length, -":prompt".length) : ""
      if (!sessionID && key !== "workspace:prompt") continue
      try {
        if (sessionID) {
          const target = readerDraftKey(options.serverKey, directory, sessionID)
          if (hasDraft(storage, target, `${target}:files`)) {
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
          if (hasDraft(storage, newDraftTextKey(bucket), newDraftFilesKey(bucket))) {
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
