import { readReviewComments, type ReviewComment } from "./review-comments"
import { pathKey } from "@/utils/path-key"
import { keepWindowSend, readDraftValue, windowDraftKeys, windowSend, writeDraftValue } from "./draft-storage"
import { boundComposerFiles, readComposerFiles, type ComposerFile } from "./composer-files"

// V2 新建会话在真实首发前只是本地草稿：
// - 路由用 `new` 占位，不建服务端会话；
// - 文本、附件、Soul 选择按 server + mode + owner + 精确目录分桶；
// - 只有第一条有效发送（含纯附件）才调 session.create，再把同一条消息发给新会话。
// 旧会话草稿仍用 session-reader 的 server + directory + sessionID 键，两套命名空间不互相覆盖。

export const NEW_SESSION_ID = "new"

const NEW_DRAFT_STORAGE = "RedCode.gui-v2.new-draft.v1"
const READER_DRAFT_STORAGE = "RedCode.gui-v2.reader.draft.v1"
const READER_UNCONFIRMED_STORAGE = "RedCode.gui-v2.reader.unconfirmed.v1"

/** 已创建的会话身份：放在新建草稿桶里，重试时复用同一条会话而不是再建一条。 */
export type DraftSession = {
  id: string
  directory: string
  projectID: string
  mode: "code" | "chat"
  companionID?: string
  // 服务端创建时实际绑定的 Soul；有 prepared 后界面必须以它为准，不能再改本地选择。
  soul?: string
}

/** 一次显式发送的稳定 ID；reader 与新建草稿共用同一份磁盘形状。 */
export type StoredSend = {
  text: string
  messageID: string
  partID: string
  status: "pending" | "failed"
  // A first voice message needs a receipt after navigation, never a recording in draft storage.
  voice?: true
  files?: readonly ComposerFile[]
  comments?: ReviewComment[]
}

/** 深链草稿播种：只往仍然空的桶里放文本，不覆盖已经开始写的内容。 */
export type SeedDraft = (bucket: string, text: string) => "applied" | "occupied" | "not-mounted"
export type RegisterHandoff = (seedDraft?: SeedDraft) => () => void

export function newDraftKey(serverKey: string, mode: "code" | "chat", ownerID: string, directory: string) {
  return `${NEW_DRAFT_STORAGE}:${JSON.stringify([serverKey, mode, ownerID, pathKey(directory)])}`
}

/**
 * V1 的富草稿由 Persist.scoped(dir, session, "prompt") 存在工作区 store 里，
 * 键是 session:<id>:prompt。V2 的文本、已暂存的附件引用和未确认提交各自独立。
 *
 * 身份用 JSON 数组编码而不是哈希：目录 + 会话 ID 组合也不会撞键，避免两个会话串草稿。
 */
export function readerDraftKey(serverKey: string, directory: string, sessionID: string) {
  // pathKey 只统一 Windows 分隔符与末尾斜杠；大小写仍按服务器返回的目录区分。
  return `${READER_DRAFT_STORAGE}:${JSON.stringify([serverKey, pathKey(directory), sessionID])}`
}

export function readerUnconfirmedKey(serverKey: string, directory: string, sessionID: string) {
  return `${READER_UNCONFIRMED_STORAGE}:${JSON.stringify([serverKey, pathKey(directory), sessionID])}`
}

export const newDraftTextKey = (bucket: string) => `${bucket}:text`
export const newDraftFilesKey = (bucket: string) => `${bucket}:files`
export const newDraftAttemptKey = (bucket: string) => `${bucket}:attempt`
export const newDraftSessionKey = (bucket: string) => `${bucket}:session`
export const newDraftSoulKey = (bucket: string) => `${bucket}:soul`
export const newDraftIdentityKey = (bucket: string) => `${bucket}:identity`
export const newDraftWorktreeKey = (bucket: string) => `${bucket}:worktree`

/** 新建草稿的非默认身份选择；只存在本机草稿桶，不写目录或凭据。 */
export type DraftIdentity = {
  model?: { providerID: string; modelID: string }
  variant?: string
  agent?: string
}

export function readDraftText(key: string) {
  return readDraftValue(key)
}

export function writeDraftText(key: string, value: string, fallback = true) {
  return writeDraftValue(key, value, fallback)
}

export function readDraftFiles(key: string, directory: string): ComposerFile[] {
  return readComposerFiles(readDraftValue(key), directory)
}

// 换桶搬运是原子的：只要有一件 Web 正文超过有界保存上限，就整份不写、返回 false，
// 让调用方保留原稿；绝不把附件列表搬成缺件的半份。
export function writeDraftFiles(key: string, files: readonly ComposerFile[], fallback = true) {
  const { files: kept, dropped } = boundComposerFiles(files)
  if (dropped > 0) return false
  return writeDraftValue(key, kept.length ? JSON.stringify(kept) : "", fallback)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

export type ParkedDraft = Pick<StoredSend, "text" | "files" | "comments"> & { literal?: boolean }

// Separate from receipt tracking. A parked message is never submitted or reconciled.
export function readParkedDrafts(raw: string, directory: string): ParkedDraft[] {
  try {
    const data: unknown = JSON.parse(raw || "[]")
    if (!Array.isArray(data)) return []
    return data.flatMap((item) => {
      if (!isRecord(item) || typeof item.text !== "string") return []
      return [{
        text: item.text,
        files: readComposerFiles(item.files, directory),
        comments: readReviewComments(item.comments),
        literal: item.literal === true,
      }]
    })
  } catch {
    return []
  }
}

export function readStoredSend(key: string, directory: string): StoredSend | undefined {
  try {
    const local = windowSend(key)
    const value: unknown = local ? local.send : JSON.parse(readDraftValue(key) || "null")
    if (!isRecord(value)) return
    if (typeof value.text !== "string" || typeof value.messageID !== "string" || typeof value.partID !== "string")
      return
    if (value.status !== "pending" && value.status !== "failed") return
    return {
      text: value.text,
      messageID: value.messageID,
      partID: value.partID,
      status: value.status,
      ...(value.voice === true ? { voice: true } : {}),
      ...(value.comments ? { comments: readReviewComments(value.comments) } : {}),
      ...(value.files ? { files: readComposerFiles(value.files, directory) } : {}),
    }
  } catch {
    // 损坏的未确认记录不能阻断输入。
    return
  }
}

// 仅原地发送可回退到本窗口。跨会话搬运必须写盘成功，失败时目标不能留下副本。
export function writeStoredSend(key: string, value: StoredSend | undefined, allowWindow = false) {
  if (!value) return writeDraftValue(key, "", true)
  const oversized = boundComposerFiles(value.files ?? []).dropped > 0
  if (oversized && !allowWindow) return false
  if (windowSend(key)?.replaced) return false
  if (!oversized && writeDraftValue(key, JSON.stringify(value), false)) return true
  return allowWindow && keepWindowSend(key, value)
}

// 同一文档里已挂载的同桶读者靠这条广播刷新内存态。监听方只读自己的桶，
// 不发起网络请求也不重发；跨窗口（storage 事件）不在本机制的范围内。
const DRAFT_CHANGE_EVENT = "RedCode:gui-v2:draft-change"

export function notifyDraftChange(bucket: string) {
  if (typeof window === "undefined") return
  window.dispatchEvent(new CustomEvent(DRAFT_CHANGE_EVENT, { detail: bucket }))
}

export function onDraftChange(bucket: string, listener: () => void) {
  if (typeof window === "undefined") return () => {}
  const onEvent = (event: Event) => {
    if (event instanceof CustomEvent && event.detail === bucket) listener()
  }
  window.addEventListener(DRAFT_CHANGE_EVENT, onEvent)
  return () => window.removeEventListener(DRAFT_CHANGE_EVENT, onEvent)
}

function draftSession(value: unknown): DraftSession | undefined {
  if (!isRecord(value)) return
  if (typeof value.id !== "string" || !value.id) return
  if (typeof value.directory !== "string" || !value.directory) return
  if (typeof value.projectID !== "string" || !value.projectID) return
  if (value.mode !== "code" && value.mode !== "chat") return
  if (value.companionID !== undefined && typeof value.companionID !== "string") return
  if (value.soul !== undefined && typeof value.soul !== "string") return
  return {
    id: value.id,
    directory: value.directory,
    projectID: value.projectID,
    mode: value.mode,
    ...(typeof value.companionID === "string" ? { companionID: value.companionID } : {}),
    ...(typeof value.soul === "string" ? { soul: value.soul } : {}),
  }
}

export function readDraftSession(bucket: string): DraftSession | undefined {
  try {
    const raw = readDraftValue(newDraftSessionKey(bucket))
    return raw ? draftSession(JSON.parse(raw)) : undefined
  } catch {
    // 损坏的会话引用最多导致下一次首发另建会话，不影响继续输入。
    return
  }
}

export function writeDraftSession(bucket: string, value: DraftSession | undefined) {
  writeDraftValue(newDraftSessionKey(bucket), value ? JSON.stringify(value) : "", "tracked")
}

export function readDraftSoul(bucket: string): string | undefined {
  try {
    if (typeof localStorage === "undefined") return
    const value = localStorage.getItem(newDraftSoulKey(bucket))
    return value || undefined
  } catch {
    return
  }
}

export function writeDraftSoul(bucket: string, soul: string | undefined) {
  try {
    if (typeof localStorage === "undefined") return
    if (soul) localStorage.setItem(newDraftSoulKey(bucket), soul)
    else localStorage.removeItem(newDraftSoulKey(bucket))
  } catch {
    // 选择仍是本地行为，写不进去只影响刷新后恢复。
  }
}

/** 首发要求新建工作树时已创建的目录；重试复用它，不再建第二个工作树。 */
export function readDraftWorktree(bucket: string): string | undefined {
  const value = readDraftValue(newDraftWorktreeKey(bucket))
  return value.trim() ? value : undefined
}

export function writeDraftWorktree(bucket: string, directory: string | undefined) {
  writeDraftValue(newDraftWorktreeKey(bucket), directory ?? "", "tracked")
}

function draftIdentity(value: unknown): DraftIdentity | undefined {
  if (!isRecord(value)) return
  const model = isRecord(value.model) ? value.model : undefined
  const validModel =
    model &&
    typeof model.providerID === "string" &&
    model.providerID &&
    typeof model.modelID === "string" &&
    model.modelID
      ? { providerID: model.providerID, modelID: model.modelID }
      : undefined
  const variant = typeof value.variant === "string" && value.variant ? value.variant : undefined
  const agent = typeof value.agent === "string" && value.agent ? value.agent : undefined
  if (!validModel && !variant && !agent) return
  return {
    ...(validModel ? { model: validModel } : {}),
    ...(variant ? { variant } : {}),
    ...(agent ? { agent } : {}),
  }
}

export function readDraftIdentity(bucket: string): DraftIdentity | undefined {
  try {
    if (typeof localStorage === "undefined") return
    const raw = localStorage.getItem(newDraftIdentityKey(bucket))
    return raw ? draftIdentity(JSON.parse(raw)) : undefined
  } catch {
    // 损坏的身份记录按默认值恢复，不影响继续输入。
    return
  }
}

export function writeDraftIdentity(bucket: string, value: DraftIdentity | undefined) {
  const next = value ? draftIdentity(value) : undefined
  try {
    if (typeof localStorage === "undefined") return
    if (next) localStorage.setItem(newDraftIdentityKey(bucket), JSON.stringify(next))
    else localStorage.removeItem(newDraftIdentityKey(bucket))
  } catch {
    // 只影响刷新恢复；本次选择仍在内存里生效。
  }
}

type LocalDraftKey = {
  serverKey: string
  directory: string
  sessionID: string
  kind: "text" | "files" | "comments" | "send"
}

// 旧版「点新建就先建会话」留下的本地草稿仍挂在已有会话 ID 上；这里只枚举本机 V2 自己的
// 存储键，不读取任何消息正文，也不依据标题猜测旧空会话。
function localDraftKey(key: string): LocalDraftKey | undefined {
  for (const [prefix, kind] of [
    [READER_DRAFT_STORAGE + ":", "text"],
    [READER_UNCONFIRMED_STORAGE + ":", "send"],
  ] as const) {
    if (!key.startsWith(prefix)) continue
    let raw = key.slice(prefix.length)
    const suffix = kind === "text" && [":files", ":comments", ":parked"].find((value) => raw.endsWith(value))
    if (suffix) raw = raw.slice(0, -suffix.length)
    let value: unknown
    try {
      value = JSON.parse(raw)
    } catch {
      return
    }
    if (!Array.isArray(value) || value.length !== 3) return
    const [serverKey, directory, sessionID] = value
    if (typeof serverKey !== "string" || typeof directory !== "string" || typeof sessionID !== "string" || !sessionID)
      return
    return {
      serverKey,
      directory,
      sessionID,
      kind: suffix === ":files" ? "files" : suffix === ":comments" ? "comments" : kind,
    }
  }
}

/** 当前 server/目录下仍有本地内容的旧会话 ID；只读 V2 自己的草稿键。 */
export function localSessionDrafts(serverKey: string, directory: string, project = false): string[] {
  const expected = pathKey(directory)
  const ids = new Set<string>()
  const keys = new Set(windowDraftKeys())
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key) keys.add(key)
    }
  } catch {
    // 禁用本地存储时仍能找回本窗口未确认的会话。
  }
  for (const key of keys) {
    const entry = localDraftKey(key)
    if (!entry || entry.serverKey !== serverKey) continue
    if (
      entry.directory !== expected &&
      !(project && (expected === "/" || entry.directory.startsWith(`${expected.replace(/\/$/, "")}/`)))
    )
      continue
    if (entry.kind === "send") {
      if (windowSend(key) || readStoredSend(key, entry.directory)) ids.add(entry.sessionID)
      continue
    }
    const value = readDraftValue(key)
    if (!value) continue
    if (entry.kind === "files") {
      if (readComposerFiles(value, entry.directory).length === 0) continue
    } else if (entry.kind === "comments") {
      if (!readReviewComments(value).length) continue
    } else if (!value.trim()) continue
    ids.add(entry.sessionID)
  }
  return [...ids]
}
