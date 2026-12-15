import type { OpencodeClient, SessionRecoveryResponse } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { guiV2Locale } from "./strings"
import "./session-recovery.css"

const en = {
  title: "Interrupted task",
  step: "Step",
  completed: "Completed",
  verified: "File verified",
  uncertain: "Needs verification",
  planned: "Not started",
  blocked: "Blocked",
  failed: "Failed",
  inspect: "Inspect progress",
  collapse: "Hide progress",
  resume: "Verify and resume",
  end: "End task",
  confirm: "Confirm end",
  cancel: "Cancel",
  pending: "Checking…",
  note: "Ending keeps files and history. External processes may still be running.",
  changed: "A file changed or could not be verified. Nothing was retried. Review the file before continuing manually.",
  unverified: "An action has no reliable receipt. Check its result before continuing manually. Nothing was retried.",
  error: "Could not confirm your decision. Checking task status again.",
  omitted: "Showing up to 32 actions, with uncertain results first.",
}
const zh: Record<keyof typeof en, string> = {
  title: "任务意外中断",
  step: "步骤",
  completed: "已完成",
  verified: "文件已核实",
  uncertain: "需核实",
  planned: "未执行",
  blocked: "已拦截",
  failed: "失败",
  inspect: "仅查看现场",
  collapse: "收起现场",
  resume: "核实并继续",
  end: "结束任务",
  confirm: "确认结束",
  cancel: "取消",
  pending: "核实中…",
  note: "结束后保留文件与会话记录，外部进程可能仍在运行。",
  changed: "文件已变化或无法核实，已暂停。请先检查文件，再手动继续。没有重发操作。",
  unverified: "有操作缺少可靠回执，已暂停。请先核对实际结果，再手动继续。没有重发操作。",
  error: "未能确认操作结果，正在重新查询任务状态。",
  omitted: "最多显示 32 项，优先列出需要核实的操作。",
}
const t = guiV2Locale === "zh" ? zh : en

export function SessionRecovery(props: {
  client: OpencodeClient
  sessionID: string
  directory: string
  onJump: (id: string) => void
}) {
  const [view, setView] = createSignal<SessionRecoveryResponse["pending"]>()
  const [open, setOpen] = createSignal(false)
  const [confirm, setConfirm] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [warning, setWarning] = createSignal("")
  const controller = new AbortController()
  const params = { sessionID: props.sessionID, directory: props.directory }
  let revision = 0
  let retry: ReturnType<typeof setTimeout> | undefined
  async function refresh() {
    if (busy() || controller.signal.aborted) return
    const request = ++revision
    clearTimeout(retry)
    try {
      const { data } = await props.client.session.recovery(params, { signal: controller.signal, throwOnError: true })
      if (request !== revision || controller.signal.aborted) return
      if (data?.pending?.version !== view()?.version) {
        setOpen(false)
        setConfirm(false)
        setWarning("")
      }
      setView(data?.pending)
    } catch {
      if (request === revision && !controller.signal.aborted) retry = setTimeout(refresh, 12000)
    }
  }
  onMount(() => {
    void refresh()
    window.addEventListener("online", refresh)
    window.addEventListener("focus", refresh)
  })
  onCleanup(() => {
    controller.abort()
    clearTimeout(retry)
    window.removeEventListener("online", refresh)
    window.removeEventListener("focus", refresh)
  })

  async function decide(action: "resume" | "end") {
    const entry = view()
    if (!entry || busy()) return
    revision++
    setBusy(true)
    setConfirm(false)
    setWarning("")
    try {
      const { data } = await props.client.session.decideRecovery(
        { ...params, version: entry.version, action },
        { signal: controller.signal, throwOnError: true },
      )
      if (data === "unverified" || data === "changed") {
        setWarning(t[data])
        setOpen(true)
      } else {
        setView(undefined)
        if (data === "stale") queueMicrotask(refresh)
      }
    } catch {
      setWarning(t.error)
      queueMicrotask(refresh)
    } finally {
      setBusy(false)
    }
  }

  return (
    <Show when={view()}>
      {(entry) => (
        <section class="session-recovery" aria-label={t.title} aria-busy={busy()}>
          <div>
            <strong>
              {t.title} · {t.step} {entry().step}
            </strong>
            <span>
              {t.completed} {entry().completed} · {t.uncertain} {entry().uncertain} · {t.planned} {entry().planned}
              <Show when={entry().failed}>
                {" "}
                · {t.failed} {entry().failed}
              </Show>
            </span>
          </div>
          <Show when={warning()}>
            <p role="alert">{warning()}</p>
          </Show>
          <Show when={open()}>
            <ul>
              <For each={entry().items}>
                {(item) => (
                  <li>
                    <button type="button" onClick={() => props.onJump(item.messageID)}>
                      {t[item.state]} · {item.tool} {item.path}
                    </button>
                  </li>
                )}
              </For>
            </ul>
            <Show when={entry().completed + entry().planned + entry().uncertain + entry().failed > 32}>
              <p>{t.omitted}</p>
            </Show>
          </Show>
          <Show when={confirm()}>
            <p>{t.note}</p>
          </Show>
          <div>
            <Show
              when={confirm()}
              fallback={
                <>
                  <button type="button" class="gui-v2-button" disabled={busy()} onClick={() => void decide("resume")}>
                    {busy() ? t.pending : t.resume}
                  </button>
                  <button type="button" class="gui-v2-button" aria-expanded={open()} onClick={() => setOpen(!open())}>
                    {open() ? t.collapse : t.inspect}
                  </button>
                  <button type="button" class="gui-v2-button" disabled={busy()} onClick={() => setConfirm(true)}>
                    {t.end}
                  </button>
                </>
              }
            >
              <button type="button" class="gui-v2-button" onClick={() => setConfirm(false)}>
                {t.cancel}
              </button>
              <button type="button" class="gui-v2-button" onClick={() => void decide("end")}>
                {t.confirm}
              </button>
            </Show>
          </div>
        </section>
      )}
    </Show>
  )
}
