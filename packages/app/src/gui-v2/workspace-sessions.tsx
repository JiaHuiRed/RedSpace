import { responseStatus } from "./session-error"
import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import {
  createEffect,
  createMemo,
  createSignal,
  For,
  lazy,
  Match,
  on,
  onCleanup,
  Show,
  Suspense,
  Switch,
  untrack,
  useContext,
  type JSX,
} from "solid-js"
import { pathKey } from "@/utils/path-key"
import type { ProductMode } from "@/utils/product-mode"
import { sessionTitle } from "@/utils/session-title"
import { NEW_SESSION_ID, localSessionDrafts, type DraftSession, type RegisterHandoff } from "./session-draft"
import { guiV2Locale, t } from "./strings"
import type { DesktopLifecycle } from "./desktop-lifecycle"

import { SessionTabDock } from "./session-tab-dock"
import { SessionMenu } from "./session-menu"
import { CompanionPortrait, createCompanionAvatar } from "./companion-actions"
import { ChatCompanionTools } from "./chat-companion-tools"
import "./workspace-sessions.css"
const SessionReader = lazy(() => import("./session-reader").then(({ SessionReader: view }) => ({ default: view })))
export const preloadSessionReader = () => SessionReader.preload()
const rowDate = new Intl.DateTimeFormat(guiV2Locale, { month: "short", day: "numeric" })

export type WorkspaceEntry = { id: string; title: string; directory: string; detail: string; sandboxes?: string[] }
export type AttachmentWriter = (directory: string, filename: string, data: Uint8Array) => Promise<string>
type Location = { mode: ProductMode; ownerID?: string; sessionID?: string; homeCompanionID?: string }
export type WorkspaceLink = { location: Location; explicit: boolean }

// `new` 是新建草稿的路由占位；精确目录的样式可能带 opaque token（`new:<hex>`），
// index 归一后 props.sessionID 是 `new`，但 location.hash 里两种形态都会出现。
export function isNewSessionRoute(sessionID: string | undefined) {
  return sessionID === NEW_SESSION_ID || !!sessionID?.startsWith(`${NEW_SESSION_ID}:`)
}

export function workspaceHref(mode: ProductMode, ...ids: string[]) {
  return `#${[mode, ...ids.map(encodeURIComponent)].join("/")}`
}

export function workspaceLocation(hash: string): Location {
  const [name, ...ids] = hash.slice(1).split("/")
  if (!name || name === "home") {
    // Only the companion is selectable here. The live daily segment is resolved by DailyConversation.
    try {
      if (ids[0] && ids.length <= 2) return { mode: "chat", homeCompanionID: decodeURIComponent(ids[0]) }
    } catch {
      // Malformed links still open the default home.
    }
    return { mode: "chat" }
  }
  const mode = name === "chat" ? "chat" : "code"
  if (name !== mode || ids.length > 2 || ids.some((id) => !id)) return { mode }
  try {
    const [ownerID, sessionID] = ids.map(decodeURIComponent)
    return { mode, ownerID, sessionID }
  } catch {
    // Invalid percent escapes in a pasted link cannot identify a workspace.
    return { mode }
  }
}

// 显式链接必须指向一个具体工作区；只有模式名的哈希只是模式首页，不构成
// 覆盖启动默认的 deep link。无效或手改坏的链接按首页处理，不能就地跳转。
export function workspaceLink(hash: string): WorkspaceLink {
  const location = workspaceLocation(hash)
  return { location, explicit: location.ownerID !== undefined }
}

const CHAT_RECENT_PAGE_SIZE = 10

type View =
  | { kind: "loading" | "error" | "missing" | "draft" }
  | { kind: "list"; rows: Session[]; next?: string }
  | { kind: "session"; row: Session }

// 标题投影只改命中行的 title 字段，返回是否真的变了。调用方据此保持 row 引用不变，
// 避免 session 视图的 keyed 节点重建、把 reader 和编辑框一起重挂。
export function retitleRow(rows: Session[] | undefined, id: string, title: string) {
  const value = title.trim()
  if (!rows || !value) return false
  const row = rows.find((candidate) => candidate.id === id)
  if (!row || row.title === value) return false
  row.title = value
  return true
}

// 服务端默认标题是 `New session - <ISO>` / `Child session - <ISO>`：V2 显示本地化“未命名会话”，
// 不暴露时间戳。`sessionTitle` 只在命中该模式时改变字符串；用户手动起的名字（哪怕正好是
// "New session"）原样保留。sidebar 复用同一投影。
export function sessionDisplayTitle(title: string | undefined) {
  return title && sessionTitle(title) === title ? title : t("sessions.untitled")
}

// Preserve recency inside each match level and never mix separate collections.
export function rankSessionTitles<T extends { title?: string }>(rows: readonly T[], query: string) {
  const needle = query.trim().toLowerCase()
  if (!needle) return rows
  const exact: T[] = []
  const prefix: T[] = []
  const contains: T[] = []
  for (const row of rows) {
    const title = sessionDisplayTitle(row.title).trim().toLowerCase()
    if (title === needle) exact.push(row)
    else if (title.startsWith(needle)) prefix.push(row)
    else if (title.includes(needle)) contains.push(row)
  }
  return exact.concat(prefix, contains)
}

export function WorkspaceSessions(props: {
  desktop?: DesktopLifecycle
  registerHandoff?: RegisterHandoff
  client: OpencodeClient
  serverKey: string
  serverUrl?: string
  eventSource?: import("./session-event-source").SessionEventSource
  mode: ProductMode
  owner: WorkspaceEntry
  sessionID?: string
  // index 归一后的精确草稿目录（folder token 不解码）；缺省用 owner.directory。
  draftDirectory?: string
  // 首页选了「新建工作树」：首发时先建目录，草稿桶仍按 draftDirectory 分桶。
  createWorktree?: boolean
  homeContext?: () => JSX.Element
  dailyHistory?: (avatar?: string) => JSX.Element
  dailyActions?: JSX.Element
  onDailySession?: (id: string) => void
  compact?: boolean
  onDirectory?: (directory: string | undefined, workspace?: string) => void
  writeAttachment?: AttachmentWriter
  onUnauthorized: () => void
  onSessionMissing?: (sessionID: string) => void
  pendingTitle?: string
  tabAction?: JSX.Element
  tabRename?: { ownerID: string; id: string; title: string }
  onSessionOpened?: (session: Session, title: string) => void
  // 已有会话的标题投影；左栏复用同一个 SSE 结果，不另开第二条流。
  onSessionTitle?: (id: string, title: string) => void
}) {
  const sessionTabDock = useContext(SessionTabDock)
  const avatar = createCompanionAvatar(() => props.mode === "chat" && props.sessionID
    ? { client: props.client, companionID: props.owner.id, soulID: props.owner.detail }
    : undefined)
  const [view, setView] = createSignal<View>({ kind: "loading" })
  const [attempt, setAttempt] = createSignal(0)
  const [recentNext, setRecentNext] = createSignal<string>()
  const [fetchingMore, setFetchingMore] = createSignal(false)
  const [moreFailed, setMoreFailed] = createSignal(false)
  let pageRun: AbortController | undefined
  onCleanup(() => pageRun?.abort())
  // 旧版空会话被 withUserMessages 过滤后，本机仍有草稿的 ID 单独列出来。
  const [localDrafts, setLocalDrafts] = createSignal<Session[]>([])
  // 只筛选当前已加载的列表，不冒充服务端全库搜索。
  const [query, setQuery] = createSignal("")
  // 后台生成的标题按 id 投影到当前 h1；不写回 session row，避免 keyed 视图重挂。
  const [titles, setTitles] = createSignal<Record<string, string>>({})
  let titleRow: HTMLDivElement | undefined
  let filterInput: HTMLInputElement | undefined
  // 从会话返回列表时保留筛选词；有筛选词才把焦点交还搜索框，不抢无筛选时的焦点。
  let leftList = false
  // Scoped to the mounted project/companion. A click on a row already establishes its identity.
  let recent: Session[] | undefined
  // 非 Git 目录在 project.list 里是 global sentinel（worktree 为根 "/"）。global 列表仍可读
  // 旧会话，但不能把 Code 任务落在这个目录上——换目录新建由 Code 首页的目录选择负责。
  const creatable = () => props.mode === "chat" || (props.owner.id !== "global" && props.owner.directory !== "/")

  // 新建草稿的精确目录：显式选择优先；普通项目/伙伴退回 owner.directory；global 必须有显式目录。
  const draftDirectory = () => {
    const chosen = props.draftDirectory?.trim()
    if (chosen && pathKey(chosen) !== pathKey("/")) return chosen
    if (props.owner.id === "global") return undefined
    const own = props.owner.directory?.trim()
    return own && pathKey(own) !== pathKey("/") ? own : undefined
  }
  const draftMode = () => isNewSessionRoute(props.sessionID)
  let mounted = true
  onCleanup(() => {
    mounted = false
  })
  let handoff:
    | { id: string; value: string; start: number; end: number; direction: HTMLTextAreaElement["selectionDirection"] }
    | undefined
  // 仍停在这份草稿上才允许把确认结果转成真实会话路由；目录切换也算离开旧草稿。
  const stillOnDraft = (directory: string) => {
    if (props.onDailySession) return mounted && draftMode() && props.owner.directory === directory
    const current = workspaceLocation(location.hash)
    return (
      mounted &&
      current.mode === props.mode &&
      (props.homeContext && !current.sessionID
        ? !current.ownerID || current.ownerID === props.owner.id
        : current.ownerID === props.owner.id && isNewSessionRoute(current.sessionID)) &&
      pathKey(draftDirectory() ?? "") === pathKey(directory)
    )
  }
  const created = (session: DraftSession) => {
    const directory = draftDirectory()
    if (!directory || !stillOnDraft(directory)) return
    const input = document.activeElement
    if (input instanceof HTMLTextAreaElement && input.dataset.slot === "draft") {
      handoff = {
        id: session.id,
        value: input.value,
        start: input.selectionStart,
        end: input.selectionEnd,
        direction: input.selectionDirection,
      }
    }
    // 真实会话路由用创建结果里的实际项目/伙伴，不用草稿占位。
    recent = undefined
    const owner = props.mode === "chat" ? (session.companionID ?? props.owner.id) : session.projectID
    if (props.onDailySession) return props.onDailySession(session.id)
    location.hash = workspaceHref(props.mode, owner, session.id)
  }

  const belongsToOwner = (session: Session) =>
    !!session.directory &&
    (props.mode === "code"
      ? session.mode !== "chat" && session.projectID === props.owner.id
      : session.mode === "chat" &&
        session.companionID === props.owner.id &&
        pathKey(session.directory) === pathKey(props.owner.directory))

  // An explicit link may open a child; it still doesn't belong in the root-session list.
  const isRecent = (session: Session) => !session.parentID && session.time?.archived == null && belongsToOwner(session)

  async function loadChatPage(signal: AbortSignal, cursor?: string) {
    const result = await props.client.experimental.session.list(
      {
        directory: props.owner.directory,
        mode: "chat",
        companionID: props.owner.id,
        roots: true,
        withUserMessages: true,
        archivedOnly: false,
        limit: CHAT_RECENT_PAGE_SIZE,
        cursor,
      },
      { signal, throwOnError: true },
    )
    return {
      rows: result.data.filter(isRecent),
      next: result.response?.headers.get("x-next-cursor") ?? undefined,
    }
  }

  async function loadMore() {
    const cursor = recentNext()
    if (!cursor || pageRun || view().kind !== "list") return
    const controller = new AbortController()
    pageRun = controller
    setFetchingMore(true)
    setMoreFailed(false)
    try {
      const page = await loadChatPage(controller.signal, cursor)
      if (controller.signal.aborted || pageRun !== controller || !recent) return
      const known = new Set(recent.map((row) => row.id))
      const rows = [...recent, ...page.rows.filter((row) => !known.has(row.id))]
      const next = page.next === cursor ? undefined : page.next
      recent = rows
      setRecentNext(next)
      setView({ kind: "list", rows, next })
    } catch (error) {
      if (controller.signal.aborted) return
      if (responseStatus(error) === 401) props.onUnauthorized()
      else setMoreFailed(true)
    } finally {
      if (pageRun === controller) {
        pageRun = undefined
        setFetchingMore(false)
      }
    }
  }

  // 旧版「点新建就先建会话」留下的草稿仍挂在已有会话 ID 上；只在确有本机草稿时补入口。
  // 找草稿按本机确有内容的 ID 核对归属，不另取一页空会话，也不读消息正文。
  async function loadLocalDrafts(rows: Session[], signal: AbortSignal) {
    const directory = props.owner.directory
    const known = new Set(rows.map((row) => row.id))
    const found: Session[] = []
    for (const id of localSessionDrafts(props.serverKey, directory, props.mode === "code")) {
      if (signal.aborted) return
      if (known.has(id)) continue
      const result = await props.client.session.get({ directory, sessionID: id }, { signal }).catch(() => undefined)
      if (result?.data?.id === id && isRecent(result.data)) found.push(result.data)
    }
    if (!signal.aborted) setLocalDrafts(found.sort((a, b) => b.time.updated - a.time.updated))
  }

  createEffect(
    on([() => props.sessionID, attempt], ([id]) => {
      pageRun?.abort()
      pageRun = undefined
      setFetchingMore(false)
      setMoreFailed(false)
      if (handoff && handoff.id !== id) handoff = undefined
      // `new` 是本地草稿：不读会话、不建 feed，也不把占位 ID 当 sessionID 查服务端。
      if (isNewSessionRoute(id)) {
        setLocalDrafts([])
        setView({ kind: "draft" })
        return
      }
      // 列表可以复用本次挂载的缓存；进入已有会话必须向服务端重取最新身份，不能拿列表里
      // 可能过期的 row（如手选过的 model/agent）喂给 reader，否则下一条会沿用旧身份。
      if (!id && recent) {
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        setView({ kind: "list", rows: recent })
        void loadLocalDrafts(recent, controller.signal)
        return
      }

      const controller = new AbortController()
      const options = { signal: controller.signal, throwOnError: true } as const
      onCleanup(() => controller.abort())
      setLocalDrafts([])
      setView({ kind: "loading" })
      const directory = props.owner.directory
      const load = async (): Promise<View> => {
        if (id) {
          const { data } = await props.client.session.get({ directory, sessionID: id }, options)
          // The single-session API looks up the ID globally. Don't mount a reader for a
          // pasted link until its recorded project/mode or companion matches the route.
          return data.id === id && belongsToOwner(data) ? { kind: "session", row: data } : { kind: "missing" }
        }
        if (props.mode === "chat") return { kind: "list", ...(await loadChatPage(controller.signal)) }
        const result = await props.client.session.list(
          { directory, scope: "project", roots: true, withUserMessages: true, limit: 100 },
          options,
        )
        return { kind: "list", rows: result.data.filter(isRecent) }
      }
      void load().then(
        (next) => {
          if (controller.signal.aborted) return
          if (next.kind === "list") {
            recent = next.rows
            setRecentNext(next.next)
            setView(next)
            void loadLocalDrafts(next.rows, controller.signal)
          } else setView(next)
          // 失效的会话不再留在「上次位置」里；父层只在路由仍然是它时才降级保存。
          if (next.kind === "missing" && id) props.onSessionMissing?.(id)
        },
        (error: unknown) => {
          if (controller.signal.aborted) return
          const status = responseStatus(error)
          if (status === 401) return props.onUnauthorized()
          if (id && status === 404) {
            setView({ kind: "missing" })
            props.onSessionMissing?.(id)
            return
          }
          setView({ kind: "error" })
        },
      )
    }),
  )

  createEffect(
    on(
      () => props.desktop?.networkGeneration,
      () => {
        if (view().kind === "loading" || view().kind === "error") setAttempt((n) => n + 1)
      },
      { defer: true },
    ),
  )

  // 从会话回到列表时，组件不重建，筛选词自然保留；有筛选词才把焦点还给搜索框。
  createEffect(
    on(
      () => props.sessionID,
      (id) => {
        if (id) leftList = true
      },
    ),
  )
  const attachFilter = (element: HTMLInputElement) => {
    filterInput = element
    if (!leftList) return
    leftList = false
    if (query()) queueMicrotask(() => element.focus())
  }
  const filterScope = () => t(props.mode === "chat" ? "sessions.chatFilterScope" : "sessions.filterScope")
  const applyTitle = (id: string, title: string) => {
    const value = title.trim()
    if (!value) return
    const changed = retitleRow(recent, id, value) || titles()[id] !== value
    setTitles((current) => (current[id] === value ? current : { ...current, [id]: value }))
    // 左栏复用同一个 session.updated 结果，不另开 SSE；只有真的变了才转发。
    if (changed) props.onSessionTitle?.(id, value)
  }

  createEffect(on(() => props.tabRename, (change) => {
    if (change?.ownerID === props.owner.id && change.id === props.sessionID) applyTitle(change.id, change.title)
  }, { defer: true }))

  const list = () => {
    const state = view()
    return state.kind === "list" ? state.rows : undefined
  }
  const listRows = () => list() ?? []
  const filtered = createMemo(() => rankSessionTitles(listRows(), query()))
  const extraDrafts = () => {
    const known = new Set(listRows().map((row) => row.id))
    return localDrafts().filter((row) => !known.has(row.id))
  }
  const session = () => {
    const state = view()
    return state.kind === "session" ? state.row : undefined
  }
  const titleValue = () => {
    const row = session()
    if (row) return sessionDisplayTitle(titles()[row.id] || row.title)
    // 已打开的标签和当前工作区列表只提供标题，身份和正文仍须等服务端确认。
    const id = props.sessionID
    if (!id || view().kind !== "loading") return
    const hint = props.pendingTitle || recent?.find((item) => item.id === id)?.title
    if (hint) return sessionDisplayTitle(hint)
  }
  createEffect(() => {
    const row = session()
    const title = titleValue()
    if (row && title && row.id === props.sessionID) untrack(() => props.onSessionOpened?.(row, title))
  })
  createEffect(() => {
    const row = props.sessionID && !draftMode() ? session() : undefined
    if (props.sessionID && !draftMode()) props.onDirectory?.(row?.directory, row?.workspaceID)
    else props.onDirectory?.(draftDirectory())
  })
  onCleanup(() => props.onDirectory?.(undefined))
  return (
    <>
      <Show when={!props.homeContext || props.onDailySession}>
        <Show when={!props.onDailySession}><nav class="gui-v2-crumbs" aria-label={t("sessions.location")}>
          <a href={workspaceHref(props.mode)}>{t(props.mode === "code" ? "mode.code" : "mode.chat")}</a>
          <span aria-hidden="true">/</span>
          <Show when={props.sessionID} fallback={<span aria-current="page">{props.owner.title}</span>}>
            <a href={workspaceHref(props.mode, props.owner.id)}>{props.owner.title}</a>
          </Show>
        </nav></Show>
        <div class="gui-v2-title-row" ref={titleRow}>
          <Show when={props.onDailySession} fallback={
            <h1 class="gui-v2-title" tabIndex={session() && props.mode === "code" ? 0 : undefined}
              onKeyDown={(event) => {
                if (event.key !== "F2" || event.isComposing || event.repeat || event.defaultPrevented) return
                const rename = event.currentTarget.parentElement?.querySelector<HTMLButtonElement>("[data-action=rename-current]")
                if (!rename) return
                event.preventDefault()
                rename.click()
              }}>
              {titleValue() || (draftMode() ? t("sessions.new") : props.sessionID ? t("sessions.session") : t("sessions.recent"))}
            </h1>
          }>
            <div class="daily-person">
              <Show when={props.compact} fallback={
                <>
                  <CompanionPortrait name={props.owner.title} src={avatar()} />
                  <h1 class="gui-v2-title">{props.owner.title}</h1>
                  <small>{guiV2Locale === "zh" ? "日常聊天" : "Daily chat"}</small>
                </>
              }>
                <span>{guiV2Locale === "zh" ? "日常聊天" : "Daily chat"}</span>
              </Show>
            </div>
          </Show>
          <Show when={session()} keyed>
            {(row) => (
              <>
                <SessionMenu
                  quickRename={props.mode === "code" && !props.onDailySession}
                  client={props.client}
                  serverUrl={props.serverUrl}
                  directory={row.directory}
                  session={row}
                  onRenamed={(title) => applyTitle(row.id, title)}
                  onDeleted={() => {
                    recent = undefined
                    if (mounted && props.onDailySession) return props.onDailySession("new")
                    if (!mounted || location.hash !== workspaceHref(props.mode, props.owner.id, row.id)) return
                    props.onSessionMissing?.(row.id)
                    location.hash = workspaceHref(props.mode, props.owner.id)
                  }}
                />
                {props.tabAction}
                {/* 微信接力与梦境日记只属于 Chat 伙伴会话；其余判断在组件内。 */}
                <Show when={props.mode === "chat" && row.companionID}>
                  <ChatCompanionTools
                    client={props.client}
                    directory={row.directory}
                    sessionID={row.id}
                    companionID={row.companionID!}
                    session={row}
                    model={
                      row.model ? { providerID: row.model.providerID, modelID: row.model.id } : undefined
                    }
                  />
                </Show>
              </>
            )}
          </Show>
          {props.dailyActions}
        </div>
        <Show when={props.mode === "code" ? (session()?.directory ?? draftDirectory()) : undefined} keyed>
          {(directory) => (
            <p class="gui-v2-subtitle" data-slot="session-directory" data-v2-tooltip={directory}>
              {directory}
            </p>
          )}
        </Show>
      </Show>
      <Switch>
        <Match when={view().kind === "loading"}>
          <div class="session-reader-stage">
            <Show when={!props.compact && props.sessionID && !draftMode()}>{sessionTabDock?.()}</Show>
            <p class="gui-v2-state" role="status">
              {t("loading")}
            </p>
          </div>
        </Match>
        <Match when={view().kind === "error" || view().kind === "missing"}>
          <div class="gui-v2-state" role="alert">
            <p class="gui-v2-message">{view().kind === "missing" ? t("sessions.missing") : t("error.list")}</p>
            <Show when={view().kind === "missing"}>
              <a
                class="gui-v2-button"
                data-action="back-to-session-list"
                href={workspaceHref(props.mode, props.owner.id)}
              >
                {t(props.mode === "code" ? "catalog.workbench" : "sessions.backToList")}
              </a>
            </Show>
            <Show when={view().kind === "error"}>
              <button type="button" class="gui-v2-button" onClick={() => setAttempt((n) => n + 1)}>
                {t("retry")}
              </button>
            </Show>
          </div>
        </Match>
        <Match when={list() !== undefined}>
          <section
            class="gui-v2-panel gui-v2-recent-panel"
            classList={{ "gui-v2-companion-recents": props.mode === "chat" }}
          >
            <div class="gui-v2-recent-tools">
              <Show when={listRows().length > 0}>
                <div class="gui-v2-filter">
                  <input
                    ref={attachFilter}
                    data-slot="session-filter"
                    type="search"
                    autocomplete="off"
                    value={query()}
                    placeholder={t("sessions.filter")}
                    aria-label={t("sessions.filterLabel")}
                    onInput={(event) => setQuery(event.currentTarget.value)}
                  />
                  <Show when={query().trim()}>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="clear-session-filter"
                      onClick={() => {
                        setQuery("")
                        filterInput?.focus()
                      }}
                    >
                      {t("sessions.clearFilter")}
                    </button>
                  </Show>
                </div>
              </Show>
              <Show when={creatable() && draftDirectory()}>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="new-session"
                  onClick={() => {
                    location.hash = workspaceHref(props.mode, props.owner.id, NEW_SESSION_ID)
                  }}
                >
                  <Icon name="plus-small" />
                  {t("sessions.new")}
                </button>
              </Show>
            </div>
            <Show when={listRows().length > 0 && query().trim()}>
              <p class="gui-v2-filter-scope" data-slot="session-filter-scope">
                {filterScope()}
              </p>
              <p
                class="gui-v2-filter-count"
                data-slot="session-filter-count"
                role="status"
                aria-live="polite"
                aria-label={`${filterScope()} ${filtered().length} / ${listRows().length}`}
              >
                {filtered().length} / {listRows().length}
              </p>
            </Show>
            <ul class="gui-v2-list" classList={{ "gui-v2-companion-recents-cards": props.mode === "chat" }}>
              <For
                each={filtered()}
                fallback={
                  <li class="gui-v2-state">{query().trim() ? t("sessions.filterEmpty") : t("sessions.empty")}</li>
                }
              >
                {(row) => (
                  <li class="gui-v2-item" data-session-id={row.id}>
                    <a class="gui-v2-row-link" href={workspaceHref(props.mode, props.owner.id, row.id)}>
                      <Icon name="speech-bubble" />
                      <span class="gui-v2-item-title">{sessionDisplayTitle(row.title)}</span>
                      <Show when={row.time?.updated ?? row.time?.created}>
                        {(stamp) => <time dateTime={new Date(stamp()).toISOString()}>{rowDate.format(stamp())}</time>}
                      </Show>
                    </a>
                  </li>
                )}
              </For>
            </ul>
            <Show when={props.mode === "chat" && recentNext()}>
              <div class="gui-v2-companion-recents-more">
                <Show when={moreFailed()}>
                  <p role="alert">{t("error.list")}</p>
                </Show>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="more-companion-sessions"
                  disabled={fetchingMore()}
                  onClick={() => void loadMore()}
                >
                  {fetchingMore() ? t("loading") : moreFailed() ? t("retry") : t("sessions.more")}
                </button>
              </div>
            </Show>
            {/* 旧空会话被历史过滤后，本机仍有草稿的 ID 单独列出；不改列表主布局。 */}
            <Show when={extraDrafts().length > 0}>
              <section class="gui-v2-local-drafts" data-slot="local-drafts">
                <h2 class="gui-v2-local-drafts-title">{t("sessions.drafts")}</h2>
                <ul class="gui-v2-list">
                  <For each={extraDrafts()}>
                    {(row) => (
                      <li class="gui-v2-item" data-draft-session-id={row.id}>
                        <a class="gui-v2-row-link" href={workspaceHref(props.mode, props.owner.id, row.id)}>
                          <Icon name="new-session" />
                          <span class="gui-v2-item-title">{t("sessions.resumeDraft")}</span>
                        </a>
                      </li>
                    )}
                  </For>
                </ul>
              </section>
            </Show>
          </section>
        </Match>
        <Match when={view().kind === "draft"}>
          <Show
            when={draftDirectory()}
            keyed
            fallback={
              <p class="gui-v2-state" data-state="error" role="alert">
                {t("sessions.missing")}
              </p>
            }
          >
            {(directory) => (
              <Suspense
                fallback={
                  <p class="gui-v2-state" role="status">
                    {t("loading")}
                  </p>
                }
              >
                <SessionReader
                  compact={props.compact}
                  dailyHistory={props.dailyHistory}
                  client={props.client}
                  serverKey={props.serverKey}
                  mode={props.mode}
                  // 草稿目录来自 index 归一后的精确目录；`new` 不能当 sessionID 传给 reader。
                  directory={directory}
                  homeContext={props.homeContext}
                  companionAvatar={avatar()}
                  companionName={props.mode === "chat" ? props.owner.title : undefined}
                  registerHandoff={props.registerHandoff}
                  writeAttachment={props.writeAttachment}
                  draft={{
                    mode: props.mode,
                    ownerID: props.owner.id,
                    directory,
                    createWorktree: props.createWorktree,
                    onCreated: created,
                    isCurrent: () => stillOnDraft(directory),
                  }}
                />
              </Suspense>
            )}
          </Show>
        </Match>
        <Match when={session()} keyed>
          {(row) => (
            <Suspense
              fallback={
                <p class="gui-v2-state" role="status">
                  {t("loading")}
                </p>
              }
            >
              <SessionReader
                compact={props.compact}
                dailyHistory={props.dailyHistory}
                homeContext={props.homeContext}
                client={props.client}
                serverKey={props.serverKey}
                mode={props.mode}
                directory={row.directory}
                eventSource={props.eventSource}
                sessionID={row.id}
                session={row}
                titleRow={titleRow}
                onUnauthorized={props.onUnauthorized}
                onOpenSession={(session) => {
                  // 分叉已由服务端建好；这里只换路由，逐页会话列表下次进入时再重读。
                  recent = undefined
                  if (!mounted) return
                  const owner = props.mode === "chat" ? (session.companionID ?? props.owner.id) : session.projectID
                  if (props.onDailySession) return props.onDailySession(session.id)
                  location.hash = workspaceHref(props.mode, owner, session.id)
                }}
                companionAvatar={avatar()}
                companionName={props.mode === "chat" ? props.owner.title : undefined}
                desktop={props.desktop}
                registerHandoff={props.registerHandoff}
                agent={row.agent}
                model={row.model ? { providerID: row.model.providerID, modelID: row.model.id } : undefined}
                variant={row.model?.variant}
                soul={row.soul}
                writeAttachment={props.writeAttachment}
                onTitleChange={applyTitle}
                onEditorReady={(editor) => {
                  const selection = handoff
                  handoff = undefined
                  if (selection?.id !== row.id || selection.value !== editor.value) return
                  if (document.activeElement !== document.body && document.activeElement !== editor) return
                  editor.focus({ preventScroll: true })
                  editor.setSelectionRange(selection.start, selection.end, selection.direction)
                }}
              />
            </Suspense>
          )}
        </Match>
      </Switch>
    </>
  )
}
