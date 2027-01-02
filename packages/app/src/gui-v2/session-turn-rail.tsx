import type { OpencodeClient, SessionOutlineResponse } from "@redcode-ai/sdk/v2/client"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { Portal } from "solid-js/web"
import { Virtualizer } from "virtua/solid"
import { guiV2Locale, t } from "./strings"
import "./session-turn-rail.css"

const copy = {
  en: {
    label: "User messages", daily: "Jump to message", turn: "Turn", missing: "This message is no longer available.",
    empty: "No messages yet.", error: "Couldn’t load messages.",
  },
  zh: {
    label: "用户消息定位", daily: "消息定位", turn: "轮次", missing: "这条消息已无法定位。",
    empty: "还没有消息。", error: "消息目录加载失败。",
  },
}[guiV2Locale]

export function SessionTurnRail(props: {
  client: OpencodeClient
  directory: string
  sessionID: string
  visible: boolean
  revision: string
  toggleHost?: HTMLElement
  currentTurn?: () => string | undefined
  registerNavigation?: (navigate: (current: string, step: number) => Promise<void>) => void
  onJump: (messageID: string) => Promise<boolean | undefined>
}) {
  const [entries, setEntries] = createSignal<SessionOutlineResponse["entries"]>([])
  const [active, setActive] = createSignal<string>()
  const [focused, setFocused] = createSignal<string>()
  const [jumping, setJumping] = createSignal<string>()
  const [failed, setFailed] = createSignal(false)
  const [menu, setMenu] = createStore({ open: false, loading: false, error: false })
  const panelID = `session-turns-${createUniqueId()}`
  let trigger: HTMLButtonElement | undefined
  let panel: HTMLElement | undefined
  let loaded: { client: OpencodeClient; directory: string; sessionID: string; revision: string } | undefined
  let navigation = 0

  async function read(signal: AbortSignal, showProgress = false) {
    const { client, directory, sessionID, revision } = props
    if (loaded?.client === client && loaded.directory === directory && loaded.sessionID === sessionID && loaded.revision === revision) return true
    if (showProgress) setMenu("loading", true)
    try {
      const { data } = await client.session.outline({ directory, sessionID }, { signal, throwOnError: true })
      if (signal.aborted || data.sessionID !== sessionID || revision !== props.revision || directory !== props.directory ||
        client !== props.client || sessionID !== props.sessionID) return false
      loaded = { client, directory, sessionID, revision }
      setEntries(data.entries)
      return true
    } catch {
      // Keep the current outline on a transient failure; the transcript still works without it.
      return false
    }
  }

  createEffect(() => {
    // Only the wide rail is persistent. A closed dock menu must not scan the conversation.
    if (!props.visible) {
      setMenu("open", false)
      return
    }
    // The compiled toggleHost getter can create a memo; read it while this effect owns it.
    const compact = !!props.toggleHost
    if (compact && (!menu.open || menu.error)) return
    const request = new AbortController()
    onCleanup(() => request.abort())
    void read(request.signal, compact).then((ok) => {
      if (!request.signal.aborted && compact) setMenu({ loading: false, error: !ok })
    })
  })

  let lookup: AbortController | undefined
  props.registerNavigation?.(async (current, step) => {
    lookup?.abort()
    const request = lookup = new AbortController()
    const ok = await read(request.signal)
    if (request.signal.aborted) return
    if (!ok) {
      setFailed(true)
      return
    }
    const i = entries().findIndex((item) => item.messageID === current)
    const next = entries()[i + step]
    if (i >= 0 && next) await jump(next.messageID)
  })
  onCleanup(() => {
    lookup?.abort()
    navigation++
  })

  function close() {
    setMenu("open", false)
    trigger?.focus({ preventScroll: true })
  }

  createEffect(() => {
    if (!menu.open) return
    const outside = (event: Event) => {
      if (event.target instanceof Node && !panel?.contains(event.target) && !trigger?.contains(event.target)) setMenu("open", false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeKey(event)) return
      event.preventDefault()
      close()
    }
    const events = new AbortController()
    const { signal } = events
    document.addEventListener("pointerdown", outside, { capture: true, signal })
    document.addEventListener("focusin", outside, { signal })
    document.addEventListener("keydown", escape, { signal })
    onCleanup(() => events.abort())
  })

  async function jump(messageID: string) {
    const request = ++navigation
    setFailed(false)
    setJumping(messageID)
    const found = await props.onJump(messageID)
    if (request !== navigation) return
    setJumping(undefined)
    if (found) {
      setActive(messageID)
      if (menu.open) close()
    } else if (found === false) setFailed(true)
  }

  function marker(entry: SessionOutlineResponse["entries"][number]) {
    const prompt = entry.prompt.replace(/\s+/g, " ").trim()
    const preview = prompt || `${copy.turn} ${entry.turn}`
    return (
      <button
        type="button"
        data-message-id={entry.messageID}
        aria-label={props.toggleHost ? undefined : preview}
        aria-current={active() === entry.messageID ? "true" : undefined}
        aria-busy={jumping() === entry.messageID}
        onFocus={() => {
          if (props.toggleHost) setFocused(entry.messageID)
        }}
        onClick={() => void jump(entry.messageID)}
      >
        <Show when={props.toggleHost} fallback={<>
          <span class="session-turn-rail-preview" aria-hidden="true">{preview}</span>
          <span class="session-turn-rail-tick" aria-hidden="true" />
        </>}>
          <span class="daily-turn-number">{entry.turn}</span>
          <span class="daily-turn-text">
            <Show when={prompt || !entry.response}><span>{preview}</span></Show>
            <Show when={entry.response}><span>{entry.response}</span></Show>
          </span>
        </Show>
      </button>
    )
  }

  const focusIndex = createMemo(() => {
    const id = focused()
    return id ? entries().findIndex((entry) => entry.messageID === id) : -1
  })

  // Wheel scrolling must not unmount focus. Keep both neighbors measured so even
  // an offscreen keypress can focus its destination synchronously before Enter.
  const pinned = createMemo(() => {
    if (!menu.open) return
    const id = active()
    const selected = entries().findIndex((entry) => entry.messageID === id)
    const index = focusIndex()
    const pins = index < 0 ? [selected] : [selected, index - 1, index, index + 1]
    return pins.filter((i) => i >= 0 && i < entries().length)
  })

  function revealCurrent(list: HTMLDivElement) {
    if (!props.toggleHost) return
    // Capture before the virtualizer reorders pinned rows. A DOM move can
    // drop focus to body; don't scroll back or override another control.
    list.addEventListener("scroll", () => {
      const button = document.activeElement
      if (!(button instanceof HTMLButtonElement) || !list.contains(button)) return
      requestAnimationFrame(() => {
        if (button.isConnected && document.activeElement === document.body && focused() === button.dataset.messageId)
          button.focus({ preventScroll: true })
      })
    }, { capture: true })
    // Virtual rows start hidden until measured. Only scroll this list, never the surrounding workspace.
    let first = true
    const observer = new ResizeObserver(() => {
      const target = first
        ? list.querySelector<HTMLButtonElement>('[aria-current="true"]') ?? list.querySelector("button")
        : list.querySelector<HTMLButtonElement>("button:focus")
      if (!target?.offsetHeight) return
      const height = target.offsetHeight
      const above = Math.max(0, Math.floor((list.clientHeight / height - 1) / 2))
      list.scrollTop += target.getBoundingClientRect().top - list.getBoundingClientRect().top - above * height
      // Scrolling the virtual window can move the pinned button in the DOM and drop its focus.
      if (first) requestAnimationFrame(() => target.focus({ preventScroll: true }))
      first = false
    })
    observer.observe(list)
    onCleanup(() => observer.disconnect())
  }

  function moveFocus(event: KeyboardEvent) {
    if (!props.toggleHost || !panel || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return
    const index = focusIndex()
    if (index < 0) return
    event.preventDefault()
    const next = entries()[index + (event.key === "ArrowUp" ? -1 : 1)]
    if (!next) return
    panel.querySelector<HTMLButtonElement>(`button[data-message-id="${CSS.escape(next.messageID)}"]`)?.focus()
  }

  return (
    <>
      <Show when={props.toggleHost}>
        {(host) => (
          <Portal mount={host()}>
            <button ref={trigger} type="button" class="daily-icon" data-action="toggle-session-turns"
              aria-label={copy.daily} data-v2-tooltip={copy.daily} aria-expanded={menu.open}
              aria-controls={panelID} disabled={!props.visible} onClick={() => {
                setActive(props.currentTurn?.())
                setFocused(undefined)
                setFailed(false)
                setMenu({ open: !menu.open, error: false })
              }}>
              <Icon name="bullet-list" size="small" />
            </button>
          </Portal>
        )}
      </Show>
      <Show when={props.toggleHost ? menu.open : entries().length > 1}>
        <nav ref={panel} id={panelID} data-component="session-turn-rail" data-compact={!!props.toggleHost || undefined}
          aria-label={props.toggleHost ? copy.daily : copy.label} hidden={!props.visible}>
          <Show when={menu.loading || menu.error || !entries().length}>
            <div class="daily-turn-status" role="status">
              {menu.loading ? t("loading") : menu.error ? copy.error : copy.empty}
              <Show when={menu.error}>
                <button type="button" class="gui-v2-button" ref={(el) => queueMicrotask(() => el.focus({ preventScroll: true }))}
                  onClick={() => setMenu("error", false)}>{t("retry")}</button>
              </Show>
            </div>
          </Show>
          <Show when={!menu.loading && !menu.error && entries().length > 0}>
            <div class="session-turn-rail-list" ref={revealCurrent} onKeyDown={moveFocus}>
              {entries().length <= 32 ? (
                <For each={entries()}>{marker}</For>
              ) : (
                <Virtualizer data={entries()} itemSize={props.toggleHost ? 52 : 24} keepMounted={pinned()}>{marker}</Virtualizer>
              )}
            </div>
          </Show>
          <Show when={failed()}>
            <p class="session-turn-rail-error" role="status">{copy.missing}</p>
          </Show>
        </nav>
      </Show>
    </>
  )
}
