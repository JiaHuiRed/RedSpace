import { createEffect, createMemo, createSignal, createUniqueId, For, onCleanup, Show } from "solid-js"
import { Icon } from "@redcode-ai/ui/icon"
import { Portal } from "solid-js/web"
import { t } from "./strings"
import { workspaceHref } from "./workspace-sessions"
import { createV2Tooltip } from "./v2-tooltip"
import "./session-tabs.css"

export type SessionTab = { ownerID: string; sessionID: string; workspace: string; directory: string; title: string }
const maxTabs = 24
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

export function rememberSessionTab(tabs: readonly SessionTab[], tab: SessionTab): readonly SessionTab[] {
  const existing = tabs.findIndex((item) => key(item) === key(tab))
  if (existing < 0) return [...tabs, tab].slice(-maxTabs)
  const current = tabs[existing]!
  if (current.workspace === tab.workspace && current.directory === tab.directory && current.title === tab.title) return tabs
  return tabs.map((item, index) => (index === existing ? tab : item))
}

export function SessionTabs(props: {
  tabs: readonly SessionTab[]
  active: string | undefined
  onOpen?: () => void
  onClose: (tab: SessionTab) => void
  onRename: (tab: SessionTab, title: string) => Promise<void>
}) {
  const listID = createUniqueId()
  const [open, setOpen] = createSignal(false)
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
  let capsule: HTMLElement | undefined
  let toggle: HTMLButtonElement | undefined
  let featured: HTMLAnchorElement | undefined
  const fan = createMemo(() => {
    const tabs = props.tabs
    const selected = tabs.findIndex((tab) => key(tab) === preview())
    const index = selected < 0 ? Math.max(0, tabs.findIndex((tab) => key(tab) === props.active)) : selected
    return {
      index,
      front: tabs[index],
      left: tabs.length > 2 ? tabs[(index + tabs.length - 1) % tabs.length] : index === 1 ? tabs[0] : undefined,
      right: tabs.length > 2 ? tabs[(index + 1) % tabs.length] : index === 0 ? tabs[1] : undefined,
    }
  })

  createEffect(() => {
    if (!open()) return
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || capsule?.contains(event.target) || panel?.contains(event.target)) return
      if (!busy()) setOpen(false)
    }
    document.addEventListener("pointerdown", outside, true)
    onCleanup(() => document.removeEventListener("pointerdown", outside, true))
  })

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
    if (restoreFocus) (anchor?.isConnected ? anchor : toggle)?.focus()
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

  function previewTab(tab: SessionTab) {
    setPreview(key(tab))
    featured?.focus({ preventScroll: true })
  }

  function navigateCapsule(event: KeyboardEvent) {
    if (!open() || context()) return
    if (event.key === "Escape") {
      event.preventDefault()
      event.stopPropagation()
      if (all()) {
        setAll(false)
        featured?.focus({ preventScroll: true })
      } else {
        setOpen(false)
        toggle?.focus({ preventScroll: true })
      }
      return
    }
    if (all() || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    const offset = event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : 0
    if (!offset || props.tabs.length < 2) return
    event.preventDefault()
    event.stopPropagation()
    const tab = props.tabs[(fan().index + offset + props.tabs.length) % props.tabs.length]
    if (tab) previewTab(tab)
  }

  function FanWing(p: { tab: SessionTab; side: "left" | "right" }) {
    const label = () => `${p.tab.workspace}: ${p.tab.title}`
    const tip = createV2Tooltip({ label, placement: "bottom" })
    return (
      <>
        <button
          type="button"
          class="gui-v2-session-fan-wing"
          data-fan-side={p.side}
          aria-label={label()}
          {...tip.trigger}
          onClick={() => previewTab(p.tab)}
        >
          <span class="gui-v2-session-fan-wing-copy">
            <small>{p.tab.workspace}</small>
            <strong>{p.tab.title}</strong>
          </span>
          <Icon class="gui-v2-session-fan-arrow" name={p.side === "left" ? "chevron-left" : "chevron-right"} size="small" aria-hidden="true" />
        </button>
        {tip.tooltip()}
      </>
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
          onClick={() => setOpen(false)}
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
            else toggle?.focus({ preventScroll: true })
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
      onFocusOut={(event) => {
        const next = event.relatedTarget
        if (next instanceof Node && !capsule?.contains(next) && !panel?.contains(next) && !context()) setOpen(false)
      }}
    >
      <button
        ref={toggle}
        class="gui-v2-session-tabs-toggle"
        type="button"
        aria-label={t("sessionTabs.label")}
        aria-controls={listID}
        aria-expanded={open()}
        onClick={() => {
          if (!open()) {
            setPreview(props.active)
            setAll(false)
            props.onOpen?.()
          }
          setOpen((value) => !value)
        }}
      >
        <Icon name="speech-bubble" size="small" />
        <span class="gui-v2-session-tabs-trigger-label">{t("sessionTabs.trigger")}</span>
        <span class="gui-v2-session-tabs-count">{props.tabs.length}</span>
        <Icon name="chevron-down" size="small" class="gui-v2-session-tabs-chevron" />
      </button>
      <Show when={open()}>
        <section class="gui-v2-session-tabs-popover" id={listID} aria-label={t("sessionTabs.label")}>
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
            <header class="gui-v2-session-fan-bar">
              <span>{t("sessionTabs.label")}</span>
              <Show when={fan().front}>
                {(tab) => (
                  <button
                    type="button"
                    class="gui-v2-session-fan-control"
                    aria-label={`${t("sessionTabs.close")}: ${tab().workspace} · ${tab().title}`}
                    onClick={() => {
                      props.onClose(tab())
                      featured?.focus({ preventScroll: true })
                    }}
                  ><Icon name="close-small" size="small" /></button>
                )}
              </Show>
            </header>
            <div class="gui-v2-session-fan">
              <div class="gui-v2-session-fan-stage">
                <Show when={fan().left}>{(tab) => <FanWing tab={tab()} side="left" />}</Show>
                <Show when={fan().front}>
                  {(tab) => (
                    <a
                      ref={featured}
                      class="gui-v2-session-fan-front"
                      data-fan-tab={tab().sessionID}
                      href={workspaceHref("code", tab().ownerID, tab().sessionID)}
                      aria-label={`${tab().workspace} · ${tab().title}`}
                      aria-current={key(tab()) === props.active ? "page" : undefined}
                      onClick={() => setOpen(false)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        openContext(tab(), event.currentTarget, event.clientX, event.clientY)
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return
                        event.preventDefault()
                        const rect = event.currentTarget.getBoundingClientRect()
                        openContext(tab(), event.currentTarget, rect.left, rect.bottom)
                      }}
                    >
                      <span class="gui-v2-session-fan-emblem"><Icon name="speech-bubble" /></span>
                      <small>{tab().workspace}</small>
                      <strong>{tab().title}</strong>
                    </a>
                  )}
                </Show>
                <Show when={fan().right}>{(tab) => <FanWing tab={tab()} side="right" />}</Show>
              </div>
              <div class="gui-v2-session-fan-status" aria-live="polite">
                <span class="gui-v2-session-fan-position">{fan().index + 1} / {props.tabs.length}</span>
                <span>
                  {fan().front && key(fan().front!) === props.active
                    ? t("sessionTabs.current")
                    : t("sessionTabs.enter")}
                </span>
              </div>
            </div>
            <Show when={props.tabs.length > 3}>
              <button
                type="button"
                class="gui-v2-session-fan-all"
                onClick={() => {
                  setAll(true)
                  capsule?.querySelector<HTMLElement>("[data-slot=session-fan-list] a")?.focus({ preventScroll: true })
                }}
              >{t("sessionTabs.all")} <Icon name="chevron-right" size="small" /></button>
            </Show>
          </Show>
        </section>
      </Show>
      <Show when={context()}>
        <Portal>
          <div
            ref={panel}
            class="gui-v2-session-menu-panel gui-v2-session-tab-context"
            role={editing() ? "group" : "menu"}
            aria-label={t("session.rename")}
            onKeyDown={(event) => {
              if (event.key !== "Escape") return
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
