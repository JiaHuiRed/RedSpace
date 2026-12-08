import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js"
import { Icon } from "@redcode-ai/ui/icon"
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
  onClose: (tab: SessionTab) => void
  onRename: (tab: SessionTab, title: string) => Promise<void>
}) {
  const [width, setWidth] = createSignal(680)
  const [open, setOpen] = createSignal(false)
  const [context, setContext] = createSignal<{ tab: SessionTab; anchor: HTMLElement; x: number; y: number }>()
  const [editing, setEditing] = createSignal(false)
  const [draft, setDraft] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  let panel: HTMLDivElement | undefined
  let renameAction: HTMLButtonElement | undefined
  let renameInput: HTMLInputElement | undefined
  let more: HTMLDivElement | undefined
  let toggle: HTMLButtonElement | undefined
  const capacity = () => (width() < 440 ? 2 : width() < 680 ? 3 : 4)
  const visible = createMemo(() => {
    const tabs = props.tabs.slice(0, capacity())
    if (props.tabs.length <= capacity() || tabs.some((tab) => key(tab) === props.active)) return tabs
    const active = props.tabs.find((tab) => key(tab) === props.active)
    return active ? [...tabs.slice(0, -1), active] : tabs
  })
  const hidden = createMemo(() => {
    const ids = new Set(visible().map(key))
    return props.tabs.filter((tab) => !ids.has(key(tab)))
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

  function Escape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !open()) return
    event.stopPropagation()
    setOpen(false)
    toggle?.focus()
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
          <span class="gui-v2-session-tab-workspace">{tab().workspace}</span>
          <span class="gui-v2-session-tab-title">{tab().title}</span>
        </a>
        {tip.tooltip()}
        <button
          type="button"
          class="gui-v2-session-tab-close"
          aria-label={`${t("sessionTabs.close")}: ${label()}`}
          onClick={() => props.onClose(tab())}
        >
          <Icon name="close-small" size="small" />
        </button>
      </div>
    )
  }

  return (
    <nav
      class="gui-v2-session-tabs"
      aria-label={t("sessionTabs.label")}
      ref={(node) => {
        if (typeof ResizeObserver === "undefined") return
        const observer = new ResizeObserver(([entry]) => {
          if (entry) setWidth(entry.contentRect.width)
        })
        observer.observe(node)
        onCleanup(() => observer.disconnect())
      }}
    >
      <div class="gui-v2-session-tabs-strip">
        <For each={visible()}>{(tab) => <Entry tab={tab} />}</For>
      </div>
      <Show when={hidden().length}>
        <div
          ref={more}
          class="gui-v2-session-tabs-more"
          onKeyDown={Escape}
          onFocusOut={(event) => {
            if (!(event.relatedTarget instanceof Node) || (!more?.contains(event.relatedTarget) && !panel?.contains(event.relatedTarget))) setOpen(false)
          }}
        >
          <button
            ref={toggle}
            class="gui-v2-session-tabs-toggle"
            type="button"
            aria-expanded={open()}
            onClick={() => setOpen((value) => !value)}
          >
            {t("sessionTabs.more")} <span>{hidden().length}</span>
          </button>
          <Show when={open()}>
            <div class="gui-v2-session-tabs-popover">
              <For each={hidden()}>{(tab) => <Entry tab={tab} />}</For>
            </div>
          </Show>
        </div>
      </Show>
      <Show when={context()}>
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
      </Show>
    </nav>
  )
}
