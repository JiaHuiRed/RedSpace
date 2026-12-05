import type { FileContent, FileNode, OpencodeClient, VcsFileDiff } from "@redcode-ai/sdk/v2/client"
import { createEffect, createMemo, createUniqueId, For, Match, on, onCleanup, Show, Switch } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import { projectT, type ProjectPanelKey } from "./project-panel.strings"
import "./project-panel.css"

export type ProjectPanelProps = {
  client: OpencodeClient
  directory: string
  sessionID: string
}

type Tab = "files" | "changes"
type ChangeScope = "worktree" | "session"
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
}

const TABS: Tab[] = ["files", "changes"]

const STATUS_LABEL: Record<NonNullable<VcsFileDiff["status"]>, ProjectPanelKey> = {
  added: "changes.added",
  deleted: "changes.deleted",
  modified: "changes.modified",
}

function diffRows(patch: string) {
  // 逐行分类：只有首个 @@ 之前才可能是文件头，避免把正文里恰好以 --- / +++ 开头的行当头部。
  let inHunk = false
  return patch.split("\n").map((line) => {
    if (line.startsWith("@@")) {
      inHunk = true
      return { line, kind: "hunk" }
    }
    if (!inHunk) {
      if (line.startsWith("+++ ") || line.startsWith("--- ")) return { line, kind: "file" }
      return { line, kind: "meta" }
    }
    if (line.startsWith("\\")) return { line, kind: "meta" }
    if (line.startsWith("+")) return { line, kind: "add" }
    if (line.startsWith("-")) return { line, kind: "del" }
    return { line, kind: "context" }
  })
}

// 工作区 patch 由服务端 vcs.diff 生成，这里只做行分类，不重算、不拼接正文。
function DiffBody(props: { patch?: string }) {
  const rows = createMemo(() => diffRows(props.patch ?? ""))
  const hunks = createMemo(() => rows().some((row) => row.kind === "hunk"))
  return (
    <Show
      when={hunks()}
      fallback={
        <p class="gui-v2-project-state" data-slot="diff-empty">
          {projectT("changes.emptyPatch")}
        </p>
      }
    >
      <pre class="gui-v2-project-pre gui-v2-project-diff" data-slot="diff">
        <For each={rows()}>
          {(row) => (
            <span class="gui-v2-project-diff-line" data-kind={row.kind}>
              {row.line || " "}
            </span>
          )}
        </For>
      </pre>
    </Show>
  )
}

type FolderProps = {
  path: string
  tree: Partial<Record<string, FolderState>>
  expanded: Partial<Record<string, boolean>>
  selected?: string
  onToggle: (path: string) => void
  onRetry: (path: string) => void
  onSelect: (path: string) => void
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

function FileView(props: { file: FileState; onRetry: (path: string) => void }) {
  const content = () => (props.file.status === "ready" ? props.file.content : undefined)
  const encoded = () => {
    const value = content()
    return !!value && (value.type === "binary" || value.encoding === "base64")
  }
  return (
    <>
      <Show when={props.file.path}>
        <div class="gui-v2-project-subhead" data-slot="file-head">
          <code title={props.file.path}>{props.file.path}</code>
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
              <pre class="gui-v2-project-pre" data-slot="file-text">
                {value.content}
              </pre>
            </Show>
          </Show>
        )}
      </Show>
    </>
  )
}

function ChangesView(props: {
  changes: ChangesState
  scope: ChangeScope
  onScope: (scope: ChangeScope) => void
  onRefresh: () => void
  onSelect: (path: string) => void
}) {
  const selected = createMemo(() => props.changes.items.find((item) => item.file === props.changes.selected))
  return (
    <>
      <div class="gui-v2-project-subhead" data-slot="changes-head">
        <select
          aria-label={projectT("changes.source")}
          data-slot="change-scope"
          value={props.scope}
          onChange={(event) => props.onScope(event.currentTarget.value === "session" ? "session" : "worktree")}
        >
          <option value="worktree">{projectT("changes.label")}</option>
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
      <p class="gui-v2-project-hint">{projectT(props.scope === "session" ? "changes.sessionHint" : "changes.hint")}</p>
      <Switch>
        <Match when={props.changes.status === "idle" || props.changes.status === "loading"}>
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
            {projectT(props.scope === "session" ? "changes.sessionEmpty" : "changes.empty")}
          </p>
        </Match>
      </Switch>
      <Show when={props.changes.status === "ready" && props.changes.items.length > 0}>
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
                    <span class="gui-v2-project-change-path" title={item.file}>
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
                  {projectT("changes.none")}
                </p>
              }
            >
              {(item) => (
                <>
                  <div class="gui-v2-project-diffhead">
                    <code title={item.file}>{item.file}</code>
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
                  <Show when={props.scope === "worktree"}>
                    <DiffBody patch={item.patch} />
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
  })

  let toggleRef: HTMLButtonElement | undefined
  const tabRefs: Partial<Record<Tab, HTMLButtonElement>> = {}
  // 面板自己拥有全部请求：关闭、切换会话/目录、卸载都 abort；迟到响应再按目标与序号丢弃。
  let controller = new AbortController()
  let disposed = false
  const dirSeq = new Map<string, number>()
  let fileSeq = 0
  let changesSeq = 0

  const owns = (signal: AbortSignal) => !disposed && controller.signal === signal && !signal.aborted

  function loadDir(path: string) {
    const signal = controller.signal
    const seq = (dirSeq.get(path) ?? 0) + 1
    dirSeq.set(path, seq)
    setState("tree", path, { status: "loading", entries: state.tree[path]?.entries ?? [] })
    void props.client.file.list({ directory: props.directory, path }, { signal, throwOnError: true }).then(
      (result) => {
        if (!owns(signal) || dirSeq.get(path) !== seq) return
        setState("tree", path, { status: "ready", entries: result.data ?? [] })
      },
      () => {
        if (!owns(signal) || dirSeq.get(path) !== seq) return
        setState("tree", path, { status: "error", entries: [] })
      },
    )
  }

  function readFile(path: string) {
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

  // 工作区变更只认 git 工作树（vcs.diff mode git，含暂存与未跟踪文件）；
  // session.diff 的会话快照属于另一层语义，不能拿来冒充这里的结果。
  function loadChanges() {
    const signal = controller.signal
    const seq = ++changesSeq
    setState("changes", { status: "loading", items: [], selected: undefined })
    const options = { signal, throwOnError: true } as const
    // The session endpoint has no single-file patch projection. Don't download an entire
    // multi-megabyte snapshot just to list filenames, or substitute the current worktree patch.
    const result =
      state.scope === "worktree"
        ? props.client.vcs.diff({ directory: props.directory, mode: "git" }, options).then((r) => r.data)
        : props.client.session
            .diff({ directory: props.directory, sessionID: props.sessionID, patch: false }, options)
            .then((r) => r.data.flatMap((item) => (item.file ? [{ ...item, file: item.file }] : [])))
    void result.then(
      (items) => {
        if (!owns(signal) || seq !== changesSeq) return
        setState("changes", { status: "ready", items })
      },
      () => {
        if (!owns(signal) || seq !== changesSeq) return
        setState("changes", { status: "error", items: [] })
      },
    )
  }

  function resetData() {
    dirSeq.clear()
    fileSeq++
    changesSeq++
    setState("tree", reconcile({}))
    setState("expanded", reconcile({}))
    setState("file", { status: "idle", path: undefined, content: undefined })
    setState("changes", { status: "idle", items: [], selected: undefined })
  }

  function openPanel() {
    if (state.open) return
    setState({ open: true, tab: "files", scope: "worktree" })
    loadDir("")
  }

  function closePanel(refocus = false) {
    if (!state.open) return
    controller.abort()
    controller = new AbortController()
    setState("open", false)
    resetData()
    if (refocus) toggleRef?.focus()
  }

  function togglePanel() {
    if (state.open) closePanel()
    else openPanel()
  }

  function selectTab(tab: Tab) {
    if (state.tab === tab) return
    setState("tab", tab)
    if (!state.open) return
    if (tab === "files" && !state.tree[""]) loadDir("")
    if (tab === "changes" && state.changes.status === "idle") loadChanges()
  }

  function toggleDir(path: string) {
    const next = !state.expanded[path]
    setState("expanded", path, next)
    if (next && !state.tree[path]) loadDir(path)
  }

  function selectChange(path: string) {
    setState("changes", "selected", path)
  }

  function onEscape(event: KeyboardEvent) {
    if (event.key !== "Escape" || !state.open) return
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
        resetData()
        if (!state.open) return
        if (state.tab === "files") loadDir("")
        else loadChanges()
      },
      { defer: true },
    ),
  )

  onCleanup(() => {
    disposed = true
    controller.abort()
  })

  return (
    <div data-component="project-panel-shell" onKeyDown={onEscape}>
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
            <span class="gui-v2-project-dir" title={props.directory}>
              {props.directory}
            </span>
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
                <Folder
                  path=""
                  tree={state.tree}
                  expanded={state.expanded}
                  selected={state.file.path}
                  onToggle={toggleDir}
                  onRetry={loadDir}
                  onSelect={readFile}
                />
              </nav>
              <div class="gui-v2-project-file" data-slot="file-view" role="group" aria-label={projectT("file.label")}>
                <FileView file={state.file} onRetry={readFile} />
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
              changes={state.changes}
              scope={state.scope}
              onScope={(scope) => {
                setState("scope", scope)
                loadChanges()
              }}
              onRefresh={loadChanges}
              onSelect={selectChange}
            />
          </div>
        </section>
      </Show>
    </div>
  )
}
