import type { Session } from "@redcode-ai/sdk/v2/client"
import { SealIcon } from "@redcode-ai/ui/seal-icon"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, Show } from "solid-js"
import { guiV2Locale, t } from "./strings"
import { sessionStamp, workbenchLabels, type Collection, type CollectionPhase } from "./workbench-home-data"
import { sessionDisplayTitle, workspaceHref } from "./workspace-sessions"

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
  const triggers = new Map<Collection, HTMLButtonElement>()
  let root!: HTMLDivElement
  let panel: HTMLElement | undefined
  let pinned: Collection | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let returningFocus = false

  const label = (group: Collection) => (group === "archived" ? labels.archiveTab : labels[group])
  const needsInput = createMemo(() => props.rowsFor("working").some((row) => props.waitingLabel(row.id)))

  function cancelClose() {
    clearTimeout(closeTimer)
  }
  function show(group: Collection) {
    cancelClose()
    if (open() !== group && panel) {
      const list = panel.querySelector(".workbench-island-list")
      if (list) list.scrollTop = 0
    }
    if (pinned !== group) pinned = undefined
    props.onBrowse()
    setOpen(group)
    if (group === "archived") props.loadArchives()
  }
  function close(restoreFocus = false) {
    const group = open()
    cancelClose()
    pinned = undefined
    setOpen(undefined)
    if (!group || !restoreFocus) return
    returningFocus = true
    triggers.get(group)?.focus({ preventScroll: true })
    returningFocus = false
  }

  createEffect(() => {
    if (!open()) return
    const dismissOutside = (event: PointerEvent) => {
      if (event.target instanceof Node && !root.contains(event.target)) close()
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return
      event.preventDefault()
      close(root.contains(document.activeElement))
    }
    document.addEventListener("pointerdown", dismissOutside)
    document.addEventListener("keydown", escape)
    onCleanup(() => {
      document.removeEventListener("pointerdown", dismissOutside)
      document.removeEventListener("keydown", escape)
    })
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
              data-action={group === "working" ? "home-activity" : undefined}
              data-pending={group === "working" && needsInput() ? "" : undefined}
              aria-expanded={open() === group}
              aria-controls={open() === group ? panelID : undefined}
              onPointerEnter={(event) => {
                if (event.pointerType !== "touch") show(group)
              }}
              onFocus={() => {
                if (!returningFocus) show(group)
              }}
              onClick={() => {
                if (pinned === group) return close()
                show(group)
                pinned = group
              }}
              onKeyDown={(event) => {
                if (event.key === "ArrowDown") {
                  event.preventDefault()
                  show(group)
                  const first = panel?.querySelector<HTMLElement>("a, button")
                  ;(first ?? panel)?.focus()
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
        {(group) => (
          <section id={panelID} ref={panel} tabindex="-1" class="workbench-island-popover" aria-label={label(group())}>
            <div class="workbench-island-list" data-collection={group()}>
              <Show
                when={props.phaseFor(group()) === "ready"}
                fallback={
                  <Show
                    when={props.phaseFor(group()) === "error"}
                    fallback={
                      <p class="workbench-island-message" role="status">
                        {t("loading")}
                      </p>
                    }
                  >
                    <p class="workbench-island-message" role="alert">
                      {labels.boardError}
                      <button
                        type="button"
                        onClick={() => (group() === "archived" ? props.loadArchives(true) : props.retryLive())}
                      >
                        {labels.retry}
                      </button>
                    </p>
                  </Show>
                }
              >
                <For
                  each={props.rowsFor(group())}
                  fallback={
                    <p class="workbench-island-message">
                      {group() === "archived" ? labels.archivedEmpty : labels.emptyLane}
                    </p>
                  }
                >
                  {(session) => {
                    const reason = () => group() === "working" && props.waitingLabel(session.id)
                    const archived = () => group() === "archived"
                    const action = () => (archived() ? labels.restoreAction : labels.archiveAction)
                    return (
                      <div class="workbench-island-row" data-session-id={session.id}>
                        <a
                          href={workspaceHref("code", props.projectID, session.id)}
                          aria-current={props.currentSessionID === session.id ? "page" : undefined}
                          data-waiting={reason() ? "" : undefined}
                          title={sessionDisplayTitle(session.title)}
                        >
                          <i aria-hidden="true" />
                          <span>{sessionDisplayTitle(session.title)}</span>
                          <small>
                            {reason() ||
                              (group() === "working" ? props.runningLabel(session.id) : sessionStamp(session))}
                          </small>
                        </a>
                        <button
                          type="button"
                          class="workbench-island-action"
                          data-action={archived() ? "island-restore" : "island-archive"}
                          aria-label={action() + " · " + sessionDisplayTitle(session.title)}
                          disabled={props.busy(session.id)}
                          onClick={async (event) => {
                            const button = event.currentTarget
                            const from = group()
                            await props.onToggle(session, from === "archived")
                            if (!button.isConnected && document.activeElement === document.body && open() === from) {
                              const next = panel?.querySelector<HTMLElement>("a, button")
                              ;(next ?? panel)?.focus({ preventScroll: true })
                            }
                          }}
                        >
                          {action()}
                        </button>
                      </div>
                    )
                  }}
                </For>
              </Show>
            </div>
            <Show when={props.actionError}>
              <p class="workbench-island-message">{labels.actionError}</p>
            </Show>
          </section>
        )}
      </Show>
    </div>
  )
}
