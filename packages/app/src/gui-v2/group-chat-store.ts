import type { GroupHistoryLine, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { batch, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { onIdentityChanged } from "./account-change"
import { readDataUrl } from "./composer-files"
import { readDraftValue, windowDraftKeys, writeDraftValue } from "./draft-storage"
import { GROUP_IMAGE_BYTES, GROUP_IMAGES, groupImage, groupImageStorage, imageIDs, historyImages } from "./group-chat-images"
import { appendSideChatQuote } from "./side-chat-context"
import type { ModelSelection } from "./session-model"
import { guiV2Locale } from "./strings"
import type { WorkspaceEntry } from "./workspace-sessions"

type Model = ModelSelection & { variant?: string }
type Seat = 0 | 1
type Sender = Seat | -1
export type GroupMessage = GroupHistoryLine
type History = NonNullable<Parameters<OpencodeClient["experimental"]["groupHistory"]>[0]>
export type GroupMemory = GroupMessage & { from: Seat; diary?: "saving" | "saved" | "failed" }
export type GroupChat = ReturnType<typeof createGroupChat>
export const GROUP_LIMIT = 4000
export const GROUP_PINS = 8
const MEMORIES = 128
const other = (seat: Seat) => seat === 0 ? 1 : 0

export function groupMessageText(line: GroupMessage) {
  return line.text || (guiV2Locale === "zh" ? "[图片]" : "[Image]")
}

function messages(value: unknown, limit = Infinity, length = GROUP_LIMIT): GroupMessage[] {
  if (!Array.isArray(value)) return []
  return value.slice(-limit).flatMap(item => {
    if (!item || typeof item.id !== "string" || item.id.length > 64 || ![-1, 0, 1].includes(item.from) ||
      typeof item.text !== "string" || item.text.length > length || !Number.isFinite(item.time)) return []
    const { id, from, text, time, diary } = item
    const images = limit === Infinity && from === -1 ? imageIDs(item.images) : []
    if (!text.trim() && !images.length) return []
    return [{ id, from, text, time, diary: limit === MEMORIES ? diary : undefined, images: images.length ? images : undefined }]
  })
}

// A page is a receipt only for the same immutable message, not merely the same ID.
function sameMessage(a: GroupMessage, b: GroupMessage) {
  return a.from === b.from && a.time === b.time && a.text === b.text &&
    JSON.stringify(a.images ?? []) === JSON.stringify(b.images ?? [])
}

function read(json: string) {
  const empty = {
    lines: [] as GroupMessage[], pins: [] as GroupMessage[], start: "", models: [] as (Model | undefined)[],
    memories: [] as GroupMemory[], direct: true, diary: true, draftImages: [] as string[],
  }
  try {
    const raw = JSON.parse(json || "null")
    if (!raw) return empty
    const models = [0, 1].map(i => {
      const item = raw.models?.[i]
      if (typeof item?.modelID !== "string" || typeof item.providerID !== "string") return
      return { modelID: item.modelID, providerID: item.providerID, variant: typeof item.variant === "string" ? item.variant : undefined }
    })
    const memories = messages(raw.memories, MEMORIES, 240)
      .filter((m): m is GroupMemory => m.from !== -1 && !/[\r\n]/.test(m.text))
      .map((m): GroupMemory => ({
        id: m.id, from: m.from, text: m.text, time: m.time,
        diary: m.diary === "saved" ? "saved" : m.diary ? "failed" : undefined,
      }))
    return { lines: messages(raw.lines), pins: messages(raw.pins, GROUP_PINS, 512),
      start: typeof raw.start === "string" ? raw.start : "", models, memories,
      direct: raw.direct !== false, diary: raw.diary !== false, draftImages: imageIDs(raw.draftImages) }
  } catch {
    return empty
  }
}

function settings({ pins, models, start, memories, direct, diary }: ReturnType<typeof read>) {
  return { pins, models, start, memories, direct, diary }
}

// A different window can checkpoint its own page while this one is offline. Give each
// unconfirmed message its own slot, removed only by a receipt for that immutable ID.
function outbox(prefix: string) {
  const keys = new Set(windowDraftKeys())
  try {
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index)
      if (key?.startsWith(prefix)) keys.add(key)
    }
  } catch {
    // Window-only drafts remain usable when the browser blocks storage.
  }
  const entries: { order: number; line: GroupMessage }[] = []
  for (const key of keys) {
    if (!key.startsWith(prefix)) continue
    try {
      const { order, line } = JSON.parse(readDraftValue(key))
      const [valid] = messages([line])
      if (valid && prefix + valid.id === key && Number.isSafeInteger(order)) entries.push({ order, line: valid })
    } catch {
      // A corrupt slot must not hide other unsent messages.
    }
  }
  entries.sort((a, b) => a.order - b.order || a.line.time - b.line.time)
  return entries
}

function restore(key: string, queue: string | undefined) {
  const json = readDraftValue(key + ":history")
  let saved: {
    cursor: number; pending: GroupMessage[]; cache: GroupMessage[]
    revision: number; dirty: boolean; settings: string; draftImages: string[]
  } | undefined
  try {
    if (json) saved = JSON.parse(json)
  } catch {
    // Fall back to the original snapshot and the server page.
  }
  // A cursor, not a second copy: the old snapshot may already take up nearly the whole quota.
  const legacy = saved?.cursor === -1 ? "" : readDraftValue(key)
  const old = read(legacy)
  const cursor = saved?.cursor ?? (legacy ? 0 : -1)
  const entries = queue ? outbox(queue) : []
  const pending = queue ? entries.map(entry => entry.line) : messages(saved?.pending)
  const ids = new Set(pending.map(line => line.id))
  return {
    legacy: old.lines.slice(Math.max(cursor, 0)),
    cursor,
    pending,
    order: entries.at(-1)?.order ?? 0,
    cache: messages(saved?.cache).filter(line => !ids.has(line.id)),
    revision: saved?.revision ?? 0,
    dirty: saved?.dirty ?? !!legacy,
    prefs: settings(saved ? read(saved.settings) : old),
    draftImages: saved ? imageIDs(saved.draftImages) : old.draftImages,
  }
}

// Keep three recent moments and fill the other three slots by topic, with recency breaking ties.
function recall(memories: GroupMemory[], topic: string) {
  if (memories.length <= 6) return memories
  const words = new Set(topic.toLowerCase().match(/[a-z0-9_-]{3,}/g))
  for (const match of topic.matchAll(/(?=(\p{Script=Han}{2}))/gu)) words.add(match[1])
  const terms = Array.from(words)
  const older = memories.slice(0, -3).reverse().map(m => {
    const text = m.text.toLowerCase()
    return { m, score: terms.reduce((n, word) => n + Number(text.includes(word)), 0) }
  })
  const best = older.sort((a, b) => b.score - a.score).slice(0, 3).map(x => x.m)
  return [...best.sort((a, b) => a.time - b.time), ...memories.slice(-3)]
}

// Keep a whole stretch of history byte-stable. Only roll forward in batches when a limit is reached.
function windowStart(lines: GroupMessage[], previous: string) {
  const index = Math.max(0, lines.findIndex(line => line.id === previous))
  if (lines.length - index <= 64 && lines.slice(index).reduce((n, line) => n + groupMessageText(line).length, 0) <= 24_000) return index
  let first = lines.length
  let left = 12_000
  while (first && lines.length - first < 36) {
    const size = groupMessageText(lines[first - 1]).length
    if (size > left) break
    left -= size
    first--
  }
  return first
}

// The shell owns this room, independently of either reader, project or dock lifetime.
export function createGroupChat(client: OpencodeClient, server: string, people: readonly WorkspaceEntry[]) {
  const pair = people.slice().sort((a, b) => a.id < b.id ? -1 : 1)
  const key = "RedSpace.gui-v2.group.v1:" + JSON.stringify([server, ...pair.map(p => [p.id, p.directory, p.companionCreatedAt])])
  const draftKey = key + ":draft.v2"
  const draftText = readDraftValue(draftKey)
  const storage = groupImageStorage(key + ":history")
  const backup = groupImageStorage(key)
  const owner = members(0)
  const profiles = owner.profiles
  const desktop = !!profiles && ["desktop:local", "sidecar"].includes(server) && owner.speakerID < owner.peerID
    && Number.isSafeInteger(profiles.speaker) && Number.isSafeInteger(profiles.peer)
  const queue = desktop ? key + ":outbox:" : undefined
  const journal = restore(key, queue)
  const [images, setImages] = createStore<Record<string, Blob | undefined>>({})
  const [state, set] = createStore({
    ...journal.prefs, draftImages: journal.draftImages,
    lines: [...journal.cache, ...journal.legacy, ...journal.pending],
    draft: (draftText ? draftText.slice(1) : readDraftValue(key + ":draft")).slice(0, GROUP_LIMIT),
    loading: desktop,
    before: undefined as number | undefined,
    paging: false,
    pageFailed: false,
    syncFailed: false,
    pendingPhotos: false,
    conflict: false,
    saved: true,
    draftSaved: true,
    imagesSaved: true,
    reading: false,
    imageError: undefined as "read" | "limit" | "storage" | undefined,
    needsVision: false,
    unread: 0,
    running: undefined as Seat | undefined,
    failed: undefined as Seat | undefined,
    passed: false,
  })
  let active: AbortController | undefined
  let failedImages: string[] | undefined
  let visible = false
  let disposed = false
  let lifetime = new AbortController()
  async function localImage(id: string) {
    if (images[id]) return images[id]
    return (await storage.read([id]))[0][1] ?? (await backup.read([id]))[0][1]
  }
  if (state.draftImages.length) {
    set("reading", true)
    const { signal } = lifetime
    void Promise.all(state.draftImages.map(async id => {
      const blob = await localImage(id)
      if (!signal.aborted && state.draftImages.includes(id)) setImages(id, blob)
    })).catch(() => {
      if (!signal.aborted) set("imagesSaved", false)
    }).finally(() => {
      if (!signal.aborted) set("reading", false)
    })
  }
  const name = (from: Sender) => from === -1 ? (guiV2Locale === "zh" ? "你" : "You") : pair[from].title
  const ready = () => !state.loading && !!state.models[0] && !!state.models[1]
  const volatile = new Set<string>()
  const deferred: GroupMessage[] = []
  let unsavedCursor: number | undefined
  function enqueue(line: GroupMessage) {
    if (queue && !writeDraftValue(queue + line.id, JSON.stringify({ order: ++journal.order, line }), true))
      volatile.add(line.id)
  }
  function acknowledge(line: GroupMessage, signal: AbortSignal) {
    if (!queue) return
    // Never remove a v1 original or the bytes needed to replay a slot whose deletion failed.
    const cleared = writeDraftValue(queue + line.id, "", true)
    if (cleared && line.images?.length)
      void storage.write(line.images.map(id => [id, undefined])).catch(() => {
        if (!signal.aborted) set("imagesSaved", false)
      })
    volatile.delete(line.id)
  }
  function checkpoint() {
    if (disposed) return
    const { cursor, revision, dirty, pending, cache } = journal
    const value = { cursor: unsavedCursor ?? cursor, revision, dirty, pending: queue ? undefined : pending,
      settings: JSON.stringify(settings(state)), draftImages: state.draftImages }
    // Never sacrifice the migration cursor or pending edits to fit the disposable offline page.
    const saved = (cache.length && writeDraftValue(key + ":history", JSON.stringify({ ...value, cache }), false)) ||
      writeDraftValue(key + ":history", JSON.stringify(value), true)
    set("saved", saved && !volatile.size)
  }
  function save() {
    journal.dirty = true
    checkpoint()
    void sync()
  }
  const draftBytes = () => state.draftImages.reduce((size, id) => size + (images[id]?.size ?? Infinity), 0)
  const canSend = () => !disposed && ready() && !state.reading && (!!state.draft.trim() || !!state.draftImages.length) &&
    draftBytes() <= GROUP_IMAGE_BYTES

  async function attach(files: File[]) {
    if (disposed || state.reading || !files.length) return
    const { signal } = lifetime
    if (state.draftImages.length + files.length > GROUP_IMAGES ||
      files.reduce((n, file) => n + file.size, draftBytes()) > GROUP_IMAGE_BYTES) {
      set("imageError", "limit")
      return
    }
    set({ reading: true, imageError: undefined })
    try {
      const entries: [string, Blob][] = []
      for (const file of files) {
        entries.push([crypto.randomUUID(), await groupImage(file)])
        if (signal.aborted) return
      }
      try {
        await storage.write(entries)
      } catch {
        if (signal.aborted) return
        // A desktop outbox entry must survive closing the window while the sidecar is offline.
        if (desktop) {
          set("imageError", "storage")
          return
        }
        set("imagesSaved", false)
      }
      if (signal.aborted) return
      setImages(Object.fromEntries(entries))
      set("draftImages", ids => [...ids, ...entries.map(([id]) => id)])
      checkpoint()
    } catch {
      if (!signal.aborted) set("imageError", "read")
    } finally {
      if (!signal.aborted) set("reading", false)
    }
  }
  function discard(ids: string[]) {
    for (const id of ids) setImages(id, undefined)
    void storage.write(ids.map(id => [id, undefined])).catch(() => set("imagesSaved", false))
  }
  function draft(value: string) {
    if (disposed || value.length > GROUP_LIMIT) return false
    set("draft", value)
    // An explicit empty draft supersedes the read-only v1 backup.
    set("draftSaved", writeDraftValue(draftKey, ":" + value, true))
    return true
  }
  function members(seat: Seat) {
    const speaker = pair[seat]
    const peer = pair[other(seat)]
    return {
      directory: speaker.directory, speakerID: speaker.id, peerID: peer.id,
      profiles: speaker.companionCreatedAt === undefined || peer.companionCreatedAt === undefined ? undefined
        : { speaker: speaker.companionCreatedAt, peer: peer.companionCreatedAt },
    }
  }
  async function request(input: Pick<History, "action" | "before" | "lines" | "photos" | "settings" | "revision" | "imageID">,
    signal: AbortSignal) {
    signal.throwIfAborted()
    if (!desktop || !profiles) throw new Error("Not a local room")
    const { data } = await client.experimental.groupHistory({ ...owner, profiles, ...input }, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]), throwOnError: true,
    })
    signal.throwIfAborted()
    if (!Array.isArray(data?.lines) || !Number.isSafeInteger(data.revision) ||
      (data.error && !(input.action === "settings" && data.error === "conflict")))
      throw new Error(data?.error || "History unavailable")
    return data
  }
  const picture = historyImages(async (id, signal) => {
    const current = AbortSignal.any([signal, lifetime.signal])
    current.throwIfAborted()
    const local = await localImage(id).catch(() => undefined)
    current.throwIfAborted()
    if (local || !desktop) return local
    return (await request({ action: "image", imageID: id }, current)).url
  })
  let connected = false
  let writing: Promise<void> | undefined
  let conflictingRevision = 0
  const pendingPhoto = (id: string) => state.pendingPhotos && deferred.find(line => line.images?.includes(id))
  async function restorePhoto(id: string, file: File) {
    const line = pendingPhoto(id)
    if (disposed || !line || file.size > GROUP_IMAGE_BYTES) return
    const { signal } = lifetime
    try {
      const blob = await groupImage(file)
      let bytes = blob.size
      for (const other of line.images ?? []) {
        const existing = await localImage(other)
        if (other === id && existing) return
        if (existing && (bytes += existing.size) > GROUP_IMAGE_BYTES) return
      }
      if (signal.aborted || !pendingPhoto(id)) return
      await storage.write([[id, blob]])
      if (signal.aborted) return
      // Restoring an image is not permission to overwrite conflicting group settings.
      if (!state.conflict) await sync(true)
      return blob
    } catch {
      return
    }
  }
  async function originals(line: GroupMessage, signal: AbortSignal) {
    const photos = []
    let bytes = 0
    for (const id of line.images ?? []) {
      const blob = await picture(id, signal)
      signal.throwIfAborted()
      if (!blob || (bytes += blob.size) > GROUP_IMAGE_BYTES) return
      const url = await readDataUrl(blob, blob.type)
      if (!url) return
      photos.push({ id, url })
    }
    return photos
  }
  async function sync(retry = false) {
    if (!desktop || disposed || (!retry && state.syncFailed)) return
    const { signal } = lifetime
    // A retry during an append joins the same writer. Never prepend to its in-flight batch.
    if (retry && deferred.length) journal.pending.push(...deferred.splice(0))
    if (writing) return writing
    const finished = Promise.withResolvers<void>()
    writing = finished.promise
    set("syncFailed", false)
    try {
      if (retry && state.conflict) {
        // Apply the explicit choice to the reported revision only. A later change must ask again.
        journal.revision = conflictingRevision
        set("conflict", false)
      }
      let refreshPage = false
      if (!connected) {
        const page = await request({ action: "page" }, signal)
        if (signal.aborted) return
        journal.cache = messages(page.lines)
        const confirmed = new Map(journal.cache.map(line => [line.id, line]))
        journal.pending = journal.pending.filter(line => {
          const saved = confirmed.get(line.id)
          if (!saved || !sameMessage(saved, line)) return true
          acknowledge(line, signal)
          return false
        })
        // A lost receipt must not move a confirmed message to the end of the model's history.
        const local = [...journal.legacy, ...journal.pending].filter(line => !confirmed.has(line.id))
        const lines = [...journal.cache, ...local]
        // An older lost receipt may already be outside the most recent 64 lines. A successful
        // append alone cannot distinguish a replay from a new insert. Read back the head once.
        refreshPage = page.before !== undefined && journal.pending.length > 0
        batch(() => {
          if (!journal.dirty) {
            if (page.settings) set(settings(read(page.settings)))
            journal.revision = page.revision
          } else if (page.settings === JSON.stringify(settings(state))) {
            journal.revision = page.revision
            journal.dirty = false
          }
          // Freeze the send prefix before the reader can prepend any older pages.
          set({ lines, before: page.before, start: lines[windowStart(lines, state.start)]?.id ?? "" })
          connected = true
          if (!refreshPage) set("loading", false)
        })
      }
      // One writer owns the durable cursor. Only advance after the server confirms the entire
      // batch. A lost receipt replays the same immutable IDs, not another group exchange.
      while (!signal.aborted) {
        const source = journal.legacy.length ? journal.legacy : journal.pending
        if (source.length) {
          const nextImage = source.slice(0, 64).findIndex(line => line.images?.length)
          const lines = source.slice(0, nextImage < 0 ? 64 : nextImage || 1)
          const photos = lines[0].images?.length ? await originals(lines[0], signal) : []
          if (signal.aborted) return
          if (photos) {
            await request({ action: "append", lines, photos }, signal)
            if (signal.aborted) return
            if (source === journal.pending) for (const line of lines) acknowledge(line, signal)
            const cached = new Set(journal.cache.map(line => line.id))
            journal.cache = [...journal.cache, ...lines.filter(line => !cached.has(line.id))].slice(-64)
          } else {
            // Photo batches contain a single message. Keep its ID and caption in the outbox.
            if (source === journal.legacy) {
              enqueue(lines[0])
              // Keep the v1 backup discoverable if quota also prevented the transfer to the outbox.
              if (volatile.has(lines[0].id)) unsavedCursor ??= journal.cursor
            }
            deferred.push(lines[0])
          }
          source.splice(0, lines.length)
          if (source === journal.legacy) journal.cursor = source.length ? journal.cursor + lines.length : -1
          checkpoint()
          continue
        }
        journal.cursor = -1
        if (refreshPage) {
          refreshPage = false
          connected = false
          const page = await request({ action: "page" }, signal)
          if (signal.aborted) return
          journal.cache = messages(page.lines)
          const lines = [...journal.cache, ...deferred]
          set({ lines, before: page.before, start: lines[windowStart(lines, state.start)]?.id ?? "" })
          connected = true
          continue
        }
        if (!journal.dirty || state.conflict) break
        const value = JSON.stringify(settings(state))
        const result = await request({ action: "settings", settings: value, revision: journal.revision }, signal)
        if (signal.aborted) return
        if (result.error === "conflict") {
          conflictingRevision = result.revision
          set("conflict", true)
          continue
        }
        journal.revision = result.revision
        journal.dirty = JSON.stringify(settings(state)) !== value
      }
      checkpoint()
    } catch {
      if (!signal.aborted) set("syncFailed", true)
    } finally {
      if (!signal.aborted) {
        writing = undefined
        set({ loading: false, pendingPhotos: !!deferred.length })
      }
      finished.resolve()
    }
  }
  async function older() {
    if (disposed || state.loading || state.paging || state.before === undefined) return false
    const { signal } = lifetime
    const before = state.before
    set({ paging: true, pageFailed: false })
    try {
      const page = await request({ action: "page", before }, signal)
      if (signal.aborted) return false
      if (page.before !== undefined && page.before >= before) throw new Error("Invalid history cursor")
      const ids = new Set(state.lines.map(line => line.id))
      set({ before: page.before, lines: [...messages(page.lines).filter(line => !ids.has(line.id)), ...state.lines] })
      return true
    } catch {
      if (!signal.aborted) set("pageFailed", true)
      return false
    } finally {
      if (!signal.aborted) set("paging", false)
    }
  }
  async function remember(id: string) {
    const entry = state.memories.find(m => m.id === id)
    if (disposed || !entry || entry.diary === "saving" || entry.diary === "saved") return
    set("memories", m => m.id === id, "diary", "saving")
    save()
    const owner = members(entry.from)
    const { signal } = lifetime
    const saved = owner.profiles && await client.experimental.groupMemory({
      ...owner, messageID: id, text: entry.text,
    }, { signal, throwOnError: true }).then(r => r.data?.saved === true).catch(() => false)
    if (signal.aborted) return
    set("memories", m => m.id === id, "diary", saved ? "saved" : "failed")
    save()
  }
  function append(from: Sender, text: string, note?: { text: string; personal: boolean }, photos?: string[]) {
    const item = { id: crypto.randomUUID(), from, text, time: Date.now(), images: photos }
    enqueue(item)
    journal.pending.push(item)
    const lines = [...state.lines, item]
    set({ lines, start: lines[windowStart(lines, state.start)].id })
    if (from !== -1 && !visible) set("unread", n => n + 1)
    if (from !== -1 && note?.text.trim() && note.text.length <= 240 && !/[\r\n]/.test(note.text)) {
      const summary = note.text.trim()
      const existing = state.memories.find(m => m.from === from && m.text === summary)
      if (!existing) set("memories", items => [...items, { ...item, from, text: summary }].slice(-MEMORIES))
      if (note.personal && state.diary && !existing?.diary) {
        void remember(existing?.id ?? item.id)
        return
      }
    }
    save()
  }
  function stop() {
    active?.abort()
    active = undefined
    set("running", undefined)
  }
  const unsubscribe = onIdentityChanged(() => {
    stop()
    lifetime.abort()
    lifetime = new AbortController()
    writing = undefined
    set({ loading: false, reading: false, paging: false, syncFailed: desktop && (!connected || !!journal.pending.length || journal.dirty) })
    set("memories", m => m.diary === "saving", "diary", "failed")
  })
  window.addEventListener("pagehide", stop)
  onCleanup(() => {
    disposed = true
    lifetime.abort()
    storage.close()
    backup.close()
    unsubscribe()
    window.removeEventListener("pagehide", stop)
    stop()
  })

  const initialized = sync()
  async function run(first: Seat, occasion: "open" | "answer" | "chat", limit: number, photos?: string[]) {
    stop()
    const controller = active = new AbortController()
    const { signal } = controller
    set({ failed: undefined, passed: false, needsVision: false, running: first })
    failedImages = undefined
    let seat = first
    try {
      // Only the current exchange (including a second speaker or an explicit retry)
      // sees the originals. History, pins and diary writes stay text-only.
      const urls = photos?.length ? await Promise.all(photos.map(async id => {
        const image = await picture(id, signal)
        if (!image) throw new Error("Missing group image")
        return readDataUrl(image, image.type)
      })) : undefined
      if (urls?.includes("")) throw new Error("Unreadable group image")
      for (let step = 0; step < limit && !signal.aborted; step++) {
        const model = state.models[seat]
        if (!model) break
        set("running", seat)
        const project = (m: GroupMessage) => ({
          speaker: (m.from === -1 ? "human" : m.from === seat ? "self" : "peer") as "human" | "self" | "peer",
          text: groupMessageText(m),
        })
        const { data } = await client.experimental.groupChat({
          ...members(seat), model, direct: state.direct,
          images: urls,
          memories: recall(state.memories, state.lines.at(-1)?.text.slice(0, 512) ?? "").map(project),
          history: state.lines.slice(windowStart(state.lines, state.start)).map(project),
          pins: state.pins.map(project), language: guiV2Locale, occasion: step ? "chat" : occasion,
        }, { signal, throwOnError: true })
        // A late response after Stop, an interjection or an account switch must never start the next call.
        if (signal.aborted) return
        if (data.error === "vision") set("needsVision", true)
        if (data.error || typeof data.text !== "string" || data.text.length > GROUP_LIMIT ||
          !["peer", "self", "end"].includes(data.next)) throw new Error("Group reply unavailable")
        if (!data.text.trim()) {
          set("passed", !step)
          break
        }
        append(seat, data.text, data.memory)
        if (data.next === "end") break
        if (data.next === "peer") seat = other(seat)
      }
    } catch {
      if (!signal.aborted) {
        failedImages = photos
        set("failed", seat)
      }
    } finally {
      if (!disposed && state.imagesSaved) for (const id of photos ?? []) setImages(id, undefined)
      if (active === controller) {
        active = undefined
        set("running", undefined)
      }
    }
  }

  function next(): Seat {
    const last = state.lines.at(-1)?.from
    return last === 0 || last === 1 ? other(last) : Math.random() < 0.5 ? 0 : 1
  }
  return {
    state, pair, name, ready, draft, stop, remember, canSend, images, attach, picture, older, initialized,
    retrySync: () => sync(true), pendingPhoto, restorePhoto,
    removeImage(id: string) {
      if (disposed || !state.draftImages.includes(id)) return
      set({ draftImages: state.draftImages.filter(item => item !== id), imageError: undefined })
      checkpoint()
      discard([id])
    },
    toggle(setting: "direct" | "diary") {
      if (disposed || active) return
      set(setting, value => !value)
      save()
    },
    forget(id: string) {
      set("memories", entries => entries.filter(m => m.id !== id || m.diary === "saving"))
      save()
    },
    position: undefined as { id: string; offset: number } | undefined,
    viewing(value: boolean) {
      visible = value
      if (value) set("unread", 0)
    },
    model(seat: Seat, model: Model) {
      if (disposed || active) return
      set("models", seat, model)
      save()
    },
    quote(text: string) {
      return !disposed && !!text.trim() && draft(appendSideChatQuote(state.draft, text.trim()) + "\n\n")
    },
    pin(line: GroupMessage) {
      if (state.pins.some(p => p.id === line.id)) set("pins", items => items.filter(p => p.id !== line.id))
      else if (state.pins.length < GROUP_PINS) {
        const body = groupMessageText(line)
        const text = body.length <= 512 ? body : body.slice(0, 511).replace(/[\uD800-\uDBFF]$/, "") + "…"
        set("pins", state.pins.length, { id: line.id, from: line.from, time: line.time, text })
      } else return false
      save()
      return true
    },
    send() {
      if (!canSend()) return
      const photos = state.draftImages.length ? [...state.draftImages] : undefined
      const text = state.draft.trim()
      const mentions = ([0, 1] as const).filter(i => text.startsWith("@" + pair[i].title))
      const mention = mentions.sort((a, b) => pair[b].title.length - pair[a].title.length)[0]
      const seat = mention ?? state.running ?? next()
      stop()
      set({ draftImages: [], imageError: undefined })
      append(-1, text, undefined, photos)
      draft("")
      return run(seat, "answer", 2, photos)
    },
    chat() {
      if (!disposed && !active && ready()) return run(next(), "open", 6)
    },
    retry() {
      if (!disposed && !active && ready() && state.failed !== undefined)
        return run(state.failed, state.lines.at(-1)?.from === -1 ? "answer" : "chat", 1, failedImages)
    },
  }
}
