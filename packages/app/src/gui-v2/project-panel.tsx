import type { FileContent, FileNode, OpencodeClient, VcsFileDiff, VcsInfo } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { ReviewCode, type ReadingPosition } from "./review-code"
import type { ReviewComment, ReviewDraft } from "./review-comments"
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  Match,
  on,
  onCleanup,
  Show,
  Switch,
} from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { isHtmlPreviewFile, type HtmlPreviewTarget } from "./html-preview-path"
import { projectT, type ProjectPanelKey } from "./project-panel.strings"
import { createV2Tooltip } from "./v2-tooltip"
import "./project-panel.css"

export type ProjectPanelProps = {
  client: OpencodeClient
  directory: string
  sessionID: string
  onPreview?: (target: HtmlPreviewTarget) => void
  review?: ReviewDraft
  registerReview?: (open: (note?: ReviewComment) => void) => void
  registerReviewToggle?: (toggle: () => void) => void
  onReviewOpenChange?: (open: boolean) => void
  // 受控开合：外壳把侧栏按钮与面板接到同一个状态；不传时组件自己管。
  open?: boolean
  onOpenChange?: (open: boolean) => void
  // 外壳把入口放在侧栏时关掉组件自带的开关按钮。
  showToggle?: boolean
}

type Tab = "files" | "changes"
type ChangeScope = "worktree" | "session" | "branch"
type FolderState = { status: "loading" | "ready" | "error"; entries: FileNode[] }
type FileState = { status: "idle" | "loading" | "ready" | "error"; path?: string; content?: FileContent }
type ChangesState = { status: "idle" | "loading" | "ready" | "error"; items: VcsFileDiff[]; selected?: string }
type PanelState = {
  open: boolean
  tab: Tab
  scope: ChangeScope
  expanded: Partial<Record<string, boolean>>
  tree: Partial<Record<string, FolderState>>
  file: FileState
  changes: ChangesState
  vcs: VcsInfo | undefined
}

const TABS: Tab[] = ["files", "changes"]

const STATUS_LABEL: Record<NonNullable<VcsFileDiff["status"]>, ProjectPanelKey> = {
  added: "changes.added",
  deleted: "changes.deleted",
  modified: "changes.modified",
}

type FolderProps = {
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

function FileView(props: {
  file: FileState
  position: ReadingPosition
  review?: ReviewDraft
  focus?: ReviewComment
  onRetry: (path: string) => void
}) {
  const content = () => (props.file.status === "ready" ? props.file.content : undefined)
  const encoded = () => {
    const value = content()
    return !!value && (value.type === "binary" || value.encoding === "base64")
  }
  return (
    <>
      <Show when={props.file.path}>
        <div class="gui-v2-project-subhead" data-slot="file-head">
          <code data-v2-tooltip={props.file.path}>{props.file.path}</code>
        </div>
      </Show>
      <Switch>
        <Match when={props.file.status === "idle"}>
          <p class="gui-v2-project-state" data-state="idle">
            {projectT("file.none")}
          </p>
        </Match>
        <Match when={props.file.status === "loading"}>
          <p class="gui-v2-project-state" role="status">
            {projectT("file.loading")}
          </p>
        </Match>
        <Match when={props.file.status === "error"}>
          <div class="gui-v2-project-state" data-state="error" role="alert">
            <p>{projectT("file.error")}</p>
            <button
              type="button"
              class="gui-v2-button"
              data-action="project-panel-retry-file"
              data-path={props.file.path}
              onClick={() => props.file.path && props.onRetry(props.file.path)}
            >
              {projectT("file.retry")}
            </button>
          </div>
        </Match>
      </Switch>
      <Show when={content()} keyed>
        {(value) => (
          <Show
            when={!encoded()}
            fallback={
              <p
                class="gui-v2-project-state"
                data-slot="file-state"
                data-state={value.type === "binary" ? "binary" : "encoded"}
              >
                {value.type === "binary" ? projectT("file.binary") : projectT("file.encoded")}
                <Show when={value.mimeType}>
                  <span class="gui-v2-project-mime">{value.mimeType}</span>
                </Show>
              </p>
            }
          >
            <Show when={value.truncated}>
              <p class="gui-v2-project-notice" data-slot="truncated" role="status">
                {projectT("file.truncated")}
              </p>
            </Show>
            <Show
              when={value.content.length > 0}
              fallback={
                <p class="gui-v2-project-state" data-slot="file-state" data-state="empty">
                  {projectT("file.empty")}
                </p>
              }
            >
              <ReviewCode
                path={props.file.path!}
                content={value.content}
                source="file"
                position={props.position}
                review={props.review}
                focus={props.focus}
              />
            </Show>
          </Show>
        )}
      </Show>
    </>
  )
}

function SessionPatch(
  props: Pick<ProjectPanelProps, "client" | "directory" | "sessionID" | "review"> & {
    path: string
    position: ReadingPosition
    focus?: ReviewComment
  },
) {
  const [attempt, setAttempt] = createSignal(0)
  const [patch, setPatch] = createSignal<{ content: string } | "error">()
  createEffect(() => {
    attempt()
    const controller = new AbortController()
    onCleanup(() => controller.abort())
    setPatch(undefined)
    const file = props.path
    void props.client.session
      .diff(
        { directory: props.directory, sessionID: props.sessionID, file },
        {
          signal: controller.signal,
          throwOnError: true,
        },
      )
      .then(
        (result) => {
          if (!controller.signal.aborted)
            setPatch({ content: result.data.find((item) => item.file === file)?.patch ?? "" })
        },
        () => {
          if (!controller.signal.aborted) setPatch("error")
        },
      )
  })
  const loaded = () => {
    const value = patch()
    return typeof value === "object" ? value : undefined
  }
  return (
    <Switch
      fallback={
        <p class="gui-v2-project-state" role="status">
          {projectT("changes.loading")}
        </p>
      }
    >
      <Match when={patch() === "error"}>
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
            source="session"
            position={props.position}
            review={props.review}
            focus={props.focus}
          />
        )}
      </Match>
    </Switch>
  )
}

function ChangesView(
  props: Pick<ProjectPanelProps, "client" | "directory" | "sessionID" | "review"> & {
    focus?: ReviewComment
    changes: ChangesState
    position: ReadingPosition
    scope: ChangeScope
    hasBranch: boolean
    onScope: (scope: ChangeScope) => void
    onRefresh: () => void
    onSelect: (path: string) => void
  },
) {
  const selected = createMemo(() => props.changes.items.find((item) => item.file === props.changes.selected))
  // 首次加载才显示加载态；刷新与刷新失败时旧列表留在原处，状态提示在它上方。
  const initialLoad = () =>
    props.changes.status === "idle" || (props.changes.status === "loading" && props.changes.items.length === 0)
  return (
    <>
      <div class="gui-v2-project-subhead" data-slot="changes-head">
        <select
          aria-label={projectT("changes.source")}
          data-slot="change-scope"
          value={props.scope === "branch" && !props.hasBranch ? "worktree" : props.scope}
          onChange={(event) => {
            const value = event.currentTarget.value
            props.onScope(value === "session" ? "session" : value === "branch" ? "branch" : "worktree")
          }}
        >
          <option value="worktree">{projectT("changes.label")}</option>
          <Show when={props.hasBranch}>
            <option value="branch">{projectT("changes.branch")}</option>
          </Show>
          <option value="session">{projectT("changes.session")}</option>
        </select>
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
      <p class="gui-v2-project-hint">
        {projectT(
          props.scope === "session"
            ? "changes.sessionHint"
            : props.scope === "branch"
              ? "changes.branchHint"
              : "changes.hint",
        )}
      </p>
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
            {projectT(
              props.focus?.source === props.scope
                ? "review.missing"
                : props.scope === "session"
                  ? "changes.sessionEmpty"
                  : props.scope === "branch"
                    ? "changes.branchEmpty"
                    : "changes.empty",
            )}
          </p>
        </Match>
      </Switch>
      <Show when={props.changes.status !== "idle" && props.changes.items.length > 0}>
        <div class="gui-v2-project-changes" data-slot="changes-list">
          <ul class="gui-v2-project-changelist">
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
                    onClick={() => props.onSelect(item.file)}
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
          <div class="gui-v2-project-diffpane">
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
                  <Show
                    when={props.scope !== "session"}
                    fallback={
                      <SessionPatch
                        client={props.client}
                        directory={props.directory}
                        sessionID={props.sessionID}
                        path={item.file}
                        position={props.position}
                        review={props.review}
                        focus={props.focus}
                      />
                    }
                  >
                    <ReviewCode
                      content={item.patch ?? ""}
                      source={props.scope === "branch" ? "branch" : "worktree"}
                      path={item.file}
                      position={props.position}
                      review={props.review}
                      focus={props.focus}
                    />
                  </Show>
                </>
              )}
            </Show>
          </div>
        </div>
      </Show>
    </>
  )
}

export function ProjectPanel(props: ProjectPanelProps) {
  const bodyID = createUniqueId()
  const [state, setState] = createStore<PanelState>({
    open: false,
    tab: "files",
    scope: "worktree",
    expanded: {},
    tree: {},
    file: { status: "idle" },
    changes: { status: "idle", items: [] },
    vcs: undefined,
  })

  let toggleRef: HTMLButtonElement | undefined
  const tabRefs: Partial<Record<Tab, HTMLButtonElement>> = {}
  // 面板自己拥有全部请求：关闭、切换会话/目录、卸载都 abort；迟到响应再按目标与序号丢弃。
  let controller = new AbortController()
  let disposed = false
  const dirSeq = new Map<string, number>()
  let fileSeq = 0
  let changesSeq = 0
  let vcsSeq = 0
  const [focus, setFocus] = createSignal<ReviewComment>()
  const filePosition = { top: 0, page: 0 }
  const diffPosition: ReadingPosition = { top: 0, page: 0 }

  const owns = (signal: AbortSignal) => !disposed && controller.signal === signal && !signal.aborted

  function loadDir(path: string) {
    const signal = controller.signal
    const seq = (dirSeq.get(path) ?? 0) + 1
    dirSeq.set(path, seq)
    setState("tree", path, { status: "loading", entries: state.tree[path]?.entries ?? [] })
    void props.client.file.list({ directory: props.directory, path }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal) || dirSeq.get(path) !== seq) return
        const entries = result.data ?? []
        setState("tree", path, { status: "ready", entries })
        for (const node of entries) {
          if (node.type === "directory" && state.expanded[node.path] && !state.tree[node.path]) loadDir(node.path)
        }
      },
      () => {
        if (!owns(signal) || dirSeq.get(path) !== seq) return
        setState("tree", path, { status: "error", entries: [] })
      },
    )
  }

  function readFile(path: string) {
    if (path !== state.file.path) filePosition.top = filePosition.page = 0
    const signal = controller.signal
    const seq = ++fileSeq
    setState("file", { status: "loading", path, content: undefined })
    void props.client.file.read({ directory: props.directory, path }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal) || seq !== fileSeq) return
        setState("file", { status: "ready", path, content: result.data })
      },
      () => {
        if (!owns(signal) || seq !== fileSeq) return
        setState("file", { status: "error", path })
      },
    )
  }

  // 工作区变更只认 git 工作树（vcs.diff mode git，含暂存与未跟踪文件）；branch 是同一接口
  // 对默认分支的比较。session.diff 的会话快照属于另一层语义，不能拿来冒充这里的结果。
  function loadChanges() {
    const signal = controller.signal
    const seq = ++changesSeq
    setState("changes", "status", "loading")
    const options = { signal, throwOnError: true } as const
    // Fetch counts for the list; SessionPatch requests only the selected snapshot file.
    const result =
      state.scope === "session"
        ? props.client.session
            .diff({ directory: props.directory, sessionID: props.sessionID, patch: false }, options)
            .then((r) => r.data.flatMap((item) => (item.file ? [{ ...item, file: item.file }] : [])))
        : props.client.vcs
            .diff({ directory: props.directory, mode: state.scope === "branch" ? "branch" : "git" }, options)
            .then((r) => r.data)
    void result.then(
      (items) => {
        if (!owns(signal) || seq !== changesSeq) return
        // 用户在刷新期间也能切换文件，以提交时的选择为准。
        const selected = state.changes.selected
        setState("changes", {
          status: "ready",
          items,
          selected: items.some((item) => item.file === selected) ? selected : undefined,
        })
      },
      () => {
        if (!owns(signal) || seq !== changesSeq) return
        // 失败只换状态：已有的列表与选中留在原处，重试成功后再按路径恢复。
        setState("changes", "status", "error")
      },
    )
  }

  // 关闭面板只放下重内容（目录、正文、变更列表）；tab、来源、展开与选中是轻量位置，
  // 留给下次打开。换了目录或会话才连位置一起清。
  function releaseContent() {
    dirSeq.clear()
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

  // 默认分支只在 git 项目里可用；取不到信息（非 git、失败）就当没有这个来源。
  function applyVcs(info: VcsInfo | undefined) {
    setState("vcs", info)
    if (branchAvailable() || state.scope !== "branch") return
    // 分支来源失效（切回默认分支或换了项目）：退回工作树并按当前视图重取，不留在空列表上。
    setFocus(undefined)
    setState("scope", "worktree")
    setState("changes", { status: "idle", items: [], selected: undefined })
    diffPosition.top = diffPosition.page = 0
    if (state.open && state.tab === "changes") loadChanges()
  }

  // 面板打开时按当前目录取一次 branch/default_branch，决定是否提供分支来源。
  function loadVcs() {
    const signal = controller.signal
    const seq = ++vcsSeq
    void props.client.vcs.get({ directory: props.directory }, { signal }).then(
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

  function loadTab() {
    if (state.tab === "changes") {
      if (state.changes.status === "idle") loadChanges()
    } else if (!state.tree[""]) {
      loadDir("")
      if (state.file.path) readFile(state.file.path)
    }
  }

  function openPanel() {
    if (state.open) return
    setState("open", true)
    loadTab()
    loadVcs()
    props.onOpenChange?.(true)
  }

  function closePanel(refocus = false) {
    if (!state.open) return
    controller.abort()
    controller = new AbortController()
    setFocus(undefined)
    setState("open", false)
    releaseContent()
    if (refocus) toggleRef?.focus()
    props.onOpenChange?.(false)
  }

  function togglePanel() {
    if (state.open) closePanel()
    else openPanel()
  }

  // 外壳的侧栏按钮改 open 时直接落到这里；组件自己的开关也回写同一份状态，
  // 两个入口不会各存一份开合。
  createEffect(() => {
    const open = props.open
    if (open === undefined || open === state.open) return
    if (open) openPanel()
    else closePanel()
  })

  function selectTab(tab: Tab) {
    if (state.tab === tab) return
    setState("tab", tab)
    if (state.open) loadTab()
  }

  // reader 的 review 胶囊只拿这一个入口：关闭时先开再落到变更页，已开则复用页签切换。
  function openReview(note?: ReviewComment) {
    if (disposed) return
    if (note) {
      setFocus({ ...note })
      if (note.source === "file") {
        if (state.file.path !== note.path) {
          filePosition.top = filePosition.page = 0
          setState("file", { path: note.path, status: "idle", content: undefined })
        }
        setState("tab", "files")
        if (!state.open) openPanel()
        else loadTab()
        if (state.file.status === "idle" || state.file.status === "error") readFile(note.path)
        return
      }
      if (state.scope !== note.source) {
        setState("scope", note.source)
        setState("changes", { status: "idle", items: [], selected: undefined })
      }
      selectChange(note.path)
    }
    if (!state.open) {
      setState("tab", "changes")
      openPanel()
      return
    }
    selectTab("changes")
    if (state.changes.status === "idle") loadChanges()
  }

  function toggleReview() {
    if (state.open && state.tab === "changes") closePanel()
    else openReview()
  }
  const closeTip = createV2Tooltip({ label: () => projectT("panel.close") })
  const reviewOpen = createMemo(() => state.open && state.tab === "changes")
  createEffect(() => props.onReviewOpenChange?.(reviewOpen()))
  createEffect(() => {
    props.registerReview?.(openReview)
    props.registerReviewToggle?.(toggleReview)
  })

  onCleanup(() => {
    // 面板在同一会话里先销毁时，把 reader 手里的旧入口换成空函数，迟到调用不再碰已释放状态。
    props.registerReview?.(() => {})
    props.registerReviewToggle?.(() => {})
    props.onReviewOpenChange?.(false)
  })

  // 刷新已加载的分支：根目录和所有已展开且加载过的目录重新取，未展开的不动。
  function refreshTree() {
    for (const path of Object.keys(state.tree)) loadDir(path)
    if (!state.tree[""]) loadDir("")
  }

  function toggleDir(path: string) {
    const next = !state.expanded[path]
    setState("expanded", path, next)
    if (next && !state.tree[path]) loadDir(path)
  }

  function selectChange(path: string) {
    if (path !== state.changes.selected) {
      diffPosition.top = 0
      diffPosition.page = 0
    }
    setState("changes", "selected", path)
  }

  function onEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || event.isComposing || event.keyCode === 229 || !state.open) return
    event.preventDefault()
    event.stopPropagation()
    closePanel(true)
  }

  function onTabKey(event: KeyboardEvent) {
    const index = TABS.indexOf(state.tab)
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % TABS.length
        : event.key === "ArrowLeft"
          ? (index + TABS.length - 1) % TABS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? TABS.length - 1
              : undefined
    if (next === undefined) return
    event.preventDefault()
    const tab = TABS[next]
    selectTab(tab)
    tabRefs[tab]?.focus()
  }

  createEffect(
    on(
      [() => props.directory, () => props.sessionID],
      () => {
        // 目标一换就撤销上一目标的所有在途请求与缓存；仍打开时按当前视图重新取。
        controller.abort()
        controller = new AbortController()
        releaseContent()
        setState("expanded", reconcile({}))
        setState("file", "path", undefined)
        setState("changes", "selected", undefined)
        setFocus(undefined)
        filePosition.top = filePosition.page = diffPosition.top = 0
        diffPosition.page = 0
        if (state.open) {
          loadTab()
          loadVcs()
        }
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    disposed = true
    controller.abort()
  })

  return (
    <div
      data-component="project-panel-shell"
      data-open={state.open ? "" : undefined}
      data-sidebar={props.showToggle === false ? "" : undefined}
      onKeyDown={onEscape}
    >
      <Show when={props.showToggle !== false}>
        <button
          ref={toggleRef}
          type="button"
          class="gui-v2-button gui-v2-project-toggle"
          data-action="project-panel"
          aria-expanded={state.open}
          aria-controls={bodyID}
          onClick={togglePanel}
        >
          {state.open ? projectT("panel.close") : projectT("panel.open")}
        </button>
      </Show>
      <Show when={state.open}>
        <section
          id={bodyID}
          data-component="project-panel"
          data-tab={state.tab}
          class="gui-v2-project"
          aria-label={projectT("panel.label")}
        >
          <header class="gui-v2-project-head">
            <h2 class="gui-v2-project-title">{projectT("panel.title")}</h2>
            <span class="gui-v2-project-dir" data-v2-tooltip={props.directory}>
              {props.directory}
            </span>
            <button
              type="button"
              class="gui-v2-project-close"
              data-action="project-panel-close"
              aria-label={projectT("panel.close")}
              {...closeTip.trigger}
              onClick={() => closePanel(true)}
            >
              <Icon name="close-small" size="small" />
            </button>
            {closeTip.tooltip()}
          </header>
          <div class="gui-v2-project-tabs" role="tablist" aria-label={projectT("panel.tabs")} onKeyDown={onTabKey}>
            <For each={TABS}>
              {(tab) => (
                <button
                  ref={(el) => {
                    tabRefs[tab] = el
                  }}
                  type="button"
                  role="tab"
                  class="gui-v2-project-tab"
                  data-action={`project-panel-tab-${tab}`}
                  id={`${bodyID}-tab-${tab}`}
                  aria-controls={`${bodyID}-${tab}`}
                  aria-selected={state.tab === tab}
                  tabIndex={state.tab === tab ? 0 : -1}
                  onClick={() => selectTab(tab)}
                >
                  {projectT(tab === "files" ? "panel.tab.files" : "panel.tab.changes")}
                </button>
              )}
            </For>
          </div>
          <div
            id={`${bodyID}-files`}
            role="tabpanel"
            aria-labelledby={`${bodyID}-tab-files`}
            hidden={state.tab !== "files"}
            class="gui-v2-project-pane"
          >
            <div class="gui-v2-project-files">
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
                <Folder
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
                  onPreview={props.onPreview}
                />
              </nav>
              <div class="gui-v2-project-file" data-slot="file-view" role="group" aria-label={projectT("file.label")}>
                <FileView
                  file={state.file}
                  position={filePosition}
                  onRetry={readFile}
                  review={props.review}
                  focus={focus()}
                />
              </div>
            </div>
          </div>
          <div
            id={`${bodyID}-changes`}
            role="tabpanel"
            aria-labelledby={`${bodyID}-tab-changes`}
            hidden={state.tab !== "changes"}
            class="gui-v2-project-pane"
          >
            <ChangesView
              client={props.client}
              directory={props.directory}
              sessionID={props.sessionID}
              review={props.review}
              focus={focus()}
              changes={state.changes}
              position={diffPosition}
              scope={state.scope}
              hasBranch={branchAvailable()}
              onScope={(scope) => {
                setFocus(undefined)
                setState("scope", scope)
                setState("changes", { items: [], selected: undefined })
                diffPosition.top = 0
                diffPosition.page = 0
                loadChanges()
              }}
              onRefresh={loadChanges}
              onSelect={(path) => {
                setFocus(undefined)
                selectChange(path)
              }}
            />
          </div>
        </section>
      </Show>
    </div>
  )
}
