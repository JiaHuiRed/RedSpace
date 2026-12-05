import type { CompanionInfo, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import {
  batch,
  createEffect,
  createMemo,
  createSignal,
  For,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { pathKey } from "@/utils/path-key"
import type { ProductMode } from "@/utils/product-mode"
import { t } from "./strings"
import { ReaderReflow, WorkspaceRail } from "./workspace-rail"
import { filterWorkspaceCatalog, loadWorkspaceCatalog } from "./workspace-catalog"
import {
  WorkspaceSessions,
  responseStatus,
  workspaceHref,
  workspaceLink,
  type AttachmentWriter,
  type WorkspaceEntry,
} from "./workspace-sessions"
import "./gui-v2.css"

export { createSdkForServer } from "@/utils/server"

export type GuiV2ShellProps = {
  connect: () => Promise<OpencodeClient>
  serverKey: string
  signIn?: (accept: (client: OpencodeClient) => void) => JSX.Element
  chooseDirectory?: () => Promise<string | undefined>
  writeAttachment?: AttachmentWriter
  onReturn: () => void
  windowControls?: JSX.Element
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

type ListState = { status: "loading" | "error" | "unauthorized" } | { status: "ready"; items: WorkspaceEntry[] }

type ConnectionState = { status: "loading" } | { status: "ready"; client: OpencodeClient } | { status: "error" }

function WorkspaceDirectory(props: { mode: ProductMode; items: WorkspaceEntry[] }) {
  const [query, setQuery] = createSignal("")
  let search!: HTMLInputElement
  const matches = createMemo(() => filterWorkspaceCatalog(props.items, query()))
  const open = (entry: WorkspaceEntry) => workspaceHref(props.mode, entry.id)
  return (
    <section class="gui-v2-catalog" aria-label={t(props.mode === "code" ? "catalog.projects" : "catalog.companions")}>
      <div class="gui-v2-catalog-bar">
        <h2>
          {t(props.mode === "code" ? "catalog.projects" : "catalog.companions")}
          <span data-slot="workspace-count" aria-live="polite">
            {query().trim() ? `${matches().length} / ${props.items.length}` : props.items.length}
          </span>
        </h2>
        <label class="gui-v2-catalog-search">
          <Icon name="magnifying-glass" />
          <input
            ref={search}
            type="search"
            data-slot="workspace-search"
            autocomplete="off"
            aria-label={t("catalog.search")}
            placeholder={t("catalog.search")}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.isComposing || event.keyCode === 229) return
              if (event.key === "Escape") {
                event.preventDefault()
                setQuery("")
              } else if (event.key === "Enter" && query().trim() && matches().length === 1) {
                event.preventDefault()
                location.hash = open(matches()[0]!)
              }
            }}
          />
        </label>
      </div>
      <Show
        when={matches().length}
        fallback={
          <div class="gui-v2-no-matches" data-state="no-matches">
            <p role="status">{t("catalog.noMatches")}</p>
            <button
              type="button"
              class="gui-v2-button"
              onClick={() => {
                setQuery("")
                search.focus()
              }}
            >
              {t("sessions.clearFilter")}
            </button>
          </div>
        }
      >
        <ul class="gui-v2-catalog-grid">
          <For each={matches()}>
            {(item) => (
              <li data-entry-id={item.id}>
                <a class="gui-v2-catalog-entry" href={open(item)} title={item.directory}>
                  <span
                    class="gui-v2-folder-mark"
                    aria-hidden="true"
                    data-kind={props.mode === "chat" ? "chat" : item.id === "global" ? "global" : "code"}
                  >
                    <Icon
                      name={props.mode === "chat" ? "speech-bubble" : item.id === "global" ? "folder" : "file-tree"}
                    />
                  </span>
                  <span class="gui-v2-entry-copy">
                    <span class="gui-v2-item-title">{item.title}</span>
                    <span class="gui-v2-item-detail">{item.detail}</span>
                  </span>
                  <Icon name="chevron-right" class="gui-v2-entry-chevron" />
                </a>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </section>
  )
}

async function loadCompanions(client: OpencodeClient, signal: AbortSignal): Promise<WorkspaceEntry[]> {
  const result = await client.companion.list({ signal, throwOnError: true })
  return result.data.flatMap((companion: CompanionInfo) => {
    if (!companion?.id || !companion.directory) return []
    return [
      {
        id: companion.id,
        title: companion.name?.trim() || companion.id,
        directory: companion.directory,
        detail: companion.soulID,
      },
    ]
  })
}

// A native choice can be a subfolder, linked worktree, or a non-Git directory.
// A pasted hash is not a directory grant: resolve its opaque handle only in the
// picker’s own server/project bucket. Re-selecting a folder reopens its draft.
function folderKey(server: string, project: string, handle: string) {
  return `RedCode.gui-v2.folder-draft:${JSON.stringify([server, project, handle])}`
}

function folderIdentity(path: string) {
  const key = pathKey(path)
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") ? key.toLowerCase() : key
}

function readFolder(server: string, project: string, handle: string) {
  try {
    return localStorage.getItem(folderKey(server, project, handle)) || undefined
  } catch {
    return undefined
  }
}

function OpenFolder(props: {
  client: OpencodeClient
  serverKey: string
  choose: () => Promise<string | undefined>
  opened: (projectID: string, draft: string) => void
  unauthorized: () => void
}) {
  const controller = new AbortController()
  const [state, setState] = createSignal<"ready" | "busy" | "error">("ready")
  onCleanup(() => controller.abort())
  async function open() {
    if (state() === "busy") return
    setState("busy")
    try {
      const directory = await props.choose()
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
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(folderIdentity(directory)))
      if (controller.signal.aborted) return
      const handle = `new:${Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("")}`
      localStorage.setItem(folderKey(props.serverKey, data.id, handle), directory)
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
        onClick={() => void open()}
      >
        <Icon name="folder-add-left" />
        {state() === "busy" ? t("catalog.opening") : t("sessions.inFolder")}
      </button>
      <Show when={state() === "error"}>
        <span role="alert">{t("catalog.openError")}</span>
      </Show>
    </div>
  )
}

export function GuiV2Shell(props: GuiV2ShellProps) {
  // 显式 deep link（带 owner）优先于任何本地记忆；只有模式名或空哈希都只是首页，
  // 此时保持 Code 默认，并给一个可选的「继续上次」入口，不自动跳转。
  const entry = workspaceLink(location.hash)
  const initial = entry.location
  const bootPlace = entry.explicit ? storedPlace(initial.mode, initial.ownerID, initial.sessionID) : undefined
  if (bootPlace) writeLastPlace(props.serverKey, bootPlace)
  const [route, setRoute] = createSignal(initial)
  const mode = () => route().mode
  const [places, setPlace] = createStore({ code: "#code", chat: "#chat" })
  if (entry.explicit) setPlace(initial.mode, location.hash)
  const [resume, setResume] = createSignal<StoredPlace | undefined>(
    entry.explicit ? undefined : readLastPlace(props.serverKey),
  )
  const [connection, setConnection] = createSignal<ConnectionState>({ status: "loading" })
  const [list, setList] = createSignal<ListState>({ status: "loading" })
  const [railOpen, setRailOpen] = createSignal(false)
  const [retitled, setRetitled] = createSignal<{ id: string; title: string }>()
  let holdReader: ((change: () => void) => void) | undefined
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

  const title = createMemo(() => t(mode() === "code" ? "mode.code" : "mode.chat"))
  const subtitle = createMemo(() => t(mode() === "code" ? "subtitle.code" : "subtitle.chat"))
  const empty = createMemo(() => t(mode() === "code" ? "empty.code" : "empty.chat"))
  const items = createMemo(() => {
    const current = list()
    return current.status === "ready" ? current.items : []
  })
  const status = createMemo(() => list().status)
  const folderHandle = () =>
    route().mode === "code" && route().sessionID?.startsWith("new:") ? route().sessionID : undefined
  const draftDirectory = createMemo(() => {
    const handle = folderHandle()
    const id = route().ownerID
    return props.chooseDirectory && handle && id ? readFolder(props.serverKey, id, handle) : undefined
  })
  const owner = createMemo(() => {
    if (folderHandle() && !draftDirectory()) return
    return items().find((item) => item.id === route().ownerID)
  })
  // 「继续上次」只在当前模式首页展示：同模式先用已加载列表确认 owner 还在；
  // 另一模式无法用当前列表验证，只显示模式名，点击后仍由服务端判定。
  const resumeTarget = createMemo(() => {
    const place = resume()
    if (!place || route().ownerID) return
    if (place.mode !== mode()) return { place, title: t(place.mode === "code" ? "mode.code" : "mode.chat") }
    if (status() !== "ready") return
    const item = items().find((candidate) => candidate.id === place.ownerID)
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

  // 站内失效会话（404 或不属于当前 owner）只把记忆降级到项目/伙伴列表，
  // 不替用户跳到别处；路由已经变了就丢弃这个迟到回调。
  function forgetSession(sessionID: string) {
    const current = route()
    if (current.sessionID !== sessionID) return
    const place = storedPlace(current.mode, current.ownerID, undefined)
    if (place) writeLastPlace(props.serverKey, place)
  }
  const client = () => {
    const value = connection()
    return value.status === "ready" ? value.client : undefined
  }

  function owns(target: ProductMode, run: { controller: AbortController }) {
    return !disposed && active === run && !run.controller.signal.aborted && mode() === target
  }

  function startLoad(client: OpencodeClient) {
    active?.controller.abort()
    const run = { controller: new AbortController() }
    active = run
    const target = mode()
    setList({ status: "loading" })

    const request =
      target === "code"
        ? loadWorkspaceCatalog(client, run.controller.signal)
        : loadCompanions(client, run.controller.signal)
    void request.then(
      (next) => {
        if (!owns(target, run)) return
        setList({ status: "ready", items: next })
      },
      (error: unknown) => {
        if (!owns(target, run)) return
        setList({ status: responseStatus(error) === 401 ? "unauthorized" : "error" })
      },
    )
  }

  function accept(client: OpencodeClient) {
    if (disposed) return
    setConnection({ status: "ready", client })
    startLoad(client)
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

  function applyLocation() {
    const next = workspaceLink(location.hash).location
    const changed = mode() !== next.mode
    batch(() => {
      if (changed) {
        active?.controller.abort()
        setList({ status: "loading" })
      }
      setRoute(next)
      setPlace(
        next.mode,
        workspaceHref(next.mode, ...[next.ownerID, next.sessionID].filter((id): id is string => !!id)),
      )
      // 用户主动选了位置，「继续上次」入口完成使命，不再纠缠。
      if (next.ownerID) setResume(undefined)
    })
    if (next.ownerID) {
      const place = storedPlace(next.mode, next.ownerID, next.sessionID)
      if (place) writeLastPlace(props.serverKey, place)
    }
    const current = client()
    if (changed && current) startLoad(current)
  }

  function retry() {
    const current = connection()
    if (current.status === "error") {
      connect()
      return
    }
    if (current.status === "ready") startLoad(current.client)
  }

  onMount(() => {
    window.addEventListener("hashchange", applyLocation)
    connect()
    onCleanup(() => {
      window.removeEventListener("hashchange", applyLocation)
      disposed = true
      active?.controller.abort()
    })
  })

  return (
    <ReaderReflow.Provider
      value={(hold) => {
        holdReader = hold
        return () => {
          if (holdReader === hold) holdReader = undefined
        }
      }}
    >
      <div data-component="gui-v2" data-sidebar={railOpen() ? "open" : "closed"}>
        <header class="gui-v2-header">
          <div class="gui-v2-header-start">
            <a
              class="gui-v2-brand gui-v2-home"
              data-nav="home"
              href={workspaceHref(mode())}
              aria-label={t("nav.home")}
              title={t("nav.home")}
            >
              <img width="25" height="25" alt="" src="./favicon-96x96-redspace.png" />
              <span>RedSpace</span>
              <span class="gui-v2-brand-badge">V2</span>
            </a>
            <span class="gui-v2-header-context">{title()}</span>
          </div>
          <div class="gui-v2-header-end">
            <button class="gui-v2-button" data-action="return-v1" type="button" onClick={() => props.onReturn()}>
              {t("return")}
            </button>
            {props.windowControls}
          </div>
        </header>
        <WorkspaceRail
          expanded={railOpen()}
          setExpanded={resizeRail}
          mode={mode()}
          places={places}
          items={items()}
          owner={owner()}
          sessionID={route().sessionID}
          client={status() === "ready" && (!route().ownerID || owner()) ? client() : undefined}
          retitled={retitled()}
        />
        <main
          data-workspace={mode()}
          data-home={!route().ownerID || undefined}
          data-reader={(!!route().sessionID && !!owner()) || undefined}
          class="gui-v2-main"
        >
          <div class="gui-v2-content">
            <Show
              when={owner()}
              keyed
              fallback={
                <>
                  <div class="gui-v2-home-head">
                    <div class="gui-v2-heading">
                      <h1 class="gui-v2-title" data-slot="mode-title">
                        {t(mode() === "code" ? "catalog.workbench" : "catalog.people")}
                      </h1>
                      <p class="gui-v2-subtitle">{subtitle()}</p>
                    </div>
                    <Show when={mode() === "code" && !route().ownerID && status() === "ready" && props.chooseDirectory}>
                      {(choose) => (
                        <OpenFolder
                          choose={choose()}
                          client={client()!}
                          serverKey={props.serverKey}
                          unauthorized={() => setList({ status: "unauthorized" })}
                          opened={(projectID, draft) => {
                            location.hash = workspaceHref("code", projectID, draft)
                            if (!items().some((item) => item.id === projectID)) startLoad(client()!)
                          }}
                        />
                      )}
                    </Show>
                  </div>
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
                    <section class="gui-v2-panel" data-state={status()} aria-busy={status() === "loading"}>
                      <Switch>
                        <Match when={status() === "loading"}>
                          <p class="gui-v2-state" data-state="loading" role="status">
                            {t("loading")}
                          </p>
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
                          <div class="gui-v2-state" data-state="error" role="alert">
                            <p class="gui-v2-message">{t("error.list")}</p>
                            <button class="gui-v2-button" data-action="retry" type="button" onClick={retry}>
                              {t("retry")}
                            </button>
                          </div>
                        </Match>
                        <Match when={status() === "ready" && route().ownerID}>
                          <div class="gui-v2-state" role="alert">
                            {t("sessions.ownerMissing")}
                            <a href={workspaceHref(mode())}>{title()}</a>
                          </div>
                        </Match>
                        <Match when={status() === "ready" && items().length === 0}>
                          <p class="gui-v2-state" data-state="empty">
                            {empty()}
                          </p>
                        </Match>
                        <Match when={status() === "ready"}>
                          <WorkspaceDirectory mode={mode()} items={items()} />
                        </Match>
                      </Switch>
                    </section>
                  </Show>
                </>
              }
            >
              {(item) => (
                <Show when={client()} keyed>
                  {(sdk) => (
                    <WorkspaceSessions
                      client={sdk}
                      serverKey={props.serverKey}
                      mode={mode()}
                      owner={item}
                      sessionID={folderHandle() ? "new" : route().sessionID}
                      draftDirectory={draftDirectory()}
                      writeAttachment={props.writeAttachment}
                      onUnauthorized={() => setList({ status: "unauthorized" })}
                      onSessionMissing={forgetSession}
                      onSessionTitle={(id, title) => setRetitled({ id, title })}
                    />
                  )}
                </Show>
              )}
            </Show>
          </div>
        </main>
      </div>
    </ReaderReflow.Provider>
  )
}
