import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, onCleanup, onMount, Show } from "solid-js"
import type { DesktopLifecycle } from "./desktop-lifecycle"
import type { SessionEventSource } from "./session-event-source"
import { guiV2Locale, t } from "./strings"
import { WorkspaceSessions, workspaceHref, type AttachmentWriter, type WorkspaceEntry } from "./workspace-sessions"
import "./daily-conversation.css"

const zh = guiV2Locale === "zh"
const format = new Intl.DateTimeFormat(guiV2Locale, { dateStyle: "medium", timeStyle: "short" })
type Line = { user: boolean; text: string; time: number; session: string }

export function homeCompanion(items: readonly WorkspaceEntry[]) {
  return items.find((item) => item.id.toLowerCase() === "qiuqiu") ??
    items.find((item) => item.title === "秋秋") ?? (items.length === 1 ? items[0] : undefined)
}

// Home and the dock open the same server session. Only the current segment is a live reader.
// Older pages are presentation data and never become messages in the new segment.
export function DailyConversation(props: {
  owner: WorkspaceEntry
  client: OpencodeClient
  serverKey: string
  serverUrl?: string
  compact?: boolean
  eventSource?: SessionEventSource
  desktop?: DesktopLifecycle
  writeAttachment?: AttachmentWriter
  onUnauthorized: () => void
  onChange?: (id: string) => void
}) {
  const [current, setCurrent] = createSignal<string>()
  const [lines, setLines] = createSignal<Line[]>([])
  const [more, setMore] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [failed, setFailed] = createSignal(false)
  const controller = new AbortController()
  const { signal } = controller
  const { owner, client } = props
  let pending: Session[] = []
  let cursor: string | undefined
  let before: string | undefined
  const change = (id: string) => {
    setCurrent(id)
    props.onChange?.(id)
  }

  async function page() {
    const result = await client.experimental.session.list({
      mode: "chat", companionID: owner.id, directory: owner.directory,
      roots: true, withUserMessages: true, archivedOnly: false, limit: 12, cursor,
    }, { signal, throwOnError: true })
    signal.throwIfAborted()
    pending = result.data.filter((row) => row.mode === "chat" && row.companionID === owner.id &&
      !row.parentID && row.time.archived == null && row.id !== current())
    cursor = result.response.headers.get("x-next-cursor") ?? undefined
  }

  async function load() {
    if (busy()) return
    setBusy(true)
    setFailed(false)
    try {
      if (!current()) {
        await page()
        const latest = pending[0]
        const today = new Date().toDateString()
        const resume = latest && new Date(latest.time.updated).toDateString() === today
        if (resume) pending.shift()
        change(resume ? latest.id : "new")
      } else {
        if (!pending.length && cursor) await page()
        const row = pending[0]
        if (row) {
          const response = await client.session.messages({
            directory: owner.directory, sessionID: row.id, limit: 30, before,
            view: "display", attachments: "reference",
          }, { signal, throwOnError: true })
          signal.throwIfAborted()
          const earlier = response.data.flatMap(({ info, parts }) => {
            if (info.role === "assistant" && info.summary) return []
            const text = parts.flatMap((p) => p.type === "text" && !p.synthetic && !p.ignored ? [p.text] : []).join("\n")
            return text ? [{
              session: row.id, time: info.time.created, text,
              user: info.role === "user",
            }] : []
          })
          setLines((old) => [...earlier, ...old])
          before = response.response.headers.get("x-next-cursor") ?? undefined
          if (!before) pending.shift()
        }
      }
      setMore(!!pending.length || !!cursor)
    } catch (error) {
      if (signal.aborted) return
      if ((error as { status?: number })?.status === 401) props.onUnauthorized()
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  onMount(() => void load())
  onCleanup(() => controller.abort())
  const history = () => (
    <div class="daily-history">
      <Show when={more() || failed()}>
        <button type="button" class="gui-v2-button" disabled={busy()} onClick={() => void load()}>
          {failed() ? t("retry") : busy() ? t("loading") : zh ? "更早的聊天" : "Earlier messages"}
        </button>
      </Show>
      <For each={lines()}>{(line) => (
        <article data-role={line.user ? "user" : "assistant"}>
          <a href={workspaceHref("chat", owner.id, line.session)}>
            {line.user ? (zh ? "我" : "Me") : owner.title} · {format.format(line.time)}
          </a>
          <p>{line.text}</p>
        </article>
      )}</For>
      <Show when={lines().length && current() === "new"}>
        <span class="daily-today">{zh ? "今天" : "Today"}</span>
      </Show>
    </div>
  )
  return (
    <Show when={current()} fallback={<Show when={failed()} fallback={<p role="status">{t("loading")}</p>}>
      <button type="button" class="gui-v2-button" onClick={() => void load()}>{t("retry")}</button>
    </Show>}>
      <WorkspaceSessions
        {...props}
        mode="chat"
        sessionID={current()}
        onDailySession={change}
        dailyHistory={history}
      />
    </Show>
  )
}
