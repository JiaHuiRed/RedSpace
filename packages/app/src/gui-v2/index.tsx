import { openReminders } from "./reminder-receipt"
import { dailyHandoff } from "./daily-handoff"
import { WorkspaceCommands } from "./workspace-commands"
import { watchSideChats, type BackgroundReply } from "./side-chat-store"
import { createGroupChat, type GroupChat } from "./group-chat-store"
import { BackgroundSideChats, createSideDock, SideInbox, SideDock, SideDockPanel } from "./side-dock"
import { ReaderActions, createReaderActions } from "./reader-actions"
import { isImeKey } from "@redcode-ai/ui/hooks"
import { responseStatus } from "./session-error"
import type { CompanionInfo, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { pollReminderNotifications } from "@/pages/layout/reminder-notifications"
import { collectNewSessionDeepLinks, collectOpenProjectDeepLinks } from "@/pages/layout/deep-links"
import {
  newDraftAttemptKey,
  newDraftFilesKey,
  newDraftKey,
  newDraftTextKey,
  readDraftFiles,
  readDraftText,
  readStoredSend,
  writeDraftText,
} from "./session-draft"
import { Icon } from "@redcode-ai/ui/icon"
import type { DesktopPetBridge } from "@redcode-ai/ui/desktop-pet"
import type { ComputerBridge } from "@redcode-ai/core/computer-use"
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Suspense,
  Switch,
  type JSX,
} from "solid-js"
import { createEventSource } from "./session-event-source"
import { createReaderActivity, createWorkspacePet, ReaderActivityContext, WorkspacePetContext } from "./workspace-pet"
import { createStore } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import type { ProductMode } from "@/utils/product-mode"
import { guiV2Locale, t } from "./strings"
import { createSessionTrail } from "./session-trail"
import type { RegisterHandoff, SeedDraft } from "./session-draft"
import { ReaderReflow, WorkspaceRail } from "./workspace-rail"
import type { MobileGatewayBridge } from "@/context/platform"
import { ProjectPanel, WorkspaceFileReview } from "./project-panel"
import type { ReviewComment, ReviewDraft } from "./review-comments"
import type { SettingsServersProps } from "./workspace-settings-servers"
import { WorkspaceSplit, type RailInspector } from "./workspace-split"
import { SelectedFilePathContext, VoiceContext, type VoiceBridge } from "./desktop-bridge"
import type { DesktopSampler } from "./flight-runtime"
import type { IslandApproval } from "./workbench-activity-island"
import { subscribeTaskNotifications } from "./workspace-task-notifications"
import { workspaceAppearance, workspaceSettingsActions } from "./workspace-settings-state"
import { bindShortcut, matchesWorkspaceShortcut, terminalShortcut, musicToggleKey, musicPrevKey, musicNextKey } from "./workspace-shortcuts"
import { createMusicPlayer } from "./music-player"
import { createIslandClipboard, IslandClipboardContext } from "./island-clipboard"
import { isReviewSource } from "@/utils/comment-note"
import { IslandClipboardCapture } from "./island-clipboard-panel"
import type { MusicLibrary } from "./music-files"
import { WorkbenchSessionIsland } from "./workbench-session-island"
import { SessionTabDock } from "./session-tab-dock"
import { ComputerContext, ComputerDialogs, createComputerUse } from "./computer-use"
import {
  readSessionTabs, recentSessionTab, rememberSessionTab, SessionTabs, SessionTabShortcut, RecentTabSwitcher,
  sessionTabKey, writeSessionTabs, type SessionTab,
} from "./session-tabs"
import type { WorkbenchSelection } from "./workbench-home"
import { loadWorkspaceCatalog } from "./workspace-catalog"
import { createWorkspaceHistory } from "./workspace-history"
import { desktopV1Store, importV1Drafts, webV1Store } from "./v1-draft-import"
import { CompanionHome } from "./companion-home"
import { SidecarNotice, type DesktopLifecycle } from "./desktop-lifecycle"
import { CompanionAvatar } from "./companion-actions"
import { DailyConversation, homeCompanion } from "./daily-conversation"
import {
  WorkspaceSessions,
  isNewSessionRoute,
  preloadSessionReader,
  workspaceHref,
  workspaceLink,
  type AttachmentWriter,
  type WorkspaceEntry,
} from "./workspace-sessions"
import { V2TooltipLayer } from "./v2-tooltip"
import { LiquidGlassFilters } from "./liquid-glass-filters"
import "./gui-v2.css"
import "./wallpaper-glass.css"
import "./liquid-glass.css"

export { createSdkForServer } from "@/utils/server"
// 桌面宿主用它注入微信接力桥；网页端不注入时入口自然消失。
export { WeixinChatContext } from "./desktop-bridge"
export type { WeixinChatBridge, VoiceBridge, VoicePhase, VoiceResult } from "./desktop-bridge"
export type { SettingsServersProps } from "./workspace-settings-servers"
// 桌面宿主用它读已保存的服务器连接，并复用同一套键与归一化口径。
export { resolveServerList } from "@/context/server"
export { connectionKey, normalizeServerConnection } from "./server-connections"
export type { ServerConnectionEntry } from "./server-connections"
export { checkServerHealth } from "@/utils/server-health"

function HomeSessionDock(props: { preferred?: SessionTab; children: JSX.Element }) {
  const [open, setOpen] = createSignal(false)
  let trigger: HTMLButtonElement | undefined
  return (
    <div
      class="gui-v2-home-session-dock"
      data-expanded={open() || undefined}
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.defaultPrevented || isImeKey(event) || !open() || !trigger?.offsetWidth) return
        event.preventDefault()
        event.stopPropagation()
        setOpen(false)
        trigger?.focus()
      }}
    >
      <div class="gui-v2-home-session-links">
        <Show when={props.preferred}>{(tab) => <SessionTabShortcut tab={tab()} />}</Show>
        <button
          type="button"
          ref={trigger}
          class="gui-v2-home-session-trigger"
          data-action="toggle-home-session-dock"
          aria-expanded={open()}
          aria-controls="gui-v2-home-session-cards"
          onClick={() => setOpen(!open())}
        >
          <Icon name="bubble-5" size="small" />
          <span>{t(props.preferred ? "sessionTabs.trigger" : "sessionTabs.label")}</span>
          <Icon name="chevron-down" size="small" />
        </button>
      </div>
      <div id="gui-v2-home-session-cards" class="gui-v2-home-session-cards">{props.children}</div>
    </div>
  )
}

const V2Terminal = lazy(() => import("./v2-terminal").then(({ V2Terminal: view }) => ({ default: view })))
const WorkbenchHome = lazy(() => import("./workbench-home").then(({ WorkbenchHome }) => ({ default: WorkbenchHome })))
const GuiV2DebugBar = lazy(() =>
  import("./gui-v2-debug-bar").then(({ GuiV2DebugBar: view }) => ({ default: view })),
)

export type GuiV2ShellProps = DesktopLifecycle & {
  standalone?: boolean
  connect: () => Promise<OpencodeClient>
  onInitialViewReady?: () => void
  serverKey: string
  serverUrl?: string
  subscribeDeepLinks?: (receive: (urls: string[]) => void) => () => void
  notifyReminder?: (title: string, text: string, open: () => void) => Promise<boolean>
  signIn?: (accept: (client: OpencodeClient) => void) => JSX.Element
  musicLibrary?: MusicLibrary
  desktopPet?: DesktopPetBridge
  voice?: VoiceBridge
  computerUse?: ComputerBridge
  projectBrowser?: import("@redcode-ai/core/project-browser").ProjectBrowser
  desktopSampler?: DesktopSampler
  mobileGateway?: MobileGatewayBridge
  chooseDirectory?: () => Promise<string | undefined>
  openProjectDirectory?: (directory: string) => Promise<void>
  revealPath?: (path: string) => Promise<void>
  openPath?: (path: string) => Promise<void>
  browseServer?: boolean
  pathForSelectedFile?: (file: File) => string
  writeAttachment?: AttachmentWriter
  windowControls?: JSX.Element
  // 应用版本，用于「新功能」提示判断；不传就不检查。
  appVersion?: string
  // 服务器列表与真实切换；桌面宿主提供，网页入口不传。
  servers?: SettingsServersProps
}

// 「上次位置」只存模式与不透明 ID，按 serverKey 分桶：不存目录、标题或凭据，
// 换 server 时既不会串到另一台服务器，也不会把工作区路径写进浏览器存储。
const LAST_PLACE_KEY = "RedCode.gui-v2.last-place:"

type StoredPlace = { mode: ProductMode; ownerID: string; sessionID?: string }

function storedPlace(mode: ProductMode, ownerID: string | undefined, sessionID: string | undefined) {
  if (!ownerID) return
  return (sessionID ? { mode, ownerID, sessionID } : { mode, ownerID }) satisfies StoredPlace
}

function readLastPlace(serverKey: string): StoredPlace | undefined {
  if (typeof localStorage === "undefined") return
  try {
    const raw = localStorage.getItem(`${LAST_PLACE_KEY}${serverKey}`)
    if (!raw) return
    const value: unknown = JSON.parse(raw)
    if (typeof value !== "object" || value === null) return
    const record = value as Record<string, unknown>
    const { mode, ownerID, sessionID } = record
    if (mode !== "code" && mode !== "chat") return
    if (typeof ownerID !== "string" || !ownerID || ownerID.length > 512) return
    if (sessionID !== undefined && (typeof sessionID !== "string" || !sessionID || sessionID.length > 512)) return
    return { mode, ownerID, ...(sessionID ? { sessionID } : {}) }
  } catch {
    // 损坏的本地记录只影响「继续上次」，不阻塞导航。
    return
  }
}

function writeLastPlace(serverKey: string, place: StoredPlace) {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.setItem(`${LAST_PLACE_KEY}${serverKey}`, JSON.stringify(place))
  } catch {
    // 隐私模式或配额不足时放弃记忆，不影响本次导航。
  }
}

function forgetLastPlace(serverKey: string) {
  if (typeof localStorage === "undefined") return
  try {
    localStorage.removeItem(`${LAST_PLACE_KEY}${serverKey}`)
  } catch {
    // 清理失败时本次仍隐藏入口，避免旧位置反复出现。
  }
}

// 有缓存时后台刷新（refreshing）或刷新失败（stale）都保留旧内容：切模式不清空主体，
// 失败只在负责请求的区域提示。首次加载、彻底失败和 401 才没有可显示的列表。
type ListState =
  | { status: "loading" | "error" | "unauthorized" }
  | { status: "ready" | "refreshing" | "stale"; items: WorkspaceEntry[] }

type ConnectionState = { status: "loading" } | { status: "ready"; client: OpencodeClient } | { status: "error" }

function ListFailure(props: { onRetry: () => void }) {
  return (
    <div class="gui-v2-state" data-state="error" role="alert">
      <p class="gui-v2-message">{t("error.list")}</p>
      <button class="gui-v2-button" data-action="retry" type="button" onClick={props.onRetry}>
        {t("retry")}
      </button>
    </div>
  )
}

function Loading() {
  return (
    <p class="gui-v2-state" data-state="loading" role="status">
      {t("loading")}
    </p>
  )
}

function companionEntry(companion: CompanionInfo): WorkspaceEntry {
  return {
    id: companion.id,
    title: companion.name?.trim() || companion.id,
    directory: companion.directory,
    detail: companion.soulID,
    companionCreatedAt: typeof companion.createdAt === "number" ? companion.createdAt : undefined,
  }
}

async function loadCompanions(client: OpencodeClient, signal: AbortSignal): Promise<WorkspaceEntry[]> {
  const result = await client.companion.list({ signal, throwOnError: true })
  return result.data.flatMap((companion: CompanionInfo) => {
    if (!companion?.id || !companion.directory) return []
    return [companionEntry(companion)]
  })
}

// A native choice can be a subfolder, linked worktree, or a non-Git directory.
// A pasted hash is not a directory grant: resolve its opaque handle only in the
// picker’s own server/project bucket. Re-selecting a folder reopens its draft.
function folderPrefix(server: string, project: string) {
  return `RedCode.gui-v2.folder-draft:${JSON.stringify([server, project]).slice(0, -1)},"`
}

function folderIdentity(path: string) {
  const key = pathKey(path)
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") ? key.toLowerCase() : key
}

function readFolder(server: string, project: string, handle: string) {
  if (!/^new:[0-9a-f]+$/.test(handle)) return
  try {
    return localStorage.getItem(`${folderPrefix(server, project)}${handle}"]`) || undefined
  } catch {
    return undefined
  }
}

async function rememberFolder(server: string, project: string, directory: string) {
  const prefix = folderPrefix(server, project)
  const identity = folderIdentity(directory)
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i)
    if (!key?.startsWith(prefix)) continue
    const handle = key.slice(prefix.length, -2)
    const saved = localStorage.getItem(key)
    if (saved && /^new:[0-9a-f]+$/.test(handle) && folderIdentity(saved) === identity) return handle
  }
  // Plain HTTP on a LAN has getRandomValues but not SubtleCrypto. Keep old handles readable.
  const handle = `new:${Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("")}`
  localStorage.setItem(`${prefix}${handle}"]`, directory)
  return handle
}

const ServerDirectoryPicker = lazy(() =>
  import("./server-directory-picker").then(({ ServerDirectoryPicker: view }) => ({ default: view })),
)

function OpenFolder(props: {
  client: OpencodeClient
  serverKey: string
  choose?: () => Promise<string | undefined>
  label?: string
  opened: (projectID: string, draft: string) => void
  unauthorized: () => void
}) {
  const controller = new AbortController()
  const [state, setState] = createSignal<"ready" | "busy" | "error">("ready")
  const [browsing, setBrowsing] = createSignal(false)
  onCleanup(() => controller.abort())
  async function open(selected?: string) {
    if (state() === "busy") return
    setState("busy")
    try {
      const directory = selected ?? (await props.choose?.())
      if (controller.signal.aborted) return
      if (!directory) return void setState("ready")
      const { data } = await props.client.project.current(
        { directory },
        { signal: controller.signal, throwOnError: true },
      )
      if (controller.signal.aborted) return
      if (!data?.id || !data.worktree || directory === "/") return void setState("error")
      if (data.id !== "global" && folderIdentity(data.worktree) === folderIdentity(directory))
        return props.opened(data.id, "new")
      const handle = await rememberFolder(props.serverKey, data.id, directory)
      if (controller.signal.aborted) return
      props.opened(data.id, handle)
    } catch (error) {
      if (controller.signal.aborted) return
      if (responseStatus(error) === 401) return props.unauthorized()
      setState("error")
    }
  }
  return (
    <div class="gui-v2-folder">
      <button
        type="button"
        class="gui-v2-button"
        data-action="new-folder-session"
        disabled={state() === "busy"}
        onClick={() => (props.choose ? void open() : setBrowsing(true))}
      >
        <Icon name="folder-add-left" />
        {state() === "busy" ? t("catalog.opening") : props.label ?? t("sessions.inFolder")}
      </button>
      <Show when={state() === "error"}>
        <span role="alert">{t("catalog.openError")}</span>
      </Show>
      <Show when={browsing()}>
        <Suspense fallback={<Loading />}>
          <ServerDirectoryPicker
            client={props.client}
            onSelect={(directory) => {
              setBrowsing(false)
              void open(directory)
            }}
            onCancel={() => setBrowsing(false)}
            onUnauthorized={() => {
              setBrowsing(false)
              props.unauthorized()
            }}
          />
        </Suspense>
      </Show>
    </div>
  )
}

const OfficePreview = lazy(() => import("./office-preview"))

export function GuiV2Shell(props: GuiV2ShellProps) {
  const computer = props.computerUse && createComputerUse(props.computerUse)
  const music = createMusicPlayer(props.musicLibrary)
  // Leave system media keys with the host. User-assigned keys only control this window's loaded queue.
  function transport(direction: -1 | 0 | 1) {
    const track = music.current()
    if (!track || !(track.file || track.url) || music.state.linking || music.state.picking) return false
    if (!direction) return music.toggle()
    if (music.tracks().length < 2) return false
    music.step(direction)
  }
  bindShortcut(musicToggleKey, () => transport(0))
  bindShortcut(musicPrevKey, () => transport(-1))
  bindShortcut(musicNextKey, () => transport(1))
  const [officeOpen, setOfficeOpen] = createSignal(false)
  let officeTrigger!: HTMLButtonElement
  const closeOffice = () => {
    setOfficeOpen(false)
    officeTrigger?.focus()
  }
  // Resolve a bare launch only after the companion catalog is available.
  const entry = workspaceLink(location.hash)
  const initial = entry.location
  const bootPlace = entry.explicit ? storedPlace(initial.mode, initial.ownerID, initial.sessionID) : undefined
  if (bootPlace) writeLastPlace(props.serverKey, bootPlace)
  const [route, setRoute] = createSignal(initial)
  const atHome = () => route().mode === "chat" && !route().ownerID
  const [home, setHome] = createStore({
    companionID: initial.homeCompanionID,
    manage: location.hash === "#chat",
    secondary: "loading" as "loading" | "ready" | "error",
  })
  const [segment, setSegment] = createSignal<{ companion: WorkspaceEntry; id: string }>()
  const dailyID = () => {
    const current = segment()
    return current && current.companion === daily() ? current.id : undefined
  }
  const [otherCatalog, setOtherCatalog] = createSignal<WorkspaceEntry[]>([])
  const activeID = () => atHome() ? dailyID() : route().sessionID
  let stopMobileApproval = props.mobileGateway?.stopMobileGatewayApproval
  createEffect(() => {
    const next = props.mobileGateway?.stopMobileGatewayApproval
    if (!next) void stopMobileApproval?.().catch(() => {})
    stopMobileApproval = next
  })
  createEffect(on(() => route().mode + ":" + (route().sessionID ?? ""), () => {
    void stopMobileApproval?.().catch(() => {})
  }, { defer: true }))
  onCleanup(() => { void stopMobileApproval?.().catch(() => {}) })
  const workspaceHistory = createWorkspaceHistory(() => props.serverKey)
  const trail = createSessionTrail(() => props.serverKey)
  // A quick switch list belongs to this window/server; sessionStorage also survives a reload.
  const [tabList, setTabList] = createSignal({
    server: props.serverKey,
    items: readSessionTabs(props.serverKey),
  })
  const tabs = () => {
    const state = tabList()
    return state.server === props.serverKey ? state.items : []
  }
  createEffect(on(() => props.serverKey, (server) => {
    setTabList({ server, items: readSessionTabs(server) })
    setTabRename(undefined)
  }, { defer: true }))
  const currentTab = () => {
    const { mode, ownerID, sessionID } = route()
    return mode === "code" && ownerID && sessionID && !isNewSessionRoute(sessionID)
      ? sessionTabKey(ownerID, sessionID)
      : undefined
  }
  function updateTabs(items: readonly SessionTab[]) {
    if (items === tabs()) return
    setTabList({ server: props.serverKey, items })
    writeSessionTabs(props.serverKey, items)
  }
  function rememberTab(owner: WorkspaceEntry, session: Session, title: string) {
    if (currentTab() !== sessionTabKey(owner.id, session.id)) return
    trail.visit(workspaceHref("code", owner.id, session.id))
    const workspace = owner.id === "global"
      ? session.directory.split(/[\\/]+/).filter(Boolean).at(-1) || owner.title
      : owner.title
    updateTabs(rememberSessionTab(tabs(), { ownerID: owner.id, sessionID: session.id, workspace, directory: session.directory, title }))
  }
  const [tabRename, setTabRename] = createSignal<{ ownerID: string; id: string; title: string }>()
  async function renameTab(tab: SessionTab, title: string) {
    const sdk = client()
    if (!sdk) throw new Error("Missing session client")
    const server = props.serverKey
    const { data } = await sdk.session.update(
      { directory: tab.directory, sessionID: tab.sessionID, title },
      { throwOnError: true },
    )
    if (props.serverKey !== server) return
    const next = data.title
    updateTabs(tabs().map((item) =>
      item.ownerID === tab.ownerID && item.sessionID === tab.sessionID ? { ...item, title: next } : item,
    ))
    setTabRename({ ownerID: tab.ownerID, id: tab.sessionID, title: next })
    setRetitled({ id: tab.sessionID, title: next })
  }
  function closeTab(tab: SessionTab) {
    const id = sessionTabKey(tab.ownerID, tab.sessionID)
    const before = tabs()
    const index = before.findIndex((item) => sessionTabKey(item.ownerID, item.sessionID) === id)
    if (index < 0) return
    const next = before.filter((_, i) => i !== index)
    updateTabs(next)
    if (id !== currentTab()) return
    const target = recentSessionTab(next.filter((item) => item.visit !== undefined)) ?? next[index] ?? next[index - 1]
    location.hash = target ? workspaceHref("code", target.ownerID, target.sessionID) : workspaceHref("code", tab.ownerID)
  }
  const mode = () => route().mode
  const showSessionTabs = () => tabs().length > (currentTab() ? 1 : 0)
  const homeTabs = () => !activeID() || isNewSessionRoute(activeID())
  const preferredTab = createMemo(() => mode() === "chat" ? recentSessionTab(tabs()) : undefined)
  const activeTab = () => {
    const id = currentTab()
    return id ? tabs().find((tab) => sessionTabKey(tab.ownerID, tab.sessionID) === id) : undefined
  }
  // Returning to a known tab is a visit even if the user opens a draft
  // before its detail request resolves. Never create a tab from a URL alone.
  createEffect(on(currentTab, () => {
    const tab = activeTab()
    if (tab) updateTabs(rememberSessionTab(tabs(), tab))
  }, { defer: true }))
  const sessionTabDock = () => (
    <Show when={showSessionTabs()}>
      <SessionTabs tabs={tabs()} active={currentTab()} preferred={preferredTab()} onClose={closeTab} onRename={renameTab} />
    </Show>
  )
  const [resume, setResume] = createSignal<StoredPlace | undefined>(
    entry.explicit ? undefined : readLastPlace(props.serverKey),
  )
  const [connection, setConnection] = createSignal<ConnectionState>({ status: "loading" })
  const [list, setList] = createSignal<ListState>({ status: "loading" })
  // 近期列表的版本：草稿首发转入真实会话后递增，侧栏据此补上这一行；普通会话间切换不重取。
  const [recentsVersion, setRecentsVersion] = createSignal(0)
  // 按 server + 模式保留最后一份目录快照，切回时先显示它再后台刷新。只在窗口内存里，
  // 每个作用域一份；不跨 server 复用，也不写进浏览器存储。
  const catalogs = new Map<string, WorkspaceEntry[]>()
  const catalogKey = (target: ProductMode) => `${props.serverKey}\n${target}`
  const [railOpen, setRailOpen] = createSignal(!initial.sessionID && window.matchMedia("(min-width: 1080px)").matches)
  const [railInspector, setRailInspector] = createSignal<RailInspector>()
  // 文件树不是常驻栏：侧栏一个按钮快捷展开，与面板自己的开关共用这份状态。
  const [projectOpen, setProjectOpen] = createSignal(false)
  const [fileDraft, setFileDraft] = createSignal<{ sessionID: string; draft: ReviewDraft }>()
  // 保存按钮在事件回调中读取草稿。把条件留在普通函数里，避免 JSX getter 临时创建 memo。
  const activeReview = () => {
    const record = fileDraft()
    if (record && record.sessionID === activeID()) return record.draft
  }
  const [fileFocus, setFileFocus] = createSignal<{ sessionID: string; workspace?: string; note: ReviewComment }>()
  const clipboard = createMemo(on(() => props.serverKey, (scope) => createIslandClipboard({
    scope,
    source(element) {
      if (!client() || element?.closest("#daily-dock")) return
      const current = route()
      const person = daily()
      if (!current.ownerID && !person) return
      const id = activeID()
      const sessionID = id && !isNewSessionRoute(id) ? id : undefined
      const file = element?.closest<HTMLElement>("[data-clipboard-file]")
      const row = element?.closest('[data-component="session-reader"]')
        ? element.closest<HTMLElement>('[data-slot="row"][data-row-id], [data-message-id]') : undefined
      const codeLine = element?.closest<HTMLElement>(".gui-v2-project-diff-line")
      const code = codeLine?.querySelector("code")?.textContent
      const side = codeLine?.dataset.kind === "del" || code?.startsWith("-") ? "deletions" : "additions"
      const line = codeLine?.dataset.sourceLine ?? codeLine?.querySelector<HTMLElement>('[data-side="' + side + '"][data-line]')?.dataset.line
      const revision = file?.dataset.clipboardSource
      const preview = code !== undefined && code !== null ? (revision === "file" ? code : code.slice(1)) : undefined
      return {
        href: person && sessionID ? workspaceHref("chat", person.id, sessionID) : location.hash,
        title: person?.title ?? owner()?.title ?? "RedSpace",
        directory: readerDirectory() ?? projectDirectory(),
        workspace: readerWorkspace(),
        sessionID,
        messageID: row?.dataset.rowId ?? row?.dataset.messageId,
        path: file?.dataset.clipboardFile,
        ...(line && Number(line) > 0 ? { line: Number(line) } : {}),
        ...(preview !== undefined ? { side, preview: preview.length > 4096 ? preview.slice(0, 4095) + "…" : preview } : {}),
        revision: revision === "file" || isReviewSource(revision) ? revision : undefined,
        ...(revision === "latest" && codeLine?.dataset.reviewRow && { patchRow: Number(codeLine.dataset.reviewRow) }),
      }
    },
  })))
  createEffect(() => {
    const source = clipboard().state.sourceTarget
    if (!source?.path || (source.revision && source.revision !== "file") || source.href !== workspaceHref(route().mode, ...[daily()?.id ?? route().ownerID, activeID()].filter((id): id is string => !!id))) return
    if (source.workspace !== readerWorkspace()) return
    if (source.directory && pathKey(source.directory) !== pathKey(projectDirectory() ?? "")) return
    const line = source.line ?? 1
    setFileFocus({ sessionID: activeID() ?? "", workspace: readerWorkspace(), note: {
      id: source.token, path: source.path, source: "file", side: source.side ?? "additions", start: line, end: line, preview: source.preview ?? "", comment: "",
    } })
    setProjectOpen(true)
    clipboard().located(source.token)
  })
  const fileReview = {
    register(sessionID: string, draft: ReviewDraft) {
      const record = { sessionID, draft }
      setFileDraft(record)
      return () => setFileDraft((current) => current === record ? undefined : current)
    },
    locate(sessionID: string, note: ReviewComment) {
      if (sessionID !== activeID()) return
      setFileFocus({ sessionID, workspace: readerWorkspace(), note: { ...note } })
      setProjectOpen(true)
    },
  }
  const [retitled, setRetitled] = createSignal<{ id: string; title: string }>()
  let seedMountedDraft: SeedDraft | undefined
  const registerHandoff: RegisterHandoff = (seed) => {
    seedMountedDraft = seed
    return () => {
      if (seedMountedDraft !== seed) return
      seedMountedDraft = undefined
    }
  }
  const [homeSelection, setHomeSelection] = createSignal<WorkbenchSelection>()
  const homeTarget = () => homeSelection()?.target
  const [readerOrigin, setReaderOrigin] = createSignal<{ sessionID?: string; directory: string; workspace?: string }>()
  const origin = () => readerOrigin()?.sessionID === route().sessionID ? readerOrigin() : undefined
  const readerDirectory = () => origin()?.directory
  const readerWorkspace = () => origin()?.workspace
  let holdReader: ((change: () => void) => void) | undefined
  const preserveReader = (change: () => void) => (holdReader ? holdReader(change) : change())
  // Shell owns one terminal until Close. Navigation may hide the viewport without disposing its process.
  const [terminal, setTerminal] = createSignal<{ client: OpencodeClient; directory: string; serverUrl?: string }>()
  const [terminalVisible, setTerminalVisible] = createSignal(false)
  let terminalReturnTo: HTMLElement | undefined
  function toggleTerminal() {
    const active = document.activeElement
    if (terminalVisible()) {
      const restore = active?.closest('[data-slot="terminal"]') && terminalReturnTo?.isConnected
      preserveReader(() => setTerminalVisible(false))
      if (restore) terminalReturnTo?.focus({ preventScroll: true })
      terminalReturnTo = undefined
      return true
    }
    if (!terminal()) {
      const sdk = client()
      const directory = codeHome()
        ? homeTarget()?.directory
        : route().sessionID
          ? readerDirectory()
          : owner()?.directory ?? dailyOwner()?.directory
      if (!sdk || !directory || directory === "/") return false
      setTerminal({ client: sdk, directory, serverUrl: props.serverUrl })
    }
    terminalReturnTo = active instanceof HTMLElement && active !== document.body ? active : undefined
    preserveReader(() => setTerminalVisible(true))
    return true
  }
  const inspectorScope = createMemo(() =>
    JSON.stringify([props.serverKey, mode(), route().ownerID, activeID(), readerWorkspace(), readerDirectory(), homeTarget()?.ownerID, homeTarget()?.directory]),
  )
  const resizeRail = (expanded: boolean) => {
    if (expanded === railOpen()) return
    const change = () => {
      setRailOpen(expanded)
    }
    if (holdReader) holdReader(change)
    else change()
  }

  // 同一时刻只拥有一个列表请求；abort 即所有权失效，切走和卸载都靠它丢弃迟到结果。
  let active: { controller: AbortController } | undefined
  let disposed = false

  const codeHome = () => mode() === "code" && (!route().sessionID || isNewSessionRoute(route().sessionID))
  const onHome = () => atHome() || codeHome()
  const title = createMemo(() => onHome() ? t("nav.home") : t(mode() === "code" ? "catalog.workbench" : "catalog.people"))
  const subtitle = createMemo(() => t(mode() === "code" ? "subtitle.code" : "subtitle.chat"))
  const items = createMemo(() => {
    const current = list()
    return "items" in current ? current.items : []
  })
  const projects = () => mode() === "code" ? items() : otherCatalog()
  const companions = () => mode() === "chat" ? items() : otherCatalog()
  const dailyOwner = createMemo(
    () => companions().find((item) => item.id === home.companionID) ?? homeCompanion(companions()),
    undefined,
    { equals: (a, b) => a?.id === b?.id && a?.directory === b?.directory && a?.title === b?.title },
  )
  const daily = () => atHome() ? dailyOwner() : undefined
  // Desktop binds window grants to the session visible in the renderer URL.
  // Use replaceState so opening today's segment does not add a navigation step.
  createEffect(() => {
    const person = daily()
    const id = dailyID()
    if (!computer || !person || (location.hash && !/^#home(?:\/|$)/.test(location.hash))) return
    const base = `#home/${encodeURIComponent(person.id)}`
    const hash = id && !isNewSessionRoute(id) ? `${base}/${id}` : home.companionID ? base : "#home"
    if (location.hash !== hash) history.replaceState(history.state, "", hash)
  })
  // 列表里有可显示的内容（可能是正在刷新或刷新失败的旧快照）。
  const loaded = () => "items" in list()
  const status = createMemo(() => list().status)
  // The desktop keeps its welcome screen over the first view only.
  // The shared home signals from inside its lazy boundary, not from catalog readiness alone.
  let initialViewReady = false
  const revealInitialView = () => {
    if (initialViewReady) return
    initialViewReady = true
    props.onInitialViewReady?.()
  }
  createEffect(() => {
    if (
      props.sidecarFailure ||
      connection().status === "error" ||
      status() === "error" ||
      status() === "unauthorized" ||
      ((!onHome() || (route().ownerID && !owner())) && loaded())
    ) revealInitialView()
  })
  const projectDirectory = () => mode() === "code"
    ? (codeHome() ? homeTarget()?.directory : readerDirectory())
    : daily()?.directory ?? readerDirectory() ?? owner()?.directory
  const webQaTarget = createMemo(() => {
    const sessionID = activeID()
    const directory = daily()?.directory ?? readerDirectory()
    if (directory && sessionID && !isNewSessionRoute(sessionID)) return { directory, sessionID }
  })
  function toggleProject() {
    if (!projectDirectory() || !client()) return
    const next = !projectOpen()
    if (!next) setFileFocus(undefined)
    if (holdReader) holdReader(() => setProjectOpen(next))
    else setProjectOpen(next)
  }
  const wallpaper = createMemo(() => {
    const appearance = workspaceAppearance()
    if (onHome() && (!dailyID() || isNewSessionRoute(dailyID()))) return appearance.homeBackground || appearance.chatBackground
    return appearance.chatBackground
  })
  const wallpaperURL = createMemo(() => {
    const source = wallpaper()
    const data = /^data:([^;,]+);base64,(.+)$/s.exec(source)
    if (!data) return source
    // Chromium caps custom-property values; a valid uploaded wallpaper can exceed that limit.
    let decoded: string
    try {
      decoded = atob(data[2])
    } catch {
      return ""
    }
    const bytes = new Uint8Array(decoded.length)
    for (let i = 0; i < bytes.length; i++) bytes[i] = decoded.charCodeAt(i)
    const url = URL.createObjectURL(new Blob([bytes], { type: data[1] }))
    onCleanup(() => URL.revokeObjectURL(url))
    return url
  })
  const folderHandle = () =>
    route().mode === "code" && route().sessionID?.startsWith("new:") ? route().sessionID : undefined
  const canOpenFolder = () => !!props.chooseDirectory || !!props.browseServer
  const draftDirectory = createMemo(() => {
    const handle = folderHandle()
    const id = route().ownerID
    if (!handle || !id) return
    const directory = readFolder(props.serverKey, id, handle)
    if (
      directory &&
      (canOpenFolder() ||
        items()
          .find((item) => item.id === id)
          ?.sandboxes?.includes(directory))
    )
      return directory
  })
  const owner = createMemo(() => {
    if (folderHandle() && !draftDirectory()) return
    return items().find((item) => item.id === route().ownerID)
  })
  const hasDock = () => mode() === "code" && companions().length > 0
  const [group, setGroup] = createSignal<GroupChat>()
  const dock = createSideDock(() => mode() === "code" ? dailyOwner() : undefined, preserveReader, () => {
    if (mode() !== "code") return
    const project = codeHome() ? homeSelection()?.project ?? owner() : owner()
    if (!project) return
    const tab = activeTab()
    const directory = projectDirectory() ?? project.directory
    const workspace = tab?.workspace ?? (project.id === "global" && directory.split(/[\\/]+/).filter(Boolean).at(-1) || project.title)
    if (currentTab()) return { workspace, sessionID: route().sessionID, title: tab?.title }
    return { workspace, directory }
  }, group)
  const railClient = () => {
    if (!loaded() || (route().ownerID && !owner())) return
    // 项目列表可能先于懒加载的首页就绪。等首页选定项目和工作树后再让设置操作该实例。
    if (codeHome() && items().length) {
      const selection = homeSelection()
      if (!selection || (route().ownerID && selection.project.id !== route().ownerID)) return
    }
    return client()
  }
  // 工作区实例按稳定的业务身份交接：目录刷新换了对象、标题变了都不重挂编辑框；
  // 只有模式、owner 或目录真的换了才换实例。
  const ownerKey = createMemo(() => {
    const current = owner()
    return current ? `${mode()}\n${current.id}\n${current.directory}` : undefined
  })
  // 「继续上次」只在当前模式首页展示：同模式先用已加载列表确认 owner 还在；
  // 另一模式无法用当前列表验证，只显示模式名，点击后仍由服务端判定。
  const resumeTarget = createMemo(() => {
    const place = resume()
    if (!place || route().ownerID) return
    if (place.mode !== mode()) return { place, title: otherCatalog().find((item) => item.id === place.ownerID)?.title ??
      t(place.mode === "code" ? "mode.code" : "mode.chat") }
    // 刷新中的旧快照还不能判定 owner 已删除：有它就先显示，等权威列表回来再定去留。
    const item = items().find((candidate) => candidate.id === place.ownerID)
    if (!item && status() !== "ready" && status() !== "stale") return
    return item ? { place, title: item.title } : undefined
  })

  createEffect(() => {
    const place = resume()
    if (!place || place.mode !== mode() || status() !== "ready") return
    if (items().some((item) => item.id === place.ownerID)) return
    // owner 已被删除或不属于此 server：不再提示一个必然失效的位置。
    setResume(undefined)
    forgetLastPlace(props.serverKey)
  })

  function continueLast(place: StoredPlace) {
    setResume(undefined)
    location.hash = workspaceHref(place.mode, ...[place.ownerID, place.sessionID].filter((id): id is string => !!id))
  }

  const resumeControl = () => (
    <Show when={resumeTarget()}>
      {(target) => (
        <section class="gui-v2-resume" data-slot="resume">
          <button
            type="button"
            class="gui-v2-button"
            data-action="continue-last"
            onClick={() => continueLast(target().place)}
          >
            <Icon name="arrow-right" />
            {t("nav.resume")} <strong>{target().title}</strong>
          </button>
          <button
            type="button"
            class="gui-v2-dismiss"
            data-action="dismiss-resume"
            onClick={() => setResume(undefined)}
          >
            {t("nav.dismiss")}
          </button>
        </section>
      )}
    </Show>
  )

  // 站内失效会话（404 或不属于当前 owner）只把记忆降级到项目/伙伴列表，
  // 不替用户跳到别处；路由已经变了就丢弃这个迟到回调。
  function forgetSession(sessionID: string) {
    const current = route()
    if (current.sessionID !== sessionID) return
    if (current.mode === "code") {
      updateTabs(tabs().filter((tab) => tab.ownerID !== current.ownerID || tab.sessionID !== sessionID))
    }
    const place = storedPlace(current.mode, current.ownerID, undefined)
    if (place) writeLastPlace(props.serverKey, place)
  }
  const client = () => {
    const value = connection()
    return value.status === "ready" ? value.client : undefined
  }
  // Catalog refreshes and switches between projects must not restart an active exchange.
  const pair = createMemo(() => mode() === "code" && companions().length === 2
    ? JSON.stringify(companions().map(p => [p.id, p.directory, p.companionCreatedAt, p.title, p.detail]).sort())
    : undefined)
  createEffect(on([client, pair, () => props.serverKey], ([api, key, server]) => {
    setGroup(api && key ? createGroupChat(api, server, companions()) : undefined)
  }))
  const [reminders, setReminders] = createSignal<{ id: number; text: string }[]>([])
  let nextReminder = 0
  createEffect(
    on([client, () => props.networkGeneration], ([sdk]) => {
      const api = sdk?.global?.reminder
      if (!api) return
      onCleanup(
        pollReminderNotifications(api, async (text) => {
          const notified = await props.notifyReminder?.(t("settings.reminders"), text, openReminders).catch(() => false)
          if (!notified && !disposed && client() === sdk)
            setReminders((rows) => [...rows.slice(-7), { id: ++nextReminder, text }])
        }),
      )
    }),
  )

  // V1 删壳前把未发草稿接回 V2 同一位置：只读 V1 存储，不发送、不删原稿；
  // V2 同位置已有稿时旧稿另存 imported 键，两份都还在。
  createEffect(
    on(client, (sdk) => {
      if (!sdk || props.standalone) return
      void importV1Drafts({
        store: desktopV1Store() ?? webV1Store(),
        serverKey: props.serverKey,
        resolveProjectID: async (directory) => {
          try {
            const { data } = await sdk.project.current({ directory }, { throwOnError: true })
            return data?.id
          } catch {
            return
          }
        },
      }).catch(() => undefined)
    }),
  )

  function openExternalWorkspace(sdk: OpencodeClient, href: string) {
    const target = workspaceLink(href).location
    location.hash = href
    // 其他窗口可能刚打开新项目或创建伙伴。跨模式由 applyLocation 刷新，同模式只补缺失的目录。
    if (mode() === target.mode && target.ownerID && !items().some((entry) => entry.id === target.ownerID)) {
      startLoad(sdk)
    }
  }

  const handoff = dailyHandoff({
    dock,
    server: () => props.serverKey,
    ready: () => !!client() && (mode() === "code" ? home.secondary : status()) !== "loading",
    person: dailyOwner,
    away: () => mode() === "chat" && !atHome(),
    disposed: () => disposed,
  })
  const [pendingDeepLinks, setPendingDeepLinks] = createSignal<string[]>([])
  let linkRequest: AbortController | undefined
  createEffect(
    on([client, pendingDeepLinks], ([sdk, urls]) => {
      if (!sdk || !urls.length) return
      setPendingDeepLinks([])
      const targets = [
        ...collectOpenProjectDeepLinks(urls).map((directory) => ({ directory, openProject: true as const })),
        ...collectNewSessionDeepLinks(urls).map((link) => ({ ...link, openProject: false as const })),
      ]
      const target = targets.at(-1)
      if (!target) return
      const directory = target.directory.trim()
      if (!/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(directory) || folderIdentity(directory) === "/") return
      const routeAtStart = location.hash
      linkRequest?.abort()
      const run = new AbortController()
      linkRequest = run
      const ownsLink = () => !disposed && !run.signal.aborted && client() === sdk && location.hash === routeAtStart
      void (async () => {
        try {
          const { data } = await sdk.project.current({ directory }, { signal: run.signal, throwOnError: true })
          if (!ownsLink() || !data?.id || !data.worktree) return
          const atRoot = data.id !== "global" && folderIdentity(directory) === folderIdentity(data.worktree)
          const draft = atRoot ? "new" : await rememberFolder(props.serverKey, data.id, directory)
          if (!ownsLink()) return
          const href =
            target.openProject && atRoot ? workspaceHref("code", data.id) : workspaceHref("code", data.id, draft)
          if (!target.openProject && target.prompt) {
            const bucket = newDraftKey(props.serverKey, "code", data.id, directory)
            const key = newDraftTextKey(bucket)
            const mounted = href === location.hash ? seedMountedDraft?.(bucket, target.prompt) : undefined
            if (
              (!mounted || mounted === "not-mounted") &&
              !readDraftText(key) &&
              !readDraftFiles(newDraftFilesKey(bucket), directory).length &&
              !readStoredSend(newDraftAttemptKey(bucket), directory)
            )
              writeDraftText(key, target.prompt)
          }
          openExternalWorkspace(sdk, href)
        } catch {
          if (ownsLink()) setLinkError(true)
        }
      })()
    }),
  )
  const [linkError, setLinkError] = createSignal(false)

  const eventSource = createMemo(() => {
    const sdk = client()
    if (sdk) return createEventSource(sdk, () => props.networkGeneration)
  })
  const currentReader = () => {
    const id = activeID()
    return isNewSessionRoute(id) ? undefined : id
  }
  const pet = props.desktopPet && createWorkspacePet(props.desktopPet, eventSource, currentReader)
  const readerActivity = pet ?? createReaderActivity(currentReader)
  const [backgroundChats, setBackgroundChats] = createSignal<BackgroundReply[]>([])
  const [islandApprovals, setIslandApprovals] = createSignal<IslandApproval[]>([])
  const [islandReply, setIslandReply] = createSignal<Pick<Session, "title"> & { href: string; sessionID: string }>()
  createEffect(
    on([client, eventSource], ([sdk, source]) => {
      if (!sdk || !source) return
      watchSideChats(sdk, source, setBackgroundChats)
      onCleanup(
        subscribeTaskNotifications(
          sdk,
          source,
          (kind) =>
            !!props.notifyTask && workspaceSettingsActions.notificationEnabled(
              kind === "approval" ? "permissions" : kind === "error" ? "errors" : "agent",
            ),
          (kind, session) => {
            const ownerID = session.companionID ?? session.projectID
            if (!ownerID) return
            const href = workspaceHref(session.companionID ? "chat" : "code", ownerID, session.id)
            void props
              .notifyTask?.(t(`desktop.notify.${kind}`), session.title, () => {
                if (!disposed && client() === sdk) openExternalWorkspace(sdk, href)
              })
              .catch(() => undefined)
          },
          {
            asked: (id, session, historical, kind) => {
              const owner = session.companionID ?? session.projectID
              if (!owner) return
              const href = workspaceHref(session.companionID ? "chat" : "code", owner, session.id)
              const catalog = session.companionID ? companions() : projects()
              const project = catalog.find((entry) => entry.id === owner)?.title ?? session.directory.split(/[\/]/).pop()
              setIslandApprovals((rows) => [
                { id, href, sessionID: session.id, title: session.title, historical, project, kind },
                ...rows.filter((row) => row.id !== id),
              ])
            },
            replied: (id) => setIslandApprovals((rows) => rows.filter((row) => row.id !== id)),
            completed: (session) => {
              const owner = session.companionID ?? session.projectID
              if (!document.hasFocus() || !owner) return
              const href = workspaceHref(session.companionID ? "chat" : "code", owner, session.id)
              setIslandReply({ title: session.title, href, sessionID: session.id })
            },
            reset: () => {
              setIslandApprovals([])
              setIslandReply(undefined)
            },
            sounds: () => !!props.notifyTask,
          },
        ),
      )
    }),
  )
  const islandScope = createMemo(() => {
    const source = client()
    const project = daily() ?? (codeHome()
      ? owner() ?? homeSelection()?.project
      : (owner() ?? (mode() === "chat" && !route().ownerID ? items()[0] : undefined)))
    if (!source || !project) return
    const selected =
      mode() === "chat"
        ? project.directory
        : codeHome()
          ? (homeTarget()?.ownerID === project.id ? homeTarget()?.directory : project.directory)
          : route().sessionID && (draftDirectory() ?? readerDirectory())
    const directories = project.sandboxes ?? []
    return {
      client: source,
      projectID: project.id,
      directory: (project.id === "global" && selected) || project.directory,
      directories: selected ? [...directories, selected] : directories,
      history: mode() === "code" && selected
        ? { client: source, projectID: project.id, directory: selected, workspace: readerWorkspace() }
        : undefined,
    }
  })

  function owns(target: ProductMode, run: { controller: AbortController }) {
    return !disposed && active === run && !run.controller.signal.aborted && mode() === target
  }

  // 先按快照切换目录状态，再在后台刷新；没有 client 时只切状态（连接未就绪时切模式），
  // 等连接回来 accept() 再刷新。
  function startLoad(client?: OpencodeClient) {
    active?.controller.abort()
    const run = { controller: new AbortController() }
    active = run
    const target = mode()
    const key = catalogKey(target)
    const cached = catalogs.get(key)
    setList(cached ? { status: "refreshing", items: cached } : { status: "loading" })
    if (!client) return

    const other = target === "code" ? "chat" : "code"
    const previous = catalogs.get(catalogKey(other))
    setOtherCatalog(previous ?? [])
    setHome("secondary", previous ? "ready" : "loading")
    const secondary = other === "code" ? loadWorkspaceCatalog : loadCompanions
    if (!previous) void secondary(client, run.controller.signal).then((entries) => {
      if (!owns(target, run)) return
      catalogs.set(catalogKey(other), entries)
      setOtherCatalog(entries)
      setHome("secondary", "ready")
    }).catch(() => {
      if (owns(target, run)) setHome("secondary", "error")
    })
    const request =
      target === "code"
        ? loadWorkspaceCatalog(client, run.controller.signal)
        : loadCompanions(client, run.controller.signal)
    void request.then(
      (next) => {
        if (!owns(target, run) || catalogs.get(key) !== cached) return
        catalogs.set(key, next)
        // Choose the draft before mounting Home, so today's conversation never flashes or loads.
        // A user navigation or desktop deep link during startup always wins.
        const person = target === "chat" && !cached && route() === initial && !location.hash && !linkRequest
          ? homeCompanion(next) : undefined
        batch(() => {
          if (person) {
            history.replaceState(history.state, "", workspaceHref("chat", person.id, "new"))
            setRoute({ mode: "chat", ownerID: person.id, sessionID: "new" })
          }
          setList({ status: "ready", items: next })
        })
      },
      (error: unknown) => {
        if (!owns(target, run) || catalogs.get(key) !== cached) return
        const failed = responseStatus(error) === 401 ? "unauthorized" : "error"
        // 刷新失败不清空仍有效的内容，失败与重试留在负责请求的区域。401 例外：
        // 旧内容读不了也发不出，回到登录。
        setList(cached && failed === "error" ? { status: "stale", items: cached } : { status: failed })
      },
    )
  }

  function updateCompanions(next: WorkspaceEntry[]) {
    catalogs.set(catalogKey("chat"), next)
    if (mode() === "chat") setList({ status: "ready", items: next })
    else setOtherCatalog(next)
  }

  function manageCompanions() {
    setHome("manage", true)
  }

  function closeCompanions() {
    setHome("manage", false)
    if (location.hash === "#chat") location.hash = "#home"
  }

  function companionCreated(profile: CompanionInfo) {
    if (!home.manage || disposed) return
    updateCompanions([...companions().filter((item) => item.id !== profile.id), companionEntry(profile)])
    setHome("manage", false)
    location.hash = `#home/${encodeURIComponent(profile.id)}`
  }

  function accept(client: OpencodeClient) {
    if (disposed) return
    setConnection({ status: "ready", client })
    startLoad(client)
    if (!route().sessionID) void preloadSessionReader().catch(() => undefined)
  }

  function connect() {
    setConnection({ status: "loading" })

    let pending: Promise<OpencodeClient>
    try {
      pending = props.connect()
    } catch {
      // 宿主注入的 connect 是真实边界，同步抛错也落回可重试的失败态。
      setConnection({ status: "error" })
      return
    }

    pending.then(accept, () => {
      if (!disposed) setConnection({ status: "error" })
    })
  }

  createEffect(
    on(
      () => props.networkGeneration,
      () => {
        if (status() !== "unauthorized") retry()
      },
      { defer: true },
    ),
  )

  function applyLocation() {
    const next = workspaceLink(location.hash).location
    if (readerActions.passage()?.href !== location.hash) readerActions.clearPassage()
    const changed = mode() !== next.mode
    // 草稿首发后转入真实会话：近期列表这时才有这一行。先记下再改路由。
    const created =
      (isNewSessionRoute(route().sessionID) || (codeHome() && next.ownerID === homeTarget()?.ownerID)) &&
      !!next.sessionID &&
      !isNewSessionRoute(next.sessionID)
    batch(() => {
      setRoute(next)
      setHome("manage", location.hash === "#chat")
      if (next.homeCompanionID) setHome("companionID", next.homeCompanionID)
      if (!atHome() || (next.homeCompanionID && next.homeCompanionID !== segment()?.companion.id)) setSegment(undefined)
      // 路由和目录一起切换，避免把项目 ID 交给伙伴列表。
      if (changed) startLoad(client())
      if (next.mode === "chat" && dock.state.open) dock.close()
      // 用户主动选了位置，「继续上次」入口完成使命，不再纠缠。
      if (next.ownerID) setResume(undefined)
    })
    if (created) setRecentsVersion((n) => n + 1)
    if (next.ownerID) {
      const place = storedPlace(next.mode, next.ownerID, next.sessionID)
      if (place) writeLastPlace(props.serverKey, place)
    }
  }

  function retry() {
    const current = connection()
    if (current.status === "error") {
      connect()
      return
    }
    if (current.status === "ready") startLoad(current.client)
  }

  function folderButton(label?: string) {
    const sdk = client()
    if (!canOpenFolder() || !sdk) return
    return (
      <OpenFolder
        choose={props.chooseDirectory}
        label={label}
        client={sdk}
        serverKey={props.serverKey}
        unauthorized={() => setList({ status: "unauthorized" })}
        opened={(id, draft) => {
          openExternalWorkspace(sdk, workspaceHref("code", id, draft))
        }}
      />
    )
  }

  onMount(() => {
    const terminalKey = (event: KeyboardEvent) => {
      if (!matchesWorkspaceShortcut(terminalShortcut, event) || !toggleTerminal()) return
      event.preventDefault()
      event.stopPropagation()
    }
    // The toggle must also close a focused terminal without sending the chord to its PTY.
    document.addEventListener("keydown", terminalKey, true)
    onCleanup(() => document.removeEventListener("keydown", terminalKey, true))
    window.addEventListener("hashchange", applyLocation)
    const unsubscribeMenu = props.subscribeDesktopMenu?.((command) => {
      if (disposed) return
      if (command === "daily.clipboard") return void handoff.clipboard()
      if (command === "settings.open") {
        window.dispatchEvent(new CustomEvent("gui-v2:settings"))
        return
      }
      if (command === "session.new") {
        if (onHome() && (!dailyID() || isNewSessionRoute(dailyID()))) {
          const draft = document.querySelector<HTMLTextAreaElement>('main textarea[data-slot="draft"]')
          if (draft) draft.focus()
          else document.querySelector<HTMLButtonElement>("[data-home-project]")?.click()
        } else document.querySelector<HTMLButtonElement>('[data-action="rail-new"]')?.click()
        return
      }
      if (command === "project.open" && props.chooseDirectory && client()) {
        const pick = props.chooseDirectory
        void pick()
          .then((directory) => {
            if (!directory || disposed) return
            const link = (props.standalone ? "redspace://open-project?" : "redcode://open-project?") + new URLSearchParams({ directory })
            setPendingDeepLinks((pending) => [...pending, link].slice(-32))
          })
          .catch(() => setLinkError(true))
      }
    })
    const unsubscribe = props.subscribeDeepLinks?.((incoming) => {
      const urls = handoff.files(incoming)
      if (!urls.length) return
      setLinkError(false)
      setPendingDeepLinks((pending) => [...pending, ...urls].slice(-32))
    })
    connect()
    onCleanup(() => {
      unsubscribe?.()
      unsubscribeMenu?.()
      linkRequest?.abort()
      window.removeEventListener("hashchange", applyLocation)
      disposed = true
      active?.controller.abort()
    })
  })

  const readerActions = createReaderActions()
  const dockClient = () => dock.state.open && hasDock() && client()
  return (
    <SideDock.Provider value={dock}>
    <ReaderActions.Provider value={readerActions}>
    <WorkspacePetContext.Provider value={pet}>
    <ReaderActivityContext.Provider value={readerActivity}>
    <IslandClipboardContext.Provider value={clipboard()}>
    <ReaderReflow.Provider
      value={(hold) => {
        holdReader = hold
        return () => {
          if (holdReader === hold) holdReader = undefined
        }
      }}
    >
      <div
        data-component="gui-v2"
        data-sidebar={railOpen() ? "open" : "closed"}
        data-daily={onHome() || undefined}
        data-wallpaper={wallpaperURL() ? "" : undefined}
        data-reader-contrast={workspaceAppearance().readerContrast !== false ? "" : undefined}
        style={
          wallpaperURL()
            ? {
                "--workbench-wallpaper": `url(${JSON.stringify(wallpaperURL())})`,
                "--workbench-veil": `${workspaceAppearance().wallpaperDim}%`,
              }
            : undefined
        }
      >
        <V2TooltipLayer />
        <Show when={wallpaperURL()}><LiquidGlassFilters /></Show>
        <Show when={clipboard()} keyed>{(value) => <IslandClipboardCapture clipboard={value} />}</Show>
        <WorkspaceCommands />
        <header class="gui-v2-header">
          <div class="gui-v2-header-start">
            <a
              class="gui-v2-brand gui-v2-home"
              data-nav="home"
              href="#home"
              aria-label={t("nav.home")}
              data-v2-tooltip={t("nav.home")}
            >
              <img width="25" height="25" alt="" src="./favicon-96x96-redspace.png" />
              <span>RedSpace</span>
            </a>
            <Show when={currentTab() && (trail.target(-1) || trail.target(1))}>
              <div class="gui-v2-trail">
                <For each={[-1, 1]}>{(step) => {
                  const label = step < 0 ? (guiV2Locale === "zh" ? "返回上个会话" : "Previous session") :
                    (guiV2Locale === "zh" ? "前进到下一会话" : "Next session")
                  return <button type="button" data-action={step < 0 ? "session-back" : "session-forward"}
                    aria-label={label} data-v2-tooltip={label} disabled={!trail.target(step)} onClick={() => trail.go(step)}>
                    <Icon name={step < 0 ? "arrow-left" : "arrow-right"} size="small" />
                  </button>
                }}</For>
              </div>
            </Show>
            <span class="gui-v2-header-context">{title()}</span>
          </div>
          <RecentTabSwitcher tabs={tabs()} active={currentTab()} server={props.serverKey} />
          <Show when={clipboard()} keyed>{(value) => <WorkbenchSessionIsland
            serverKey={props.serverKey}
            approvals={islandApprovals()}
            reply={islandReply()}
            {...islandScope()}
            eventSource={eventSource()}
            mode={mode()}
            music={music}
            clipboard={value}
            preload={codeHome()}
            currentSessionID={activeID()}
            onUnauthorized={() => setList({ status: "unauthorized" })}
          />}</Show>
          <div class="gui-v2-header-end">
            <BackgroundSideChats replies={backgroundChats()} />
            <Show when={hasDock()}>
              <div class="daily-toggle" data-open={dock.state.open}>
                <Show when={dailyOwner()} keyed>
                  {(person) => <button type="button" data-action="dock-daily-avatar" aria-label={person.title}
                    onClick={() => dock.show("daily")}>
                    <CompanionAvatar client={client()} companionID={person.id} soulID={person.detail} name={person.title} />
                  </button>}
                </Show>
                <button data-action="daily-toggle" type="button"
                  aria-label={guiV2Locale === "zh" ? "侧聊" : "Side chat"} aria-pressed={dock.state.open} aria-controls="daily-dock"
                  onClick={() => dock.state.open ? dock.close() : dock.resume()}>
                  <Icon name="speech-bubble" size="small" />
                  <span>{guiV2Locale === "zh" ? "侧聊" : "Side chat"}</span>
                </button>
                <SideInbox dock={dock} />
              </div>
            </Show>
            <Show when={import.meta.env.DEV}>
              <Suspense fallback={null}>
                <GuiV2DebugBar />
              </Suspense>
            </Show>
            <button
              ref={officeTrigger}
              class="gui-v2-button"
              data-action="office"
              type="button"
              aria-haspopup="dialog"
              aria-expanded={officeOpen()}
              onClick={() => setOfficeOpen(true)}
            >
              办公室
            </button>
            {props.windowControls}
          </div>
        </header>
        <Show when={home.manage && client() && loaded()}>
          <CompanionHome
            items={companions()}
            client={client()}
            onCreated={companionCreated}
            onClose={closeCompanions}
            notice={mode() === "code" && home.secondary !== "ready"
              ? home.secondary === "loading" ? <Loading /> : <ListFailure onRetry={retry} />
              : undefined}
            onRenamed={(id, name) => {
              if (dailyOwner()?.id === id) setHome("companionID", id)
              updateCompanions(companions().map((item) => item.id === id ? { ...item, title: name } : item))
            }}
          />
        </Show>
        <Show when={officeOpen()}>
          <Suspense fallback={<span role="status">办公室加载中…</span>}>
            <OfficePreview companionName={dailyOwner()?.title} client={client()} onClose={closeOffice} />
          </Suspense>
        </Show>
        <Show when={linkError()}>
          <div class="gui-v2-reminder" role="alert">
            <span>{t("link.failed")}</span>
            <button type="button" onClick={() => setLinkError(false)}>
              {t("nav.dismiss")}
            </button>
          </div>
        </Show>
        <For each={reminders()}>
          {(row) => (
            <div class="gui-v2-reminder" data-slot="reminder-notice" role="status">
              <span>{row.text}</span>
              <button type="button" onClick={openReminders}>
                {t("settings.reminders")}
              </button>
              <button type="button" onClick={() => setReminders((rows) => rows.filter((entry) => entry.id !== row.id))}>
                {t("nav.dismiss")}
              </button>
            </div>
          )}
        </For>
        <audio data-slot="music-audio" ref={music.attach} preload="none" hidden />
        <input
          type="file"
          data-slot="music-directory"
          hidden
          multiple
          ref={(node) => {
            node.setAttribute("webkitdirectory", "")
            music.bindPicker(node)
          }}
          onChange={(event) => {
            const input = event.currentTarget
            if (input.files) music.importFiles(input.files)
            input.value = ""
          }}
        />
        <WorkspaceRail
          onToggleTerminal={toggleTerminal}
          terminalOpen={terminalVisible()}
          checkDesktopUpdate={props.checkDesktopUpdate}
          installDesktopUpdate={props.installDesktopUpdate}
          serverKey={props.serverKey}
          workspaceHistory={workspaceHistory}
          expanded={railOpen()}
          activeInspector={railInspector()}
          setExpanded={resizeRail}
          mode={mode()}
          home={onHome()}
          companions={companions()}
          onManageCompanions={manageCompanions}
          projects={projects()}
          projectSession={(id) => recentSessionTab(tabs(), id)?.sessionID}
          owner={daily() ?? owner() ?? (codeHome() ? homeSelection()?.project : undefined)}
          sessionID={activeID()}
          version={recentsVersion()}
          client={railClient()}
          appVersion={props.appVersion}
          servers={props.servers}
          mobileGateway={props.mobileGateway}
          directory={
            codeHome() ? homeTarget()?.directory : (readerDirectory() ?? draftDirectory() ?? owner()?.directory ?? daily()?.directory)
          }
          retitled={retitled()}
          projectOpen={projectOpen() && !!projectDirectory()}
          onToggleProject={projectDirectory() ? toggleProject : undefined}
        />
        <div class="gui-v2-workspace-stack">
        <WorkspaceFileReview.Provider value={fileReview}>
        <ComputerContext.Provider value={computer}>
          {computer && <ComputerDialogs computer={computer} currentSessionID={activeID()} />}
        <SessionTabDock.Provider value={sessionTabDock}>
        <VoiceContext.Provider value={props.voice}>
        <SelectedFilePathContext.Provider value={props.pathForSelectedFile}>
        <Show when={dock.state.notice}><div class="side-dock-notice" role="status">{dock.state.notice}</div></Show>
        <div class="gui-v2-panes" data-daily-dock={dockClient() ? "" : undefined}>
        <WorkspaceSplit
          dailyDock={
            <Show when={dockClient()} keyed>
              {(api) => (
                <SideDockPanel dock={dock} client={api} companions={companions()} onSelect={(id) => setHome("companionID", id)}>
                  <Show when={dailyOwner()} keyed>
                    {(person) => (
                      <DailyConversation compact client={api} owner={person} serverKey={props.serverKey}
                        onExpand={(id) => {
                          setHome("companionID", person.id)
                          setSegment({ companion: person, id })
                        }}
                        serverUrl={props.serverUrl} eventSource={eventSource()} writeAttachment={props.writeAttachment}
                        onUnauthorized={() => setList({ status: "unauthorized" })} />
                    )}
                  </Show>
                </SideDockPanel>
              )}
            </Show>
          }
          workspace={readerWorkspace()}
          desktopSampler={props.desktopSampler}
          pathForSelectedFile={props.pathForSelectedFile}
          projects={projects()}
          revealPath={props.revealPath}
          openPath={props.openPath}
          client={client()}
          serverKey={props.serverKey}
          directory={projectDirectory()}
          scope={inspectorScope()}
          onRailInspectorChange={(kind) => setRailInspector(kind)}
          eventSource={eventSource()}
          webQaTarget={webQaTarget()}
          projectBrowser={mode() === "code" && !readerWorkspace() ? props.projectBrowser : undefined}
          networkGeneration={props.networkGeneration}
          onOpenSession={(directory, sessionID) => {
            // 记录里的目录可能属于某个工作树：先按项目根精确匹配，再按前缀落回所属项目。
            const target =
              projects().find((item) => item.directory === directory) ??
              projects().find((item) =>
                item.sandboxes?.some(
                  (sandbox) =>
                    directory === sandbox ||
                    directory.startsWith(`${sandbox}\\`) ||
                    directory.startsWith(`${sandbox}/`),
                ),
              )
            if (!target) return
            location.hash = workspaceHref("code", target.id, sessionID)
          }}
          preserve={preserveReader}
        >
          <Show when={client() && projectDirectory()}>
            <ProjectPanel
              kind="files"
              client={client()!}
              eventSource={eventSource()}
              directory={projectDirectory()!}
              workspace={readerWorkspace()}
              sessionID={activeID() ?? ""}
              open={projectOpen()}
              review={activeReview()}
              focusFile={fileFocus()?.sessionID === (activeID() ?? "") && fileFocus()?.workspace === readerWorkspace() ? fileFocus()?.note : undefined}
              restoreFocus={() => document.querySelector<HTMLButtonElement>('[data-action="rail-project"]')?.focus()}
              onOpenChange={(open) => {
                if (!open) {
                  setFileFocus(undefined)
                  setProjectOpen(false)
                }
              }}
            />
          </Show>
          <main
            data-workspace={mode()}
            data-home={onHome() || undefined}
            data-reader={onHome() || (!!route().sessionID && !!owner()) || undefined}
            data-wallpaper={wallpaperURL() ? "" : undefined}
            class="gui-v2-main"
          >
            <Show when={homeTabs() && showSessionTabs()}>
              <HomeSessionDock preferred={preferredTab()}>{sessionTabDock()}</HomeSessionDock>
            </Show>
            <div class="gui-v2-content">
              <Show when={props.sidecarFailure} keyed>
                {(failure) => <SidecarNotice failure={failure} />}
              </Show>
              <Show
                when={!onHome() && ownerKey()}
                keyed
                fallback={
                  <>
                    <Show when={!onHome()}>
                      <div class="gui-v2-home-head">
                        <div class="gui-v2-heading">
                          <h1 class="gui-v2-title" data-slot="mode-title">
                            {t(mode() === "code" ? "catalog.workbench" : "catalog.people")}
                          </h1>
                          <p class="gui-v2-subtitle">{subtitle()}</p>
                        </div>
                      </div>
                    </Show>
                    <Show when={!onHome() || !loaded()}>{resumeControl()}</Show>
                    <Show
                      when={connection().status !== "error"}
                      fallback={
                        <section class="gui-v2-state" data-state="error" role="alert">
                          <p class="gui-v2-message">{t("error.connection")}</p>
                          <button class="gui-v2-button" data-action="retry" type="button" onClick={retry}>
                            {t("retry")}
                          </button>
                        </section>
                      }
                    >
                      <section
                        class="gui-v2-panel"
                        data-state={status()}
                        aria-busy={status() === "loading" || status() === "refreshing"}
                      >
                        <Switch>
                          <Match when={status() === "loading"}>
                            <Loading />
                          </Match>
                          <Match when={status() === "unauthorized"}>
                            <div class="gui-v2-state">
                              {props.signIn ? (
                                props.signIn(accept)
                              ) : (
                                <>
                                  <p class="gui-v2-message" role="status">
                                    {t("auth.reconnectHint")}
                                  </p>
                                  <button type="button" class="gui-v2-button" onClick={connect}>
                                    {t("auth.reconnect")}
                                  </button>
                                </>
                              )}
                            </div>
                          </Match>
                          <Match when={status() === "error"}>
                            <ListFailure onRetry={retry} />
                          </Match>
                          {/* 路由指向的工作区还不在快照里：刷新确认完仍没有才是已删除；快照过期时先报失败。 */}
                          <Match when={route().ownerID && !owner() && status() === "stale"}>
                            <ListFailure onRetry={retry} />
                          </Match>
                          <Match when={route().ownerID && !owner()}>
                            <Show when={status() === "ready"} fallback={<Loading />}>
                              <div class="gui-v2-state" role="alert">
                                {t("sessions.ownerMissing")}
                                <a href={workspaceHref(mode())}>{title()}</a>
                              </div>
                            </Show>
                          </Match>
                          <Match when={loaded()}>
                            {/* 旧快照刷新失败：列表照常可用，失败与重试留在列表上方。 */}
                            <Show when={status() === "stale"}>
                              <ListFailure onRetry={retry} />
                            </Show>
                            <Show when={onHome()}>
                              <Suspense fallback={<Loading />}>
                                <WorkbenchHome
                                  onReady={revealInitialView}
                                  client={client()!}
                                  serverKey={props.serverKey}
                                  serverUrl={props.serverUrl}
                                  desktop={props}
                                  eventSource={eventSource()}
                                  workspaceHistory={workspaceHistory}
                                  mode={mode()}
                                  companions={companions()}
                                  companion={dailyOwner()}
                                  onManageCompanions={manageCompanions}
                                  initialSegment={dailyID()}
                                  onDailyChange={setSegment}
                                  projectID={route().ownerID}
                                  draftID={route().sessionID}
                                  draftDirectory={draftDirectory()}
                                  projects={projects()}
                                  projectsStatus={mode() === "code" ? "ready" : home.secondary}
                                  writeAttachment={props.writeAttachment}
                                  folderButton={canOpenFolder() ? folderButton : undefined}
                                  openProjectDirectory={props.openProjectDirectory}
                                  resumeAction={resumeControl}
                                  onRefresh={() => startLoad(client()!)}
                                  readFolder={(id, handle) => readFolder(props.serverKey, id, handle)}
                                  rememberFolder={(id, directory) => rememberFolder(props.serverKey, id, directory)}
                                  registerHandoff={registerHandoff}
                                  onSelection={setHomeSelection}
                                  onUnauthorized={() => setList({ status: "unauthorized" })}
                                />
                              </Suspense>
                            </Show>
                          </Match>
                        </Switch>
                      </section>
                    </Show>
                  </>
                }
              >
                {(key) => {
                  const initialOwner = owner()!
                  const readerMode = mode()
                  // Keep the old reader bound to its project until the keyed subtree has disposed.
                  const readerOwner = () => (ownerKey() === key && owner()) || initialOwner
                  return (
                    <Show when={client()} keyed>
                      {(sdk) => (
                        <WorkspaceSessions
                          desktop={props}
                          client={sdk}
                          serverKey={props.serverKey}
                          serverUrl={props.serverUrl}
                          eventSource={eventSource()}
                          mode={readerMode}
                          owner={readerOwner()}
                          sessionID={folderHandle() ? "new" : route().sessionID}
                          draftDirectory={draftDirectory()}
                          writeAttachment={props.writeAttachment}
                          onUnauthorized={() => setList({ status: "unauthorized" })}
                          onSessionMissing={forgetSession}
                          onSessionOpened={readerMode === "code" ? (row, title) => rememberTab(readerOwner(), row, title) : undefined}
                          pendingTitle={activeTab()?.title}
                          tabAction={
                            <Show when={tabs().length === 1 && activeTab()} keyed>
                              {(tab) => (
                                <button
                                  type="button"
                                  class="gui-v2-session-tab-close"
                                  data-action="close-session-tab"
                                  aria-label={`${t("sessionTabs.close")}: ${tab.workspace} · ${tab.title}`}
                                  onClick={() => closeTab(tab)}
                                >
                                  <Icon name="close-small" size="small" />
                                </button>
                              )}
                            </Show>
                          }
                          tabRename={readerMode === "code" ? tabRename() : undefined}
                          onSessionTitle={(id, title) => setRetitled({ id, title })}
                          registerHandoff={registerHandoff}
                          onDirectory={(directory, workspace) => setReaderOrigin(directory
                            ? { sessionID: route().sessionID, directory, workspace } : undefined)}
                        />
                      )}
                    </Show>
                  )
                }}
              </Show>
            </div>
          </main>
        </WorkspaceSplit>
        </div>
        </SelectedFilePathContext.Provider>
        </VoiceContext.Provider>
        </SessionTabDock.Provider>
        </ComputerContext.Provider>
        </WorkspaceFileReview.Provider>
        <Show when={terminal()} keyed>
          {(target) => (
            <Suspense fallback={null}>
              <V2Terminal
                {...target}
                hidden={!terminalVisible()}
                focusOnOpen={terminalVisible()}
                onHide={toggleTerminal}
                onClose={() => {
                  const restore = terminalReturnTo?.isConnected ? terminalReturnTo :
                    document.querySelector<HTMLButtonElement>('[data-action="rail-terminal"]')
                  terminalReturnTo = undefined
                  preserveReader(() => {
                    setTerminalVisible(false)
                    setTerminal(undefined)
                  })
                  restore?.focus({ preventScroll: true })
                }}
              />
            </Suspense>
          )}
        </Show>
        </div>
      </div>
    </ReaderReflow.Provider>
    </IslandClipboardContext.Provider>
    </ReaderActivityContext.Provider>
    </WorkspacePetContext.Provider>
    </ReaderActions.Provider>
    </SideDock.Provider>
  )
}

export { LocalDocumentReferenceContext } from "./desktop-bridge"
