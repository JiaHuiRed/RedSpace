import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { onIdentityChanged } from "./account-change"
import { readDraftValue, writeDraftValue } from "./draft-storage"
import { appendSideChatQuote } from "./side-chat-context"
import type { ModelSelection } from "./session-model"
import { guiV2Locale } from "./strings"
import type { WorkspaceEntry } from "./workspace-sessions"

type Model = ModelSelection & { variant?: string }
type Seat = 0 | 1
type Sender = Seat | -1
export type GroupMessage = { id: string; from: Sender; text: string; time: number }
export type GroupMemory = GroupMessage & { from: Seat; diary?: "saving" | "saved" | "failed" }
export type GroupChat = ReturnType<typeof createGroupChat>
export const GROUP_LIMIT = 4000
export const GROUP_PINS = 8
const HISTORY = 512
const MEMORIES = 128
const other = (seat: Seat) => seat === 0 ? 1 : 0

function messages(value: unknown, limit: number, length: number): GroupMessage[] {
  if (!Array.isArray(value)) return []
  return value.slice(-limit).filter(item => item && typeof item.id === "string" && item.id.length <= 64 &&
    [-1, 0, 1].includes(item.from) && typeof item.text === "string" && item.text.trim() &&
    item.text.length <= length && Number.isFinite(item.time))
}

function read(key: string) {
  const empty = {
    lines: [] as GroupMessage[], pins: [] as GroupMessage[], start: "", models: [] as (Model | undefined)[],
    memories: [] as GroupMemory[], direct: true, diary: true,
  }
  try {
    const raw = JSON.parse(readDraftValue(key) || "null")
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
    return { lines: messages(raw.lines, HISTORY, GROUP_LIMIT), pins: messages(raw.pins, GROUP_PINS, 512),
      start: typeof raw.start === "string" ? raw.start : "", models, memories,
      direct: raw.direct !== false, diary: raw.diary !== false }
  } catch {
    return empty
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
  if (lines.length - index <= 64 && lines.slice(index).reduce((n, line) => n + line.text.length, 0) <= 24_000) return index
  let first = lines.length
  let left = 12_000
  while (first && lines.length - first < 36 && lines[first - 1].text.length <= left) left -= lines[--first].text.length
  return first
}

// The shell owns this room, independently of either reader, project or dock lifetime.
export function createGroupChat(client: OpencodeClient, server: string, people: readonly WorkspaceEntry[]) {
  const pair = people.slice().sort((a, b) => a.id < b.id ? -1 : 1)
  const key = "RedSpace.gui-v2.group.v1:" + JSON.stringify([server, ...pair.map(p => [p.id, p.directory, p.companionCreatedAt])])
  const draftKey = key + ":draft"
  const [state, set] = createStore({
    ...read(key),
    draft: readDraftValue(draftKey).slice(0, GROUP_LIMIT),
    saved: true,
    draftSaved: true,
    unread: 0,
    running: undefined as Seat | undefined,
    failed: undefined as Seat | undefined,
    passed: false,
  })
  let active: AbortController | undefined
  let visible = false
  let disposed = false
  const name = (from: Sender) => from === -1 ? (guiV2Locale === "zh" ? "你" : "You") : pair[from].title
  const ready = () => !!state.models[0] && !!state.models[1]
  function save() {
    const { lines, pins, models, start, memories, direct, diary } = state
    set("saved", writeDraftValue(key, JSON.stringify({ lines, pins, models, start, memories, direct, diary }), true))
  }
  function draft(value: string) {
    if (value.length > GROUP_LIMIT) return false
    set("draft", value)
    set("draftSaved", writeDraftValue(draftKey, value, true))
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
  async function remember(id: string) {
    const entry = state.memories.find(m => m.id === id)
    if (disposed || !entry || entry.diary === "saving" || entry.diary === "saved") return
    set("memories", m => m.id === id, "diary", "saving")
    save()
    const owner = members(entry.from)
    const saved = owner.profiles && await client.experimental.groupMemory({
      ...owner, messageID: id, text: entry.text,
    }, { throwOnError: true }).then(r => r.data?.saved === true).catch(() => false)
    if (disposed) return
    set("memories", m => m.id === id, "diary", saved ? "saved" : "failed")
    save()
  }
  function append(from: Sender, text: string, note?: { text: string; personal: boolean }) {
    const item = { id: crypto.randomUUID(), from, text, time: Date.now() }
    const lines = [...state.lines, item].slice(-HISTORY)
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
  const unsubscribe = onIdentityChanged(stop)
  window.addEventListener("pagehide", stop)
  onCleanup(() => {
    disposed = true
    unsubscribe()
    window.removeEventListener("pagehide", stop)
    stop()
  })

  async function run(first: Seat, occasion: "open" | "answer" | "chat", limit: number) {
    stop()
    const controller = active = new AbortController()
    const { signal } = controller
    set({ failed: undefined, passed: false })
    let seat = first
    try {
      for (let step = 0; step < limit && !signal.aborted; step++) {
        const model = state.models[seat]
        if (!model) break
        set("running", seat)
        const project = (m: GroupMessage) => ({
          speaker: (m.from === -1 ? "human" : m.from === seat ? "self" : "peer") as "human" | "self" | "peer",
          text: m.text,
        })
        const { data } = await client.experimental.groupChat({
          ...members(seat), model, direct: state.direct,
          memories: recall(state.memories, state.lines.at(-1)?.text.slice(0, 512) ?? "").map(project),
          history: state.lines.slice(windowStart(state.lines, state.start)).map(project),
          pins: state.pins.map(project), language: guiV2Locale, occasion: step ? "chat" : occasion,
        }, { signal, throwOnError: true })
        // A late response after Stop, an interjection or an account switch must never start the next call.
        if (signal.aborted) return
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
      if (!signal.aborted) set("failed", seat)
    } finally {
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
    state, pair, name, ready, draft, stop, remember,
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
        const text = line.text.length <= 512 ? line.text : line.text.slice(0, 511).replace(/[\uD800-\uDBFF]$/, "") + "…"
        set("pins", state.pins.length, { ...line, text })
      } else return false
      save()
      return true
    },
    send() {
      const text = state.draft.trim()
      if (disposed || !ready() || !text) return
      const mentions = ([0, 1] as const).filter(i => text.startsWith("@" + pair[i].title))
      const mention = mentions.sort((a, b) => pair[b].title.length - pair[a].title.length)[0]
      const seat = mention ?? state.running ?? next()
      stop()
      append(-1, text)
      draft("")
      return run(seat, "answer", 2)
    },
    chat() {
      if (!disposed && !active && ready()) return run(next(), "open", 6)
    },
    retry() {
      if (!disposed && !active && ready() && state.failed !== undefined)
        return run(state.failed, state.lines.at(-1)?.from === -1 ? "answer" : "chat", 1)
    },
  }
}
