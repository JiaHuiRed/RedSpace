import { bindDraftEscape, bindShortcut, quickFileKey, shortcutTooltip } from "./workspace-shortcuts"
import { RecentChecks, ReferenceFile } from "./reader-actions"
import { isImeKey } from "@redcode-ai/ui/hooks"
import type { Event as WorkspaceEvent, FileNode, OpencodeClient, VcsFileDiff, VcsInfo } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { pathKey } from "@/utils/path-key"
import { ReviewCode, type ReadingPosition } from "./review-code"
import { createProjectReadingCache, type ProjectReadingCache } from "./project-reading-cache"
import type { SessionEventSource, WorkspaceEventSource } from "./session-event-source"
import type { ReviewAnchor, ReviewComment, ReviewDraft } from "./review-comments"
import {
  createContext,
  batch,
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  untrack,
  useContext,
} from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { isHtmlPreviewFile, type HtmlPreviewTarget } from "./html-preview-path"
import { projectT, type ProjectPanelKey } from "./project-panel.strings"
import { FileView, type FileState } from "./workspace-file-view"
import { WorkspaceInspector } from "./workspace-split"
import { createV2Tooltip } from "./v2-tooltip"
import "./project-panel.css"

// Sidebar files and the live reader share one draft, keyed to the current session.
export const WorkspaceFileReview = createContext<{
  register(sessionID: string, draft: ReviewDraft): () => void
  locate(sessionID: string, note: ReviewComment): void
}>()

export type ProjectPanelProps = {
  workspace?: string
  kind: "files" | "changes"
  client: OpencodeClient
  directory: string
  sessionID: string
  eventSource?: SessionEventSource & Partial<Pick<WorkspaceEventSource, "listenGlobal">>
  onPreview?: (target: HtmlPreviewTarget) => void
  review?: ReviewDraft
  registerReview?: (open: (note?: ReviewComment) => void) => void
  // 受控开合：外壳把侧栏按钮与面板接到同一个状态；不传时组件自己管。
  open?: boolean
  onOpenChange?: (open: boolean) => void
  embedded?: boolean
  autoPreview?: boolean
  focusChange?: ReviewAnchor
  onRestoreReview?: (anchor: ReviewAnchor) => void
  focusFile?: ReviewComment
  restoreFocus?: () => void
}

type ChangeScope = Exclude<ReviewAnchor["source"], "file">
const scopeIcon = { worktree: "folder", branch: "branch", session: "speech-bubble", latest: "edit" } as const

// The stats endpoint omits byte sizes. Never auto-fetch zero/unknown counts or unrecognised formats.
function singleTextChange(items: VcsFileDiff[]) {
  const file = items[0]
  if (items.length !== 1 || !file || !/\.(?:[cm]?[jt]sx?|css|html?|md|txt|json|ya?ml|toml|py|rs|go|java|[ch](?:pp)?|sql|vue|svelte|gd|sh)$/i.test(file.file)) return
  if (![file.additions, file.deletions].every((n) => Number.isSafeInteger(n) && n >= 0)) return
  const size = file.additions + file.deletions
  if (size > 0 && size <= 200 && (file.patch?.length ?? 0) <= 65536 && !file.patch?.includes("\0")) return file.file
}

function sessionDiff(scope: ChangeScope) {
  if (scope === "latest") return { scope } as const
  if (scope === "session") return {}
}

type FolderState = { status: "loading" | "ready" | "error"; entries: FileNode[] }
type ChangesState = { status: "idle" | "loading" | "ready" | "error"; items: VcsFileDiff[]; selected?: string }
type PanelState = {
  open: boolean
  scope: ChangeScope
  expanded: Partial<Record<string, boolean>>
  tree: Partial<Record<string, FolderState>>
  file: FileState
  changes: ChangesState
  vcs: VcsInfo | undefined
}

const STATUS_LABEL: Record<NonNullable<VcsFileDiff["status"]>, ProjectPanelKey> = {
  added: "changes.added",
  deleted: "changes.deleted",
  modified: "changes.modified",
}

type FolderProps = {
  directory: string
  path: string
  tree: Partial<Record<string, FolderState>>
  expanded: Partial<Record<string, boolean>>
  selected?: string
  onToggle: (path: string) => void
  onRetry: (path: string) => void
  onSelect: (path: string) => void
  onPreview?: (target: HtmlPreviewTarget) => void
}

function Folder(props: FolderProps) {
  const folder = () => props.tree[props.path]
  return (
    <Switch
      fallback={
        <p class="gui-v2-project-state" role="status">
          {projectT("files.loading")}
        </p>
      }
    >
      <Match when={folder()?.status === "error"}>
        <div class="gui-v2-project-state" data-state="error" role="alert">
          <p>{projectT("files.error")}</p>
          <button
            type="button"
            class="gui-v2-button"
            data-action="project-panel-retry-files"
            data-path={props.path}
            onClick={() => props.onRetry(props.path)}
          >
            {projectT("files.retry")}
          </button>
        </div>
      </Match>
      <Match when={folder()?.status === "ready" && folder()} keyed>
        {(entry) => (
          <Show
            when={entry.entries.length > 0}
            fallback={
              <p class="gui-v2-project-state" data-state="empty">
                {projectT("files.empty")}
              </p>
            }
          >
            <ul class="gui-v2-project-list">
              <For each={entry.entries}>
                {(node) => (
                  <li class="gui-v2-project-item" data-kind={node.type}>
                    <Show
                      when={node.type === "directory"}
                      fallback={
                        <div class="gui-v2-project-file-row">
                          <button
                            type="button"
                            class="gui-v2-project-row"
                            data-action="project-panel-file"
                            data-path={node.path}
                            aria-current={props.selected === node.path ? "true" : undefined}
                            onClick={() => props.onSelect(node.path)}
                          >
                            <span class="gui-v2-project-chevron" aria-hidden="true" />
                            <span class="gui-v2-project-name">{node.name}</span>
                            <Show when={node.ignored}>
                              <span class="gui-v2-project-badge">{projectT("files.ignored")}</span>
                            </Show>
                          </button>
                          <ReferenceFile directory={props.directory} path={node.path} />
                          <Show when={props.onPreview && isHtmlPreviewFile(node.name)}>
                            <button
                              type="button"
                              class="gui-v2-project-preview"
                              data-action="project-panel-preview"
                              data-path={node.path}
                              onClick={() => props.onPreview?.({ source: "project", path: node.path })}
                            >
                              {projectT("file.preview")}
                            </button>
                          </Show>
                        </div>
                      }
                    >
                      <>
                        <button
                          type="button"
                          class="gui-v2-project-row"
                          data-action="project-panel-dir"
                          data-path={node.path}
                          aria-expanded={!!props.expanded[node.path]}
                          onClick={() => props.onToggle(node.path)}
                        >
                          <span class="gui-v2-project-chevron" aria-hidden="true">
                            {props.expanded[node.path] ? "▾" : "▸"}
                          </span>
                          <span class="gui-v2-project-name">{node.name}</span>
                          <Show when={node.ignored}>
                            <span class="gui-v2-project-badge">{projectT("files.ignored")}</span>
                          </Show>
                        </button>
                        <Show when={props.expanded[node.path]}>
                          <div class="gui-v2-project-children">
                            <Folder
                              directory={props.directory}
                              path={node.path}
                              tree={props.tree}
                              expanded={props.expanded}
                              selected={props.selected}
                              onToggle={props.onToggle}
                              onRetry={props.onRetry}
                              onSelect={props.onSelect}
                              onPreview={props.onPreview}
                            />
                          </div>
                        </Show>
                      </>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        )}
      </Match>
    </Switch>
  )
}

function SelectedPatch(
  props: Pick<ProjectPanelProps, "client" | "directory" | "workspace" | "sessionID" | "review"> & {
    path: string
    source: ChangeScope
    inline?: string
    position: ReadingPosition
    cache: ProjectReadingCache
    revision: number
    reusable: boolean
    focus?: ReviewAnchor
    restoreReview?: (anchor: ReviewAnchor) => void
  },
) {
  const [attempt, setAttempt] = createSignal(0)
  // 同一文件以补丁文本作为更新依据，重复读取相同文本不重建正在编辑的批注。
  const [patch, setPatch] = createSignal<string | null>() // undefined 首次加载，null 读取失败
  createEffect(() => {
    const retry = attempt()
    props.revision
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    const file = props.path
    const source = props.source
    const version = props.cache.version
    const snapshot = sessionDiff(source)
    if (!snapshot && props.inline !== undefined) {
      setPatch(props.inline)
      return
    }
    // A disconnect already schedules a refresh. Check cache eligibility only when reading.
    const cached = untrack(() => props.reusable) && !retry ? props.cache.patch(source, file) : undefined
    if (cached !== undefined) {
      setPatch(cached)
      return
    }
    setPatch((value) => value ?? undefined)

    const options = { signal: controller.signal, throwOnError: true } as const
    const location = { directory: props.directory, workspace: props.workspace }
    const request = snapshot
      ? props.client.session.diff({ ...location, sessionID: props.sessionID, ...snapshot, file }, options)
      : props.client.vcs.diff({ ...location, mode: source === "branch" ? "branch" : "git", file }, options)
    void request.then(
      (result) => {
        if (controller.signal.aborted || props.cache.version !== version) return
        const content = result.data.find((item) => item.file === file)?.patch ?? ""
        // 最近一次写入可能换轮而路径、增删数都不变，重新打开时不能仅凭路径复用。
        if (source !== "latest") props.cache.savePatch(source, file, content)
        setPatch(content)
      },
      () => {
        if (!controller.signal.aborted && props.cache.version === version) setPatch(null)
      },
    )
  })
  const loaded = () => {
    const content = patch()
    return content == null ? undefined : { content }
  }
  return (
    <Switch
      fallback={
        <p class="gui-v2-project-state" role="status">
          {projectT("changes.loading")}
        </p>
      }
    >
      <Match when={patch() === null}>
        <div class="gui-v2-project-state" role="alert">
          {projectT("changes.error")}
          <button type="button" class="gui-v2-button" onClick={() => setAttempt((n) => n + 1)}>
            {projectT("changes.retry")}
          </button>
        </div>
      </Match>
      <Match when={loaded()} keyed>
        {(data) => (
          <ReviewCode
            content={data.content}
            path={props.path}
            source={props.source}
            navigation={{ client: props.client, directory: props.directory, workspace: props.workspace }}
            position={props.position}
            review={props.review}
            focus={props.focus}
            restoreReview={props.restoreReview}
          />
        )}
      </Match>
    </Switch>
  )
}

function ChangesView(
  props: Pick<ProjectPanelProps, "client" | "directory" | "workspace" | "sessionID" | "review"> & {
    focus?: ReviewAnchor
    restoreReview?: (anchor: ReviewAnchor) => void
    changes: ChangesState
    cache: ProjectReadingCache
    revision: number
    reusable: boolean
    scope: ChangeScope
    hasBranch: boolean
    onScope: (scope: ChangeScope) => void
    onRefresh: () => void
    onSelect: (path: string) => void
  },
) {
  const scopeName = `project-change-scope-${createUniqueId()}`
  const scopes = (): ChangeScope[] =>
    props.hasBranch ? ["worktree", "branch", "session", "latest"] : ["worktree", "session", "latest"]
  const activeScope = () => props.scope === "branch" && !props.hasBranch ? "worktree" : props.scope
  const selected = createMemo(() => props.changes.items.find((item) => item.file === props.changes.selected))
  let list!: HTMLUListElement
  const index = () => props.changes.items.findIndex((item) => item.file === props.changes.selected)
  function choose(path: string) {
    if (path === props.changes.selected) return
    const editor = list.parentElement?.querySelector<HTMLElement>(".gui-v2-review-editor :is(textarea,input,[contenteditable=true])")
    if (editor) {
      editor.focus()
      return
    }
    props.onSelect(path)
  }
  function moveFocus(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || isImeKey(event)) return
    const rows = Array.from(list.querySelectorAll("button"))
    const at = rows.findIndex((row) => row === event.target)
    if (at < 0) return
    const next = event.key === "ArrowUp" ? at - 1 : event.key === "ArrowDown" ? at + 1 :
      event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1 : undefined
    if (next === undefined) return
    event.preventDefault()
    rows[next]?.focus()
  }
  // 首次加载才显示加载态；刷新与刷新失败时旧列表留在原处，状态提示在它上方。
  const initialLoad = () =>
    props.changes.status === "idle" || (props.changes.status === "loading" && props.changes.items.length === 0)
  return (
    <>
      <div class="gui-v2-project-subhead" data-slot="changes-head">
        <div class="gui-v2-project-scope" data-slot="change-scope" role="radiogroup" aria-label={projectT("changes.source")}>
          <For each={scopes()}>
            {(scope) => (
              <label data-change-scope={scope}>
                <input
                  type="radio"
                  name={scopeName}
                  value={scope}
                  checked={activeScope() === scope}
                  onChange={(event) => {
                    if (event.currentTarget.checked && scope !== activeScope()) props.onScope(scope)
                  }}
                />
                <span>
                  <Icon name={scopeIcon[scope]} />
                  {projectT(`changes.${scope}`)}
                </span>
              </label>
            )}
          </For>
        </div>
        <button
          type="button"
          class="gui-v2-project-refresh"
          data-action="project-panel-refresh-changes"
          disabled={props.changes.status === "loading"}
          onClick={() => props.onRefresh()}
        >
          {projectT("changes.refresh")}
        </button>
      </div>
      <p class="gui-v2-project-hint">{projectT(`changes.${activeScope()}Hint`)}</p>
      <Switch>
        <Match when={initialLoad()}>
          <p class="gui-v2-project-state" role="status">
            {projectT("changes.loading")}
          </p>
        </Match>
        <Match when={props.changes.status === "error"}>
          <div class="gui-v2-project-state" data-state="error" role="alert">
            <p>{projectT("changes.error")}</p>
            <button
              type="button"
              class="gui-v2-button"
              data-action="project-panel-retry-changes"
              onClick={() => props.onRefresh()}
            >
              {projectT("changes.retry")}
            </button>
          </div>
        </Match>
        <Match when={props.changes.status === "ready" && props.changes.items.length === 0}>
          <p class="gui-v2-project-state" data-slot="changes-empty" data-state="empty">
            {projectT(props.focus?.source === props.scope ? "review.missing" : `changes.${props.scope}Empty`)}
          </p>
        </Match>
      </Switch>
      <Show when={props.changes.status !== "idle" && props.changes.items.length > 0}>
        <div class="gui-v2-project-changes" data-slot="changes-list">
          <ul ref={list} class="gui-v2-project-changelist" onKeyDown={moveFocus}>
            <For each={props.changes.items}>
              {(item) => (
                <li>
                  <button
                    type="button"
                    class="gui-v2-project-change"
                    data-action="project-panel-change"
                    data-path={item.file}
                    data-status={item.status}
                    aria-current={props.changes.selected === item.file ? "true" : undefined}
                    onClick={() => choose(item.file)}
                  >
                    <span class="gui-v2-project-change-path" data-v2-tooltip={item.file}>
                      {item.file}
                    </span>
                    <span class="gui-v2-project-counts" aria-hidden="true">
                      <span data-kind="add">+{item.additions}</span> <span data-kind="del">−{item.deletions}</span>
                    </span>
                  </button>
                </li>
              )}
            </For>
          </ul>
          <div class="gui-v2-project-diffpane" data-clipboard-file={props.changes.selected} data-clipboard-source={props.scope}>
            <Show when={index() >= 0 && props.changes.items.length > 1}>
              <div class="gui-v2-project-diffnav" data-slot="file-navigation">
                <button type="button" disabled={index() <= 0} onClick={() => choose(props.changes.items[index() - 1].file)}>
                  ‹ {projectT("changes.prevFile")}
                </button>
                <span aria-live="polite">{index() + 1} / {props.changes.items.length}</span>
                <button type="button" disabled={index() >= props.changes.items.length - 1}
                  onClick={() => choose(props.changes.items[index() + 1].file)}>
                  {projectT("changes.nextFile")} ›
                </button>
              </div>
            </Show>
            <Show
              when={selected()}
              keyed
              fallback={
                <p class="gui-v2-project-state" data-slot="changes-none">
                  {projectT(props.focus?.source === props.scope ? "review.missing" : "changes.none")}
                </p>
              }
            >
              {(item) => (
                <>
                  <div class="gui-v2-project-diffhead">
                    <code data-v2-tooltip={item.file}>{item.file}</code>
                    <ReferenceFile directory={props.directory} path={item.file} />
                    <Show when={item.status}>
                      {(status) => (
                        <span class="gui-v2-project-status" data-status={status()}>
                          {projectT(STATUS_LABEL[status()])}
                        </span>
                      )}
                    </Show>
                    <span class="gui-v2-project-counts">
                      <span data-kind="add">+{item.additions}</span> <span data-kind="del">−{item.deletions}</span>
                    </span>
                  </div>
                  <SelectedPatch
                    workspace={props.workspace}
                    client={props.client}
                    directory={props.directory}
                    sessionID={props.sessionID}
                    path={item.file}
                    source={props.scope}
                    inline={item.patch}
                    position={props.cache.position(props.scope, item.file)}
                    cache={props.cache}
                    revision={props.revision}
                    reusable={props.reusable}
                    review={props.review}
                    focus={props.focus}
                    restoreReview={props.restoreReview}
                  />
                </>
              )}
            </Show>
          </div>
        </div>
      </Show>
    </>
  )
}

function QuickFiles(props: {
  client: OpencodeClient
  directory: string
  workspace?: string
  onSelect: (path: string) => void
  register: (field: HTMLInputElement) => void
}) {
  const [search, set] = createStore({ query: "", paths: [] as string[], busy: false, error: false, index: 0 })
  const label = projectT("files.find")
  let list: HTMLDivElement | undefined
  createEffect(() => {
    const query = search.query.trim()
    const { directory, workspace, client } = props
    set({ busy: !!query, error: false, paths: [], index: 0 })
    if (!query) return
    const request = new AbortController()
    const timer = setTimeout(() => {
      void client.find.files({ directory, workspace, query, type: "file", limit: 24 },
        { signal: request.signal, throwOnError: true }).then(({ data }) => {
        if (request.signal.aborted) return
        const paths = data.filter((name) => !/^(?:[a-z]:|[\\/])/i.test(name) && !name.split(/[\\/]/).includes(".."))
        set({ paths, busy: false })
      }).catch(() => {
        if (!request.signal.aborted) set({ busy: false, error: true })
      })
    }, 120)
    onCleanup(() => { clearTimeout(timer); request.abort() })
  })
  return <div class="gui-v2-file-quick" ref={list}>
    <input type="search" ref={props.register} aria-label={label} placeholder={label}
      data-slot="quick-file" data-v2-tooltip={shortcutTooltip(label, quickFileKey)}
      value={search.query} onInput={(e) => set("query", e.currentTarget.value)}
      onKeyDown={(e) => {
        if (isImeKey(e)) return
        if (e.key === "Escape" && search.query) {
          e.preventDefault()
          e.stopPropagation()
          set("query", "")
          return
        }
        if (!search.paths.length) return
        if (e.key === "Enter") {
          e.preventDefault()
          props.onSelect(search.paths[search.index]!)
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault()
          const n = search.paths.length
          set("index", (search.index + (e.key === "ArrowDown" ? 1 : -1) + n) % n)
          list?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" })
        }
      }} />
    <Show when={search.query.trim() && !search.paths.length}>
      <small role="status">{projectT(search.busy ? "files.loading" : search.error ? "files.error" : "files.empty")}</small>
    </Show>
    <For each={search.paths}>{(path, index) => (
      <div class="gui-v2-project-file-row">
        <button type="button" class="gui-v2-project-row" data-action="quick-file-open" data-v2-tooltip={path}
          aria-current={index() === search.index ? "true" : undefined} onClick={() => { set("index", index()); props.onSelect(path) }}>
          <span class="gui-v2-project-name">{path}</span>
        </button>
        <ReferenceFile directory={props.directory} path={path} />
      </div>
    )}</For>
  </div>
}

export function ProjectPanel(props: ProjectPanelProps) {
  const inspector = useContext(WorkspaceInspector)
  const files = () => props.kind === "files"
  const [state, setState] = createStore<PanelState>({
    open: false,
    scope: "worktree",
    expanded: {},
    tree: {},
    file: { status: "idle" },
    changes: { status: "idle", items: [] },
    vcs: undefined,
  })

  // 面板自己拥有全部请求：关闭、切换会话/目录、卸载都 abort；迟到响应再按目标与序号丢弃。
  let controller = new AbortController()
  let disposed = false
  const dirRequests = new Map<string, symbol>()
  let fileSeq = 0
  let changesSeq = 0
  let vcsSeq = 0
  let vcsKnown = false
  const [focus, setFocus] = createSignal<ReviewAnchor>()
  const cache = createProjectReadingCache()
  const [revision, setRevision] = createSignal(0)
  const [watching, setWatching] = createSignal(false)
  let refreshTimer: ReturnType<typeof setTimeout> | undefined

  const owns = (signal: AbortSignal) => !disposed && controller.signal === signal && !signal.aborted

  function loadDir(path: string) {
    const signal = controller.signal
    const request = Symbol()
    dirRequests.set(path, request)
    setState("tree", path, { status: "loading", entries: state.tree[path]?.entries ?? [] })
    void props.client.file.list({ directory: props.directory, workspace: props.workspace, path }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal) || dirRequests.get(path) !== request) return
        const entries = result.data ?? []
        setState("tree", path, { status: "ready", entries })
        for (const node of entries) {
          if (node.type === "directory" && state.expanded[node.path] && !state.tree[node.path]) loadDir(node.path)
        }
      },
      () => {
        if (!owns(signal) || dirRequests.get(path) !== request) return
        setState("tree", path, { status: "error", entries: [] })
      },
    )
  }

  function readFile(path: string, force = false) {
    const signal = controller.signal
    const seq = ++fileSeq
    const version = cache.version
    const cached = watching() && !force ? cache.file(path) : undefined
    if (cached) {
      setState("file", { status: "ready", path, content: cached })
      return
    }
    // 焦点恢复、重连或无关文件变动也会触发重读。正文未变时保留编辑器和行范围。
    const previous = force && state.file.path === path && state.file.status === "ready" ? state.file.content : undefined
    if (!previous) setState("file", { status: "loading", path, content: undefined })
    void props.client.file.read({ directory: props.directory, workspace: props.workspace, path }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal) || seq !== fileSeq || cache.version !== version) return
        const next = result.data
        cache.saveFile(path, next)
        if (
          previous &&
          previous.type === next.type &&
          previous.encoding === next.encoding &&
          previous.truncated === next.truncated &&
          previous.mimeType === next.mimeType &&
          previous.content === next.content
        ) return
        setState("file", { status: "ready", path, content: next })
      },
      () => {
        if (!owns(signal) || seq !== fileSeq || cache.version !== version) return
        setState("file", { status: "error", path, content: undefined })
      },
    )
  }

  // 工作区变更只认 git 工作树（vcs.diff mode git，含暂存与未跟踪文件）；branch 是同一接口
  // 对默认分支的比较。session.diff 的会话快照属于另一层语义，不能拿来冒充这里的结果。
  function loadChanges(preview = false) {
    // A scope switch supersedes a pending refresh, including its branch lookup.
    if (refreshTimer !== undefined) {
      cancelRefresh()
      loadVcs()
    }
    const signal = controller.signal
    const seq = ++changesSeq
    setState("changes", "status", "loading")
    const options = { signal, throwOnError: true } as const
    // Fetch counts for the list, then load only the selected file in SelectedPatch.
    const location = { directory: props.directory, workspace: props.workspace }
    const snapshot = sessionDiff(state.scope)
    const result = snapshot
      ? props.client.session
          .diff({ ...location, sessionID: props.sessionID, ...snapshot, patch: false }, options)
          .then((r) => r.data.flatMap((item) => (item.file ? [{ ...item, file: item.file }] : [])))
      : props.client.vcs
          .diff({ ...location, mode: state.scope === "branch" ? "branch" : "git", patch: false }, options)
          .then((r) => r.data)
    void result.then(
      (items) => {
        if (!owns(signal) || seq !== changesSeq) return
        // 用户在刷新期间也能切换文件，以提交时的选择为准。
        const selected = state.changes.selected
        batch(() => {
          setState("changes", "items", reconcile(items, { key: "file" }))
          setState("changes", "status", "ready")
          if (!items.some((item) => item.file === selected)) {
            setState("changes", "selected", preview && !selected && !focus() ? singleTextChange(items) : undefined)
          }
          setRevision((value) => value + 1)
        })
      },
      () => {
        if (!owns(signal) || seq !== changesSeq) return
        // 失败只换状态：已有的列表与选中留在原处，重试成功后再按路径恢复。
        batch(() => {
          setState("changes", "status", "error")
          setRevision((value) => value + 1)
        })
      },
    )
  }

  // 关闭面板只放下重内容（目录、正文、变更列表）；tab、来源、展开与选中是轻量位置，
  // 留给下次打开。换了目录或会话才连位置一起清。
  function releaseContent() {
    dirRequests.clear()
    fileSeq++
    changesSeq++
    setState("tree", reconcile({}))
    setState("file", { status: "idle", content: undefined })
    setState("changes", { status: "idle", items: [] })
  }

  const branchAvailable = () => {
    const info = state.vcs
    return !!info?.branch && !!info?.default_branch && info.branch !== info.default_branch
  }

  function changeScope(scope: ChangeScope) {
    // Drop the old selection before the patch reader can see the new source.
    batch(() => {
      setState("changes", { status: "idle", items: [], selected: undefined })
      setState("scope", scope)
    })
  }

  // 默认分支只在 git 项目里可用；取不到信息（非 git、失败）就当没有这个来源。
  function applyVcs(info: VcsInfo | undefined) {
    // The initial branch lookup races the first stats response. It is not a branch change.
    if (vcsKnown && (state.vcs?.branch !== info?.branch || state.vcs?.default_branch !== info?.default_branch)) {
      cache.invalidate()
      setRevision((value) => value + 1)
    }
    vcsKnown = true
    setState("vcs", info)
    if (branchAvailable() || state.scope !== "branch") return
    // 分支来源失效（切回默认分支或换了项目）：退回工作树并按当前视图重取，不留在空列表上。
    setFocus(undefined)
    changeScope("worktree")
    if (state.open && !files()) loadChanges()
  }

  // 面板打开时按当前目录取一次 branch/default_branch，决定是否提供分支来源。
  function loadVcs() {
    const signal = controller.signal
    const seq = ++vcsSeq
    void props.client.vcs.get({ directory: props.directory, workspace: props.workspace }, { signal }).then(
      (result) => {
        if (!owns(signal) || seq !== vcsSeq) return
        // SDK 失败以 { error } 返回：按没有 Git 信息处理，面板其余请求不受影响。
        applyVcs(result.error ? undefined : result.data)
      },
      () => {
        if (!owns(signal) || seq !== vcsSeq) return
        applyVcs(undefined)
      },
    )
  }

  function loadPanel() {
    if (!files()) {
      if (state.changes.status === "idle") loadChanges(props.autoPreview === true)
    } else if (!state.tree[""]) {
      loadDir("")
      if (state.file.path) readFile(state.file.path)
    }
  }

  function openPanel() {
    if (state.open) return
    cancelRefresh()
    setState("open", true)
    loadPanel()
    if (!files()) loadVcs()
    props.onOpenChange?.(true)
  }

  function closePanel(refocus = false) {
    if (!state.open) return
    controller.abort()
    controller = new AbortController()
    setFocus(undefined)
    setState("open", false)
    releaseContent()
    if (!watching()) cache.invalidate()
    if (refocus) props.restoreFocus?.()
    props.onOpenChange?.(false)
  }

  createEffect(on(() => props.open, (open) => {
    if (open === undefined || open === state.open) return
    if (open) openPanel()
    else closePanel()
  }))

  createEffect(on(() => props.focusFile, (note) => {
    if (!files() || !note || note.source !== "file") return
    setFocus({ ...note })
    if (!state.open) openPanel()
    if (state.file.path !== note.path || state.file.status === "idle" || state.file.status === "error") readFile(note.path)
  }))

  function openReview(note?: ReviewAnchor) {
    if (disposed || files() || note?.source === "file") return
    if (note) {
      setFocus({ ...note })
      if (state.scope !== note.source) changeScope(note.source)
      selectChange(note.path)
    }
    if (!state.open) openPanel()
    else if (state.changes.status === "idle") loadChanges()
  }

  createEffect(on(() => props.focusChange, (note) => {
    if (note) openReview(note)
  }))
  let quick: HTMLInputElement | undefined
  createEffect(() => {
    if (files() && state.open && !props.embedded) bindDraftEscape(() => quick, () => closePanel())
  })
  if (files()) bindShortcut(quickFileKey, () => {
    openPanel()
    queueMicrotask(() => { quick?.focus(); quick?.select() })
  })
  const closeLabel = () => projectT(files() ? "panel.close" : "panel.closeReview")
  const panelLabel = () => projectT(files() ? "panel.open" : "panel.review")
  const closeTip = createV2Tooltip({ label: closeLabel })
  createEffect(() => props.registerReview?.(openReview))
  onCleanup(() => props.registerReview?.(() => {}))

  // 折叠目录只丢弃旧列表和在途请求的所有权，重新展开时再取，防止同名替换后显示旧文件。
  function refreshTree() {
    cache.invalidate()
    loadDir("")
    for (const path of Object.keys(state.tree)) {
      if (!path) continue
      if (state.expanded[path]) loadDir(path)
      else {
        dirRequests.delete(path)
        setState("tree", path, undefined)
      }
    }
    if (state.file.path) readFile(state.file.path, true)
  }

  function toggleDir(path: string) {
    const next = !state.expanded[path]
    setState("expanded", path, next)
    if (next && !state.tree[path]) loadDir(path)
  }

  function selectChange(path: string) {
    setState("changes", "selected", path)
  }

  function cancelRefresh() {
    clearTimeout(refreshTimer)
    refreshTimer = undefined
  }

  function refreshChanges() {
    cancelRefresh()
    cache.invalidate()
    loadChanges()
    loadVcs()
  }

  function invalidate() {
    cache.invalidate()
    changesSeq++
    cancelRefresh()
    // Coalesce a tool's burst of file events. Closed panels only drop content;
    // they keep lightweight positions and never start background file reads.
    refreshTimer = setTimeout(() => {
      refreshTimer = undefined
      if (!state.open || disposed) return
      if (files()) refreshTree()
      else refreshChanges()
    }, 100)
  }

  createEffect(on([() => props.eventSource, () => props.directory, () => props.sessionID], ([source, directory, sessionID]) => {
    setWatching(!!source?.listenGlobal)
    if (!source) return
    const receive = (event: WorkspaceEvent, scope?: string) => {
      if (scope && pathKey(scope) !== pathKey(directory)) return
      if (event.type === "message.updated" && state.scope === "latest") {
        const info = event.properties.info
        if (info.sessionID === sessionID && info.role === "user" && "filesUndone" in info) invalidate()
        return
      }
      // 文件事件可能早于工具完成，且快照未变时不会收到新的 session.diff。
      if (event.type === "message.part.updated" && state.scope === "latest") {
        const part = event.properties.part
        if (
          part.sessionID === sessionID &&
          part.type === "tool" &&
          part.state.status === "completed" &&
          ["edit", "write", "apply_patch"].includes(part.tool)
        ) invalidate()
        return
      }
      if (event.type === "file.edited" || event.type === "file.watcher.updated" || event.type === "vcs.branch.updated" ||
        event.type === "server.instance.disposed" || event.type === "global.disposed" ||
        (event.type === "session.diff" && event.properties.sessionID === sessionID) ||
        (event.type === "session.updated" && event.properties.info.id === sessionID)) invalidate()
    }
    const connected = () => {
      setWatching(!!source.listenGlobal)
      invalidate()
    }
    const stop = source.listenGlobal
      ? source.listenGlobal(receive, connected, () => { setWatching(false); invalidate() })
      : source.listen(directory, receive, connected)
    onCleanup(stop)
  }))

  onMount(() => {
    window.addEventListener("focus", invalidate)
    onCleanup(() => window.removeEventListener("focus", invalidate))
  })

  function onEscape(event: KeyboardEvent) {
    if (props.embedded || event.key !== "Escape" || isImeKey(event) || !state.open) return
    event.preventDefault()
    event.stopPropagation()
    closePanel(true)
  }

  createEffect(
    on(
      [() => props.client, () => props.directory, () => props.workspace, () => props.sessionID],
      () => {
        // 目标一换就撤销上一目标的所有在途请求与缓存；仍打开时按当前视图重新取。
        controller.abort()
        controller = new AbortController()
        cancelRefresh()
        releaseContent()
        cache.clear()
        vcsKnown = false
        setState("vcs", undefined)
        setRevision((value) => value + 1)
        setState("expanded", reconcile({}))
        setState("file", "path", undefined)
        setState("changes", "selected", undefined)
        setFocus(undefined)
        if (state.open) {
          loadPanel()
          if (!files()) loadVcs()
        }
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    disposed = true
    cancelRefresh()
    controller.abort()
    cache.clear()
  })

  return (
    <Show when={state.open}>
      <div
        data-component="project-panel-shell"
        data-open=""
        data-sidebar={files() ? "" : undefined}
        data-embedded={props.embedded ? "" : undefined}
        onKeyDown={onEscape}
      >
        <section
          data-component="project-panel"
          data-tab={props.kind}
          class="gui-v2-project"
          aria-label={panelLabel()}
        >
          <Show when={!props.embedded}>
            <header class="gui-v2-project-head">
              <h2 class="gui-v2-project-title">{panelLabel()}</h2>
              <span class="gui-v2-project-dir" data-v2-tooltip={props.workspace
                ? props.workspace + " · " + props.directory : props.directory}>
                {props.workspace ? props.workspace.slice(-8) + " · " + props.directory : props.directory}
              </span>
              <button
                type="button"
                class="gui-v2-project-close"
                data-action="project-panel-close"
                aria-label={closeLabel()}
                {...closeTip.trigger}
                onClick={() => closePanel(true)}
              >
                <Icon name="close-small" size="small" />
              </button>
              {closeTip.tooltip()}
            </header>
          </Show>
          <Show when={files()}>
            <div class="gui-v2-project-files" data-has-file={state.file.path ? "" : undefined}>
              <nav class="gui-v2-project-tree" aria-label={projectT("files.label")}>
                <div class="gui-v2-project-subhead" data-slot="files-head">
                  <button
                    type="button"
                    class="gui-v2-project-refresh"
                    data-action="project-panel-refresh-files"
                    disabled={state.tree[""]?.status === "loading"}
                    onClick={() => refreshTree()}
                  >
                    {projectT("files.refresh")}
                  </button>
                </div>
                <Show when={JSON.stringify([props.directory, props.workspace, props.sessionID])} keyed>
                  {(_scope) => <QuickFiles client={props.client} directory={props.directory} workspace={props.workspace}
                    register={(field) => { quick = field }}
                    onSelect={(path) => { setFocus(undefined); readFile(path) }} />}
                </Show>
                <RecentChecks directory={props.directory} />
                <Folder
                  directory={props.directory}
                  path=""
                  tree={state.tree}
                  expanded={state.expanded}
                  selected={state.file.path}
                  onToggle={toggleDir}
                  onRetry={loadDir}
                  onSelect={(path) => {
                    setFocus(undefined)
                    readFile(path)
                  }}
                  onPreview={props.onPreview ?? (inspector && ((target) => inspector.html(props.directory, target)))}
                />
              </nav>
              <Show when={state.file.path}>
                <div class="gui-v2-project-file" data-slot="file-view" data-clipboard-file={state.file.path} data-clipboard-source="file" role="group" aria-label={projectT("file.label")}>
                  <button
                    type="button"
                    class="gui-v2-project-close-file gui-v2-project-close"
                    aria-label={projectT("file.close")}
                    data-v2-tooltip={projectT("file.close")}
                    data-action="project-panel-close-file"
                    onClick={() => {
                      fileSeq++
                      setFocus(undefined)
                      setState("file", { status: "idle", path: undefined, content: undefined })
                    }}
                  >
                    <Icon name="close-small" size="small" />
                  </button>
                  <FileView
                    file={state.file}
                    navigation={{ client: props.client, directory: props.directory, workspace: props.workspace }}
                    position={cache.position("file", state.file.path!)}
                    onRetry={(path) => readFile(path, true)}
                    review={props.review}
                    focus={focus()}
                  />
                </div>
              </Show>
            </div>
          </Show>
          <Show when={!files()}>
            <div class="gui-v2-project-pane">
              <ChangesView
                workspace={props.workspace}
                client={props.client}
                directory={props.directory}
                sessionID={props.sessionID}
                review={props.review}
                focus={focus()}
                restoreReview={(anchor) => props.onRestoreReview ? props.onRestoreReview(anchor) : openReview(anchor)}
                changes={state.changes}
                cache={cache}
                revision={revision()}
                reusable={watching()}
                scope={state.scope}
                hasBranch={branchAvailable()}
                onScope={(scope) => {
                  setFocus(undefined)
                  changeScope(scope)
                  loadChanges()
                }}
                onRefresh={refreshChanges}
                onSelect={(path) => {
                  setFocus(undefined)
                  selectChange(path)
                }}
              />
            </div>
          </Show>
        </section>
      </div>
    </Show>
  )
}
