import type { OpencodeClient, Session } from "@redcode-ai/sdk/v2/client"
import { createSignal, For, onCleanup, onMount, Show, useContext, type JSX } from "solid-js"
import { products } from "./daily-files"
import { SideDock } from "./side-dock"
import { recordedVoice, VoicePlayer } from "./session-voice"
import { CompanionPortrait } from "./companion-actions"
import { Icon } from "@redcode-ai/ui/icon"
import { workspaceProfile } from "./workspace-settings-profile"
import type { DesktopLifecycle } from "./desktop-lifecycle"
import type { SessionEventSource } from "./session-event-source"
import { guiV2Locale, t } from "./strings"
import { WorkspaceSessions, workspaceHref, type AttachmentWriter, type WorkspaceEntry } from "./workspace-sessions"
import "./daily-conversation.css"

const zh = guiV2Locale === "zh"
const format = new Intl.DateTimeFormat(guiV2Locale, { dateStyle: "medium", timeStyle: "short" })
type Line = { user: boolean; text: string; time: number; session: string; files: ReturnType<typeof products>; voice?: string }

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
  homeContext?: () => JSX.Element
  resume?: JSX.Element
  eventSource?: SessionEventSource
  desktop?: DesktopLifecycle
  writeAttachment?: AttachmentWriter
  onUnauthorized: () => void
  onChange?: (id: string) => void
  onExpand?: (id: string) => void
  initialSegment?: string
}) {
  const dock = props.compact ? useContext(SideDock) : undefined
  const historyTarget = () => dock?.workspace() && dock.toWorkspace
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
        // Only a mounted side reader can transfer its exact segment, never a URL parameter.
        const initial = props.initialSegment
        await page()
        const latest = pending[0]
        const today = new Date().toDateString()
        const resume = latest && new Date(latest.time.updated).toDateString() === today
        const active = initial ?? (resume ? latest.id : "new")
        pending = pending.filter((row) => row.id !== active)
        change(active)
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
            const files = info.role === "assistant" ? products(owner.directory, info, parts) : []
            const voice = info.role === "user" ? parts.map((part) => recordedVoice(part, row.id, info.id)).find(Boolean) : undefined
            return text || files.length || voice ? [{
              files, voice,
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
  const welcome = () => current() === "new" && !props.compact && !lines().length
  const earlier = () => (
    <Show when={more() || failed()}>
        <button type="button" class="gui-v2-button" disabled={busy()} onClick={() => void load()}>
          {failed() ? t("retry") : busy() ? t("loading") : zh ? "更早的聊天" : "Earlier messages"}
        </button>
      </Show>
  )
  const history = (avatar?: string) => (
    <div class="daily-history">
      <Show when={!welcome()}>{earlier()}</Show>
      <For each={lines()}>{(line) => (
        <article data-role={line.user ? "user" : "assistant"}>
          <Show when={!line.user}><CompanionPortrait name={owner.title} src={avatar} /></Show>
          <div>
            <a href={workspaceHref("chat", owner.id, line.session)}>
              {line.user ? (workspaceProfile.displayName() || (zh ? "我" : "Me")) : owner.title} · {format.format(line.time)}
            </a>
            <Show when={!!line.text && historyTarget()}>
              {(target) => (
                <button type="button" data-action="quote-history" onMouseDown={(event) => event.preventDefault()}
                  onClick={(event) => {
                    const body = event.currentTarget.parentElement?.querySelector("p")
                    const selection = window.getSelection()
                    const picked = selection && body?.contains(selection.anchorNode) && body.contains(selection.focusNode)
                    target().insert((picked && selection.toString().trim()) || line.text)
                  }}>
                  {target().label}
                </button>
              )}
            </Show>
            <Show when={line.text}><p>{line.text}</p></Show>
            <Show when={line.voice} keyed>{(wav) => <VoicePlayer wav={wav} />}</Show>
            <For each={line.files}>{(file) => (
              <a class="daily-history-file" href={workspaceHref("chat", owner.id, line.session)} title={file.path}>
                <Icon name="file-tree" size="small" />{file.path.split(/[\\/]/).at(-1)}
              </a>
            )}</For>
          </div>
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
      <section class="daily-conversation" data-welcome={welcome() || undefined} data-new={current() === "new" || undefined} aria-label={owner.title}>
        <WorkspaceSessions
          {...props}
          mode="chat"
          sessionID={current()}
          onDailySession={change}
          dailyHistory={history}
          dailyActions={
            <div class="daily-actions">
              {props.resume}
              <Show when={welcome()}>{earlier()}</Show>
              <a class="daily-icon" href={workspaceHref("chat", owner.id)} aria-label={t("sessions.recent")}
                data-v2-tooltip={t("sessions.recent")}>
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">
                  <path d="M3 5v5h5M3.3 10a9 9 0 1 1 1.5 7M12 7v5l3 2" />
                </svg>
              </a>
              <Show when={props.compact}>
                <a class="daily-icon" href="#home" aria-label={t("nav.home")}
                  onClick={(event) => {
                    if (!event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey) props.onExpand?.(current()!)
                  }}
                  data-v2-tooltip={zh ? "展开当前会话，可授权操作窗口" : "Expand this conversation for window access"}>
                  <Icon name="expand" />
                </a>
              </Show>
            </div>
          }
        />
      </section>
    </Show>
  )
}
