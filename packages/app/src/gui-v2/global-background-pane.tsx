import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { guiV2Locale } from "./strings"
import "./global-background-pane.css"

// 跨会话后台任务：与 V2 阅读器的「本会话后台」分工不同，这里列整台服务器上的
// 任务与终端，只提供跳回会话、终止和看结果三件事，不做成 V1 那样的大对话框。
type Job = {
  id: string
  type: string
  title?: string
  status: "running" | "completed" | "error" | "cancelled"
  startedAt: number | "Infinity" | "-Infinity" | "NaN"
  completedAt?: number | "Infinity" | "-Infinity" | "NaN"
  error?: string
  sessionID?: string
  parentSessionID?: string
}

type Terminal = {
  id: string
  title: string
  cwd: string
  status: "running" | "exited" | "orphaned"
  pid: number
}

const labels = {
  en: {
    title: "Background tasks",
    empty: "No background tasks or terminals",
    failed: "Could not read background tasks",
    retry: "Retry",
    running: "Running",
    finished: "Finished",
    job: "Task",
    terminal: "Terminal",
    stop: "Stop",
    stopping: "Stopping…",
    result: "Result",
    closeResult: "Hide result",
    jump: "Open session",
    truncated: "Result truncated",
    noSession: "This task has no session",
  },
  zh: {
    title: "后台任务",
    empty: "没有后台任务或终端",
    failed: "读取后台任务失败",
    retry: "重试",
    running: "运行中",
    finished: "已结束",
    job: "任务",
    terminal: "终端",
    stop: "终止",
    stopping: "正在终止…",
    result: "查看结果",
    closeResult: "收起结果",
    jump: "打开会话",
    truncated: "结果已截断",
    noSession: "这条任务没有会话",
  },
  ja: {
    title: "バックグラウンドタスク",
    empty: "バックグラウンドタスクやターミナルはありません",
    failed: "バックグラウンドタスクを読み取れませんでした",
    retry: "再試行",
    running: "実行中",
    finished: "終了",
    job: "タスク",
    terminal: "ターミナル",
    stop: "停止",
    stopping: "停止中…",
    result: "結果を見る",
    closeResult: "結果を閉じる",
    jump: "セッションを開く",
    truncated: "結果は切り詰められています",
    noSession: "このタスクにはセッションがありません",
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

export function GlobalBackgroundPane(props: {
  client: OpencodeClient
  onOpenSession?: (directory: string, sessionID: string) => void
}) {
  const [jobs, setJobs] = createSignal<Job[]>([])
  const [terminals, setTerminals] = createSignal<Terminal[]>([])
  const [failed, setFailed] = createSignal(false)
  const [busy, setBusy] = createSignal<string>()
  const [expanded, setExpanded] = createSignal<{ id: string; output: string; truncated: boolean }>()
  let alive = true

  async function refresh() {
    try {
      const [jobsPage, terminalsPage] = await Promise.all([
        props.client.background.list({}, { throwOnError: true }),
        props.client.pty.list({}, { throwOnError: true }),
      ])
      if (!alive) return
      setJobs(Array.isArray(jobsPage.data) ? (jobsPage.data as Job[]) : [])
      setTerminals(Array.isArray(terminalsPage.data) ? (terminalsPage.data as Terminal[]) : [])
      setFailed(false)
    } catch {
      if (alive) setFailed(true)
    }
  }

  onMount(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), 2000)
    onCleanup(() => {
      alive = false
      clearInterval(timer)
    })
  })

  async function stopJob(job: Job) {
    if (busy()) return
    setBusy(job.id)
    try {
      await props.client.background.cancel({ jobID: job.id }, { throwOnError: true })
    } catch {
      setFailed(true)
    } finally {
      setBusy()
      void refresh()
    }
  }

  async function stopTerminal(terminal: Terminal) {
    if (busy()) return
    setBusy(terminal.id)
    try {
      await props.client.pty.remove({ ptyID: terminal.id }, { throwOnError: true })
    } catch {
      setFailed(true)
    } finally {
      setBusy()
      void refresh()
    }
  }

  async function openResult(job: Job) {
    if (expanded()?.id === job.id) return setExpanded()
    setBusy(job.id)
    try {
      const { data } = await props.client.background.result({ jobID: job.id }, { throwOnError: true })
      setExpanded({ id: job.id, output: data?.output ?? "", truncated: data?.truncated === true })
    } catch {
      setFailed(true)
    } finally {
      setBusy()
    }
  }

  async function jump(job: Job) {
    const sessionID = job.sessionID
    if (!sessionID) return
    try {
      const { data } = await props.client.session.get({ sessionID }, { throwOnError: true })
      if (data?.directory) props.onOpenSession?.(data.directory, sessionID)
    } catch {
      setFailed(true)
    }
  }

  return (
    <div class="global-background">
      <Show when={failed()}>
        <p class="global-background-note" role="status">
          {labels.failed}{" "}
          <button type="button" class="gui-v2-button" onClick={() => void refresh()}>
            {labels.retry}
          </button>
        </p>
      </Show>
      <Show
        when={jobs().length || terminals().length}
        fallback={
          <Show when={!failed()}>
            <p class="global-background-note" role="status">
              {labels.empty}
            </p>
          </Show>
        }
      >
        <ul class="global-background-list">
          <For each={jobs()}>
            {(job) => (
              <li class="global-background-row" data-status={job.status}>
                <div class="global-background-head">
                  <span class="global-background-kind">{labels.job}</span>
                  <strong>{job.title || job.type}</strong>
                  <span class="global-background-status">
                    {job.status === "running" ? labels.running : labels.finished}
                    {job.status !== "running" ? ` · ${elapsed(job.startedAt, job.completedAt)}` : ""}
                  </span>
                </div>
                <div class="global-background-actions">
                  <Show when={job.sessionID}>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="background-open-session"
                      onClick={() => void jump(job)}
                    >
                      {labels.jump}
                    </button>
                  </Show>
                  <Show when={job.status === "running"}>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="background-stop-job"
                      disabled={busy() === job.id}
                      onClick={() => void stopJob(job)}
                    >
                      {busy() === job.id ? labels.stopping : labels.stop}
                    </button>
                  </Show>
                  <Show when={job.status !== "running"}>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="background-result"
                      disabled={busy() === job.id}
                      aria-expanded={expanded()?.id === job.id}
                      onClick={() => void openResult(job)}
                    >
                      {expanded()?.id === job.id ? labels.closeResult : labels.result}
                    </button>
                  </Show>
                </div>
                <Show when={expanded()?.id === job.id}>
                  <pre class="global-background-output">
                    {expanded()!.output || labels.empty}
                    {expanded()!.truncated ? `\n… ${labels.truncated}` : ""}
                  </pre>
                </Show>
              </li>
            )}
          </For>
          <For each={terminals()}>
            {(terminal) => (
              <li class="global-background-row" data-status={terminal.status}>
                <div class="global-background-head">
                  <span class="global-background-kind">{labels.terminal}</span>
                  <strong>{terminal.title || terminal.cwd}</strong>
                  <span class="global-background-status">
                    {terminal.status === "running" ? labels.running : labels.finished} · PID {terminal.pid}
                  </span>
                </div>
                <Show when={terminal.status === "running"}>
                  <div class="global-background-actions">
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="background-stop-terminal"
                      disabled={busy() === terminal.id}
                      onClick={() => void stopTerminal(terminal)}
                    >
                      {busy() === terminal.id ? labels.stopping : labels.stop}
                    </button>
                  </div>
                </Show>
              </li>
            )}
          </For>
        </ul>
      </Show>
    </div>
  )
}
