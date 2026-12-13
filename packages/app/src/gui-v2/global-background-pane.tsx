import { createComputed, createMemo, createSignal, For, on, onCleanup, onMount, Show, useContext } from "solid-js"
import { createStore, reconcile } from "solid-js/store"
import type { BackgroundListResponse, OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { pathKey } from "@/utils/path-key"
import { isAbsoluteServerPath, isServerRoot } from "./server-directory-picker"
import type { WorkspaceEntry } from "./workspace-sessions"
import { WorkspaceInspector } from "./workspace-inspector"
import { guiV2Locale } from "./strings"
import "./global-background-pane.css"

type Job = BackgroundListResponse[number]

const labels = {
  en: {
    scope: "Viewing one folder",
    choose: "Select a project or worktree",
    loading: "Loading…",
    empty: "No tasks or terminals in this folder",
    failed: "Not synced",
    action: "Operation could not be confirmed",
    completed: "Completed",
    error: "Failed",
    cancelled: "Cancelled",
    orphaned: "Interrupted",
    exited: "Exited",
    recycled: "Result no longer available",
    noOutput: "No output",
    retry: "Retry",
    running: "Running",
    job: "Task",
    terminal: "Terminal",
    stop: "Stop",
    stopping: "Stopping…",
    result: "Result",
    closeResult: "Hide result",
    jump: "Open session",
    truncated: "Result truncated",
  },
  zh: {
    scope: "仅查看此目录",
    choose: "请选择项目或工作树",
    loading: "加载中…",
    empty: "此目录没有后台任务或终端",
    failed: "未同步",
    action: "操作未能确认",
    completed: "已完成",
    error: "失败",
    cancelled: "已取消",
    orphaned: "上次运行中断",
    exited: "已退出",
    recycled: "结果已回收",
    noOutput: "没有输出",
    retry: "重试",
    running: "运行中",
    job: "任务",
    terminal: "终端",
    stop: "终止",
    stopping: "正在终止…",
    result: "查看结果",
    closeResult: "收起结果",
    jump: "打开会话",
    truncated: "结果已截断",
  },
  ja: {
    scope: "このフォルダーのみ",
    choose: "プロジェクトまたは作業ツリーを選択",
    loading: "読み込み中…",
    empty: "このフォルダーにタスクやターミナルはありません",
    failed: "未同期",
    action: "操作を確認できませんでした",
    completed: "完了",
    error: "失敗",
    cancelled: "キャンセル済み",
    orphaned: "前回中断",
    exited: "終了",
    recycled: "結果を取得できません",
    noOutput: "出力なし",
    retry: "再試行",
    running: "実行中",
    job: "タスク",
    terminal: "ターミナル",
    stop: "停止",
    stopping: "停止中…",
    result: "結果を見る",
    closeResult: "結果を閉じる",
    jump: "セッションを開く",
    truncated: "結果は切り詰められています",
  },
}[guiV2Locale]

function elapsed(start: Job["startedAt"], end: Job["completedAt"]) {
  const from = Number(start)
  const to = end === undefined ? Date.now() : Number(end)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return ""
  const seconds = Math.max(0, Math.round((to - from) / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

// Both endpoints belong to one directory instance. Only open the chosen one:
// listing PTYs across dormant projects would also start their instances.
export function GlobalBackgroundPane(props: {
  client: OpencodeClient
  directory?: string
  projects?: readonly WorkspaceEntry[]
  onOpenSession?: (session: Session) => void
}) {
  const [picked, pick] = createSignal<string>()
  createComputed(on([() => props.client, () => props.directory], () => pick(undefined)))
  const directories = createMemo(() => {
    const paths = new Map<string, string>()
    function add(path?: string) {
      if (path && isAbsoluteServerPath(path) && !isServerRoot(path) && !paths.has(pathKey(path))) {
        paths.set(pathKey(path), path)
      }
    }
    add(props.directory)
    for (const project of props.projects ?? []) {
      add(project.directory)
      project.sandboxes?.forEach(add)
    }
    return [...paths.values()]
  })
  const directory = createMemo(() => {
    const selected = picked() ?? props.directory
    return selected && directories().includes(selected) ? selected : undefined
  })
  const scope = createMemo(() => {
    const path = directory()
    if (path) return { client: props.client, directory: path }
  })

  return (
    <div class="global-background">
      <label class="global-background-source">
        {labels.scope}
        <select value={directory() ?? ""} disabled={!directories().length}
          onChange={(event) => pick(event.currentTarget.value)} title={directory()}>
          <Show when={!directory()}><option value="" disabled>{labels.choose}</option></Show>
          <For each={directories()}>{(path) => <option value={path}>{path}</option>}</For>
        </select>
      </label>
      <Show when={scope()} keyed>
        {(source) => <DirectoryTasks {...source} onOpenSession={props.onOpenSession} />}
      </Show>
    </div>
  )
}

// Read failures are independent. Keep the last confirmed rows mounted, including
// keyboard focus, but do not enable destructive actions until a fresh read succeeds.
function listing<T extends { id: string }>(read: (signal: AbortSignal) => Promise<{ data: T[] }>) {
  const [state, set] = createStore<{ rows: T[]; status: "loading" | "ready" | "failed" }>({
    rows: [], status: "loading",
  })
  let pending: AbortController | undefined
  function pause() {
    pending?.abort()
    pending = undefined
    set("status", "loading")
  }
  async function refresh() {
    if (pending || document.hidden) return
    const request = new AbortController()
    pending = request
    try {
      const { data } = await read(AbortSignal.any([request.signal, AbortSignal.timeout(10_000)]))
      if (request.signal.aborted) return
      if (!Array.isArray(data) || data.some((row) => !row?.id)) throw new Error("Invalid list")
      set("rows", reconcile(data, { key: "id" }))
      set("status", "ready")
    } catch {
      if (!request.signal.aborted) set("status", "failed")
    } finally {
      if (pending === request) pending = undefined
    }
  }
  onCleanup(() => pending?.abort())
  return { state, refresh, pause }
}

function DirectoryTasks(props: { client: OpencodeClient; directory: string; onOpenSession?: (session: Session) => void }) {
  const { client, directory } = props
  const jobs = listing((signal) => client.background.list({ directory }, { signal, throwOnError: true }))
  const terminals = listing((signal) => client.pty.list({ directory }, { signal, throwOnError: true }))
  // Publish the existing list only while this directory is mounted in this split.
  const publish = useContext(WorkspaceInspector)?.backgroundJobs?.[1]
  if (publish) {
    const view = { client, directory, state: jobs.state }
    publish(view)
    // Let a replacement pane publish or the reader unmount before restarting its own poll.
    onCleanup(() => queueMicrotask(() => publish((current) => current === view ? undefined : current)))
  }
  const lifetime = new AbortController()
  const [ui, set] = createStore<{
    busy?: string
    failed?: boolean
    expanded?: { id: string; output: string; truncated: boolean }
  }>({})
  const lists = [{ list: jobs, title: labels.job }, { list: terminals, title: labels.terminal }]
  let stopping: typeof jobs | typeof terminals | undefined
  onMount(() => {
    let timer: ReturnType<typeof setInterval> | undefined
    const refresh = () => {
      for (const { list } of lists) if (list !== stopping) void list.refresh()
    }
    const visibility = () => {
      clearInterval(timer)
      if (document.hidden) {
        for (const { list } of lists) list.pause()
        return
      }
      refresh()
      timer = setInterval(refresh, 2000)
    }
    visibility()
    document.addEventListener("visibilitychange", visibility)
    onCleanup(() => {
      lifetime.abort()
      clearInterval(timer)
      document.removeEventListener("visibilitychange", visibility)
    })
  })

  async function act(id: string, run: (signal: AbortSignal) => Promise<void>, stop?: typeof stopping) {
    if (ui.busy || lifetime.signal.aborted || (stop && stop.state.status !== "ready")) return
    stopping = stop
    stop?.pause()
    set({ busy: id, failed: false })
    try {
      await run(AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]))
    } catch {
      if (!lifetime.signal.aborted) set("failed", true)
    } finally {
      stopping = undefined
      if (!lifetime.signal.aborted) {
        set("busy", undefined)
        void stop?.refresh()
      }
    }
  }

  function openResult(job: Job) {
    if (ui.expanded?.id === job.id) return set("expanded", undefined)
    void act(job.id, async (signal) => {
      const { data } = await client.background.result({ directory, jobID: job.id }, { signal, throwOnError: true })
      if (signal.aborted || data?.id !== job.id || typeof data.found !== "boolean") throw new Error("Invalid result")
      set("expanded", {
        id: job.id,
        output: data.found ? data.output || data.error || labels.noOutput : labels.recycled,
        truncated: data.truncated === true,
      })
    })
  }

  function jump(job: Job) {
    const sessionID = job.sessionID ?? job.parentSessionID
    if (!sessionID) return
    void act(job.id, async (signal) => {
      const { data } = await client.session.get({ directory, sessionID }, { signal, throwOnError: true })
      if (signal.aborted || data?.id !== sessionID || !data.directory || pathKey(data.directory) !== pathKey(directory) ||
        (job.sessionID && job.parentSessionID && job.parentSessionID !== data.parentID) ||
        !(data.mode === "chat" ? data.companionID : data.projectID)) throw new Error("Session mismatch")
      props.onOpenSession?.(data)
    })
  }

  return (
    <>
      <Show when={ui.failed}><p class="global-background-note" role="alert">{labels.action}</p></Show>
      <For each={lists}>{({ list, title }) => (
        <Show when={list.state.status === "failed"}>
          <p class="global-background-note" role="status">
            {title} · {labels.failed}
            <button type="button" class="gui-v2-button" onClick={() => void list.refresh()}>{labels.retry}</button>
          </p>
        </Show>
      )}</For>
      <Show when={!jobs.state.rows.length && !terminals.state.rows.length && lists.every(({ list }) => list.state.status !== "failed")}>
        <p class="global-background-note" role="status">
          {lists.every(({ list }) => list.state.status === "ready") ? labels.empty : labels.loading}
        </p>
      </Show>
      <ul class="global-background-list">
        <For each={jobs.state.rows}>
          {(job) => (
            <li class="global-background-row" data-status={job.status}>
              <div class="global-background-head">
                <span class="global-background-kind">{labels.job}</span>
                <strong>{job.title || job.type}</strong>
                <span class="global-background-status">
                  {labels[job.status]}
                  {job.status !== "running" ? ` · ${elapsed(job.startedAt, job.completedAt)}` : ""}
                </span>
              </div>
              <Show when={job.error}><span class="global-background-note">{job.error}</span></Show>
              <div class="global-background-actions">
                <Show when={job.sessionID || job.parentSessionID}>
                  <button type="button" class="gui-v2-button" data-action="background-open-session"
                    disabled={!!ui.busy} onClick={() => jump(job)}>{labels.jump}</button>
                </Show>
                <Show when={job.status === "running"}>
                  <button type="button" class="gui-v2-button" data-action="background-stop-job"
                    disabled={!!ui.busy || jobs.state.status !== "ready"}
                    onClick={() => void act(job.id, async (signal) => {
                      const { data } = await client.background.cancel({ directory, jobID: job.id }, { signal, throwOnError: true })
                      if (!Array.isArray(data?.cancelled)) throw new Error("Cancellation not confirmed")
                    }, jobs)}>
                    {ui.busy === job.id && stopping === jobs ? labels.stopping : labels.stop}
                  </button>
                </Show>
                <Show when={job.status !== "running"}>
                  <button type="button" class="gui-v2-button" data-action="background-result" disabled={!!ui.busy}
                    aria-expanded={ui.expanded?.id === job.id} onClick={() => openResult(job)}>
                    {ui.expanded?.id === job.id ? labels.closeResult : labels.result}
                  </button>
                </Show>
              </div>
              <Show when={ui.expanded?.id === job.id}>
                <pre class="global-background-output">
                  {ui.expanded!.output}
                  {ui.expanded!.truncated ? `\n… ${labels.truncated}` : ""}
                </pre>
              </Show>
            </li>
          )}
        </For>
        <For each={terminals.state.rows}>
          {(terminal) => (
            <li class="global-background-row" data-status={terminal.status}>
              <div class="global-background-head">
                <span class="global-background-kind">{labels.terminal}</span>
                <strong>{terminal.title || terminal.cwd}</strong>
                <span class="global-background-status">{labels[terminal.status]} · PID {terminal.pid}</span>
              </div>
              <Show when={terminal.status === "running"}>
                <div class="global-background-actions">
                  <button type="button" class="gui-v2-button" data-action="background-stop-terminal"
                    disabled={!!ui.busy || terminals.state.status !== "ready"}
                    onClick={() => void act(terminal.id, async (signal) => {
                      const { data } = await client.pty.remove({ directory, ptyID: terminal.id }, { signal, throwOnError: true })
                      if (data !== true) throw new Error("Terminal stop not confirmed")
                    }, terminals)}>
                    {ui.busy === terminal.id && stopping === terminals ? labels.stopping : labels.stop}
                  </button>
                </div>
              </Show>
            </li>
          )}
        </For>
      </ul>
    </>
  )
}
