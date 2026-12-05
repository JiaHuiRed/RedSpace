import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createContext, createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js"
import { pathKey } from "@/utils/path-key"
import type { ProductMode } from "@/utils/product-mode"
import { isNewSessionRoute, sessionDisplayTitle, workspaceHref, type WorkspaceEntry } from "./workspace-sessions"
import { t } from "./strings"
import "./workspace-rail.css"

// A desktop rail toggle can rewrap the transcript. The mounted reader, not
// the navigation, owns the visible row and the single correction to scrollTop.
export const ReaderReflow = createContext<(hold: (change: () => void) => void) => () => void>()

type RailProps = {
  expanded: boolean
  setExpanded: (expanded: boolean) => void
  mode: ProductMode
  places: Readonly<Record<ProductMode, string>>
  items: WorkspaceEntry[]
  owner?: WorkspaceEntry
  sessionID?: string
  client?: OpencodeClient
  retitled?: { id: string; title: string }
}

function RecentLinks(props: RailProps) {
  const [list, setList] = createSignal<Session[] | "loading" | "error">("loading")
  const [retry, setRetry] = createSignal(0)
  createEffect(
    on([() => props.client, () => props.mode, () => props.owner, () => props.sessionID, retry], () => {
      const { client, mode, owner } = props
      if (!client) return void setList("loading")
      const controller = new AbortController()
      const options = { signal: controller.signal, throwOnError: true } as const
      const query = { roots: true, withUserMessages: true, limit: 12 }
      const request =
        mode === "code" && owner
          ? client.session.list({ ...query, directory: owner.directory, scope: "project" }, options)
          : client.experimental.session.list(
              {
                ...query,
                mode,
                ...(owner ? { directory: owner.directory, companionID: owner.id } : {}),
              },
              options,
            )
      setList("loading")
      onCleanup(() => controller.abort())
      void request.then(
        ({ data }) => {
          if (!controller.signal.aborted) setList(data ?? [])
        },
        () => {
          if (!controller.signal.aborted) setList("error")
        },
      )
    }),
  )
  const rows = createMemo(() => {
    const all = list()
    if (!Array.isArray(all)) return []
    const owners = new Map(props.items.map((item) => [item.id, item]))
    return all.flatMap((row) => {
      if (
        row.parentID ||
        row.time?.archived != null ||
        !row.directory ||
        (row.mode === "chat") !== (props.mode === "chat")
      )
        return []
      const owner = owners.get(props.mode === "chat" ? (row.companionID ?? "") : row.projectID)
      if (!owner || (props.owner && owner.id !== props.owner.id)) return []
      if (props.mode === "chat" && pathKey(row.directory) !== pathKey(owner.directory)) return []
      return [{ row, owner }]
    })
  })
  const title = (row: Session) => {
    const raw = props.retitled?.id === row.id ? props.retitled.title : row.title
    return sessionDisplayTitle(raw)
  }
  return (
    <div class="gui-v2-rail-recents" data-slot="rail-recents">
      <Show when={list() === "loading"}>
        <span role="status">{t("loading")}</span>
      </Show>
      <Show when={list() === "error"}>
        <button type="button" class="gui-v2-rail-retry" title={t("error.list")} onClick={() => setRetry((n) => n + 1)}>
          {t("retry")}
        </button>
      </Show>
      <Show when={Array.isArray(list())}>
        <For each={rows()} fallback={<p class="gui-v2-rail-note">{t("sessions.empty")}</p>}>
          {({ row, owner }) => (
            <a
              href={workspaceHref(props.mode, owner.id, row.id)}
              data-rail-session={row.id}
              aria-current={row.id === props.sessionID ? "page" : undefined}
              title={`${owner.title} / ${title(row)}`}
            >
              <span class="gui-v2-rail-row-title">{title(row)}</span>
              <Show when={!props.owner}>
                <small>{owner.title}</small>
              </Show>
            </a>
          )}
        </For>
      </Show>
    </div>
  )
}

export function WorkspaceRail(props: RailProps) {
  const [choosing, setChoosing] = createSignal(false)
  const [browseID, setBrowseID] = createSignal<string>()
  let aside!: HTMLElement
  let toggle!: HTMLButtonElement
  let historyHeading: HTMLHeadingElement | undefined
  const narrow = () => window.matchMedia("(max-width: 820px)").matches
  const canStart = () =>
    props.owner && (props.mode === "chat" || (props.owner.id !== "global" && props.owner.directory !== "/"))
  const close = () => {
    if (aside.contains(document.activeElement)) toggle.focus({ preventScroll: true })
    props.setExpanded(false)
    setChoosing(false)
    setBrowseID(undefined)
  }
  const expand = (pick = false) => {
    setChoosing(pick)
    setBrowseID(undefined)
    props.setExpanded(true)
  }
  createEffect(() => {
    if (!props.expanded) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return
      close()
    }
    const leave = (event: FocusEvent) => {
      if (narrow() && event.target instanceof Node && !aside.contains(event.target)) close()
    }
    document.addEventListener("keydown", escape)
    document.addEventListener("focusin", leave)
    onCleanup(() => {
      document.removeEventListener("keydown", escape)
      document.removeEventListener("focusin", leave)
    })
  })
  const preserveEditor = (event: PointerEvent) => {
    if (event.button === 0 && document.activeElement instanceof HTMLTextAreaElement) event.preventDefault()
  }
  return (
    <>
      <aside
        ref={aside}
        id="gui-v2-rail"
        class="gui-v2-rail"
        aria-label={t("rail.label")}
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return
          const link = event.target instanceof Element ? event.target.closest("a[href]") : null
          const href = link?.getAttribute("href")
          if (!href?.startsWith("#")) return
          event.preventDefault()
          if (narrow() && props.expanded) close()
          setChoosing(false)
          setBrowseID(undefined)
          location.hash = href
        }}
      >
        <button
          ref={toggle}
          type="button"
          class="gui-v2-rail-control gui-v2-rail-toggle"
          data-action="toggle-sidebar"
          title={t(props.expanded ? "rail.collapse" : "rail.expand")}
          aria-label={t(props.expanded ? "rail.collapse" : "rail.expand")}
          aria-expanded={props.expanded}
          aria-controls="gui-v2-rail-details"
          onPointerDown={preserveEditor}
          onClick={() => (props.expanded ? close() : expand())}
        >
          <Icon name="menu" />
          <span class="gui-v2-rail-label">{t("rail.label")}</span>
        </button>
        <nav class="gui-v2-rail-actions" aria-label={t("nav.label")}>
          <For each={["code", "chat"] as const}>
            {(mode) => (
              <a
                class="gui-v2-rail-control"
                href={props.mode === mode ? workspaceHref(mode) : props.places[mode]}
                data-mode={mode}
                aria-label={`${t(mode === "code" ? "catalog.workbench" : "catalog.people")} (${t(mode === "code" ? "mode.code" : "mode.chat")})`}
                title={t(mode === "code" ? "catalog.workbench" : "catalog.people")}
                aria-current={mode === props.mode ? "page" : undefined}
              >
                <Icon name={mode === "code" ? "console" : "speech-bubble"} />
                <span class="gui-v2-rail-label">{t(mode === "code" ? "catalog.workbench" : "catalog.people")}</span>
              </a>
            )}
          </For>
          <div class="gui-v2-rail-divider" />
          <button
            type="button"
            class="gui-v2-rail-control"
            data-action="rail-new"
            aria-label={t("sessions.new")}
            title={t("sessions.new")}
            onClick={() => {
              if (
                props.owner &&
                isNewSessionRoute(props.sessionID) &&
                (canStart() || props.sessionID?.startsWith("new:"))
              ) {
                if (narrow() && props.expanded) close()
                return
              }
              if (!canStart()) return expand(true)
              setChoosing(false)
              if (narrow() && props.expanded) close()
              location.hash = workspaceHref(props.mode, props.owner!.id, "new")
            }}
          >
            <Icon name="new-session" />
            <span class="gui-v2-rail-label">{t("sessions.new")}</span>
          </button>
          <button
            type="button"
            class="gui-v2-rail-control"
            data-action="rail-recent"
            aria-label={t("sessions.recent")}
            title={t("sessions.recent")}
            onClick={() => {
              expand()
              historyHeading?.focus({ preventScroll: true })
              historyHeading?.scrollIntoView({ block: "nearest" })
            }}
          >
            <Icon name="bullet-list" />
            <span class="gui-v2-rail-label">{t("sessions.recent")}</span>
          </button>
        </nav>
        <div class="gui-v2-rail-details" id="gui-v2-rail-details" hidden={!props.expanded}>
          <Show when={props.expanded}>
            <Show when={!choosing()}>
              <div class="gui-v2-rail-section">
                <h2 tabindex="-1" ref={historyHeading}>
                  {props.owner?.title || t("sessions.recent")}
                </h2>
                <Show when={props.client}>
                  <RecentLinks {...props} />
                </Show>
              </div>
            </Show>
            <div class="gui-v2-rail-section">
              <div class="gui-v2-rail-section-head">
                <h2>
                  {t(choosing() ? "rail.choose" : props.mode === "code" ? "catalog.projects" : "catalog.companions")}
                </h2>
                <a href={workspaceHref(props.mode)}>{t("rail.all")}</a>
              </div>
              <For each={props.items.filter((item) => !choosing() || props.mode === "chat" || item.id !== "global")}>
                {(item) => (
                  <div class="gui-v2-rail-project">
                    <div class="gui-v2-rail-owner-line">
                      <a
                        class="gui-v2-rail-owner"
                        data-rail-owner={item.id}
                        href={workspaceHref(props.mode, item.id, ...(choosing() ? ["new"] : []))}
                        aria-current={props.owner?.id === item.id ? "location" : undefined}
                        title={item.directory}
                      >
                        <Icon name={props.mode === "code" ? "folder" : "speech-bubble"} />
                        <span>
                          <b>{item.title}</b>
                          <small>{item.detail}</small>
                        </span>
                      </a>
                      <Show when={!choosing() && props.client && item.id !== props.owner?.id}>
                        <button
                          type="button"
                          class="gui-v2-rail-disclose"
                          data-browse-owner={item.id}
                          aria-label={`${t("sessions.recent")}: ${item.title}`}
                          title={`${t("sessions.recent")}: ${item.title}`}
                          aria-expanded={browseID() === item.id}
                          onClick={() => setBrowseID(browseID() === item.id ? undefined : item.id)}
                        >
                          <Icon name={browseID() === item.id ? "chevron-down" : "chevron-right"} />
                        </button>
                      </Show>
                    </div>
                    <Show when={!choosing() && props.client && item.id !== props.owner?.id && browseID() === item.id}>
                      <div class="gui-v2-rail-branch" data-rail-branch={item.id}>
                        <RecentLinks {...props} owner={item} />
                      </div>
                    </Show>
                  </div>
                )}
              </For>
            </div>
          </Show>
        </div>
      </aside>
      <Show when={props.expanded}>
        <button type="button" tabindex="-1" class="gui-v2-rail-scrim" aria-label={t("rail.collapse")} onClick={close} />
      </Show>
    </>
  )
}
