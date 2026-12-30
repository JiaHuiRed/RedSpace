import { imeComposing, isImeKey } from "@redcode-ai/ui/hooks"
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { checksum } from "@redcode-ai/core/util/encode"
import { Icon } from "@redcode-ai/ui/icon"
import { Portal } from "solid-js/web"
import { t } from "./strings"
import { workspaceHref } from "./workspace-sessions"
import { createV2Tooltip } from "./v2-tooltip"
import { bindShortcut, switchTabKey } from "./workspace-shortcuts"
import "./session-tabs.css"

export type SessionTab = {
  ownerID: string
  sessionID: string
  workspace: string
  directory: string
  title: string
  visit?: number
}
const maxTabs = 24
const hueCount = 7
const storageKey = (server: string) => `redspace.gui-v2.session-tabs:${server}`

export function sessionTabKey(ownerID: string, sessionID: string) {
  return JSON.stringify([ownerID, sessionID])
}

const key = (tab: SessionTab) => sessionTabKey(tab.ownerID, tab.sessionID)

export function readSessionTabs(server: string): readonly SessionTab[] {
  try {
    const value: unknown = JSON.parse(sessionStorage.getItem(storageKey(server)) ?? "[]")
    if (!Array.isArray(value)) return []
    const valid = value.filter(
      (tab): tab is SessionTab =>
        tab &&
        typeof tab.ownerID === "string" &&
        !!tab.ownerID &&
        typeof tab.sessionID === "string" &&
        !!tab.sessionID &&
        typeof tab.workspace === "string" &&
        typeof tab.directory === "string" &&
        !!tab.directory &&
        (tab.visit === undefined || Number.isSafeInteger(tab.visit)) &&
        typeof tab.title === "string",
    )
    return Array.from(new Map(valid.map((tab) => [key(tab), tab])).values()).slice(-maxTabs)
  } catch {
    return []
  }
}

export function writeSessionTabs(server: string, tabs: readonly SessionTab[]) {
  try {
    sessionStorage.setItem(storageKey(server), JSON.stringify(tabs))
  } catch {
    // The in-memory strip is still usable if sessionStorage is blocked.
  }
}

// Keep fan positions stable. Older windows only have opening order, so ties favour the last card.
export function recentSessionTab(tabs: readonly SessionTab[], ownerID?: string) {
  let recent: SessionTab | undefined
  for (const tab of tabs) {
    if (ownerID !== undefined && tab.ownerID !== ownerID) continue
    if (!recent || (tab.visit ?? 0) >= (recent.visit ?? 0)) recent = tab
  }
  return recent
}

export function rememberSessionTab(tabs: readonly SessionTab[], tab: SessionTab): readonly SessionTab[] {
  const current = tabs.find((item) => key(item) === key(tab))
  const recent = recentSessionTab(tabs)
  if (current && current === recent && current.workspace === tab.workspace &&
    current.directory === tab.directory && current.title === tab.title) return tabs
  const next = { ...tab, visit: (recent?.visit ?? 0) + 1 }
  if (!current) return [...tabs, next].slice(-maxTabs)
  return tabs.map((item) => item === current ? next : item)
}

export function SessionTabShortcut(props: { tab: SessionTab }) {
  const label = () => `${props.tab.workspace} · ${props.tab.title}`
  return (
    <a class="gui-v2-button gui-v2-tab-shortcut" href={workspaceHref("code", props.tab.ownerID, props.tab.sessionID)}
      data-v2-tooltip={label()}>
      <span>{label()}</span>
    </a>
  )
}

export function SessionTabs(props: {
  tabs: readonly SessionTab[]
  active: string | undefined
  preferred?: SessionTab
  onClose: (tab: SessionTab) => void
  onRename: (tab: SessionTab, title: string) => Promise<void>
}) {
  const [preview, setPreview] = createSignal<string>()
  const [all, setAll] = createSignal(false)
  const [context, setContext] = createSignal<{ tab: SessionTab; anchor: HTMLElement; x: number; y: number }>()
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let panel: HTMLDivElement | undefined
  let renameAction: HTMLButtonElement | undefined
  let renameInput: HTMLInputElement | undefined
  const [expanded, setExpanded] = createSignal(false)
  let selector: HTMLButtonElement | undefined
  let capsule: HTMLElement | undefined
  createEffect(() => {
    if (!expanded() || context()) return
    const outside = (event: Event) => {
      if (event.target instanceof Node && !capsule?.contains(event.target)) setExpanded(false)
    }
    document.addEventListener("pointerdown", outside)
    document.addEventListener("focusin", outside)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside)
      document.removeEventListener("focusin", outside)
    })
  })
  let featured: HTMLAnchorElement | undefined
  createEffect(on(() => props.active, () => {
    setExpanded(false)
    setPreview(undefined)
    setAll(false)
  }, { defer: true }))
  const tints = createMemo(() => {
    const tabs = props.tabs
    const slots = new Map<SessionTab, number>()
    // Four consecutive cards can share the fan, including across the wrap.
    // Seven hues leave a free choice even if all six neighbours have a colour.
    for (const [i, tab] of tabs.entries()) {
      const nearby = [-3, -2, -1, 1, 2, 3].map((step) => slots.get(tabs.at((i + step) % tabs.length)!))
      let slot = parseInt(checksum(key(tab))!, 36) % hueCount
      while (nearby.includes(slot)) slot = (slot + 3) % hueCount
      slots.set(tab, slot)
    }
    return slots
  })
  const fan = createMemo(() => {
    const tabs = props.tabs
    const selected = tabs.findIndex((tab) => key(tab) === preview())
    const focused = tabs.findIndex((tab) => props.active ? key(tab) === props.active : tab === props.preferred)
    const index = selected < 0 ? Math.max(0, focused) : selected
    return {
      index,
      front: tabs[index],
      // With two tabs keep the single neighbour above the card so the controls don't jump.
      left: tabs.length > 1 ? tabs[(index + tabs.length - 1) % tabs.length] : undefined,
      right: tabs.length > 2 ? tabs[(index + 1) % tabs.length] : undefined,
      tail: tabs.length > 3 ? tabs[(index + 2) % tabs.length] : undefined,
    }
  })
  const position = () => `${fan().index + 1} / ${props.tabs.length}`

  function openContext(tab: SessionTab, anchor: HTMLElement, x: number, y: number) {
    if (busy()) return
    setEditing(false)
    setFailed(false)
    setDraft(tab.title)
    setContext({ tab, anchor, x, y })
  }

  function closeContext(restoreFocus = false) {
    if (busy()) return
    const anchor = context()?.anchor
    setContext(undefined)
    if (restoreFocus) (anchor?.isConnected ? anchor : featured)?.focus({ preventScroll: true })
  }

  createEffect(() => {
    const target = context()
    if (!target) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !panel?.contains(event.target)) closeContext()
    }
    const resize = () => closeContext()
    document.addEventListener("pointerdown", outside, true)
    window.addEventListener("resize", resize)
    onCleanup(() => {
      document.removeEventListener("pointerdown", outside, true)
      window.removeEventListener("resize", resize)
    })
  })

  createEffect(() => {
    const target = context()
    const edit = editing()
    if (!target) return
    queueMicrotask(() => {
      if (context() !== target || editing() !== edit) return
      if (!panel) return
      panel.style.left = `${Math.max(8, Math.min(target.x, innerWidth - panel.offsetWidth - 8))}px`
      panel.style.top = `${Math.max(8, Math.min(target.y, innerHeight - panel.offsetHeight - 8))}px`
      if (edit) {
        renameInput?.focus()
        renameInput?.select()
      } else renameAction?.focus()
    })
  })

  async function saveRename(event: SubmitEvent) {
    event.preventDefault()
    if (imeComposing(event.currentTarget)) return
    const target = context()
    const title = draft().trim()
    if (!target || !title || busy()) return
    if (title === target.tab.title) return closeContext(true)
    setBusy(true)
    setFailed(false)
    try {
      await props.onRename(target.tab, title)
      setBusy(false)
      closeContext(true)
    } catch {
      setBusy(false)
      setFailed(true)
      renameInput?.focus()
    }
  }

  function previewTab(offset: number) {
    const tab = props.tabs[(fan().index + offset + props.tabs.length) % props.tabs.length]
    if (!tab) return
    setPreview(key(tab))
    featured?.focus({ preventScroll: true })
  }

  function navigateCapsule(event: KeyboardEvent) {
    if (context()) return
    if (event.key === "Escape" && expanded() && !isImeKey(event)) {
      event.preventDefault()
      event.stopPropagation()
      setAll(false)
      setPreview(undefined)
      setExpanded(false)
      selector?.focus({ preventScroll: true })
      return
    }
    if (event.key === "Escape") {
      if (!all() && (!preview() || preview() === props.active)) return
      event.preventDefault()
      event.stopPropagation()
      setAll(false)
      setPreview(undefined)
      featured?.focus({ preventScroll: true })
      return
    }
    if (all() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
    if (!offset || props.tabs.length < 2) return
    event.preventDefault()
    event.stopPropagation()
    previewTab(offset)
  }

  function FanCard(p: { tab: SessionTab; side?: "left" | "right" | "tail" }) {
    const label = () => `${p.tab.workspace} · ${p.tab.title}`
    const current = () => key(p.tab) === props.active
    return (
      <a
        ref={(node) => { if (!p.side) featured = node }}
        class={p.side ? "gui-v2-session-fan-wing" : "gui-v2-session-fan-front"}
        style={{ "--fan-hue": String(tints().get(p.tab)! * 360 / hueCount) }}
        data-fan-side={p.side}
        data-fan-tab={p.side ? undefined : p.tab.sessionID}
        href={workspaceHref("code", p.tab.ownerID, p.tab.sessionID)}
        aria-label={label()}
        data-v2-tooltip={context() ? undefined : label()}
        aria-current={current() ? "page" : undefined}
        onClick={(event) => {
          // Resetting a preview reuses the same link for a different neighbour.
          if (!current() || !preview() || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
          event.preventDefault()
          setPreview(undefined)
          featured?.focus({ preventScroll: true })
        }}
        onContextMenu={(event) => {
          event.preventDefault()
          openContext(p.tab, event.currentTarget, event.clientX, event.clientY)
        }}
        onKeyDown={(event) => {
          if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
          event.preventDefault()
          const rect = event.currentTarget.getBoundingClientRect()
          openContext(p.tab, event.currentTarget, rect.left, rect.bottom)
        }}
      >
        <Show when={!p.side}>
          <span class="gui-v2-session-fan-state">
            <Icon name="speech-bubble" size="small" />
            <span>{current() ? t("sessionTabs.current") : t("sessionTabs.enter")}</span>
          </span>
        </Show>
        <small>{p.tab.workspace}</small>
        <strong>{p.tab.title}</strong>
      </a>
    )
  }

  function Entry(entry: { tab: SessionTab }) {
    const tab = () => entry.tab
    const label = () => `${tab().workspace} · ${tab().title}`
    const tip = createV2Tooltip({ label: () => context() ? undefined : label(), placement: "bottom" })
    let link!: HTMLAnchorElement
    return (
      <div
        class="gui-v2-session-tab"
        data-session-tab={tab().sessionID}
        onContextMenu={(event) => {
          event.preventDefault()
          const rect = link.getBoundingClientRect()
          openContext(tab(), link, event.clientX || rect.left, event.clientY || rect.bottom)
        }}
      >
        <a
          ref={link}
          href={workspaceHref("code", tab().ownerID, tab().sessionID)}
          aria-current={key(tab()) === props.active ? "page" : undefined}
          aria-label={label()}
          {...tip.trigger}
          onKeyDown={(event) => {
            tip.trigger.onKeyDown(event)
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
            event.preventDefault()
            const rect = link.getBoundingClientRect()
            openContext(tab(), link, rect.left, rect.bottom)
          }}
        >
          <span class="gui-v2-session-tab-mark" aria-hidden="true"><Icon name="speech-bubble" size="small" /></span>
          <span class="gui-v2-session-tab-copy">
            <strong class="gui-v2-session-tab-title">{tab().title}</strong>
            <small class="gui-v2-session-tab-workspace">{tab().workspace}</small>
          </span>
        </a>
        {tip.tooltip()}
        <button
          type="button"
          class="gui-v2-session-tab-close"
          aria-label={`${t("sessionTabs.close")}: ${label()}`}
          onClick={() => {
            const next = link.closest(".gui-v2-session-tab")?.nextElementSibling?.querySelector("a")
              ?? link.closest(".gui-v2-session-tab")?.previousElementSibling?.querySelector("a")
            props.onClose(tab())
            if (next?.isConnected) next.focus({ preventScroll: true })
            else { setAll(false); featured?.focus({ preventScroll: true }) }
          }}
        >
          <Icon name="close-small" size="small" />
        </button>
      </div>
    )
  }

  return (
    <nav
      class="gui-v2-session-tabs"
      ref={capsule}
      aria-label={t("sessionTabs.label")}
      onKeyDown={navigateCapsule}
    >
      <Show when={props.preferred}>{(tab) => <SessionTabShortcut tab={tab()} />}</Show>
      <button ref={selector} type="button" class="gui-v2-button gui-v2-tab-selector"
        data-action="toggle-session-cards" aria-expanded={expanded()} onClick={() => setExpanded(!expanded())}>
        <Show when={!props.preferred}>
          <span>{props.tabs.find((tab) => key(tab) === props.active)?.title ?? t("sessionTabs.label")}</span>
        </Show>
        <strong>{t(props.preferred ? "sessionTabs.trigger" : "compose.openTabs")} · {props.tabs.length} {expanded() ? "▴" : "▾"}</strong>
      </button>
      <section class="gui-v2-session-tabs-panel" aria-label={t("sessionTabs.label")}>
        <Show when={!all()} fallback={
          <>
            <header class="gui-v2-session-fan-bar">
              <button
                type="button"
                class="gui-v2-session-fan-control"
                onClick={() => {
                  setAll(false)
                  featured?.focus({ preventScroll: true })
                }}
                aria-label={t("sessionTabs.back")}
              ><Icon name="arrow-left" size="small" /></button>
              <span>{t("sessionTabs.all")}</span>
            </header>
            <div class="gui-v2-session-tabs-list" data-slot="session-fan-list">
              <For each={props.tabs}>{(tab) => <Entry tab={tab} />}</For>
            </div>
          </>
        }>
          <div class="gui-v2-session-fan">
            <Show when={fan().left}>{(tab) => <FanCard tab={tab()} side="left" />}</Show>
            <div class="gui-v2-session-fan-stage">
              <Show when={fan().front}>{(tab) => <FanCard tab={tab()} />}</Show>
              <Show when={props.tabs.length > 1}>
                <div class="gui-v2-session-fan-position">
                  <button
                    type="button"
                    aria-label={t("sessionTabs.previous")}
                    data-v2-tooltip={t("sessionTabs.previous")}
                    onClick={() => previewTab(-1)}
                  ><Icon name="chevron-left" /></button>
                  <Show when={props.tabs.length > 3} fallback={<span aria-live="polite">{position()}</span>}>
                    <button
                      type="button"
                      aria-label={t("sessionTabs.all")}
                      data-v2-tooltip={t("sessionTabs.all")}
                      onClick={() => {
                        setAll(true)
                        capsule?.querySelector<HTMLElement>("[data-slot=session-fan-list] a")?.focus({ preventScroll: true })
                      }}
                    >
                      <Icon name="menu" size="small" />
                      <span aria-live="polite">{position()}</span>
                    </button>
                  </Show>
                  <button
                    type="button"
                    aria-label={t("sessionTabs.next")}
                    data-v2-tooltip={t("sessionTabs.next")}
                    onClick={() => previewTab(1)}
                  ><Icon name="chevron-right" /></button>
                </div>
              </Show>
              <Show when={fan().front}>
                {(tab) => {
                  const label = () => `${t("sessionTabs.close")}: ${tab().workspace} · ${tab().title}`
                  return (
                    <button
                      type="button"
                      class="gui-v2-session-fan-close"
                      aria-label={label()}
                      data-v2-tooltip={label()}
                      onClick={() => {
                        props.onClose(tab())
                        featured?.focus({ preventScroll: true })
                      }}
                    ><Icon name="close-small" size="small" /></button>
                  )
                }}
              </Show>
            </div>
            <Show when={fan().right}>{(tab) => <FanCard tab={tab()} side="right" />}</Show>
            <Show when={fan().tail}>{(tab) => <FanCard tab={tab()} side="tail" />}</Show>
          </div>
        </Show>
      </section>
      <Show when={context()}>
        <Portal>
          <div
            ref={panel}
            class="gui-v2-session-menu-panel gui-v2-session-tab-context"
            role={editing() ? "group" : "menu"}
            aria-label={t("session.rename")}
            onKeyDown={(event) => {
              if (event.key !== "Escape" || isImeKey(event)) return
              event.preventDefault()
              event.stopPropagation()
              closeContext(true)
            }}
            onFocusOut={(event) => {
              if (event.relatedTarget instanceof Node && !panel?.contains(event.relatedTarget)) closeContext()
            }}
          >
            <Show
              when={editing()}
              fallback={
                <button ref={renameAction} type="button" role="menuitem" onClick={() => setEditing(true)}>
                  {t("session.rename")}
                </button>
              }
            >
              <form class="gui-v2-session-menu-form" onSubmit={saveRename}>
                <input
                  ref={renameInput}
                  type="text"
                  aria-label={t("session.rename")}
                  value={draft()}
                  onInput={(event) => setDraft(event.currentTarget.value)}
                  readOnly={busy()}
                />
                <button type="submit" disabled={busy() || !draft().trim()}>
                  {t(busy() ? "session.rename.busy" : "session.rename.save")}
                </button>
              </form>
              <Show when={failed()}>
                <p class="gui-v2-session-menu-error" role="alert">{t("session.rename.failed")}</p>
              </Show>
            </Show>
          </div>
        </Portal>
      </Show>
    </nav>
  )
}

// Freeze the order while modifiers are down. Previewing a tab must never mark it read.
export function RecentTabSwitcher(props: { tabs: readonly SessionTab[]; active?: string; server: string }) {
  const [preview, setPreview] = createSignal<SessionTab>()
  let order: SessionTab[] = []
  let timer: ReturnType<typeof setTimeout>
  function cancel() {
    clearTimeout(timer)
    order = []
    setPreview(undefined)
  }
  createEffect(on([() => props.server, () => props.active], cancel))
  let modifiers: string[] = []
  bindShortcut(switchTabKey, (event) => {
    if (!event) return false
    modifiers = ["Control", "Alt", "Meta", "Shift"].filter((key) => event.getModifierState(key))
    if (!order.length) {
      order = props.tabs.filter((row) => key(row) !== props.active)
        .reverse().sort((a, b) => (b.visit ?? 0) - (a.visit ?? 0))
    }
    if (!order.length) return false
    const next = order.shift()!
    order.push(next)
    setPreview(next)
    clearTimeout(timer)
    timer = setTimeout(cancel, 12000)
  })
  createEffect(() => {
    const target = preview()
    if (!target) return
    const release = (event: KeyboardEvent) => {
      if (!modifiers.includes(event.key)) return
      cancel()
      if (document.hasFocus() && props.tabs.some((item) => key(item) === key(target))) {
        location.hash = workspaceHref("code", target.ownerID, target.sessionID)
      }
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      event.preventDefault()
      cancel()
    }
    window.addEventListener("keyup", release)
    window.addEventListener("keydown", escape, true)
    window.addEventListener("blur", cancel)
    window.addEventListener("pointerdown", cancel)
    onCleanup(() => {
      window.removeEventListener("keyup", release)
      window.removeEventListener("keydown", escape, true)
      window.removeEventListener("blur", cancel)
      window.removeEventListener("pointerdown", cancel)
    })
  })
  onCleanup(() => clearTimeout(timer))
  return <Show when={preview()}>{(tab) => (
    <div class="gui-v2-recent-preview" role="status">
      <strong>{tab().workspace} · {tab().title}</strong>
      <small>{tab().directory}</small>
    </div>
  )}</Show>
}
