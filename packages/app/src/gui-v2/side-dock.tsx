import { workspaceFocus, type WorkspaceFocus } from "@redcode-ai/core/util/workspace-focus"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createContext, createEffect, createMemo, createSignal, For, on, onCleanup, onMount, Show, untrack, type JSX } from "solid-js"
import { createStore } from "solid-js/store"
import { CompanionAvatar } from "./companion-actions"
import { GroupChatPanel, groupTitle } from "./group-chat"
import type { GroupChat } from "./group-chat-store"
import type { WorkspaceEntry } from "./workspace-sessions"
import { SIDE_TEXT_LIMIT, type BackgroundReply, type SideChat } from "./side-chat-store"
import { sideChatT as t } from "./side-chat.strings"
import { guiV2Locale } from "./strings"
import "./side-dock.css"

const zh = guiV2Locale === "zh"
type Pane = "daily" | "temporary"
export type QuoteTarget = { label: string; insert: (text: string, file?: File) => boolean }
type Editor = { directory?: string; insert: QuoteTarget["insert"]; focus: () => void }
type Workspace = Editor & {
  view: () => Pick<WorkspaceFocus, "sessionID" | "title" | "partner" | "activity">
  temporary?: { store: SideChat; render: () => JSX.Element }
}

// The shell owns the layout. Each reader keeps its own draft, threads and requests.
export function createSideDock(
  recipient: () => WorkspaceEntry | undefined,
  preserve: (change: () => void) => void,
  selection: () => WorkspaceFocus | undefined,
  group: () => GroupChat | undefined,
) {
  const [workspace, setWorkspace] = createSignal<Workspace>()
  const [daily, setDaily] = createSignal<Editor>()
  const [state, set] = createStore({
    open: false, split: false, active: "daily" as Pane, wide: false, narrow: false, notice: "",
  })
  const name = () => recipient()?.title
  // A new quote recipient re-registers the workspace editor, not the discussion.
  const temporary = createMemo(() => workspace()?.temporary, undefined, {
    equals: (a, b) => a?.store === b?.store,
  })
  const store = () => group() ? undefined : temporary()?.store
  let pending: { text: string; file?: File; directory?: string }[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))

  function notice(message: string) {
    clearTimeout(timer)
    set("notice", message)
    timer = setTimeout(() => set("notice", ""), 2600)
  }

  let last: { store: SideChat; id: string; recipient?: string } | undefined
  let lastGroup = false
  let splitGroup = false
  createEffect(on(group, () => {
    lastGroup = false
    splitGroup = false
  }))
  // A narrow layout can hide a pane without changing the user's split preference.
  let preferred: { store: SideChat; id: string } | undefined
  function restoreSplit() {
    if (group()) {
      if (state.open && state.wide && splitGroup) set("split", true)
      return
    }
    const chat = store()
    if (!state.open || !state.wide || state.split || !chat || preferred?.store !== chat) return
    if (!chat.threads().some((thread) => thread.id === preferred?.id && !thread.archived)) {
      preferred = undefined
      return
    }
    if (chat.visible() || chat.open()) set("split", true)
  }

  function resume() {
    if (group() && lastGroup) return show("temporary")
    const chat = store()
    const thread = chat?.active()
    const restore = last && chat === last.store && last.recipient === recipient()?.id &&
      thread && !thread.archived && last.id === thread.id
    return show(restore ? "temporary" : "daily")
  }

  function close() {
    lastGroup = state.active === "temporary" && !!group()
    const chat = store()
    const thread = chat?.active()
    last = state.active === "temporary" && chat && thread
      ? { store: chat, id: thread.id, recipient: recipient()?.id }
      : undefined
    pending = []
    preserve(() => {
      if (store()?.visible()) store()?.hide()
      set({ open: false, split: false, active: "daily" })
    })
  }

  function show(pane: Pane, text?: string) {
    const chat = store()
    const room = group()
    if (pane === "temporary" && room) {
      if (text && !room.quote(text)) {
        notice(zh ? "草稿放不下这段引用，请选短一些。" : "Select a shorter passage to fit the draft.")
        return false
      }
      if (text) queueMicrotask(() => document.querySelector<HTMLTextAreaElement>('.group-chat textarea')?.focus())
    } else if (pane === "temporary") {
      if (!chat) return false
      if (text && text.length > SIDE_TEXT_LIMIT) {
        notice(t("selectionTooLong"))
        return false
      }
      if ((text || !chat.visible()) && !chat.open(text)) {
        notice(t("limit"))
        return false
      }
    } else if (!state.split && chat?.visible()) chat.hide()
    preserve(() => {
      set({ open: true, active: pane })
      restoreSplit()
    })
    return true
  }

  function merge() {
    if (state.active === "daily") store()?.hide()
    set("split", false)
  }

  function toggleSplit() {
    preserve(() => {
      const chat = store()
      if (state.split) {
        preferred = undefined
        splitGroup = false
        merge()
      } else if (state.wide && group()) {
        splitGroup = true
        set("split", true)
      } else if (state.wide && chat && (chat.visible() || chat.open())) {
        const thread = chat.active()
        if (thread) preferred = { store: chat, id: thread.id }
        set("split", true)
      }
    })
  }

  // Archiving the last empty tab, Escape and changing workspace can all remove the temporary panel.
  createEffect(() => {
    if (!group() && !store()?.visible()) set({ split: false, active: "daily" })
  })

  function insert(editor: Editor, text: string, file?: File) {
    if (editor.insert(text, file)) return true
    notice(zh ? "草稿暂时无法编辑" : "Draft unavailable")
    return false
  }

  // Bind the recipient before an async quote or the first reader load.
  const changed = zh ? "日常伙伴已切换，未投递" : "Daily recipient changed"
  const toDaily = (directory = recipient()?.directory): QuoteTarget => ({
    label: zh ? `引用给${name()}` : `Quote to ${name()}`,
    insert(text, file) {
      const target = recipient()
      if (target && directory !== target.directory) {
        notice(changed)
        return false
      }
      if (target) show("daily")
      const editor = daily()
      if (editor && (!directory || editor.directory === directory)) return insert(editor, text, file)
      // The first quote may open the dock before today's conversation has loaded.
      pending.push({ text, file, directory })
      return true
    },
  })
  const toWorkspace: QuoteTarget = {
    label: zh ? "引用到工作区" : "Quote to workspace",
    insert(text) {
      const editor = workspace()
      if (!editor || !insert(editor, text)) return false
      if (state.narrow) {
        close()
        editor.focus()
      }
      return true
    },
  }

  return {
    state, name, recipient, workspace, temporary, group, store, show, resume, close, toggleSplit, toDaily, toWorkspace, notice,
    focus() {
      const target = selection()
      if (!target) return
      const view = workspace()?.view()
      // The route can change while the previous reader is still mounted.
      if (!view || !target.sessionID || view.sessionID !== target.sessionID) return workspaceFocus(target)
      return workspaceFocus({ ...target, ...view, title: target.title || view.title })
    },
    resize(width: number) {
      set({ wide: width >= 1180, narrow: width < 740 })
      if (!state.wide && state.split) merge()
      else restoreSplit()
    },
    activate(pane: Pane) {
      if (state.split) set("active", pane)
    },
    registerWorkspace(editor: Workspace) {
      setWorkspace(editor)
      onCleanup(() => setWorkspace((value) => value === editor ? undefined : value))
    },
    registerDaily(editor: Editor) {
      setDaily(editor)
      untrack(() => {
        for (const item of pending) {
          if (item.directory && item.directory !== editor.directory) notice(changed)
          else insert(editor, item.text, item.file)
        }
        pending = []
      })
      onCleanup(() => setDaily((value) => value === editor ? undefined : value))
    },
  }
}

export const SideDock = createContext<ReturnType<typeof createSideDock>>()

export function BackgroundSideChats(props: { replies: BackgroundReply[] }) {
  const label = zh ? "后台侧聊" : "Background side chats"
  let dialog!: HTMLDialogElement
  return <Show when={props.replies.length}>
    <button class="gui-v2-button" type="button" data-action="background-chats" aria-haspopup="dialog"
      aria-label={label + " " + props.replies.length} onClick={() => dialog.showModal()}>
      <Icon name="speech-bubble" size="small" /> {props.replies.length}
    </button>
    <dialog class="gui-v2-side-inbox" ref={dialog} aria-label={label}>
      <header>{label} · {t("running")}
        <button type="button" class="gui-v2-button" onClick={() => dialog.close()}>{zh ? "关闭" : "Close"}</button>
      </header>
      <For each={props.replies}>{(reply) => (
        <button type="button" class="gui-v2-button" data-action="stop-background-chat" onClick={reply.stop}>
          {new Date(reply.started).toLocaleTimeString()} · {reply.model} · {t("stop")}
        </button>
      )}</For>
    </dialog>
  </Show>
}

export function SideInbox(props: { dock: ReturnType<typeof createSideDock> }) {
  const group = props.dock.group
  const store = props.dock.store
  const unread = () => !!store()?.unread()
  const targets = createMemo(() => store()?.threads().filter((item) => !item.archived &&
    (unread() ? item.unread : item.messages.at(-1)?.status === "running")) ?? [])
  const label = () => t(unread() ? "unread" : "running")
  let dialog!: HTMLDialogElement
  function visit(id: string) {
    if (!targets().some((item) => item.id === id)) return
    dialog.close()
    store()?.select(id)
    props.dock.show("temporary")
  }
  return <Show when={group()} fallback={<Show when={targets().length}>
    <button type="button" data-action="dock-inbox" aria-label={label() + " " + targets().length}
      onClick={() => targets().length === 1 ? visit(targets()[0].id) : dialog.showModal()}>
      <SideBadge store={store()} />
    </button>
    <dialog class="gui-v2-side-inbox" ref={dialog} aria-label={label()}>
      <header>{label()} · {targets().length}
        <button type="button" class="gui-v2-button" onClick={() => dialog.close()}>{zh ? "关闭" : "Close"}</button>
      </header>
      <For each={targets()}>{(thread) => <button type="button" class="gui-v2-button" onClick={() => visit(thread.id)}>
        {thread.title || (zh ? "临时讨论" : "Temporary chat")}
      </button>}</For>
    </dialog>
  </Show>}>
    {room => <Show when={!props.dock.state.open || (!props.dock.state.split && props.dock.state.active === "daily")}>
      <Show when={room().state.running !== undefined || room().state.unread}>
        <button type="button" data-action="group-inbox" aria-label={groupTitle}
          data-v2-tooltip={groupTitle} onClick={() => props.dock.show("temporary")}>
          <span class="side-dock-badge" data-unread={!!room().state.unread}>{room().state.unread || "…"}</span>
        </button>
      </Show>
    </Show>}
  </Show>
}

function SideBadge(props: { store?: SideChat }) {
  const count = () => props.store?.unread() || props.store?.running()
  return (
    <Show when={count()}>
      <span class="side-dock-badge" data-unread={!!props.store?.unread()}
        aria-label={t(props.store?.unread() ? "unread" : "running") + " " + count()}>{count()}</span>
    </Show>
  )
}

export function SideDockPanel(props: {
  dock: ReturnType<typeof createSideDock>
  client: OpencodeClient
  companions: readonly WorkspaceEntry[]
  onSelect: (id: string) => void
  children: JSX.Element
}) {
  const { dock } = props
  const { state } = dock
  let root!: HTMLElement
  onMount(() => {
    const parent = root.parentElement!
    dock.resize(parent.clientWidth)
    if (props.companions.length > 2) {
      root.querySelector('[data-dock-companion-id][aria-pressed="true"]')?.scrollIntoView({ block: "nearest" })
    }
    if (typeof ResizeObserver === "undefined") return
    const observer = new ResizeObserver(([entry]) => dock.resize(entry.contentRect.width))
    observer.observe(parent)
    onCleanup(() => observer.disconnect())
  })
  // Mount on the first visit, then keep the same reader through tab switches.
  const visited = createMemo((opened) => opened || state.split || state.active === "daily", false)
  const tabs = createMemo(() => dock.store()?.threads().filter((item) => !item.archived).length ?? 0)
  const label = () => state.split ? (zh ? "合并" : "Merge") : (zh ? "拆开" : "Split")
  const title = () => !state.wide ? (zh ? "拉宽窗口后可并排显示" : "Widen the window to split") :
    state.split ? (zh ? "合并到当前标签" : "Merge into active tab") : (zh ? "并排显示两个侧聊" : "Show both side by side")
  function select(pane: Pane) {
    if (!dock.show(pane)) return
    root.querySelector<HTMLTextAreaElement>(pane === "daily" ? '[data-slot="draft"]' : '[data-slot="side-chat-input"]')
      ?.focus({ preventScroll: true })
  }
  return (
    <aside ref={root} id="daily-dock" class="daily-dock" data-split={state.split || undefined} aria-label={t("title")}>
      <div class="side-dock-frame">
        <header class="side-dock-bar">
          <div class="side-dock-tabs" role="group" aria-label={t("title")}>
            <div class="side-dock-people">
              <For each={props.companions}>{(person) => (
                <button type="button" data-action="dock-daily" data-dock-companion-id={person.id}
                  aria-pressed={(state.split || state.active === "daily") && person.id === dock.recipient()?.id}
                  aria-controls="dock-daily" data-v2-tooltip={`${person.title} · ${person.id}`}
                  onClick={() => {
                    props.onSelect(person.id)
                    select("daily")
                  }}>
                  <CompanionAvatar client={props.client} companionID={person.id} soulID={person.detail} name={person.title} />
                  <span>{person.title}</span>
                </button>
              )}</For>
            </div>
            <Show when={dock.group()} fallback={<button type="button" data-action="dock-temporary" aria-pressed={state.active === "temporary"}
              aria-controls="dock-temporary" aria-disabled={!dock.store()}
              data-v2-tooltip={!dock.store() ? (zh ? "在工作区会话中开启临时讨论" : "Open a workspace session first") : undefined}
              onClick={() => dock.store() && select("temporary")}>
              <Icon name="prompt" /><span>{zh ? "临时讨论" : "Temporary"}</span>
              <Show when={tabs() > 1 && !dock.store()?.unread() && !dock.store()?.running()}
                fallback={<SideBadge store={dock.store()} />}>
                <span class="side-dock-count">{tabs()}</span>
              </Show>
            </button>}>
              {room => <button type="button" data-action="dock-group" aria-label={groupTitle} data-v2-tooltip={groupTitle}
                aria-pressed={state.split || state.active === "temporary"} aria-controls="dock-temporary" onClick={() => select("temporary")}>
                <Icon name="prompt" /><span>{groupTitle}</span>
                <Show when={room().state.unread}><span class="side-dock-badge" data-unread>{room().state.unread}</span></Show>
              </button>}
            </Show>
          </div>
          <Show when={dock.group() || dock.store()}>
            <button type="button" data-action="dock-split" aria-pressed={state.split} aria-disabled={!state.wide}
              aria-label={label()} data-v2-tooltip={title()} onClick={dock.toggleSplit}>
              <svg width="17" height="17" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                <rect x="2" y="3" width="16" height="14" rx="3" />
                <path d={state.split ? "M5 8l2 2-2 2m10-4-2 2 2 2" : "M10 3v14"} />
              </svg>
              <span>{label()}</span>
            </button>
          </Show>
          <button type="button" data-action="dock-close" aria-label={t("collapse")} data-v2-tooltip={t("collapse")} onClick={() => {
            dock.close()
            document.querySelector<HTMLButtonElement>('[data-action="daily-toggle"]')?.focus({ preventScroll: true })
          }}>
            <Icon name="close" />
          </button>
        </header>
        <div id="dock-daily" class="side-dock-body" hidden={!state.split && state.active !== "daily"}
          onFocusIn={() => dock.activate("daily")} onPointerDown={() => dock.activate("daily")}>
          <Show when={visited()}>{props.children}</Show>
          <Show when={!dock.recipient()}>
            <p class="side-dock-choose">{zh ? "请选择日常伙伴" : "Choose a daily companion"}</p>
          </Show>
        </div>
        <div id="dock-temporary" class="side-dock-body" hidden={!state.split && state.active !== "temporary"}
          onFocusIn={() => dock.activate("temporary")} onPointerDown={() => dock.activate("temporary")}>
          <Show when={dock.group()} keyed fallback={
            <Show when={dock.temporary()} keyed>{panel => <Show when={panel.store.visible()}>{panel.render()}</Show>}</Show>
          }>
            {room => <Show when={state.split || state.active === "temporary"}>
              <GroupChatPanel room={room} client={props.client} notice={dock.notice} />
            </Show>}
          </Show>
        </div>
      </div>
    </aside>
  )
}
