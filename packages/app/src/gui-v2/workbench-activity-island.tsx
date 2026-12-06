import type { Session } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { SealIcon } from "@redcode-ai/ui/seal-icon"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show } from "solid-js"
import { guiV2Locale, t } from "./strings"
import { sessionStamp, workbenchLabels, type Collection, type CollectionPhase } from "./workbench-home-data"
import { sessionDisplayTitle, workspaceHref } from "./workspace-sessions"
import "./workbench-activity-island.css"

const collections = ["working", "idle", "archived"] as const

export function ActivityIsland(props: {
  projectID: string
  currentSessionID?: string
  onBrowse: () => void
  rowsFor: (group: Collection) => readonly Session[]
  phaseFor: (group: Collection) => CollectionPhase
  waitingLabel: (sessionID: string) => string | undefined
  runningLabel: (sessionID: string) => string
  loadArchives: (refresh?: boolean) => void
  retryLive: () => void
  busy: (id: string) => boolean
  actionError: boolean
  onToggle: (session: Session, archived: boolean) => Promise<void>
}) {
  const labels = workbenchLabels(guiV2Locale)
  const panelID = createUniqueId()
  const [open, setOpen] = createSignal<Collection>()
  const [query, setQuery] = createSignal("")
  const needle = createMemo(() => query().trim().toLowerCase())
  const triggers = new Map<Collection, HTMLButtonElement>()
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘ K" : "Ctrl K"
  let root!: HTMLDivElement
  let panel: HTMLElement | undefined
  let search: HTMLInputElement | undefined
  let pinned: Collection | undefined
  let returnTo: HTMLElement | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let returningFocus = false

  const label = (group: Collection) => (group === "archived" ? labels.archiveTab : labels[group])
  const needsInput = createMemo(() => props.rowsFor("working").some((row) => props.waitingLabel(row.id)))
  const groups = createMemo<readonly Collection[]>(() => {
    const group = open()
    return !group ? [] : needle() ? collections : [group]
  })
  const matches = createMemo(() => {
    const result: Partial<Record<Collection, readonly Session[]>> = {}
    const text = needle()
    for (const group of groups()) {
      if (props.phaseFor(group) !== "ready") continue
      const rows = props.rowsFor(group)
      result[group] = text ? rows.filter((row) => sessionDisplayTitle(row.title).toLowerCase().includes(text)) : rows
    }
    return result
  })
  const visibleGroups = createMemo(() => groups().filter((id) => matches()[id]?.length))
  const loading = () => groups().some((id) => ["loading", "unloaded"].includes(props.phaseFor(id)))
  const failed = () => groups().filter((id) => props.phaseFor(id) === "error")
  function retry() {
    const errors = failed()
    if (errors.some((id) => id !== "archived")) props.retryLive()
    if (errors.includes("archived")) props.loadArchives(true)
  }

  function cancelClose() {
    clearTimeout(closeTimer)
  }
  function show(group: Collection) {
    cancelClose()
    if (open() !== group) {
      setQuery("")
      const list = panel?.querySelector(".workbench-island-list")
      if (list) list.scrollTop = 0
    }
    if (pinned !== group) pinned = undefined
    setOpen(group)
  }
  function close(restoreFocus = false) {
    const group = open()
    const previous = returnTo
    returnTo = undefined
    cancelClose()
    pinned = undefined
    setOpen(undefined)
    setQuery("")
    if (!group || !restoreFocus) return
    returningFocus = true
    const target = previous?.isConnected ? previous : triggers.get(group)
    target?.focus({ preventScroll: true })
    returningFocus = false
  }
  const firstResult = () => panel?.querySelector<HTMLAnchorElement>(".workbench-island-row a")

  createEffect(() => {
    const group = open()
    if (!group) return
    props.onBrowse()
    if (group === "archived" || needle()) props.loadArchives()
  })

  onMount(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.key === "Escape" && open()) {
        event.preventDefault()
        if (needle() && root.contains(document.activeElement)) {
          setQuery("")
          search?.focus({ preventScroll: true })
        } else close(root.contains(document.activeElement))
        return
      }
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "k") return
      if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"]')) return
      event.preventDefault()
      const active = document.activeElement
      if (active instanceof HTMLElement && active !== document.body && !root.contains(active)) returnTo = active
      show(open() ?? "working")
      search?.focus({ preventScroll: true })
      search?.select()
    }
    document.addEventListener("keydown", keydown)
    onCleanup(() => document.removeEventListener("keydown", keydown))
  })
  createEffect(() => {
    if (!open()) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.contains(event.target)) close()
    }
    document.addEventListener("pointerdown", outside)
    onCleanup(() => document.removeEventListener("pointerdown", outside))
  })
  createEffect(
    on(
      () => props.currentSessionID,
      () => close(),
      { defer: true },
    ),
  )
  onCleanup(cancelClose)

  return (
    <div
      class="workbench-island"
      ref={root}
      data-open={open()}
      onPointerEnter={cancelClose}
      onPointerLeave={(event) => {
        if (event.pointerType !== "touch" && !pinned) closeTimer = setTimeout(() => close(), 150)
      }}
      onFocusOut={(event) => {
        if (event.relatedTarget instanceof Node && !root.contains(event.relatedTarget)) close()
      }}
    >
      <div class="workbench-island-bar" role="group" aria-label={labels.activity}>
        <SealIcon aria-hidden="true" />
        <For each={collections}>
          {(group, index) => (
            <button
              type="button"
              ref={(node) => {
                triggers.set(group, node)
              }}
              data-island-tab={group}
              data-pending={group === "working" && needsInput() ? "" : undefined}
              aria-expanded={open() === group}
              aria-controls={open() === group ? panelID : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch" && !(needle() && search === document.activeElement)) show(group)
              }}
              onFocus={() => {
                if (!returningFocus) show(group)
              }}
              onClick={() => {
                if (pinned === group && !query()) return close()
                show(group)
                setQuery("")
                pinned = group
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault()
                  show(group)
                  const first = firstResult() ?? search
                  first?.focus()
                  return
                }
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                event.preventDefault()
                const next = (index() + (event.key === "ArrowLeft" ? -1 : 1) + collections.length) % collections.length
                triggers.get(collections[next])?.focus()
              }}
            >
              <span>{label(group)}</span>
              <b>{props.phaseFor(group) === "ready" ? props.rowsFor(group).length : ""}</b>
            </button>
          )}
        </For>
      </div>
      <Show when={open()}>
        {(selected) => (
          <section
            id={panelID}
            ref={panel}
            class="workbench-island-popover"
            aria-label={needle() ? labels.search : label(selected())}
          >
            <label class="workbench-island-search">
              <Icon name="magnifying-glass" size="small" />
              <input
                type="search"
                ref={search}
                data-slot="island-search"
                autocomplete="off"
                aria-label={labels.search}
                placeholder={labels.search}
                aria-keyshortcuts="Control+K Meta+K"
                value={query()}
                onFocus={() => {
                  cancelClose()
                  pinned = selected()
                }}
                onInput={(event) => setQuery(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.isComposing || event.keyCode === 229) return
                  if (event.key === "ArrowDown" || (event.key === "Enter" && needle())) {
                    event.preventDefault()
                    const first = firstResult()
                    if (event.key === "Enter") first?.click()
                    else first?.focus()
                  }
                }}
              />
              <kbd aria-hidden="true">{shortcut}</kbd>
            </label>
            <div class="workbench-island-list">
              <For each={visibleGroups()}>
                {(group) => (
                  <div data-collection={group}>
                    <Show when={needle()}>
                      <p class="workbench-island-group">{label(group)}</p>
                    </Show>
                    <For each={matches()[group]}>
                      {(session) => {
                        const reason = () => group === "working" && props.waitingLabel(session.id)
                        const archived = group === "archived"
                        const action = archived ? labels.restoreAction : labels.archiveAction
                        return (
                          <div class="workbench-island-row" data-session-id={session.id}>
                            <a
                              href={workspaceHref("code", props.projectID, session.id)}
                              aria-current={props.currentSessionID === session.id ? "page" : undefined}
                              data-waiting={reason() ? "" : undefined}
                              title={sessionDisplayTitle(session.title)}
                            >
                              <i aria-hidden="true" />
                              <span class="workbench-island-entry">
                                <strong>{sessionDisplayTitle(session.title)}</strong>
                                <small>
                                  <span data-slot="island-row-status">
                                    {reason() ||
                                      (group === "working" ? props.runningLabel(session.id) : sessionStamp(session))}
                                  </span>
                                  <Show when={session.time?.compacting}>
                                    <span>{labels.compacting}</span>
                                  </Show>
                                  <Show
                                    when={
                                      session.summary && (session.summary.additions || session.summary.deletions)
                                        ? session.summary
                                        : undefined
                                    }
                                  >
                                    {(diff) => (
                                      <span
                                        class="workbench-island-diff"
                                        aria-label={labels.changedLines(diff().additions, diff().deletions)}
                                      >
                                        <span>+{diff().additions}</span>
                                        <span>−{diff().deletions}</span>
                                      </span>
                                    )}
                                  </Show>
                                </small>
                              </span>
                            </a>
                            <button
                              type="button"
                              class="workbench-island-action"
                              data-action={archived ? "island-restore" : "island-archive"}
                              aria-label={action + " · " + sessionDisplayTitle(session.title)}
                              disabled={props.busy(session.id)}
                              onClick={async (event) => {
                                const button = event.currentTarget
                                const from = selected()
                                await props.onToggle(session, archived)
                                if (
                                  !button.isConnected &&
                                  document.activeElement === document.body &&
                                  open() === from
                                ) {
                                  const next = firstResult() ?? search
                                  next?.focus({ preventScroll: true })
                                }
                              }}
                            >
                              {action}
                            </button>
                          </div>
                        )
                      }}
                    </For>
                  </div>
                )}
              </For>
              <Show when={loading()}>
                <p class="workbench-island-message" role="status">
                  {t("loading")}
                </p>
              </Show>
              <Show when={failed().length}>
                <p class="workbench-island-message" role="alert">
                  {labels.listError}
                  <button type="button" onClick={retry}>
                    {labels.retry}
                  </button>
                </p>
              </Show>
              <Show when={!loading() && !failed().length && !visibleGroups().length}>
                <p class="workbench-island-message" role="status">
                  {needle() ? labels.noMatches : selected() === "archived" ? labels.archivedEmpty : labels.emptyList}
                </p>
              </Show>
            </div>
            <Show when={props.actionError}>
              <p class="workbench-island-message" role="alert">
                {labels.actionError}
              </p>
            </Show>
          </section>
        )}
      </Show>
    </div>
  )
}
