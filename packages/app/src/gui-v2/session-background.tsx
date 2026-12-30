import type { BackgroundListResponse, OpencodeClient } from "@redcode-ai/sdk/v2/client"
import { Icon } from "@redcode-ai/ui/icon"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, useContext } from "solid-js"
import type { SessionEventSource } from "./session-feed"
import { guiV2Locale, t } from "./strings"
import { createV2Tooltip } from "./v2-tooltip"
import { pathKey } from "@/utils/path-key"
import { WorkspaceInspector } from "./workspace-inspector"

const copy = {
  en: { title: "Session tasks", empty: "No background tasks in this session.", loading: "Loading…", error: "Could not load the tasks.", running: "Running", completed: "Complete", errorStatus: "Failed", cancelled: "Cancelled", open: "Open subagent", quotaFallback: "Switched after quota exhaustion" },
  zh: { title: "本会话任务", empty: "当前会话没有后台任务。", loading: "加载中…", error: "没能加载后台任务。", running: "运行中", completed: "已完成", errorStatus: "失败", cancelled: "已取消", open: "查看子代理", quotaFallback: "额度耗尽后切换" },
}[guiV2Locale]

export function SessionBackground(props: {
  client: OpencodeClient
  directory: string
  sessionID: string
  busy: boolean
  source?: SessionEventSource
}) {
  const inspector = useContext(WorkspaceInspector)
  const [open, setOpen] = createSignal(false)
  const tip = createV2Tooltip({ label: () => copy.title })
  const [jobs, setJobs] = createSignal<BackgroundListResponse>()
  const [failed, setFailed] = createSignal(false)
  const running = () => jobs()?.filter((job) => job.status === "running").length ?? 0
  type Job = BackgroundListResponse[number]
  const child = (job: Job) => inspector && props.source && job.parentSessionID === props.sessionID &&
    job.sessionID && job.sessionID !== props.sessionID
  const direct = () => !failed() && running() === 1
    ? jobs()?.find((job) => job.status === "running" && child(job)) : undefined
  function inspect(job: Job) {
    if (!child(job)) return
    setOpen(false)
    trigger?.focus({ preventScroll: true })
    inspector!.child({
      directory: props.directory,
      parentID: props.sessionID,
      childID: job.sessionID!,
      source: props.source!,
      title: job.title,
    })
  }
  const live = createMemo(() => open() || props.busy || running() > 0)
  const [visible, setVisible] = createSignal(!document.hidden)
  const visibility = () => setVisible(!document.hidden)
  document.addEventListener("visibilitychange", visibility)
  onCleanup(() => document.removeEventListener("visibilitychange", visibility))
  const related = (rows: BackgroundListResponse) => rows.filter((job) =>
    job.parentSessionID === props.sessionID || (!job.parentSessionID && job.sessionID === props.sessionID),
  )
  const shared = createMemo(() => {
    const view = inspector?.backgroundJobs?.[0]()
    if (view?.client === props.client && pathKey(view.directory) === pathKey(props.directory)) return view.state
  })
  let firstRead = true
  let root!: HTMLDivElement
  let trigger!: HTMLButtonElement

  createEffect(() => {
    if (!visible()) {
      firstRead = true
      return
    }
    // The side pane already polls this directory. Reuse its stop/refresh ordering
    // and never inherit another client's results or the terminal working directory.
    const list = shared()
    if (list) {
      firstRead = true
      if (list.status === "ready") setJobs(related(list.rows))
      setFailed(list.status === "failed")
      return
    }
    // Seed the badge on entry (children can outlive a quiet parent). Keep
    // polling only while the panel or one of this session's tasks is active.
    const active = live()
    if (!firstRead && !active) return
    firstRead = false
    const controller = new AbortController()
    let pending = false
    async function refresh() {
      if (pending || controller.signal.aborted) return
      pending = true
      try {
        const result = await props.client.background.list({ directory: props.directory }, {
          throwOnError: true,
          signal: controller.signal,
        })
        if (!controller.signal.aborted) {
          if (!Array.isArray(result.data)) throw new Error("Invalid background task list")
          setJobs(related(result.data))
          setFailed(false)
        }
      } catch {
        if (!controller.signal.aborted) setFailed(true)
      } finally {
        pending = false
      }
    }
    void refresh()
    const timer = active ? setInterval(() => void refresh(), 2000) : undefined
    onCleanup(() => {
      if (timer !== undefined) clearInterval(timer)
      controller.abort()
    })
  })

  createEffect(() => {
    if (!open()) return
    const pointer = (event: PointerEvent) => {
      if (event.target instanceof Node && !root?.contains(event.target)) setOpen(false)
    }
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return
      setOpen(false)
      if (root?.contains(document.activeElement)) trigger?.focus()
    }
    document.addEventListener("pointerdown", pointer)
    document.addEventListener("keydown", key)
    onCleanup(() => {
      document.removeEventListener("pointerdown", pointer)
      document.removeEventListener("keydown", key)
    })
  })

  return (
    <div ref={root} class="session-reader-background">
      <div class="reader-background-trigger">
      <button
        ref={trigger}
        type="button"
        class="reader-accessory-button"
        data-action="open-session-background"
        {...tip.trigger}
        aria-label={running() ? `${copy.title} · ${copy.running}: ${running()}` : copy.title}
        aria-expanded={open()}
        aria-haspopup="dialog"
        onClick={() => setOpen(!open())}
      >
        <Icon name="brain" size="small" />
      </button>
      <Show when={running() > 0}>
        <button type="button" class="reader-background-count" data-action="session-background-count"
          aria-label={(direct() ? copy.open : copy.title) + " · " + running()}
          data-v2-tooltip={direct()?.title || copy.title}
          onClick={() => {
            const job = direct()
            if (job) inspect(job)
            else setOpen(!open())
          }}>{running()}</button>
      </Show>
      </div>
      <Show when={open()}>
        <section class="reader-context-popover reader-background-panel" role="dialog" aria-label={copy.title}>
          <strong>{copy.title}</strong>
          <Show when={failed()}><p role="status">{copy.error}</p></Show>
          <Show when={jobs()?.length} fallback={<Show when={!failed()}><p role="status">{jobs() ? copy.empty : copy.loading}</p></Show>}>
            <ul>
              <For each={jobs()}>
                {(job) => (
                  <li>
                    <span class="reader-background-job-title">{job.title || job.type}</span>
                    <span class="reader-background-job-state" data-state={job.status}>
                      {job.status === "error" ? copy.errorStatus : copy[job.status]}
                    </span>
                    <Show when={job.model}>
                      {(model) => <span class="reader-background-job-model" data-slot="background-job-model">
                        {`${model().providerID}/${model().modelID}`}
                        <Show when={job.modelFallback === "quota_exhausted"}> · {copy.quotaFallback}</Show>
                      </span>}
                    </Show>
                    <Show when={child(job)}>
                      <button type="button" class="gui-v2-button" onClick={() => inspect(job)}>{copy.open}</button>
                    </Show>
                  </li>
                )}
              </For>
            </ul>
          </Show>
          <Show when={inspector}>
            <button type="button" class="gui-v2-button" data-action="show-project-tasks" onClick={() => {
              setOpen(false)
              window.dispatchEvent(new Event("gui-v2:open-global-background"))
            }}>{t("compose.allJobs")} ↗</button>
          </Show>
        </section>
      </Show>
      {tip.tooltip()}
    </div>
  )
}
