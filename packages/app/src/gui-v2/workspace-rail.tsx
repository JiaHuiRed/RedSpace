import { windowPreference } from "./window-preference"
import { matchKeybind, parseKeybind } from "@/context/command"
import { isImeKey } from "@redcode-ai/ui/hooks"
import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { hasUnreadMail } from "@redcode-ai/ui/token-baby"
import { createContext, createEffect, createMemo, createSignal, For, on, onCleanup, Show, useContext } from "solid-js"
import { LanguageProvider, useLanguage } from "@/context/language"
import { PlatformProvider, type MobileGatewayBridge } from "@/context/platform"
import { BabyBookDialog, bookProgress, bookStatus, bookTitle } from "@/pet/baby-book"
import { beanImage } from "@/pet/baby-sprite"
import type { BabyController } from "@/pet/baby-controller"
import { pathKey } from "@/utils/path-key"
import type { ProductMode } from "@/utils/product-mode"
import { isNewSessionRoute, sessionDisplayTitle, workspaceHref, workspaceLocation, type WorkspaceEntry } from "./workspace-sessions"
import type { DesktopLifecycle } from "./desktop-lifecycle"
import { MusicIcon, musicLabels } from "./music-panel"
import { createV2Tooltip } from "./v2-tooltip"
import { WorkspacePetContext } from "./workspace-pet"
import { CompanionAvatar } from "./companion-actions"
import { WorkspaceSettings } from "./workspace-settings"
import { assistantWorkspace } from "./workspace-settings-profile"
import type { SettingsServersProps } from "./workspace-settings-servers"
import { workspaceSettingsPlatform } from "./workspace-settings-platform"
import { projectT } from "./project-panel.strings"
import {
  approveKey, bindShortcut, isTypingKey, newDraftKey, prevProjectKey, nextProjectKey,
  queueOnceKey, shortcutAria, terminalShortcut, workspaceBinding,
} from "./workspace-shortcuts"
import type { RailInspector } from "./workspace-split"
import { guiV2Locale, t } from "./strings"
import { createWorkspaceHistory, recentWorkspaceEntries, RECENT_PROJECTS, MAX_PINNED_PROJECTS, type WorkspaceHistory } from "./workspace-history"
import "./workspace-rail.css"

// A desktop rail toggle can rewrap the transcript. The mounted reader, not
// the navigation, owns the visible row and the single correction to scrollTop.
export const ReaderReflow = createContext<(hold: (change: () => void) => void) => () => void>()

type RailProps = Pick<DesktopLifecycle, "checkDesktopUpdate" | "installDesktopUpdate"> & {
  onToggleTerminal?: () => void
  terminalOpen?: boolean
  activeInspector?: RailInspector
  expanded: boolean
  setExpanded: (expanded: boolean) => void
  mode: ProductMode
  serverKey: string
  workspaceHistory?: WorkspaceHistory
  projects: WorkspaceEntry[]
  projectSession?: (id: string) => string | undefined
  companions: WorkspaceEntry[]
  onManageCompanions: () => void
  home: boolean
  owner?: WorkspaceEntry
  sessionID?: string
  client?: OpencodeClient
  // The directory the shell is currently working in; settings act on its instance.
  directory?: string
  retitled?: { id: string; title: string }
  // 近期列表的版本：草稿首发转入真实会话后由外壳递增；普通会话间切换不变，不重取列表。
  version?: number
  // 应用版本，供设置里的「新功能」提示判断。
  appVersion?: string
  // 服务器列表与真实切换（桌面宿主提供）。
  servers?: SettingsServersProps
  mobileGateway?: MobileGatewayBridge
  // 文件树面板：不常驻，侧栏按钮开合，状态归外壳。
  projectOpen?: boolean
  onToggleProject?: () => void
}

// 近期列表按作用域（模式 + owner）留最后一份结果，最多这些份；超出丢最久未用的作用域。
const RECENT_SCOPES = 16

type Recents = {
  remembered(scope: string): Session[] | undefined
  remember(scope: string, rows: Session[]): void
}

// 由常驻的 WorkspaceRail 持有：收起再展开、切走再回来时先显示它，再后台刷新。
// 只存行投影（每份最多 12 行），不随会话数增长。
function createRecents(): Recents {
  const rows = new Map<string, Session[]>()
  return {
    remembered: (scope) => rows.get(scope),
    remember(scope, next) {
      rows.delete(scope)
      rows.set(scope, next)
      if (rows.size > RECENT_SCOPES) rows.delete(rows.keys().next().value!)
    },
  }
}

function RecentLinks(props: RailProps & { recents: Recents }) {
  // rows 是这一作用域可显示的行（刷新期间与失败后都保留）；state 只说明最近一次请求。
  const [rows, setRows] = createSignal<Session[]>()
  const [state, setState] = createSignal<"loading" | "ready" | "error">("loading")
  const [retry, setRetry] = createSignal(0)
  // 作用域 = client + 模式 + owner 身份。外壳的 mode/owner/client 都直接读 route()，而 on([])
  // 不比较新旧值，被读到的信号一变就重跑：所以先收进按值去重的 memo。当前会话切换、
  // owner 对象刷新都不改变作用域，近期行不重取也不重建，只有选中项更新。
  const scope = createMemo(
    () => `${props.client ? "" : "!"}|${props.mode}|${props.owner?.id ?? ""}|${props.owner?.directory ?? ""}`,
  )
  const version = createMemo(() => props.version ?? 0)
  const mode = createMemo(() => props.mode)
  createEffect(
    on([scope, version, retry], () => {
      const { client, owner } = props
      const target = mode()
      const key = scope()
      if (!client) return void setRows(undefined)
      const controller = new AbortController()
      const options = { signal: controller.signal, throwOnError: true } as const
      const query = { roots: true, withUserMessages: true, limit: 12 }
      const request =
        target === "code" && owner
          ? client.session.list({ ...query, directory: owner.directory, scope: "project" }, options)
          : client.experimental.session.list(
              {
                ...query,
                mode: target,
                ...(owner ? { directory: owner.directory, companionID: owner.id } : {}),
              },
              options,
            )
      setRows(props.recents.remembered(key))
      setState("loading")
      onCleanup(() => controller.abort())
      void request.then(
        ({ data }) => {
          if (controller.signal.aborted) return
          const next = data ?? []
          props.recents.remember(key, next)
          setRows(next)
          setState("ready")
        },
        () => {
          // 刷新失败保留已有行，只把重试留在旁边。
          if (!controller.signal.aborted) setState("error")
        },
      )
    }),
  )
  const visible = createMemo(() => {
    const all = rows()
    const target = mode()
    if (!all) return []
    const owners = new Map((target === "chat" ? props.companions : props.projects).map((item) => [item.id, item]))
    return all.flatMap((row) => {
      if (row.parentID || row.time?.archived != null || !row.directory || (row.mode === "chat") !== (target === "chat"))
        return []
      const owner = owners.get(target === "chat" ? (row.companionID ?? "") : row.projectID)
      if (!owner || (props.owner && owner.id !== props.owner.id)) return []
      if (target === "chat" && pathKey(row.directory) !== pathKey(owner.directory)) return []
      return [{ row, owner }]
    })
  })
  // 行按会话 ID 复用：后台刷新换了一批 row 对象，链接节点不重建，悬停与选中状态不断。
  const byID = createMemo(() => new Map(visible().map((item) => [item.row.id, item] as const)))
  const title = (row: Session) => {
    const raw = props.retitled?.id === row.id ? props.retitled.title : row.title
    return sessionDisplayTitle(raw)
  }
  return (
    <div class="gui-v2-rail-recents" data-slot="rail-recents" data-state={state()} aria-busy={state() === "loading"}>
      <Show when={state() === "loading" && !rows()}>
        <span role="status">{t("loading")}</span>
      </Show>
      <Show when={state() === "error"}>
        <button type="button" class="gui-v2-rail-retry" onClick={() => setRetry((n) => n + 1)}>
          {t("retry")}
        </button>
      </Show>
      <Show when={rows()}>
        <For each={[...byID().keys()]} fallback={<p class="gui-v2-rail-note">{t("sessions.empty")}</p>}>
          {(id) => {
            const item = () => byID().get(id)!
            const tip = createV2Tooltip({
              label: () => `${item().owner.title} / ${title(item().row)}`,
              placement: "right",
            })
            return (
              <>
                <a
                  href={workspaceHref(mode(), item().owner.id, id)}
                  {...tip.trigger}
                  data-rail-session={id}
                  aria-current={id === props.sessionID ? "page" : undefined}
                >
                  <span class="gui-v2-rail-row-title">{title(item().row)}</span>
                  <Show when={!props.owner}>
                    <small>{item().owner.title}</small>
                  </Show>
                </a>
                {tip.tooltip()}
              </>
            )
          }}
        </For>
      </Show>
    </div>
  )
}

export function WorkspaceRail(props: RailProps) {
  // The rail chrome and the settings island share the main app's platform
  // store and language context. Keeping them here (instead of
  // inside the dialog) also lets the always-visible browser entry use the
  // existing i18n keys.
  return (
    <PlatformProvider value={workspaceSettingsPlatform()}>
      <LanguageProvider>
        <RailBody {...props} />
      </LanguageProvider>
    </PlatformProvider>
  )
}

function BabyBookButton(props: { controller: BabyController; onOpen: () => void }) {
  const view = props.controller.view
  const unread = () => hasUnreadMail(view.record)
  // Hover reads the same live snapshot as the island. It must never trigger a disk read or an action.
  const tip = createV2Tooltip({
    placement: "right",
    label: () => {
      const b = view.record
      return [bookTitle, bookStatus(view), b && bookProgress(b), unread() && "有信等你拆"].filter(Boolean).join(" · ")
    },
  })
  return (
    <>
      <button
        type="button"
        class="gui-v2-rail-control"
        data-action="rail-baby"
        aria-label={bookTitle}
        aria-haspopup="dialog"
        {...tip.trigger}
        onClick={props.onOpen}
      >
        <span class="gui-v2-rail-bean" data-unread={unread()}>
          <img alt="" draggable={false} src={beanImage(view.record?.warmth ?? 0, view.record?.born ?? 0)} />
        </span>
        <span class="gui-v2-rail-label">{bookTitle}</span>
      </button>
      {tip.tooltip()}
    </>
  )
}

function RailBody(props: RailProps) {
  const tools = windowPreference("rail-tools")
  const baby = useContext(WorkspacePetContext)?.baby
  const [bookOpen, setBookOpen] = createSignal(false)
  const language = useLanguage()
  const [showRecent, setShowRecent] = createSignal(false)
  const [browseID, setBrowseID] = createSignal<string>()
  const [allProjects, setAllProjects] = createSignal(false)
  const projects = createMemo(() => props.projects.filter((item) => item.id !== "global"))
  const history = props.workspaceHistory ?? createWorkspaceHistory(() => props.serverKey)
  const openProject = createMemo(() => props.mode === "code" && props.owner?.id !== "global" ? props.owner?.id : undefined)
  createEffect(on([() => props.serverKey, openProject], ([, id]) => history.record(id)))
  const ordered = createMemo(() => {
    const pinned = history.pinned()
    const rows = projects()
    return [...pinned.flatMap((id) => rows.filter((item) => item.id === id)),
      ...rows.filter((item) => !pinned.includes(item.id))]
  })
  const favorites = createMemo(() => recentWorkspaceEntries(ordered(),
    [...history.pinned(), openProject() ?? "", ...history.ids()]))
  const visibleProjects = createMemo(() => allProjects() ? ordered() : favorites())
  const projectURL = (id: string) => {
    const session = props.projectSession?.(id)
    return session ? workspaceHref("code", id, session) : workspaceHref("code", id)
  }
  const [popup, setPopup] = createSignal<{ x: number; y: number; pin?: string }>()
  let delay: ReturnType<typeof setTimeout>
  const dismiss = () => { clearTimeout(delay); setPopup(undefined) }
  const leave = () => { if (popup() && !popup()?.pin) delay = setTimeout(dismiss, 180) }
  const pinLabel = (id: string) => {
    const pinned = history.pinned()
    const zh = guiV2Locale === "zh"
    if (pinned.includes(id)) return zh ? "取消固定" : "Unpin project"
    if (pinned.length < MAX_PINNED_PROJECTS) return zh ? "固定项目" : "Pin project"
    const last = pinned.at(-1)!
    const title = projects().find((item) => item.id === last)?.title ?? last
    return zh ? `固定此项目并取消固定「${title}」` : `Pin this project and unpin “${title}”`
  }
  createEffect(on([() => props.serverKey, () => props.expanded, openProject], dismiss))
  onCleanup(() => clearTimeout(delay))
  createEffect(() => {
    if (!popup()) return
    const outside = (e: Event) => {
      if (!(e.target instanceof Element && e.target.closest(".gui-v2-project-flyout, [data-action=rail-workspaces]"))) dismiss()
    }
    const key = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isTypingKey(e)) return
      if (e.key === "Escape") { e.preventDefault(); dismiss(); return }
      if (popup()?.pin || (e.target instanceof Element && e.target.closest(".gui-v2-project-flyout"))) return
      if (["Shift", "Control", "Alt", "Meta", "Tab"].includes(e.key)) return
      // Hover never took keyboard focus. Resume shortcuts but don't answer or queue through the flyout.
      if (matchKeybind(parseKeybind("mod+shift+enter"), e) ||
          [approveKey, queueOnceKey].some((key) => matchKeybind(parseKeybind(workspaceBinding(key)), e))) e.preventDefault()
      dismiss()
    }
    window.addEventListener("keydown", key, true)
    window.addEventListener("pointerdown", outside)
    window.addEventListener("blur", dismiss)
    window.addEventListener("resize", dismiss)
    onCleanup(() => {
      window.removeEventListener("keydown", key, true)
      window.removeEventListener("pointerdown", outside)
      window.removeEventListener("blur", dismiss)
      window.removeEventListener("resize", dismiss)
    })
  })
  let stopFocus: (() => void) | undefined
  onCleanup(() => stopFocus?.())
  bindShortcut(newDraftKey, () => {
    if (props.mode !== "code" || !canStart()) return false
    const id = props.owner!.id
    const href = workspaceHref("code", id)
    stopFocus?.()
    const observer = new MutationObserver(focus)
    const timer = setTimeout(() => stopFocus?.(), 5000)
    function stop() {
      observer.disconnect()
      clearTimeout(timer)
      window.removeEventListener("pointerdown", stop, true)
      stopFocus = undefined
    }
    function focus() {
      if (location.hash !== href) return stop()
      const editor = document.querySelector<HTMLTextAreaElement>('main [data-component="session-reader"][data-draft] textarea[data-slot="draft"]')
      if (editor?.getClientRects().length && !editor.disabled) {
        stop()
        editor.focus({ preventScroll: true })
      }
    }
    stopFocus = stop
    window.addEventListener("pointerdown", stop, true)
    if (location.hash !== href) location.hash = href
    observer.observe(document.body, { childList: true, subtree: true, attributeFilter: ["disabled"] })
    focus()
  })
  let cycle: { ids: string[]; server: string; at: number } | undefined
  function moveProject(step: number) {
    if (document.querySelector('[data-slot="composer-completion"]')) return false
    const now = performance.now()
    if (!cycle || cycle.server !== props.serverKey || now - cycle.at > 1500) {
      const ids = new Set([...favorites(), ...ordered()].map((item) => item.id))
      cycle = { ids: [...ids], server: props.serverKey, at: now }
    }
    cycle.at = now
    const ids = cycle.ids.filter((id) => projects().some((row) => row.id === id))
    if (!ids.length) return false
    const route = workspaceLocation(location.hash)
    const index = ids.indexOf((route.mode === "code" ? route.ownerID : undefined) ?? openProject() ?? "")
    const target = ids[index < 0 ? (step > 0 ? 0 : ids.length - 1) : (index + step + ids.length) % ids.length]!
    location.hash = projectURL(target)
  }
  bindShortcut(prevProjectKey, () => moveProject(-1))
  bindShortcut(nextProjectKey, () => moveProject(1))
  const activeChat = () => props.mode === "chat" ? props.owner : undefined
  const historyVisible = () => (props.mode === "chat" && !props.home) || showRecent()
  const manageLabel = guiV2Locale === "zh" ? "管理伙伴" : "Manage companions"
  // 近期列表的记忆随常驻侧栏存活：收起时这一段卸载（不取历史），展开先显示它。
  const recents = createRecents()
  let aside!: HTMLElement
  let toggle!: HTMLButtonElement
  let projectHeading: HTMLHeadingElement | undefined
  let historyHeading: HTMLHeadingElement | undefined
  const drawer = window.matchMedia("(max-width: 820px)")
  const narrow = () => drawer.matches
  const canStart = () =>
    props.owner && (props.mode === "chat" || (props.owner.id !== "global" && props.owner.directory !== "/"))
  const close = () => {
    if (aside.contains(document.activeElement)) toggle.focus({ preventScroll: true })
    props.setExpanded(false)
    setAllProjects(false)
    setShowRecent(false)
    setBrowseID(undefined)
  }
  const manage = () => {
    if (narrow() && props.expanded) close()
    props.onManageCompanions()
  }
  createEffect(() => {
    if (!props.expanded) return
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || isImeKey(event)) return
      if (document.querySelector('dialog[open], [aria-modal="true"]')) return
      close()
    }
    const leave = (event: FocusEvent) => {
      if (narrow() && event.target instanceof Node && !aside.contains(event.target)) close()
    }
    // When the persistent rail becomes a drawer, keep the current reader in front.
    const onWidthChange = (event: MediaQueryListEvent) => {
      if (event.matches) close()
    }
    drawer.addEventListener("change", onWidthChange)
    window.addEventListener("keydown", escape)
    document.addEventListener("focusin", leave)
    onCleanup(() => {
      drawer.removeEventListener("change", onWidthChange)
      window.removeEventListener("keydown", escape)
      document.removeEventListener("focusin", leave)
    })
  })
  const preserveEditor = (event: PointerEvent) => {
    if (event.button === 0 && document.activeElement instanceof HTMLTextAreaElement) event.preventDefault()
  }
  const ToolControls = () => {
    // 折叠侧栏只剩图标，用 V2 气泡承接原 title；展开时标签就在按钮里，不再重复。
    const tip = (label: () => string) =>
      createV2Tooltip({ label: () => (props.expanded ? undefined : label()), placement: "top" })
    const terminalTip = tip(() => t("rail.terminal"))
    const browserTip = tip(() => t("rail.preview"))
    const musicTip = tip(() => musicLabels.music)
    const flightTip = tip(() => language.t("flightRecorder.global.title"))
    const backgroundTip = tip(() => t("rail.background"))
    return (
      <>
        <button
          type="button"
          class="gui-v2-rail-control"
          data-action="rail-terminal"
          aria-label={t("rail.terminal")}
          aria-pressed={!!props.terminalOpen}
          aria-keyshortcuts={shortcutAria(workspaceBinding(terminalShortcut))}
          {...terminalTip.trigger}
          onClick={() => {
            if (narrow() && props.expanded) close()
            props.onToggleTerminal?.()
          }}
        >
          <Icon name="terminal" />
          <span class="gui-v2-rail-label">{t("rail.terminal")}</span>
        </button>
        {terminalTip.tooltip()}
        <button
          type="button"
          class="gui-v2-rail-control"
          data-action="rail-browser"
          aria-label={t("rail.preview")}
          aria-pressed={props.activeInspector === "browser"}
          {...browserTip.trigger}
          onClick={() => {
            if (narrow() && props.expanded) close()
            window.dispatchEvent(new Event("gui-v2:open-browser"))
          }}
        >
          <Icon name="layout-right" />
          <span class="gui-v2-rail-label">{t("rail.preview")}</span>
        </button>
        {browserTip.tooltip()}
        <button
          type="button"
          class="gui-v2-rail-control"
          data-action="rail-music"
          aria-label={musicLabels.music}
          {...musicTip.trigger}
          onClick={() => {
            if (narrow() && props.expanded) close()
            window.dispatchEvent(new Event("gui-v2:toggle-music"))
          }}
        >
          <MusicIcon name="music" />
          <span class="gui-v2-rail-label">{musicLabels.music}</span>
        </button>
        {musicTip.tooltip()}
        <Show when={baby}>
          {(controller) => (
            <BabyBookButton
              controller={controller()}
              onOpen={() => {
                if (narrow() && props.expanded) close()
                setBookOpen(true)
              }}
            />
          )}
        </Show>
        <button
          type="button"
          class="gui-v2-rail-control"
          data-action="rail-flight"
          aria-label={language.t("flightRecorder.global.title")}
          aria-pressed={props.activeInspector === "flight"}
          {...flightTip.trigger}
          onClick={() => {
            if (narrow() && props.expanded) close()
            window.dispatchEvent(new Event("gui-v2:open-flight-recorder"))
          }}
        >
          <Icon name="dot-grid" />
          <span class="gui-v2-rail-label">{language.t("flightRecorder.global.title")}</span>
        </button>
        {flightTip.tooltip()}
        <button
          type="button"
          class="gui-v2-rail-control"
          data-action="rail-background"
          aria-label={t("rail.background")}
          {...backgroundTip.trigger}
          onClick={() => {
            if (narrow() && props.expanded) close()
            window.dispatchEvent(new Event("gui-v2:open-global-background"))
          }}
        >
          <Icon name="brain" />
          <span class="gui-v2-rail-label">{t("rail.background")}</span>
        </button>
        {backgroundTip.tooltip()}
      </>
    )
  }
  // 展开时按钮自带文字标签；折叠后只剩图标，用 V2 气泡补回名称。
  const hiddenTip = (label: () => string) =>
    createV2Tooltip({ label: () => (props.expanded ? undefined : label()), placement: "bottom" })
  const toggleTip = createV2Tooltip({
    label: () => t(props.expanded ? "rail.collapse" : "rail.expand"),
    placement: "bottom",
  })
  const projectTip = hiddenTip(() => projectT("panel.title"))
  const newTip = hiddenTip(() => t("sessions.new"))
  const recentTip = hiddenTip(() => t("sessions.recent"))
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
          setAllProjects(false)
          setShowRecent(false)
          setBrowseID(undefined)
          location.hash = href
        }}
      >
        <button
          ref={toggle}
          type="button"
          class="gui-v2-rail-control gui-v2-rail-toggle"
          data-action="toggle-sidebar"
          {...toggleTip.trigger}
          aria-label={t(props.expanded ? "rail.collapse" : "rail.expand")}
          aria-expanded={props.expanded}
          aria-controls="gui-v2-rail-details"
          onPointerDown={(event) => {
            toggleTip.trigger.onPointerDown()
            preserveEditor(event)
          }}
          onClick={() => (props.expanded ? close() : props.setExpanded(true))}
        >
          <Icon name="menu" />
          <span class="gui-v2-rail-label">{t("rail.label")}</span>
        </button>
        {toggleTip.tooltip()}
        <nav class="gui-v2-rail-actions" aria-label={t("rail.label")}>
          <a class="gui-v2-rail-control" href="#home" data-action="rail-home" aria-current={props.home ? "page" : undefined}
            aria-label={t("nav.home")} data-v2-tooltip={t("nav.home")}>
            <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5"
              stroke-linejoin="round" aria-hidden="true">
              <path d="M2.8 8.3 10 2.5l7.2 5.8v8.5H12v-5.5H8v5.5H2.8z" />
            </svg>
            <span class="gui-v2-rail-label">{t("nav.home")}</span>
          </a>
          <Show
            when={activeChat()}
            fallback={
              <button
                type="button"
                class="gui-v2-rail-control"
                data-action="rail-recent"
                aria-label={t("sessions.recent")}
                {...recentTip.trigger}
                aria-controls="gui-v2-rail-history"
                aria-expanded={props.expanded && historyVisible()}
                onClick={() => {
                  setShowRecent(!props.expanded || !showRecent())
                  if (!props.expanded) props.setExpanded(true)
                  queueMicrotask(() => {
                    if (props.expanded && historyVisible()) historyHeading?.focus()
                  })
                }}
              >
                <Icon name="bullet-list" />
                <span class="gui-v2-rail-label">{t("sessions.recent")}</span>
              </button>
            }
          >
            {(owner) => (
              <a class="gui-v2-rail-control" data-action="rail-recent" href={workspaceHref("chat", owner().id)}
                aria-label={t("sessions.recent")} {...recentTip.trigger}>
                <Icon name="bullet-list" /><span class="gui-v2-rail-label">{t("sessions.recent")}</span>
              </a>
            )}
          </Show>
          {recentTip.tooltip()}
        </nav>
        <div class="gui-v2-rail-actions gui-v2-rail-new-group" role="group" aria-label={t("rail.actions")}>
          <Show when={props.onToggleProject}>
            <button
              type="button"
              class="gui-v2-rail-control"
              data-action="rail-project"
              aria-label={projectT("panel.open")}
              aria-pressed={props.projectOpen ? "true" : "false"}
              {...projectTip.trigger}
              onClick={() => {
                if (narrow() && props.expanded) close()
                props.onToggleProject?.()
              }}
            >
              <Icon name="file-tree" />
              <span class="gui-v2-rail-label">{projectT("panel.title")}</span>
            </button>
          </Show>
          {projectTip.tooltip()}
          <Show when={!props.home && canStart()}>
            <button
              type="button"
              class="gui-v2-rail-control"
              data-action="rail-new"
              aria-label={t("sessions.new")}
              {...newTip.trigger}
              onClick={() => {
                if (narrow() && props.expanded) close()
                if (props.mode === "code") location.hash = workspaceHref("code", props.owner!.id)
                else if (!isNewSessionRoute(props.sessionID)) location.hash = workspaceHref("chat", props.owner!.id, "new")
              }}
            >
              <Icon name="new-session" />
              <span class="gui-v2-rail-label">{t("sessions.new")}</span>
            </button>
            {newTip.tooltip()}
          </Show>
          <Show when={!props.expanded}>
            <button type="button" class="gui-v2-rail-control" data-action="rail-manage-companions"
              aria-label={manageLabel} data-v2-tooltip={manageLabel} onClick={manage}>
              <Icon name="speech-bubble" />
            </button>
            <button type="button" class="gui-v2-rail-control" data-action="rail-workspaces"
              aria-label={t("catalog.workbench")} aria-expanded={!!popup() && !popup()?.pin}
              onPointerEnter={(event) => {
                if (event.pointerType !== "mouse" || narrow() || !favorites().length) return
                const rect = event.currentTarget.getBoundingClientRect()
                clearTimeout(delay)
                setPopup({ x: rect.right + 3, y: Math.max(8, Math.min(rect.top, innerHeight - 345)) })
              }}
              onPointerLeave={leave}
              onClick={() => {
                props.setExpanded(true)
                queueMicrotask(() => projectHeading?.focus())
              }}>
              <Icon name="folder" />
            </button>
          </Show>
        </div>
        <div class="gui-v2-rail-details" id="gui-v2-rail-details" hidden={!props.expanded}>
          <Show when={props.expanded}>
            <section class="gui-v2-rail-section">
              <div class="gui-v2-rail-section-head">
                <h2>{t("catalog.companions")}</h2>
                <button type="button" data-action="rail-manage-companions" aria-label={manageLabel} aria-haspopup="dialog" onClick={manage}>
                  {guiV2Locale === "zh" ? manageLabel : "Manage"}
                </button>
              </div>
              <For each={props.companions}>
                {(item) => {
                  const selected = () => activeChat()?.id === item.id
                  const canBrowse = () => props.client && !(selected() && historyVisible())
                  const browseTip = createV2Tooltip({
                    label: () => `${t("sessions.recent")}: ${item.title}`,
                    placement: "right",
                  })
                  return (
                    <div>
                      <div class="gui-v2-rail-contact-line">
                        <a
                          class="gui-v2-rail-owner"
                          data-rail-owner={item.id}
                          href={`#home/${encodeURIComponent(item.id)}`}
                          aria-current={selected() ? "location" : undefined}
                        >
                          <CompanionAvatar client={props.client} companionID={item.id} soulID={item.detail} name={item.title} />
                          <b>{item.title}</b>
                        </a>
                        <Show when={canBrowse()}>
                          <button
                            type="button"
                            class="gui-v2-rail-disclose"
                            data-browse-owner={item.id}
                            {...browseTip.trigger}
                            aria-label={`${t("sessions.recent")}: ${item.title}`}
                            aria-expanded={browseID() === item.id}
                            onClick={() => setBrowseID(browseID() === item.id ? undefined : item.id)}
                          >
                            <Icon name={browseID() === item.id ? "chevron-down" : "chevron-right"} />
                          </button>
                        </Show>
                      </div>
                      <Show when={canBrowse() && browseID() === item.id}>
                        <div class="gui-v2-rail-branch" data-rail-branch={item.id}>
                          <RecentLinks {...props} mode="chat" owner={item} recents={recents} />
                        </div>
                      </Show>
                      {browseTip.tooltip()}
                    </div>
                  )
                }}
              </For>
            </section>
            <section class="gui-v2-rail-section">
              <h2 tabindex="-1" ref={projectHeading}>{t("catalog.workbench")}</h2>
              <For each={visibleProjects()} fallback={<a class="gui-v2-rail-owner" href="#code"><Icon name="folder" />{t("catalog.projects")}</a>}>
                {(item) => {
                  const tip = createV2Tooltip({ label: () => item.directory, placement: "right" })
                  const href = () => projectURL(item.id)
                  const pinned = () => history.pinned().includes(item.id)
                  return (
                    <div class="gui-v2-rail-owner-line">
                      <a class="gui-v2-rail-owner" data-rail-owner={item.id} href={href()}
                        onContextMenu={(event) => {
                          event.preventDefault()
                          const rect = event.currentTarget.getBoundingClientRect()
                          setPopup({
                            x: Math.min(event.clientX || rect.left, innerWidth - Math.min(310, innerWidth * 0.75) - 8),
                            y: Math.min(event.clientY || rect.top, innerHeight - 92), pin: item.id,
                          })
                          queueMicrotask(() => document.querySelector<HTMLElement>("[data-action=pin-project]")?.focus())
                        }}
                        aria-current={openProject() === item.id ? "location" : undefined} {...tip.trigger}>
                        <Show when={pinned()} fallback={<Icon name="folder" />}><span aria-hidden="true">★</span></Show>
                        <b>{item.title}</b>
                      </a>
                      <a href={workspaceHref("code", item.id)} class="gui-v2-project-new" data-action="project-new"
                        aria-label={t("sessions.new") + " · " + item.title} data-v2-tooltip={t("sessions.new")}>
                        <span aria-hidden="true">＋</span>
                      </a>
                      {tip.tooltip()}
                    </div>
                  )
                }}
              </For>
              <Show when={projects().length > RECENT_PROJECTS}>
                <button
                  type="button"
                  class="gui-v2-rail-projects-more"
                  aria-expanded={allProjects()}
                  onClick={() => setAllProjects((value) => !value)}
                >
                  <Icon name="chevron-down" size="small" />
                  {t(allProjects() ? "rail.fewerProjects" : "rail.moreProjects")}
                </button>
              </Show>
            </section>
            <Show when={historyVisible()}>
              <section class="gui-v2-rail-section" id="gui-v2-rail-history">
                <h2 tabindex="-1" ref={historyHeading}>{props.owner?.title || t("sessions.recent")}</h2>
                <Show when={props.client}>
                  <RecentLinks {...props} recents={recents} />
                </Show>
              </section>
            </Show>
            <details class="daily-tools gui-v2-rail-tools" open={tools.get() !== "closed"}
              onToggle={(event) => tools.set(event.currentTarget.open ? "open" : "closed")}>
              <summary>{t("rail.tools")}</summary>
              <ToolControls />
            </details>
          </Show>
        </div>
        <Show when={!props.expanded}>
          <div class="gui-v2-rail-quick-tools" role="group" aria-label={t("rail.tools")}>
            <ToolControls />
          </div>
        </Show>
        <WorkspaceSettings
          checkDesktopUpdate={props.checkDesktopUpdate}
          installDesktopUpdate={props.installDesktopUpdate}
          client={props.client}
          serverKey={props.serverKey}
          directory={props.directory}
          appVersion={props.appVersion}
          servers={props.servers}
          workspace={props.mode === "code" && props.directory ? assistantWorkspace(props.serverKey, props.directory) : undefined}
          localCode={props.mode === "code" && (props.serverKey === "desktop:local" || props.serverKey === "sidecar")}
          sessionID={props.sessionID}
          mobileGateway={props.mobileGateway}
          railExpanded={props.expanded}
          closeRail={() => {
            if (narrow() && props.expanded) close()
          }}
        />
      </aside>
      <Show when={popup()}>{(pos) => (
        <div class="gui-v2-project-flyout" role="menu" aria-label={t("catalog.workbench")}
          style={{ left: pos().x + "px", top: pos().y + "px" }}
          onPointerEnter={() => clearTimeout(delay)} onPointerLeave={leave}
          onFocusOut={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) dismiss() }}>
          <Show when={pos().pin} fallback={
            <For each={favorites()}>{(item) => (
              <a role="menuitem" href={projectURL(item.id)} onClick={dismiss}>
                <strong>{item.title}</strong><small>{item.directory}</small>
              </a>
            )}</For>
          }>{(id) => (
            <button type="button" role="menuitem" data-action="pin-project" onClick={() => {
              history.togglePin(id())
              dismiss()
            }}>{pinLabel(id())}</button>
          )}</Show>
        </div>
      )}</Show>
      <Show when={bookOpen() && baby}>
        {(controller) => <BabyBookDialog controller={controller()} onClose={() => setBookOpen(false)} />}
      </Show>
      <Show when={props.expanded}>
        <button type="button" tabindex="-1" class="gui-v2-rail-scrim" aria-label={t("rail.collapse")} onClick={close} />
      </Show>
    </>
  )
}
