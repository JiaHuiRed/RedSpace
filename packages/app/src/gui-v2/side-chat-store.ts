import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { batch, onCleanup } from "solid-js"
import { createStore, unwrap } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import { onIdentityChanged } from "./account-change"
import { SSE_MAX_RETRY_ATTEMPTS, type WorkspaceEventSource } from "./session-event-source"
import { readDraftValue, writeDraftValue } from "./draft-storage"
import type { ModelSelection } from "./session-model"

// docs/notes/implemented/feature/2026-12-15-side-chat.md
export const SIDE_TEXT_LIMIT = 4_000
export const SIDE_THREAD_LIMIT = 20
const CONTEXT_LIMIT = 12_000
const ANSWER_LIMIT = 16_000
const TURN_LIMIT = 32
const errors = new Set(["source", "identity", "model", "invalid", "failed", "limit", "empty", "timeout"])

export type SideTurn = {
  question: string
  selection?: string
  answer: string
  status: "running" | "done" | "error" | "stopped"
  error?: string
}

export type SideThread = {
  id: string
  title: string
  updated: number
  archived: boolean
  unread: boolean
  model?: ModelSelection
  variant?: string
  soul?: string
  companionID?: string
  context: string
  includeContext: boolean
  draft: string
  selection?: string
  messages: SideTurn[]
}

type Config = {
  client: OpencodeClient
  serverKey: string
  directory: string
  sessionID: string
  mode: "code" | "chat"
  soul?: string
  companionID?: string
  model(): ModelSelection | undefined
  variant?(): string | undefined
  context(): string
}

function text(value: unknown, limit: number) {
  if (typeof value !== "string") return ""
  if (value.length <= limit) return value
  return value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "")
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

function model(value: unknown): ModelSelection | undefined {
  if (!record(value)) return
  const { providerID, modelID } = value
  if (typeof providerID !== "string" || !providerID || providerID.length > 256) return
  if (typeof modelID !== "string" || !modelID || modelID.length > 256) return
  return { providerID, modelID }
}

function readTurn(value: unknown): SideTurn[] {
  if (!record(value)) return []
  const question = text(value.question, SIDE_TEXT_LIMIT)
  if (!question.trim()) return []
  const selection = text(value.selection, SIDE_TEXT_LIMIT) || undefined
  const answer = text(value.answer, ANSWER_LIMIT)
  // Only the request's original owner may continue a stream. On reload, keep partial text for review.
  const status = value.status === "running" ? "stopped" : value.status
  if (status !== "done" && status !== "stopped" && status !== "error") return []
  const error =
    status === "error" && typeof value.error === "string" && errors.has(value.error) ? value.error : undefined
  return [{ question, selection, answer, status, error }]
}

function hasContent(thread: SideThread) {
  return !!(thread.messages.length || thread.draft.trim() || thread.selection?.trim())
}

function read(key: string) {
  const threads: SideThread[] = []
  let current: string | undefined
  try {
    const saved: unknown = JSON.parse(readDraftValue(key) || "null")
    if (record(saved) && Array.isArray(saved.threads)) {
      for (const item of saved.threads.slice(0, SIDE_THREAD_LIMIT)) {
        if (!record(item) || !Array.isArray(item.messages)) continue
        const id = text(item.id, 128)
        if (!id || threads.some((thread) => thread.id === id)) continue
        const thread: SideThread = {
          id,
          title: text(item.title, 80),
          updated: typeof item.updated === "number" ? item.updated : 0,
          archived: item.archived === true,
          unread: item.unread === true,
          model: model(item.model),
          variant: text(item.variant, 256) || undefined,
          soul: text(item.soul, 256) || undefined,
          companionID: text(item.companionID, 256) || undefined,
          context: text(item.context, CONTEXT_LIMIT),
          includeContext: item.includeContext === true,
          draft: text(item.draft, SIDE_TEXT_LIMIT),
          selection: text(item.selection, SIDE_TEXT_LIMIT) || undefined,
          messages: item.messages.slice(-TURN_LIMIT).flatMap(readTurn),
        }
        if (!hasContent(thread)) continue
        threads.push(thread)
        if (thread.id === saved.current && !thread.archived) current = id
      }
    }
  } catch {
    // Damaged local history must not block the main reader.
  }
  return { threads, current: current ?? threads.find((thread) => !thread.archived)?.id }
}

function history(messages: SideTurn[]) {
  const pairs: { question: string; answer: string }[] = []
  let remaining = 24_000
  for (let i = messages.length - 1; i >= 0 && pairs.length < 8; i--) {
    const { question, answer, status } = messages[i]
    if (status !== "done" || !answer.trim()) continue
    remaining -= question.length + answer.length
    if (remaining < 0) break
    pairs.unshift({ question, answer })
  }
  return pairs
}

// Only in-flight discussions outlive a reader. The shell owns cancellation, not the route.
export type BackgroundReply = { started: number; model?: string; stop(): void }
const live = new WeakMap<OpencodeClient, {
  active: Map<string, ReturnType<typeof discussion>>
  refresh(): void
}>()

export function stopSideChats(client: OpencodeClient, sessionID?: string) {
  const pool = live.get(client)
  if (!pool) return
  for (const chat of pool.active.values()) if (!sessionID || chat.sessionID === sessionID) chat.stopAll()
}

export function watchSideChats(
  client: OpencodeClient, source: WorkspaceEventSource, publish: (running: BackgroundReply[]) => void,
) {
  const active = new Map<string, ReturnType<typeof discussion>>()
  live.set(client, { active, refresh: () => publish([...active.values()].flatMap((chat) => chat.background())) })
  const leave = () => stopSideChats(client)
  const identity = onIdentityChanged(leave)
  const unsubscribe = source.listenGlobal((event) => {
    if (event.type === "session.deleted") stopSideChats(client, event.properties.sessionID)
    if (event.type === "session.updated" && event.properties.info.time?.archived != null) stopSideChats(client, event.properties.info.id)
  }, () => {})
  window.addEventListener("pagehide", leave)
  onCleanup(() => {
    unsubscribe()
    identity()
    window.removeEventListener("pagehide", leave)
    leave()
    live.delete(client)
  })
}

export function modelLocked(thread: SideThread) {
  return thread.messages.some((turn) => turn.status !== "error" || !!turn.answer)
}

export type SideChat = ReturnType<typeof createSideChat>

export function createSideChat(config: Config) {
  const { client, directory, mode, serverKey, sessionID } = config
  const key = `RedSpace.gui-v2.side-chat.v1:${JSON.stringify([serverKey, pathKey(directory), mode, sessionID])}`
  const session = live.get(client)?.active.get(key) ?? discussion(key, config)
  session.attach(config)
  onCleanup(() => session.detach(config))
  return session.store
}

function discussion(key: string, initial: Config) {
  const { client, directory, mode, sessionID, companionID, soul } = initial
  let owner: Config | undefined
  const [state, set] = createStore({ ...read(key), visible: false, history: false, saved: true })
  const requests = new Map<string, AbortController>()
  const active = () => state.threads.find((thread) => thread.id === state.current)
  const canCreate = () => state.threads.length < SIDE_THREAD_LIMIT
  const context = (thread = active()) => {
    if (!thread?.includeContext || (mode === "chat" && thread.companionID !== companionID)) return ""
    return thread.context
  }
  let timer: ReturnType<typeof setTimeout> | undefined

  function save() {
    clearTimeout(timer)
    timer = undefined
    const threads = unwrap(state.threads)
      .filter(hasContent)
      .map((thread) => ({ ...thread, context: context(thread) }))
    const data = threads.length ? JSON.stringify({ threads, current: state.current }) : ""
    set("saved", writeDraftValue(key, data, "tracked"))
  }

  // Coalesce typing and streamed text. Checkpoint immediately at request boundaries.
  function schedule() {
    timer ??= setTimeout(save, 250)
  }

  function flush() {
    if (timer !== undefined) save()
  }

  function patch(id: string, value: Partial<SideThread>) {
    set("threads", (thread) => thread.id === id, value)
  }

  function edit(value: Partial<SideThread>, beforeSend = false) {
    const thread = active()
    if (!thread || (beforeSend && ("model" in value ? modelLocked(thread) : thread.messages.length))) return
    if (!thread.messages.length) {
      const draft = value.draft ?? thread.draft
      const selection = "selection" in value ? value.selection : thread.selection
      value.title = text(draft.trim() || selection?.trim(), 80)
    }
    patch(thread.id, { ...value, updated: Date.now() })
    if (beforeSend) save()
    else schedule()
  }

  function create(selection?: string) {
    if (!owner || !canCreate()) return false
    const thread: SideThread = {
      id: crypto.randomUUID(),
      title: text(selection?.trim(), 80),
      updated: Date.now(),
      archived: false,
      unread: false,
      model: model(owner.model()),
      variant: owner.variant?.(),
      soul: mode === "code" ? soul : undefined,
      companionID: mode === "chat" ? companionID : undefined,
      context: text(owner.context(), CONTEXT_LIMIT),
      includeContext: true,
      draft: "",
      selection: text(selection, SIDE_TEXT_LIMIT) || undefined,
      messages: [],
    }
    set({ threads: [thread, ...state.threads], current: thread.id, visible: true, history: false })
    if (thread.selection) save()
    return true
  }

  function select(id: string, restore = false) {
    const thread = state.threads.find((item) => item.id === id)
    if (!thread || (thread.archived && !restore)) return
    const changed = thread.archived || thread.unread || state.current !== id
    batch(() => {
      patch(id, { unread: false, archived: false })
      set({ current: id, visible: true, history: false })
    })
    if (changed) save()
  }

  function open(selection?: string) {
    if (selection?.trim()) return create(selection)
    if (state.current) select(state.current)
    else if (!create()) set("visible", true)
    return true
  }

  function hide() {
    set({ visible: false, history: false })
    flush()
  }

  function browse(open?: boolean) {
    if (open !== undefined && state.history !== open) {
      set("history", open)
      const thread = active()
      if (!open && state.visible && thread?.unread) select(thread.id)
    }
    return state.history
  }

  function finish(thread: SideThread, status: SideTurn["status"], error?: string) {
    requests.delete(thread.id)
    if (!requests.size) live.get(client)?.active.delete(key)
    if (!owner) live.get(client)?.refresh()
    batch(() => {
      set("threads", (t) => t.id === thread.id, "messages", thread.messages.length - 1, { status, error })
      patch(thread.id, {
        updated: Date.now(),
        unread: status !== "stopped" && (!state.visible || state.history || state.current !== thread.id),
      })
    })
    save()
  }

  function stop(id = state.current) {
    const thread = state.threads.find((item) => item.id === id)
    if (!thread || !requests.has(thread.id)) return
    requests.get(thread.id)?.abort()
    finish(thread, "stopped")
  }

  function close(id: string, archive: boolean) {
    const thread = state.threads.find((item) => item.id === id)
    if (!thread) return
    stop(id)
    batch(() => {
      if (archive && hasContent(thread)) patch(id, { archived: true, unread: false })
      else set("threads", (items) => items.filter((item) => item.id !== id))
      if (state.current === id) {
        const next = state.threads.find((item) => !item.archived)
        set("current", next?.id)
        if (next && state.visible && !state.history) patch(next.id, { unread: false })
      }
      if (!state.threads.length) set("visible", false)
    })
    save()
  }

  async function send(retry = false) {
    const thread = active()
    if (!owner || !thread?.model || requests.has(thread.id)) return
    const { id, model, messages } = thread
    const last = messages.at(-1)
    if (retry && last?.status !== "error" && last?.status !== "stopped") return
    const question = retry ? last!.question : thread.draft.trim()
    if (!question) return
    const selected = retry ? last!.selection : thread.selection
    const selection = selected?.trim() ? selected : undefined
    const turn: SideTurn = { question, selection, answer: "", status: "running" }
    const controller = new AbortController()
    const { signal } = controller
    requests.set(id, controller)
    live.get(client)?.active.set(key, session)
    const previous = (retry ? messages.slice(0, -1) : messages).slice(1 - TURN_LIMIT)
    const payload = {
      sessionID,
      directory,
      mode,
      model: {
        providerID: model.providerID,
        modelID: model.modelID,
        ...(thread.variant ? { variant: thread.variant } : {}),
      },
      ...(mode === "chat" ? { companionID: thread.companionID } : { soul: thread.soul }),
      context: context(thread) || undefined,
      selection,
      history: history(previous),
      question,
    }
    patch(id, {
      title: messages.length ? thread.title : text(question, 80),
      context: payload.context ?? "",
      messages: [...previous, turn],
      updated: Date.now(),
      ...(!retry && { draft: "", selection: undefined }),
    })
    save()

    try {
      const events = await client.session.sideChat(payload, {
        signal,
        headers: { Accept: "text/event-stream" },
        sseMaxRetryAttempts: SSE_MAX_RETRY_ATTEMPTS,
      })
      if (signal.aborted) return
      const index = thread.messages.length - 1
      for await (const event of events.stream) {
        if (signal.aborted) return
        if (event.type === "done") {
          if (!thread.messages[index].answer.trim()) return finish(thread, "error", "empty")
          return finish(thread, "done")
        }
        if (event.type === "error") {
          if (event.code === "cancelled") return finish(thread, "stopped")
          return finish(thread, "error", errors.has(event.code) ? event.code : "failed")
        }
        if (event.type !== "delta" || typeof event.text !== "string") break
        const answer = thread.messages[index].answer + event.text
        if (answer.length > ANSWER_LIMIT) {
          controller.abort()
          return finish(thread, "error", "limit")
        }
        set("threads", (item) => item.id === id, "messages", index, "answer", answer)
        schedule()
      }
    } catch {
      // Never expose raw provider errors or replay on transport failure.
    }
    // The generated client also ends the iterator on network errors. Only "done" is success.
    if (requests.get(id) === controller) {
      controller.abort()
      finish(thread, "error", "failed")
    }
  }

  function stopAll() {
    for (const id of requests.keys()) stop(id)
  }

  const store = {
    directory,
    open,
    hide,
    toggle: () => (state.visible ? hide() : open()),
    visible: () => state.visible,
    history: browse,
    saved: () => state.saved,
    running: () => state.threads.filter((item) => item.messages.at(-1)?.status === "running").length,
    unread: () => state.threads.filter((item) => item.unread && !item.archived).length,
    threads: () => state.threads,
    active,
    select: (id: string) => select(id),
    create,
    canCreate,
    archive: (id: string) => close(id, true),
    restore: (id: string) => select(id, true),
    remove: (id: string) => close(id, false),
    setModel: (value: ModelSelection, variant?: string) => edit({ model: model(value), variant }, true),
    setPersona: (value?: string) =>
      edit(mode === "chat" ? { companionID: value || companionID } : { soul: value || soul }, true),
    context: () => context(),
    enableContext: (value: boolean) => edit({ includeContext: value }, true),
    setSelection: (value: string) => edit({ selection: text(value, SIDE_TEXT_LIMIT) }),
    clearSelection: () => edit({ selection: undefined }),
    draft: (value: string) => edit({ draft: text(value, SIDE_TEXT_LIMIT) }),
    send: () => send(),
    retry: () => send(true),
    stop,
  }
  const session = {
    sessionID, store, stopAll,
    background(): BackgroundReply[] {
      if (owner) return []
      return [...requests].map(([id, controller]) => {
        const thread = state.threads.find((thread) => thread.id === id)!
        return {
          started: thread.updated, model: thread.model?.modelID,
          stop: () => { if (requests.get(id) === controller) stop(id) },
        }
      })
    },
    attach(config: Config) {
      owner = config
      if (requests.size) live.get(client)?.refresh()
      window.addEventListener("pagehide", flush)
    },
    detach(config: Config) {
      if (owner !== config) return
      owner = undefined
      window.removeEventListener("pagehide", flush)
      hide()
      if (!live.has(client)) stopAll()
      else if (requests.size) live.get(client)?.refresh()
    },
  }
  return session
}
