import { sessionMarks } from "./session-trail"
import { HISTORY_MIME, useReaderActions, type HistoryScope } from "./reader-actions"
import { historyText, WorkspaceHistorySearch } from "./workspace-history-search"
import { pathKey } from "@/utils/path-key"
import type { Session } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { SealIcon } from "@redcode-ai/ui/seal-icon"
import { createEffect, createMemo, createSignal, createUniqueId, For, on, onCleanup, onMount, Show, useContext } from "solid-js"
import { guiV2Locale, t } from "./strings"
import { sessionStamp, workbenchLabels, type Collection, type CollectionPhase } from "./workbench-home-data"
import { rankSessionTitles, sessionDisplayTitle, workspaceHref } from "./workspace-sessions"
import { MusicCaption, MusicIcon, MusicPanel, musicLabels } from "./music-panel"
import type { MusicPlayer } from "./music-player"
import type { IslandClipboard } from "./island-clipboard"
import { ClipboardIcon, IslandClipboardPanel, clipboardLabels } from "./island-clipboard-panel"
import { IslandCompanions, IslandPortrait, type IslandActivity } from "./island-companions"
import { Envelope, MailDialog } from "@/pet/post-office"
import { ReaderActivityContext, useCompanionGuests } from "./workspace-pet"
import { createV2Tooltip } from "./v2-tooltip"
import { bindShortcut, completionBlocksNavigation, prevSessionKey, nextSessionKey, prevUnreadKey, nextUnreadKey, isTypingKey, matchesWorkspaceShortcut, searchShortcut, shortcutAria, shortcutLabel, workspaceBinding } from "./workspace-shortcuts"
import "./workbench-activity-island.css"

const collections = ["working", "idle", "archived"] as const
const compactIcons = { working: "status", idle: "speech-bubble", archived: "archive" } as const
const pagingCopy = {
  zh: { more: "查看更多", searching: "当前只搜索已加载的会话。" },
  en: { more: "Show more", searching: "Searching loaded sessions only." },
}[guiV2Locale]

export type IslandSessions = {
  projectID: string
  currentSessionID?: string
  onBrowse: () => void
  rowsFor: (group: Collection) => readonly Session[]
  pendingRows?: () => readonly Session[]
  pendingError?: () => boolean
  phaseFor: (group: Collection) => CollectionPhase
  hasMore?: (group: Collection) => boolean
  loadingMore?: (group: Collection) => boolean
  loadMore?: (group: Collection) => void
  moreError?: (group: Collection) => boolean
  waitingLabel: (sessionID: string) => string | undefined
  runningLabel: (sessionID: string) => string
  loadArchives: (refresh?: boolean) => void
  retryLive: () => void
  busy: (id: string) => boolean
  actionError: boolean
  onToggle: (session: Session, archived: boolean) => Promise<void>
}

export type IslandApproval = { id: string; href: string; sessionID: string; title: string; historical?: boolean; project?: string; kind?: "approval" | "question" }
type Tab = Collection | "completed" | "music" | "approvals" | "clipboard"
type Notice = { kind: "complete" | "approval"; title: string }
const noticeDuration = 2800

export function ActivityIsland(props: {
  serverKey?: string
  sessions?: IslandSessions
  history?: HistoryScope
  onUnauthorized?: () => void
  music?: MusicPlayer
  clipboard?: IslandClipboard
  mode?: "code" | "chat"
  approvals?: readonly IslandApproval[]
  currentSessionID?: string
  reply?: Pick<Session, "title"> & { href?: string; sessionID?: string }
}) {
  const guests = useCompanionGuests()
  const marks = sessionMarks(
    () => JSON.stringify([props.serverKey, props.mode ?? "code", props.sessions?.projectID]),
    () => props.sessions?.currentSessionID,
  )
  const reader = useContext(ReaderActivityContext)
  const sessions = () => props.sessions!
  const [visit, setVisit] = createSignal<{
    model: IslandSessions; href: string; step: number; unread: boolean
  }>()
  function cycle(step: number, unread = false) {
    const model = props.sessions
    if (!model || open() || completionBlocksNavigation()) return false
    model.onBrowse()
    setVisit({ model, href: location.hash, step, unread })
  }
  bindShortcut(prevSessionKey, () => cycle(-1))
  bindShortcut(nextSessionKey, () => cycle(1))
  bindShortcut(prevUnreadKey, () => cycle(-1, true))
  bindShortcut(nextUnreadKey, () => cycle(1, true))
  createEffect(() => {
    const move = visit()
    if (!move) return
    const model = move.model
    if (model !== props.sessions || location.hash !== move.href) return void setVisit(undefined)
    const phase = model.phaseFor("working")
    if (phase === "unloaded" || phase === "loading") return
    setVisit(undefined)
    if (phase !== "ready" || !document.hasFocus()) return
    const rows = [...(model.pendingRows?.() ?? []), ...(["working", "idle"] as const).flatMap((group) => {
      const list = model.rowsFor(group)
      return [...list.filter((r) => marks.get(r.id)?.pinned), ...list.filter((r) => !marks.get(r.id)?.pinned)]
    })]
    const start = rows.findIndex((row) => row.id === props.currentSessionID)
    const origin = start < 0 && move.step < 0 ? 0 : start
    for (let i = 1; i <= rows.length; i++) {
      const row = rows[(origin + move.step * i + rows.length) % rows.length]!
      if (row.id === props.currentSessionID || (move.unread && !marks.get(row.id)?.unread)) continue
      location.hash = workspaceHref(props.mode ?? "code", model.projectID, row.id)
      return
    }
  })
  const musicMode = () =>
    !!props.music && (props.music.state.view ?? (props.mode === "chat" ? "music" : "sessions")) === "music"
  let modeButton: HTMLButtonElement | undefined
  const labels = workbenchLabels(guiV2Locale)
  const panelID = createUniqueId()
  const approvalLabel = () => approvals().some((row) => row.kind === "question")
    ? (guiV2Locale === "zh" ? "待处理" : "Pending requests")
    : (guiV2Locale === "zh" ? "待授权" : "Awaiting approval")
  const pendingLabel = { zh: "状态同步中", en: "Syncing status" }[guiV2Locale]
  const [open, setOpen] = createSignal<Tab>()
  const [mail, setMail] = createSignal(false)
  type Completion = { title: string; href: string; sessionID: string }
  const [completed, setCompleted] = createSignal<Completion[]>([])
  const [hovered, setHovered] = createSignal(false)
  const [notice, setNotice] = createSignal<Notice>()
  const readerActions = useReaderActions()
  const [query, setQuery] = createSignal("")
  // Undefined means title filtering. Body search only runs on explicit submission.
  const [history, setHistory] = createSignal<{ q: string; scope: HistoryScope }>()
  function setSubmitted(q?: string) {
    const scope = props.history
    setHistory(q !== undefined && scope && props.mode === "code" ? { q, scope } : undefined)
  }
  // Never re-submit a keyword to a different server, worktree or workspace.
  createEffect(on(
    () => props.history,
    (next, prev) => {
      if (prev?.client === next?.client && prev?.directory === next?.directory &&
        prev?.projectID === next?.projectID && prev?.workspace === next?.workspace) return
      setHistory(undefined)
      readerActions?.endQuote()
    },
    { defer: true },
  ))
  const needle = createMemo(() => query().trim().toLowerCase())
  const triggers = new Map<Tab, HTMLButtonElement>()
  const binding = () => workspaceBinding(searchShortcut)
  const shortcut = () => shortcutLabel(binding())
  let root!: HTMLDivElement
  let fold!: HTMLDivElement
  let folding: Animation | undefined
  let panel: HTMLElement | undefined
  let search: HTMLInputElement | undefined
  let pinned: Tab | undefined
  let returnTo: HTMLElement | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let returningFocus = false
  const musicTabTip = createV2Tooltip({
    label: () => (musicMode() ? musicLabels.toSessions : musicLabels.toMusic),
  })

  const label = (group: Tab) =>
    group === "completed" ? t("desktop.notify.complete") : group === "clipboard" ? clipboardLabels.title : group === "approvals" ? approvalLabel() : group === "music" ? musicLabels.music : group === "archived" ? labels.archiveTab : labels[group]
  // Keep current-session requests in the subscription. They become visible on navigation
  // without being treated as new events or reopening a dismissed panel.
  const approvals = createMemo(() => (props.approvals ?? []).filter((row) => row.sessionID !== props.currentSessionID))
  const approvalSessions = createMemo(() => {
    const targets = new Map<string, IslandApproval & { reasons: Set<string> }>()
    for (const row of approvals()) {
      const target = targets.get(row.href) ?? { ...row, reasons: new Set<string>() }
      target.reasons.add(t(row.kind === "question" ? "desktop.notify.question" : "desktop.notify.approval"))
      targets.set(row.href, target)
    }
    return [...targets.values()]
  })
  const needsInput = createMemo(() => props.sessions?.rowsFor("working").some((row) => sessions().waitingLabel(row.id)))
  const activity = createMemo<IslandActivity>(() => {
    if (open() === "approvals" || notice()?.kind === "approval") return "approval"
    if (notice()) return "complete"
    if (open() === "clipboard") return "clipboard"
    if (open() === "music" || musicMode()) return "music"
    const current = reader?.current()
    if (approvals().length || needsInput() || current?.permissions?.length || current?.questions?.length) return "approval"
    if (props.sessions?.rowsFor("working").length || (current?.status && current.status.type !== "idle")) return "working"
    return props.music?.state.playing ? "music" : guests.night() ?? "resting"
  })
  const groups = createMemo<readonly Collection[]>(() => {
    const group = open()
    return history() || !group || group === "completed" || group === "music" || group === "approvals" || group === "clipboard" || !props.sessions ? [] : needle() ? collections : [group]
  })
  const pendingRows = createMemo(() => {
    if (!groups().length || (open() === "archived" && !needle())) return []
    const rows = props.sessions?.pendingRows?.() ?? []
    return rankSessionTitles(rows, needle())
  })
  const matches = createMemo(() => {
    const result: Partial<Record<Collection, readonly Session[]>> = {}
    const text = needle()
    for (const group of groups()) {
      if (sessions().phaseFor(group) !== "ready") continue
      const rows = sessions().rowsFor(group)
      const ranked = rankSessionTitles(rows, text)
      result[group] = text || group === "archived" ? ranked : [
        ...ranked.filter((row) => marks.get(row.id)?.pinned),
        ...ranked.filter((row) => !marks.get(row.id)?.pinned),
      ]
    }
    return result
  })
  const visibleGroups = createMemo(() => groups().filter((id) => matches()[id]?.length))
  const pageGroups = createMemo(() => groups().filter((id) =>
    sessions().phaseFor(id) === "ready" &&
    (sessions().hasMore?.(id) || sessions().loadingMore?.(id) || sessions().moreError?.(id)),
  ))
  const loading = () => groups().some((id) => ["loading", "unloaded"].includes(sessions().phaseFor(id)))
  const failed = () => groups().filter((id) => sessions().phaseFor(id) === "error")
  const countFor = (group: Collection) => {
    if (props.sessions?.phaseFor(group) !== "ready") return ""
    const count = sessions().rowsFor(group).length
    if (group !== "archived" && sessions().pendingRows?.().length) return count ? count + "+" : "…"
    return count + (sessions().hasMore?.(group) ? "+" : "")
  }
  function retry() {
    const errors = failed()
    if (errors.some((id) => id !== "archived")) sessions().retryLive()
    if (errors.includes("archived")) sessions().loadArchives(true)
  }

  function cancelClose() {
    clearTimeout(closeTimer)
    closeTimer = undefined
  }

  function scheduleClose(delay: number) {
    cancelClose()
    closeTimer = setTimeout(() => close(), delay)
  }

  // Only the empty glass shell folds back. Removing the controls immediately
  // keeps a closing list out of hit testing and keyboard navigation.
  function foldPanel() {
    if (!panel?.isConnected || !fold.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return
    const { offsetWidth: width, offsetHeight: height } = panel
    if (!width || !height) return
    const scale = `scale(${root.offsetWidth / width}, ${root.offsetHeight / height})`
    folding = fold.animate(
      [
        { width: width + "px", height: height + "px", visibility: "visible", transform: "scale(1)", opacity: 1 },
        { width: width + "px", height: height + "px", visibility: "visible", transform: scale, opacity: 0 },
      ],
      { duration: 175, easing: "cubic-bezier(.3,0,.22,1)" },
    )
    // Reopening mid-fold cancels the animation and rejects its finished promise.
    void folding.finished.catch(() => {})
  }

  function show(group: Tab) {
    cancelClose()
    folding?.cancel()
    setNotice(undefined)
    if (open() !== group) {
      setSubmitted(undefined)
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
    if (group) foldPanel()
    setNotice(undefined)
    setOpen(undefined)
    readerActions?.endQuote()
    setSubmitted(undefined)
    setQuery("")
    if (!group || !restoreFocus) return
    returningFocus = true
    const target = previous?.isConnected
      ? previous
      : triggers.get(group)?.isConnected
        ? triggers.get(group)
        : modeButton
    target?.focus({ preventScroll: true })
    returningFocus = false
  }
  createEffect(on(() => approvals().length, (count) => {
    if (!count && open() === "approvals") close(root?.contains(document.activeElement))
    if (!count && notice()?.kind === "approval") setNotice(undefined)
  }))
  createEffect(on([notice, hovered], ([value, over]) => {
    if (!value || (over && value.kind === "complete")) return
    const timer = setTimeout(() => setNotice(undefined), noticeDuration)
    onCleanup(() => clearTimeout(timer))
  }))
  createEffect(on(() => props.reply, (reply) => {
    if (!reply) {
      setCompleted([])
      if (notice()?.kind === "complete") setNotice(undefined)
      return
    }
    if (reply.href && reply.sessionID && reply.sessionID !== props.currentSessionID) {
      const item = { href: reply.href, sessionID: reply.sessionID, title: sessionDisplayTitle(reply.title) }
      setCompleted((list) => [item, ...list.filter((row) => row.href !== item.href)].slice(0, 24))
    }
    if (open() === "approvals" || notice()?.kind === "approval") return
    if (reply.sessionID && reply.sessionID === props.currentSessionID && completed().length) return
    setNotice({ kind: "complete", title: sessionDisplayTitle(reply.title) })
  }, { defer: true }))
  createEffect(on(
    () => props.approvals,
    (rows, previous) => {
      const latest = rows?.[0]
      if (!latest || latest.historical || latest.sessionID === props.currentSessionID) return
      if (!document.hasFocus() || previous?.some((row) => row.id === latest.id)) return
      // Give a second request a full reading interval without folding a list
      // that the user has already taken over with the pointer or keyboard.
      if (open() === "approvals") {
        if (closeTimer !== undefined) scheduleClose(noticeDuration)
        return
      }
      // Keep an open editor, search or player in place. The badge is independent
      // of the short notice and stays until the request is resolved.
      if (open() || musicMode() || root.contains(document.activeElement)) {
        setNotice({ kind: "approval", title: sessionDisplayTitle(latest.title) })
        return
      }
      show("approvals")
      scheduleClose(noticeDuration)
    },
  ))
  createEffect(on(() => props.currentSessionID, (id) => {
    if (id) setCompleted((list) => list.filter((row) => row.sessionID !== id))
  }))
  function openCompletion() {
    const rows = completed()
    if (rows.length > 1) {
      show("completed")
      pinned = "completed"
      firstResult()?.focus()
      return
    }
    close()
    if (rows[0]) location.hash = rows[0].href
  }
  const firstResult = () => panel?.querySelector<HTMLAnchorElement>(".workbench-island-row a")
  const firstPageAction = () => panel?.querySelector<HTMLButtonElement>('[data-action="island-load-more"], [data-slot="history-results"] button')
  function PageAction(props: { group: Collection }) {
    const working = () => sessions().loadingMore?.(props.group) === true
    const error = () => sessions().moreError?.(props.group) === true
    const caption = () => working() ? t("loading") : error() ? labels.retry : pagingCopy.more
    let focused = false
    const tab = open()
    onCleanup(() => {
      if (!focused) return
      // Last page removes this control. Restore an in-panel focus target,
      // but never steal focus on a tab change, navigation or dismissal.
      queueMicrotask(() => {
        if (open() === tab && document.activeElement === document.body) search?.focus({ preventScroll: true })
      })
    })
    return (
      <button
        type="button"
        data-action="island-load-more"
        data-group={props.group}
        data-page-error={error() ? "" : undefined}
        aria-disabled={working() || undefined}
        aria-label={caption() + " · " + label(props.group)}
        onFocus={() => {
          focused = true
          cancelClose()
          pinned = open()
        }}
        onBlur={(event) => {
          if (event.relatedTarget != null) focused = false
        }}
        onClick={(event) => {
          if (working()) return
          event.currentTarget.focus({ preventScroll: true })
          sessions().loadMore?.(props.group)
        }}
      >
        {caption()}{needle() ? " · " + label(props.group) : ""}
      </button>
    )
  }

  createEffect(() => {
    const group = open()
    if (!group) {
      if (props.sessions && props.music?.state.view === "sessions") sessions().onBrowse()
      return
    }
    if (group === "approvals" || group === "completed") return
    if (group === "clipboard") { void props.clipboard?.load(); return }
    if (group === "music") {
      void props.music?.load()
      return
    }
    if (!props.sessions || history()) return
    sessions().onBrowse()
    if (group === "archived" || needle()) sessions().loadArchives()
  })

  function toggleMusic(fromRail = false) {
    const player = props.music
    if (!player) return
    // A new Chat window already shows the music caption; the rail opens the source choices.
    const firstOpen = fromRail && !player.state.view && !player.current()
    if (musicMode() && !firstOpen) {
      close()
      player.setView("sessions")
      return
    }
    player.setView("music")
    if (player.state.playing) return close()
    if (fromRail && document.activeElement instanceof HTMLElement) returnTo = document.activeElement
    show("music")
    pinned = "music"
    if (fromRail) triggers.get("music")?.focus({ preventScroll: true })
  }

  function openSearch(query?: string) {
    const active = document.activeElement
    if (active instanceof HTMLElement && active !== document.body && !root.contains(active)) returnTo = active
    if (musicMode()) props.music?.setView("sessions")
    show(open() === "completed" || open() === "music" || open() === "approvals" || open() === "clipboard" ? "working" : (open() ?? "working"))
    if (query !== undefined) {
      setSubmitted(undefined)
      setQuery(query)
    }
    search?.focus({ preventScroll: true })
    search?.select()
  }

  // SessionData can publish the directory after the island has mounted.
  createEffect(() => {
    if (props.sessions) readerActions?.registerTitles(openSearch)
  })

  onMount(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isTypingKey(event)) return
      if (event.key === "Escape" && open()) {
        if (document.querySelector('dialog[open], [aria-modal="true"], [role="alertdialog"]')) return
        event.preventDefault()
        if (needle() && root.contains(document.activeElement)) {
          if (history()) setSubmitted("")
          setQuery("")
          search?.focus({ preventScroll: true })
        } else close(root.contains(document.activeElement))
        return
      }
      if (
        !props.sessions ||
        (props.mode === "chat" && musicMode()) ||
        !matchesWorkspaceShortcut(searchShortcut, event)
      )
        return
      event.preventDefault()
      openSearch()
    }
    const toggleMusicFromRail = () => toggleMusic(true)
    window.addEventListener("gui-v2:toggle-music", toggleMusicFromRail)
    onCleanup(() => window.removeEventListener("gui-v2:toggle-music", toggleMusicFromRail))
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
      [() => props.sessions?.projectID, () => props.sessions?.currentSessionID, () => props.mode],
      ([project, session, mode], previous) => {
        // The header can be used before the home project's first response. Publishing that
        // initial scope is not navigation. A real project, session or mode change still closes it.
        if (!previous || (!previous[0] && project && !session && previous[2] === mode)) return
        if (open() !== "music" && open() !== "clipboard") close()
      },
    ),
  )
  createEffect(
    on(
      musicMode,
      (showMusic) => {
        if (open() && open() !== "approvals" && open() !== "clipboard" && (open() === "music") !== showMusic) close()
      },
      { defer: true },
    ),
  )
  onCleanup(() => {
    cancelClose()
    folding?.cancel()
  })

  function changeScope(body: boolean) {
    setSubmitted(body ? query().trim() : undefined)
    search?.focus({ preventScroll: true })
  }

  function quoteScope(row: Session) {
    const scope = props.history
    if (props.mode === "code" && scope && row.projectID === scope.projectID && row.workspaceID === scope.workspace &&
      pathKey(row.directory) === pathKey(scope.directory) && readerActions?.editor(scope)) return scope
  }
  function sessionQuote(row: Session) {
    const title = sessionDisplayTitle(row.title).replace(/\s+/g, " ").slice(0, 160).replace(/[\uD800-\uDBFF]$/, "")
    return `${historyText("session", { title })} (${row.id})`
  }

  return (
    <div
      class="workbench-island"
      ref={root}
      data-open={open()}
      data-activity={activity()}
      data-notice={notice()?.kind}
      data-island-view={musicMode() ? "music" : "sessions"}
      data-clipboard-drag={props.clipboard?.state.dragging || undefined}
      onDragOver={(event) => {
        if (!props.clipboard || !event.dataTransfer || event.dataTransfer.types.includes(HISTORY_MIME)) return
        event.preventDefault()
        event.dataTransfer.dropEffect = "copy"
      }}
      onDrop={(event) => {
        const c = props.clipboard
        if (!c || !event.dataTransfer || event.dataTransfer.types.includes(HISTORY_MIME)) return
        event.preventDefault()
        event.stopPropagation()
        const text = event.dataTransfer.getData("text/plain")
        const source = text && text === c.state.selection?.text ? c.state.selection.source : undefined
        void c.drop(event.dataTransfer, source)
      }}
      onPointerEnter={() => {
        cancelClose()
        setHovered(true)
        if (notice()?.kind === "approval") setNotice(undefined)
      }}
      onPointerLeave={(event) => {
        setHovered(false)
        if (event.pointerType !== "touch" && open() && !pinned) scheduleClose(320)
      }}
      onFocusOut={(event) => {
        if (event.relatedTarget instanceof Node && !root.contains(event.relatedTarget)) close()
      }}
    >
      <div class="workbench-island-bar" role="group" aria-label={labels.activity}>
        <button
          type="button"
          class="island-seal"
          data-action="island-toggle"
          aria-label={musicMode() ? musicLabels.music : labels.activity}
          aria-expanded={!!open()}
          onClick={() => {
            if (open()) return close()
            const first = approvals().length ? "approvals" : musicMode() ? "music" : "working"
            show(first)
            pinned = first
          }}
        >
          <Show when={!open() && !guests.solo()} fallback={<SealIcon aria-hidden="true" />}>
            <IslandPortrait activity={activity()} egg={guests.egg()} />
            <Show when={activity() === "postcard" || activity() === "sleeping"}>
              <span class="island-envelope"><Envelope /></span>
            </Show>
          </Show>
        </button>
        <Show when={completed().length && !notice() && open() !== "completed"}>
          <button type="button" data-action="island-completed" onClick={openCompletion}
            aria-label={t("desktop.notify.complete") + " " + completed().length}
            data-v2-tooltip={t("desktop.notify.complete")}>
            <Icon name="check" size="small" /><b>{completed().length}</b>
          </button>
        </Show>
        <Show when={approvals().length}>
          <button
            type="button"
            data-island-tab="approvals"
            aria-label={approvalLabel() + " " + approvals().length}
            data-v2-tooltip={approvalLabel()}
            data-pending=""
            ref={(node) => triggers.set("approvals", node)}
            aria-expanded={open() === "approvals"}
            aria-controls={open() === "approvals" ? panelID : undefined}
            onClick={() => {
              const targets = approvalSessions()
              if (targets.length === 1) {
                close()
                location.hash = targets[0]!.href
                return
              }
              if (open() === "approvals") return close()
              show("approvals")
              pinned = "approvals"
            }}
            onKeyDown={(event) => {
              if (event.key !== "ArrowDown") return
              event.preventDefault()
              show("approvals")
              pinned = "approvals"
              firstResult()?.focus()
            }}
          >
            <Icon name="shield" size="small" />
            <span class="island-tab-label">{approvalLabel()}</span>
            <b>{approvals().length}</b>
          </button>
        </Show>
        <div class="island-center">
          <Show when={musicMode() && props.music}>
            {(player) => (
              <button
                type="button"
                class="music-caption-button"
                data-action="music-caption"
                ref={(node) => {
                  triggers.set("music", node)
                }}
                aria-controls={open() === "music" ? panelID : undefined}
                aria-expanded={open() === "music"}
                onPointerEnter={(event) => {
                  if (event.pointerType !== "touch") show("music")
                }}
                onFocus={() => {
                  if (!returningFocus) show("music")
                }}
                onClick={() => {
                  if (pinned === "music") return close()
                  show("music")
                  pinned = "music"
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault()
                    show("music")
                    panel?.querySelector<HTMLElement>(".music-panel button:not(:disabled)")?.focus()
                  }
                }}
              >
                <MusicCaption player={player()} />
              </button>
            )}
          </Show>
          <For each={musicMode() ? [] : collections}>
            {(group, index) => (
              <button
                type="button"
                ref={(node) => {
                  triggers.set(group, node)
                }}
                data-island-tab={group}
                aria-label={[label(group), countFor(group)].filter(Boolean).join(" ")}
                data-v2-tooltip={label(group)}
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
                  setSubmitted(undefined)
                  setQuery("")
                  pinned = group
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowDown") {
                    event.preventDefault()
                    show(group)
                    const first = firstResult() ?? firstPageAction() ?? search
                    first?.focus()
                    return
                  }
                  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return
                  event.preventDefault()
                  const next = (index() + (event.key === "ArrowLeft" ? -1 : 1) + collections.length) % collections.length
                  triggers.get(collections[next])?.focus()
                }}
              >
                <Icon name={compactIcons[group]} size="small" />
                <span class="island-tab-label">{label(group)}</span>
                <b>
                  {countFor(group)}
                </b>
              </button>
            )}
          </For>
          <span class="island-notice" role="status" aria-atomic="true">
            <Show when={notice()}>
              {(message) => (
                <>
                  <Show when={message().kind === "complete"} fallback={<span>{message().title}</span>}>
                    <button type="button" data-action="open-completion" onClick={openCompletion}>
                      <b>{t("desktop.notify.complete")}{completed().length > 1 ? " · " + completed().length : ""}</b>
                      <span>{message().title}</span>
                    </button>
                  </Show>
                </>
              )}
            </Show>
          </span>
        </div>
        <Show when={props.music}>
          {(p) => (
            <>
              <button
                type="button"
                class="music-tab"
                data-island-tab="music"
                data-action="music-toggle-mode"
                ref={modeButton}
                data-playing={p().state.playing ? "" : undefined}
                aria-pressed={musicMode()}
                aria-label={musicMode() ? musicLabels.toSessions : musicLabels.toMusic}
                {...musicTabTip.trigger}
                onClick={() => toggleMusic()}
              >
                <MusicIcon name="music" />
              </button>
              {musicTabTip.tooltip()}
            </>
          )}
        </Show>
        <Show when={props.clipboard}>{(clipboard) => (
          <button type="button" data-island-tab="clipboard" data-action="island-clipboard"
            ref={(node) => triggers.set("clipboard", node)}
            aria-label={clipboardLabels.title} aria-expanded={open() === "clipboard"}
            aria-controls={open() === "clipboard" ? panelID : undefined}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              if (open() === "clipboard") return close()
              show("clipboard")
              pinned = "clipboard"
            }} onKeyDown={(event) => {
              if (event.key !== "ArrowDown") return
              event.preventDefault()
              show("clipboard")
              pinned = "clipboard"
              panel?.querySelector<HTMLElement>(".island-clipboard-panel button:not(:disabled), .island-clipboard-paste")?.focus()
            }}>
            <ClipboardIcon /><Show when={clipboard().state.items.length}><b>{clipboard().state.items.length}</b></Show>
          </button>
        )}</Show>
      </div>
      <div class="workbench-island-fold" ref={fold} aria-hidden="true" />
      <Show when={mail() && guests.baby?.view.record}>{(record) => (
        <MailDialog b={record()} controller={guests.baby!} close={() => setMail(false)} />
      )}</Show>
      <Show when={props.clipboard?.state.dragging}><div class="island-clipboard-drop">{clipboardLabels.drop}</div></Show>
      <Show when={open()}>
        {(selected) => (
          <section
            id={panelID}
            ref={panel}
            class="workbench-island-popover"
            data-guests={!guests.solo() || undefined}
            data-pane={selected() === "music" ? "music" : "sessions"}
            aria-label={needle() ? labels.search : label(selected())}
            onFocusIn={() => {
              if (selected() !== "music" && selected() !== "approvals") return
              cancelClose()
              pinned = selected()
            }}
          >
            <Show when={!guests.solo()}>
              <IslandCompanions activity={activity()} egg={guests.egg()} onMail={() => setMail(true)} />
            </Show>
            <div class="island-pane">
              <Show when={selected() === "clipboard" && props.clipboard}>{(clipboard) => <IslandClipboardPanel clipboard={clipboard()} />}</Show>
              <Show when={selected() === "completed"}>
                <div class="workbench-island-results">
                  <div class="workbench-island-list" data-collection="completed">
                    <For each={completed()}>{(row) => (
                      <div class="workbench-island-row" data-session-id={row.sessionID}>
                        <a href={row.href} onClick={() => close()}>
                          <span class="workbench-island-entry"><strong>{row.title}</strong></span>
                        </a>
                      </div>
                    )}</For>
                  </div>
                </div>
              </Show>
              <Show when={selected() === "approvals"}>
                <div class="workbench-island-results">
                  <div class="workbench-island-list" data-collection="working">
                    <For each={approvalSessions()}>
                      {(approval) => (
                        <div class="workbench-island-row" data-session-id={approval.sessionID}>
                          <a href={approval.href} data-waiting="" onClick={() => close()}>
                            <i aria-hidden="true" />
                            <span class="workbench-island-entry">
                              <strong>{sessionDisplayTitle(approval.title)}</strong>
                              <small>
                                <span data-slot="island-row-status">{[approval.project, ...approval.reasons].filter(Boolean).join(" · ")}</span>
                              </small>
                            </span>
                          </a>
                        </div>
                      )}
                    </For>
                  </div>
                </div>
              </Show>
              <Show
                when={selected() !== "completed" && selected() !== "music" && selected() !== "approvals" && selected() !== "clipboard" && props.sessions}
                fallback={
                  <Show when={selected() !== "completed" && selected() !== "approvals" && selected() !== "clipboard"}>
                    <Show
                      when={selected() === "music" && props.music}
                      fallback={
                        <p class="workbench-island-message" role="status">
                          {t(props.mode === "chat" ? "empty.chat" : "empty.code")}
                        </p>
                      }
                    >
                      {(p) => <MusicPanel player={p()} />}
                    </Show>
                  </Show>
                }
              >
                <Show when={props.history || readerActions?.current()?.sessionID}>
                  <div class="island-search-scope">
                    <Show when={props.history} fallback={<span>{t("compose.titles")}</span>}>
                      <button type="button" data-action="search-workspace-titles" aria-pressed={!history()}
                        onClick={() => changeScope(false)}>{t("compose.titles")}</button>
                      <button type="button" data-action="search-workspace-body" aria-pressed={!!history()}
                        onClick={() => changeScope(true)}>{historyText("scope")}</button>
                    </Show>
                    <Show when={readerActions?.current()?.sessionID}>
                      <button type="button" data-action="search-current-body" onClick={() => {
                        const value = query()
                        close()
                        readerActions?.current()?.find(value)
                      }}>{props.history ? historyText("current") : t("compose.body")} →</button>
                    </Show>
                  </div>
                </Show>
                <div class="workbench-island-search">
                  <Icon name="magnifying-glass" size="small" />
                  <input
                    type="search"
                    ref={search}
                    data-slot="island-search"
                    autocomplete="off"
                    aria-label={history() ? historyText("placeholder") : labels.search}
                    placeholder={history() ? historyText("placeholder") : labels.search}
                    aria-keyshortcuts={shortcutAria(binding())}
                    value={query()}
                    onFocus={() => {
                      cancelClose()
                      pinned = selected()
                    }}
                    onInput={(event) => {
                      setQuery(event.currentTarget.value)
                      if (history()?.q) setSubmitted("")
                    }}
                    onKeyDown={(event) => {
                      if (isTypingKey(event)) return
                      if (event.key === "ArrowDown" || (event.key === "Enter" && needle())) {
                        event.preventDefault()
                        const first = firstResult()
                        if (event.key === "Enter" && history()) {
                          if (history()?.q === query().trim()) (first ?? firstPageAction())?.focus()
                          else setSubmitted(query().trim())
                        } else if (event.key === "Enter") first?.click()
                        else (first ?? firstPageAction())?.focus()
                      }
                    }}
                  />
                  <Show when={history()} fallback={<Show when={shortcut()}>{(keys) => <kbd aria-hidden="true">{keys()}</kbd>}</Show>}>
                    <button type="button" class="workbench-island-action" disabled={!needle()}
                      onClick={() => setSubmitted(query().trim())}>{historyText("search")}</button>
                  </Show>
                </div>
                <Show when={history()} keyed>
                  {(request) => <WorkspaceHistorySearch scope={request.scope} query={request.q} close={close}
                    onUnauthorized={props.onUnauthorized} />}
                </Show>
                <Show when={!history()}><div class="workbench-island-results">
                  <div class="workbench-island-list">
                    <Show when={pendingRows().length}>
                      <div data-collection="pending">
                        <p class="workbench-island-group">{props.sessions?.pendingError?.() ? labels.listError : pendingLabel}</p>
                        <For each={pendingRows()}>{(session) => (
                          <div class="workbench-island-row" data-session-id={session.id}
                                  data-unread={marks.get(session.id)?.unread || undefined}>
                            <a href={workspaceHref(props.mode ?? "code", sessions().projectID, session.id)} onClick={() => close()}>
                              <span class="workbench-island-entry"><strong>{sessionDisplayTitle(session.title)}</strong>
                                <small data-slot="island-row-status">{props.sessions?.pendingError?.() ? labels.listError : pendingLabel}</small>
                              </span>
                            </a>
                          </div>
                        )}</For>
                        <Show when={props.sessions?.pendingError?.()}><button type="button" data-action="island-retry-pending" onClick={() => sessions().retryLive()}>{labels.retry}</button></Show>
                      </div>
                    </Show>
                    <Show when={needle() && pageGroups().length}>
                      <p class="workbench-island-group">{pagingCopy.searching}</p>
                    </Show>
                    <For each={visibleGroups()}>
                      {(group) => (
                        <div data-collection={group}>
                          <Show when={needle()}>
                            <p class="workbench-island-group">{label(group)}</p>
                          </Show>
                          <For each={matches()[group]}>
                            {(session) => {
                              const reason = () => group === "working" && sessions().waitingLabel(session.id)
                              const archived = group === "archived"
                              const action = archived ? labels.restoreAction : labels.archiveAction
                              const rowTip = createV2Tooltip({ label: () => sessionDisplayTitle(session.title) +
                                (quoteScope(session) ? " · " + historyText("drag") : "") })
                              return (
                                <div class="workbench-island-row" data-session-id={session.id}>
                                  <a
                                    href={workspaceHref(props.mode ?? "code", sessions().projectID, session.id)}
                                    aria-current={sessions().currentSessionID === session.id ? "page" : undefined}
                                    data-waiting={reason() ? "" : undefined}
                                    {...rowTip.trigger}
                                    aria-keyshortcuts={quoteScope(session) ? "Alt+Enter" : undefined}
                                    onDragStart={(event) => {
                                      if (props.mode !== "code") return
                                      const scope = quoteScope(session)
                                      if (!scope) return event.preventDefault()
                                      pinned = selected()
                                      readerActions?.dragQuote(event, scope, sessionQuote(session))
                                    }}
                                    onDragEnd={() => readerActions?.endQuote()}
                                    onKeyDown={(event) => {
                                      if (event.key !== "Enter" || !event.altKey || !quoteScope(session)) return
                                      event.preventDefault()
                                      if (readerActions?.current()?.quote(sessionQuote(session))) close()
                                    }}
                                    onClick={(event) => {
                                      if (!event.defaultPrevented && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) close()
                                    }}
                                  >
                                    <i aria-hidden="true" />
                                    <span class="workbench-island-entry">
                                      <strong>{sessionDisplayTitle(session.title)}</strong>
                                      <small>
                                        <span data-slot="island-row-status">
                                          {reason() ||
                                            (group === "working"
                                              ? sessions().runningLabel(session.id)
                                              : sessionStamp(session))}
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
                                  <Show when={!archived}>
                                    <For each={["pinned", "unread"] as const}>{(kind) => {
                                      const label = kind === "pinned" ? (guiV2Locale === "zh" ? "置顶" : "Pin") :
                                        (guiV2Locale === "zh" ? "标为未读" : "Mark unread")
                                      return <button type="button" class="workbench-island-action island-mark"
                                        data-action={"island-" + kind} aria-label={label + " · " + sessionDisplayTitle(session.title)}
                                        aria-pressed={!!marks.get(session.id)?.[kind]} data-v2-tooltip={label}
                                        onClick={() => marks.toggle(session.id, kind)}>
                                        <Icon name={kind === "pinned" ? "pin" : "eye"} size="small" />
                                      </button>
                                    }}</For>
                                  </Show>
                                  <button
                                    type="button"
                                    class="workbench-island-action"
                                    data-action={archived ? "island-restore" : "island-archive"}
                                    aria-label={action + " · " + sessionDisplayTitle(session.title)}
                                    disabled={sessions().busy(session.id)}
                                    onClick={async (event) => {
                                      const button = event.currentTarget
                                      const from = selected()
                                      await sessions().onToggle(session, archived)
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
                                  {rowTip.tooltip()}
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
                    <Show when={!loading() && !failed().length && !visibleGroups().length && !pendingRows().length}>
                      <p class="workbench-island-message" role="status">
                        {needle() ? labels.noMatches : selected() === "archived" ? labels.archivedEmpty : labels.emptyList}
                      </p>
                    </Show>
                    <Show when={sessions().actionError}>
                      <p class="workbench-island-message" role="alert">
                        {labels.actionError}
                      </p>
                    </Show>
                  </div>
                  <Show when={pageGroups().length}>
                    <div class="workbench-island-pages">
                      <For each={pageGroups()}>{(group) => <PageAction group={group} />}</For>
                    </div>
                  </Show>
                </div></Show>
              </Show>
            </div>
          </section>
        )}
      </Show>
    </div>
  )
}
