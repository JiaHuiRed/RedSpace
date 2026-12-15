import { createEffect, createMemo, For, on, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { guiV2Locale, type GuiV2Locale } from "./strings"
import { workspaceAssistant } from "./workspace-settings-profile"
import { codeSoulRoster } from "./code-soul-roster"
import { soulRoster, type SoulRosterClient } from "./soul-roster"
import "./session-soul.css"

/**
 * GUI V2 Code Soul picker.
 *
 * Core/SDK contract (261205):
 * - `soul.list` returns the Code roster only: companion Souls live in their own
 *   archive and never appear here, so this picker never reads `companion.list`.
 * - `soul.list` returns summaries only; `Session.create.body.soul` is optional.
 * - A session's Soul is pinned when it is created. There is no `setSoul`/session soul
 *   mutation route, so an existing session is read-only here.
 * - Code drafts can resolve a concrete Soul from the roster and the last selection.
 *   Locked sessions always show the identity stored on the session.
 * - A draft may still hold a Soul that is no longer in the roster (deleted). When the
 *   roster is empty, the "Server default" row stays reachable so the stale choice can
 *   be cleared explicitly; the unavailable note remains until the user clears it, and
 *   a locked session never gets that path.
 *
 * Draft mode (no `sessionID`) is local only: `onChange` is a synchronous host write and
 * the host passes the resulting `current` to the first `session.create`. This component
 * never creates a session and never sends a prompt.
 *
 * Display contract: root `[data-component="session-soul"]` / `[data-soul-mode]` /
 * `[data-soul-current]`; trigger `[data-action="choose-soul"]`; options `[data-soul-id]`;
 * default row `[data-soul-default]`; locked body `[data-slot="soul-locked"]`.
 */
export type SessionSoulSummary = {
  id: string
  name: string
  displayName: string
  commitPrefix: string
  avatar?: string
  avatarID?: string
  description?: string
}

export type SessionSoulClient = SoulRosterClient

export type SessionSoulProps = {
  client: SessionSoulClient
  /** Existing session id. When set, its pinned Soul is shown read-only. */
  sessionID?: string
  /** Draft selection, or the stored `session.soul` for an existing session. */
  current?: string
  /** Undefined until the settings bridge has restored the last selection. */
  preferredSoul?: () => string | undefined
  sideChat?: {
    locked: boolean
    title?: string
    parent: string
    parentID?: string
    companions?: (signal: AbortSignal) => Promise<SessionSoulSummary[]>
  }
  onChange?: (soulID: string | undefined, persistDraft?: boolean) => void
}

type Copy = {
  label: string
  title: string
  listLabel: string
  defaultLabel: string
  draftHint: string
  locked: string
  lockedUnbound: string
  lockedMissing: string
  unbound: string
  empty: string
  resolving: string
  loading: string
  loadError: string
  retry: string
  unavailable: string
  changeFailed: string
}

const COPY: Record<GuiV2Locale, Copy> = {
  en: {
    label: "Soul",
    title: "Choose Soul",
    listLabel: "Available Souls",
    defaultLabel: "Server default",
    draftHint: "Written when the first message creates the session.",
    locked: "A session pins its Soul when it is created. This session already has one, so it cannot be changed here.",
    lockedUnbound: "This session was created without a Soul. A Soul can only be bound when a session is created.",
    lockedMissing: "The pinned Soul is no longer in the registry. The session keeps its original identity.",
    unbound: "No Soul",
    empty: "No Soul identities are available for Code sessions.",
    resolving: "Resolving…",
    loading: "Loading Souls…",
    loadError: "Couldn't load the Soul list.",
    retry: "Retry",
    unavailable: "This Soul is no longer in the Soul list. Choose another identity.",
    changeFailed: "Couldn't apply this Soul. Kept the previous selection.",
  },
  zh: {
    label: "Soul",
    title: "选择 Soul",
    listLabel: "可用 Soul",
    defaultLabel: "服务端默认",
    draftHint: "首次发送创建会话时写入。",
    locked: "Soul 在会话创建时固定，已有会话不能在这里更改。",
    lockedUnbound: "该会话创建时没有绑定 Soul；Soul 只能在创建会话时绑定。",
    lockedMissing: "固定的 Soul 已不在注册表中；会话保留原身份。",
    unbound: "未绑定 Soul",
    empty: "当前没有可用于 Code 会话的 Soul。",
    resolving: "解析中…",
    loading: "正在加载 Soul…",
    loadError: "未能加载 Soul 列表。",
    retry: "重试",
    unavailable: "这个 Soul 已不在 Soul 列表中，请重新选择。",
    changeFailed: "未能应用这个 Soul，已保留原选择。",
  },
}

type LoadState = { status: "idle" | "loading" | "error" } | { status: "ready"; souls: SessionSoulSummary[] }

let popupCounter = 0

export function SessionSoul(props: SessionSoulProps) {
  const copy = COPY[guiV2Locale]
  const title = () => props.sideChat?.title ?? copy.title
  const controller = new AbortController()
  const popupID = `gui-v2-soul-${++popupCounter}`
  const locked = () => props.sessionID !== undefined
  const roster = () => soulRoster(props.client)
  const cached = (): LoadState | undefined => {
    if (props.sideChat?.companions) return
    const souls = roster().souls.peek()
    if (souls) return { status: "ready", souls }
  }
  const [state, setState] = createStore<{
    open: boolean
    load: LoadState
    changeError?: string
  }>({ open: false, load: cached() ?? { status: "idle" } })

  let root: HTMLDivElement | undefined
  let trigger: HTMLButtonElement | undefined
  let popup: HTMLDivElement | undefined
  let loadGeneration = 0
  let pending = false
  let disposed = false

  function ready() {
    const load = state.load
    return load.status === "ready" ? load : undefined
  }

  const allSouls = () => ready()?.souls ?? []
  const eligible = createMemo(() => {
    const load = ready()
    if (!load) return []
    return codeSoulRoster(load.souls)
  })
  createEffect(() => {
    const preferred = props.preferredSoul?.()
    if (preferred === undefined || locked() || props.current) return
    const roster = eligible()
    const next = roster.find((soul) => soul.id === preferred) ?? roster[0]
    if (next) props.onChange?.(next.id, false)
  })
  const currentSoul = createMemo(() => {
    const id = props.current
    return id ? allSouls().find((soul) => soul.id === id) : undefined
  })
  const unavailable = createMemo(() => {
    const id = props.current
    if (!id || !ready()) return false
    return locked() ? !allSouls().some((soul) => soul.id === id) : !eligible().some((soul) => soul.id === id)
  })
  const displayName = () => {
    const soul = currentSoul()
    if (soul) return soul.displayName || soul.name || soul.id
    if (props.current) return props.current
    if (props.sideChat) return props.sideChat.parent
    if (locked()) return copy.unbound
    if (state.load.status === "ready" && eligible().length === 0) return copy.unbound
    if (props.preferredSoul) return copy.resolving
    return copy.defaultLabel
  }

  async function load() {
    if (pending) return
    const scope = roster()
    if (ready() && (props.sideChat?.companions || scope.souls.fresh())) return
    const generation = ++loadGeneration
    pending = true
    if (!ready()) setState("load", { status: "loading" })

    try {
      const souls = props.sideChat?.companions
        ? await props.sideChat.companions(controller.signal)
        : await scope.souls.read()
      if (disposed || generation !== loadGeneration) return
      setState("load", { status: "ready", souls })
    } catch {
      if (disposed || generation !== loadGeneration) return
      setState("load", { status: "error" })
    } finally {
      if (generation === loadGeneration) pending = false
    }
  }

  function close(refocus = false) {
    if (state.open) setState("open", false)
    if (refocus) trigger?.focus({ preventScroll: true })
  }

  function toggle() {
    if (state.open) return close(true)
    setState("open", true)
    void load()
  }

  function optionElements() {
    return popup ? Array.from(popup.querySelectorAll<HTMLElement>('[role="option"]')) : []
  }

  function focusOption(target?: HTMLElement) {
    if (!target || !popup) return
    target.focus({ preventScroll: true })
    const item = target.getBoundingClientRect()
    const panel = popup.getBoundingClientRect()
    if (item.top < panel.top) popup.scrollTop -= panel.top - item.top + 6
    if (item.bottom > panel.bottom) popup.scrollTop += item.bottom - panel.bottom + 6
  }

  function focusInitial() {
    const options = optionElements()
    const target = options.find((element) => element.getAttribute("aria-selected") === "true") ?? options[0]
    focusOption(target)
  }

  function choose(next: string | undefined) {
    if (locked() || props.sideChat?.locked || !props.onChange) return
    if (next !== undefined && !eligible().some((soul) => soul.id === next)) return
    setState("changeError", undefined)
    try {
      props.onChange(next)
    } catch {
      // A synchronous local write normally cannot fail. If the host rejects it, keep the
      // previous selection visible instead of pretending the choice was applied.
      setState("changeError", copy.changeFailed)
      return
    }
    close(true)
  }

  function onListKeyDown(event: KeyboardEvent) {
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      return close(true)
    }
    const options = optionElements()
    if (!options.length) return
    if (event.key === "Enter" || event.key === " ") {
      const active = document.activeElement
      if (!(active instanceof HTMLElement) || !options.includes(active)) return
      // Buttons activate themselves on Enter/Space in real browsers. Handle it here so
      // the same path also works for synthesized keyboard events and never double-fires.
      event.preventDefault()
      active.click()
      return
    }
    const index = options.indexOf(document.activeElement as HTMLElement)
    let next: number | undefined
    if (event.key === "ArrowDown") next = index < 0 ? 0 : (index + 1) % options.length
    else if (event.key === "ArrowUp")
      next = index < 0 ? options.length - 1 : (index - 1 + options.length) % options.length
    else if (event.key === "Home") next = 0
    else if (event.key === "End") next = options.length - 1
    if (next === undefined) return
    event.preventDefault()
    focusOption(options[next])
  }

  createEffect(
    on([() => props.client, () => props.sessionID, () => roster().revision()], () => {
      // Cancel this view's interest, not the shared request another picker may need.
      loadGeneration++
      pending = false
      setState({ open: false, changeError: undefined, load: cached() ?? { status: "idle" } })
      void load()
    }),
  )

  createEffect(() => {
    if (!state.open) return
    if (props.sideChat?.locked) return close()
    const dismiss = (event: Event) => {
      if (event.target instanceof Node && root?.contains(event.target)) return
      close()
    }
    document.addEventListener("pointerdown", dismiss)
    document.addEventListener("focusin", dismiss)
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismiss)
      document.removeEventListener("focusin", dismiss)
    })
  })

  // Focus the selected option once the popup has content, including after an async load.
  createEffect(() => {
    if (!state.open || state.load.status !== "ready") return
    queueMicrotask(() => {
      if (disposed || !state.open || !popup) return
      if (document.activeElement && popup.contains(document.activeElement)) return
      focusInitial()
    })
  })

  onCleanup(() => {
    controller.abort()
    disposed = true
    loadGeneration++
  })

  return (
    <div
      ref={root}
      class="gui-v2-soul"
      data-component="session-soul"
      data-soul-mode={locked() ? "locked" : "draft"}
      data-soul-current={props.current ?? ""}
    >
      <button
        ref={trigger}
        type="button"
        class="gui-v2-soul-trigger"
        data-action={props.sideChat ? "side-chat-identity" : "choose-soul"}
        data-slot={props.sideChat ? "side-chat-identity" : undefined}
        disabled={props.sideChat?.locked}
        data-locked={locked() ? "" : undefined}
        aria-haspopup={locked() ? "dialog" : "listbox"}
        aria-expanded={state.open}
        aria-controls={state.open ? popupID : undefined}
        aria-label={`${title()}: ${displayName()}`}
        data-v2-tooltip={locked() ? copy.locked : title()}
        onClick={toggle}
        onKeyDown={(event) => {
          if (event.key === "Escape" && state.open) {
            event.preventDefault()
            return close(true)
          }
          if (event.key === "ArrowDown" && !state.open) {
            event.preventDefault()
            toggle()
          }
        }}
      >
        <Show when={!props.sideChat}>
          <span class="gui-v2-soul-kind">{copy.label}</span>
        </Show>
        <Show when={currentSoul()} fallback={<SoulMark fallback />}>
          {(soul) => <SoulMark soul={soul()} />}
        </Show>
        <span class="gui-v2-soul-name">{displayName()}</span>
        <Show when={locked()} fallback={<ChevronIcon />}>
          <LockIcon />
        </Show>
      </button>

      <Show when={state.open}>
        <div ref={popup} id={popupID} class="gui-v2-soul-popover" data-slot="soul-popover">
          <p class="gui-v2-soul-popover-title">{title()}</p>
          <Show
            when={!locked()}
            fallback={
              <div class="gui-v2-soul-locked" data-slot="soul-locked" data-soul-bound-id={props.current ?? ""}>
                <div class="gui-v2-soul-locked-identity">
                  <Show when={currentSoul()} fallback={<SoulMark fallback />}>
                    {(soul) => <SoulMark soul={soul()} />}
                  </Show>
                  <span>{displayName()}</span>
                </div>
                <p class="gui-v2-soul-note">{props.current ? copy.locked : copy.lockedUnbound}</p>
                <Show when={props.current && state.load.status === "ready" && !currentSoul()}>
                  <p class="gui-v2-soul-note" data-slot="soul-missing">
                    {copy.lockedMissing}
                  </p>
                </Show>
              </div>
            }
          >
            <Show
              when={state.load.status === "error"}
              fallback={
                <Show
                  when={state.load.status === "ready"}
                  fallback={
                    <p class="gui-v2-soul-note" data-slot="soul-loading" role="status">
                      {copy.loading}
                    </p>
                  }
                >
                  <div
                    class="gui-v2-soul-list"
                    role="listbox"
                    aria-label={props.sideChat?.title ?? copy.listLabel}
                    onKeyDown={onListKeyDown}
                  >
                    <Show
                      when={
                        props.sideChat
                          ? !props.sideChat.companions &&
                            !eligible().some((soul) => soul.id === props.sideChat?.parentID)
                          : !props.preferredSoul || (unavailable() && !eligible().length)
                      }
                    >
                      <button
                        type="button"
                        class="gui-v2-soul-option"
                        role="option"
                        data-soul-default=""
                        aria-selected={props.current === undefined}
                        onClick={() => choose(undefined)}
                      >
                        <span class="gui-v2-soul-default-mark" aria-hidden="true">
                          <DefaultIcon />
                        </span>
                        <span class="gui-v2-soul-option-body">
                          <span class="gui-v2-soul-option-name">
                            {props.sideChat?.parent ?? (props.preferredSoul ? copy.unbound : copy.defaultLabel)}
                          </span>
                        </span>
                        <Show when={props.current === undefined}>
                          <span class="gui-v2-soul-check" aria-hidden="true">
                            ✓
                          </span>
                        </Show>
                      </button>
                    </Show>
                    <For each={eligible()}>
                      {(soul) => (
                        <button
                          type="button"
                          class="gui-v2-soul-option"
                          role="option"
                          data-soul-id={soul.id}
                          aria-selected={props.current === soul.id}
                          onClick={() => choose(soul.id)}
                        >
                          <SoulMark soul={soul} />
                          <span class="gui-v2-soul-option-body">
                            <span class="gui-v2-soul-option-name">{soul.displayName || soul.name}</span>
                            <Show when={soul.description}>
                              <span class="gui-v2-soul-option-description">{soul.description}</span>
                            </Show>
                          </span>
                          <Show when={props.current === soul.id}>
                            <span class="gui-v2-soul-check" aria-hidden="true">
                              ✓
                            </span>
                          </Show>
                        </button>
                      )}
                    </For>
                  </div>
                  <Show when={eligible().length === 0}>
                    <p class="gui-v2-soul-note" data-slot="soul-empty" role="status">
                      {copy.empty}
                    </p>
                  </Show>
                </Show>
              }
            >
              <div class="gui-v2-soul-load-error" data-slot="soul-load-error" role="alert">
                <span>{copy.loadError}</span>
                <button type="button" class="gui-v2-button" data-action="retry-soul" onClick={() => void load()}>
                  {copy.retry}
                </button>
              </div>
            </Show>
            <Show when={unavailable()}>
              <p class="gui-v2-soul-error" data-slot="soul-unavailable" role="alert">
                {copy.unavailable}
              </p>
            </Show>
            <Show when={!props.sideChat}>
              <p class="gui-v2-soul-hint">{copy.draftHint}</p>
            </Show>
          </Show>
          <Show when={state.changeError}>
            {(message) => (
              <p class="gui-v2-soul-error" data-slot="soul-change-error" role="alert">
                {message()}
              </p>
            )}
          </Show>
        </div>
      </Show>

      <Show when={state.changeError && !state.open}>
        {(message) => (
          <span class="gui-v2-soul-error" data-slot="soul-change-error" role="alert">
            {message()}
          </span>
        )}
      </Show>
    </div>
  )
}

function SoulMark(props: { soul?: SessionSoulSummary; fallback?: boolean }) {
  const name = () => props.soul?.displayName || props.soul?.name || "?"
  const initial = () => Array.from(name().trim())[0]?.toUpperCase() ?? "?"
  const image = () => props.soul && workspaceAssistant(props.soul.avatarID ?? props.soul.id, props.soul).src
  return (
    <span class="gui-v2-soul-avatar" aria-hidden="true" data-soul-avatar={props.soul?.id}>
      <Show when={!props.fallback && props.soul} fallback={<DefaultIcon />}>
        <Show when={image()} fallback={<span class="gui-v2-soul-initial">{initial()}</span>}>
          {(src) => <img src={src()} alt="" />}
        </Show>
      </Show>
    </span>
  )
}

function ChevronIcon() {
  return (
    <svg class="gui-v2-soul-chevron" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4 6.5 8 10.5 12 6.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" />
    </svg>
  )
}

function LockIcon() {
  return (
    <svg class="gui-v2-soul-lock" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M4.75 7V5.5a3.25 3.25 0 0 1 6.5 0V7" fill="none" stroke="currentColor" stroke-width="1.3" />
      <rect x="3.5" y="7" width="9" height="6.25" rx="1.5" fill="none" stroke="currentColor" stroke-width="1.3" />
    </svg>
  )
}

function DefaultIcon() {
  return (
    <svg viewBox="0 0 16 16" aria-hidden="true">
      <path d="M8 1.75 9.55 6.45 14.25 8 9.55 9.55 8 14.25 6.45 9.55 1.75 8 6.45 6.45Z" fill="currentColor" />
    </svg>
  )
}
