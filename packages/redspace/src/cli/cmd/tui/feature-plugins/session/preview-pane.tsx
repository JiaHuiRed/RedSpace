import { createResource, Show, createMemo, createSignal, createEffect, type JSX } from "solid-js"
import { TextAttributes, type RGBA } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { debounce, leadingAndTrailing } from "@solid-primitives/scheduled"
import type { Message, Part, Session as SdkSession, SnapshotFileDiff } from "@redcode-ai/sdk/v2"
import { useTheme } from "@tui/context/theme"
import { useSDK } from "@tui/context/sdk"
import { useSync } from "@tui/context/sync"
import { Locale } from "@/util/locale"
import { Spinner } from "@tui/component/spinner"
import { extractMessageMarkdown, extractMessageText, formatDiffSummary, relativeTime, shortModelLabel } from "./util"

type WithParts = { info: Message; parts: Part[] }

type Sync = ReturnType<typeof useSync>

function hydrateFromSync(sync: Sync, sessionID: string): WithParts[] | undefined {
  const infos = sync.data.message[sessionID]
  if (!infos || infos.length === 0) return undefined
  return infos.map((info) => ({ info, parts: sync.data.part[info.id] ?? [] }))
}

export function SessionPreviewPane(props: { session?: SdkSession }) {
  const { theme } = useTheme()
  const sdk = useSDK()
  const sync = useSync()
  const dimensions = useTerminalDimensions()
  const maxHeight = createMemo(() => Math.max(8, Math.floor(dimensions().height / 2) - 4))
  const session = createMemo(() => props.session)
  const [focus, setFocus] = createSignal<string>()
  const follow = leadingAndTrailing(debounce, (id: string) => setFocus(id), 150)
  createEffect(() => {
    const id = session()?.id
    if (id) follow(id)
  })

  const status = createMemo(() => {
    const id = session()?.id
    if (!id) return undefined
    return sync.data.session_status?.[id]?.type
  })

  const syncedMessages = createMemo(() => {
    const id = session()?.id
    if (!id) return undefined
    return hydrateFromSync(sync, id)
  })

  const syncedDiff = createMemo(() => {
    const id = session()?.id
    if (!id) return undefined
    const diff = sync.data.session_diff[id]
    return diff && diff.length > 0 ? (diff as SnapshotFileDiff[]) : undefined
  })

  // 不预取未选中的会话。返回同一行时复用本次弹窗读到的最新版本，关闭即释放。
  const cache = new Map<string, { version: number; messages: WithParts[] }>()
  const [fetchedMessages] = createResource(
    () => {
      const row = session()
      if (!row || row.id !== focus() || syncedMessages()) return
      return { sessionID: row.id, version: row.time.updated }
    },
    async ({ sessionID, version }) => {
      const hit = cache.get(sessionID)
      if (hit?.version === version) return hit.messages
      const result = await sdk.client.session.messages({ sessionID, limit: 50 }).catch(() => undefined)
      if (!result?.data) return []
      if (session()?.id === sessionID && session()?.time.updated === version) {
        cache.set(sessionID, { version, messages: result.data })
      }
      return result.data
    },
  )

  const loading = createMemo(() => !syncedMessages() && (session()?.id !== focus() || fetchedMessages.loading))
  const messages = createMemo(() => syncedMessages() ?? (loading() ? [] : fetchedMessages() ?? []))
  const diff = createMemo(() => syncedDiff() ?? [])

  const diffSummary = createMemo(() => {
    const summary = session()?.summary
    if (summary) return formatDiffSummary(summary)
    const live = diff()
    if (live && live.length > 0) {
      let additions = 0
      let deletions = 0
      for (const file of live) {
        additions += file.additions ?? 0
        deletions += file.deletions ?? 0
      }
      return formatDiffSummary({ additions, deletions, files: live.length })
    }
    return formatDiffSummary(session()?.summary)
  })

  const exchange = createMemo(() => {
    const items = messages()
    if (!items || items.length === 0) return undefined
    const sorted = items.toSorted((a, b) => messageCreated(a) - messageCreated(b))
    const user = sorted.findLast((item) => messageRole(item) === "user")
    const assistant = user
      ? sorted.findLast((item) => messageRole(item) === "assistant" && messageParentID(item) === user.info.id)
      : sorted.findLast((item) => messageRole(item) === "assistant")
    return { user, assistant }
  })

  const statusLabel = createMemo(() => {
    const s = status()
    if (s === "busy") return { text: "working", color: theme.warning }
    if (s === "retry") return { text: "retrying", color: theme.warning }
    return { text: "idle", color: theme.textMuted }
  })

  return (
    <box
      flexDirection="column"
      paddingLeft={2}
      paddingRight={2}
      paddingTop={1}
      paddingBottom={1}
      gap={1}
      maxHeight={maxHeight()}
      overflow="hidden"
    >
      <Show
        when={session()}
        fallback={
          <text fg={theme.textMuted} wrapMode="word">
            No session selected
          </text>
        }
      >
        {(s) => (
          <>
            <Header session={s()} statusLabel={statusLabel()} diff={diffSummary()} />
            <Show when={loading()}>
              <Spinner>loading preview...</Spinner>
            </Show>
            <Show
              when={exchange()}
              fallback={
                <Show when={!loading()}>
                  <text fg={theme.textMuted} wrapMode="word">
                    No messages yet
                  </text>
                </Show>
              }
            >
              {(ex) => <Exchange exchange={ex()} />}
            </Show>
          </>
        )}
      </Show>
    </box>
  )
}

function messageRole(item: WithParts) {
  return (item.info as { role?: string }).role
}

function messageCreated(item: WithParts) {
  return (item.info.time as { created?: number }).created ?? 0
}

function messageParentID(item: WithParts) {
  return (item.info as { parentID?: string }).parentID
}

const ROW_WIDTH = 40

function Header(props: {
  session: SdkSession
  statusLabel: { text: string; color: RGBA }
  diff: { additions: number; deletions: number; files: number } | undefined
}) {
  const { theme } = useTheme()
  const title = createMemo(() => Locale.truncate(props.session.title, ROW_WIDTH))
  const modelAgent = createMemo(() => {
    const m = shortModelLabel(props.session.model)
    const a = props.session.agent ?? ""
    if (m && a) return Locale.truncate(`${m} · ${a}`, ROW_WIDTH)
    if (m) return Locale.truncate(m, ROW_WIDTH)
    if (a) return Locale.truncate(a, ROW_WIDTH)
    return ""
  })
  const statusRest = createMemo(() => {
    const joined = ` · ${relativeTime(props.session.time.updated)}`
    return Locale.truncate(joined, Math.max(0, ROW_WIDTH - props.statusLabel.text.length))
  })

  return (
    <box flexDirection="column" gap={0} flexShrink={0}>
      <Row height={1}>
        <text fg={theme.text} attributes={TextAttributes.BOLD} wrapMode="none" overflow="hidden">
          {title()}
        </text>
      </Row>
      <Show when={modelAgent()}>
        <Row height={1}>
          <text fg={theme.text} wrapMode="none" overflow="hidden">
            {modelAgent()}
          </text>
        </Row>
      </Show>
      <Row height={1}>
        <text fg={theme.textMuted} wrapMode="none" overflow="hidden">
          <span style={{ fg: props.statusLabel.color }}>{props.statusLabel.text}</span>
          <span>{statusRest()}</span>
        </text>
      </Row>
      <Show when={props.diff}>{(d) => <DiffRow diff={d()} />}</Show>
    </box>
  )
}

function Row(props: { height: number; children: JSX.Element }) {
  return (
    <box height={props.height} flexShrink={0} overflow="hidden">
      {props.children}
    </box>
  )
}

function DiffRow(props: { diff: { additions: number; deletions: number; files: number } }) {
  const { theme } = useTheme()
  const showAdds = () => props.diff.additions > 0
  const showDels = () => props.diff.deletions > 0
  if (!showAdds() && !showDels()) return null
  return (
    <Row height={1}>
      <text wrapMode="none" overflow="hidden">
        <Show when={showAdds()}>
          <span style={{ fg: theme.diffAdded }}>+{props.diff.additions}</span>
        </Show>
        <Show when={showAdds() && showDels()}>
          <span> </span>
        </Show>
        <Show when={showDels()}>
          <span style={{ fg: theme.diffRemoved }}>−{props.diff.deletions}</span>
        </Show>
      </text>
    </Row>
  )
}

const PROMPT_MAX_CHARS = 240
const REPLY_MAX_LINES = 12
const REPLY_MAX_CHARS = 800

function Exchange(props: { exchange: { user?: WithParts; assistant?: WithParts } }) {
  const { theme, syntax } = useTheme()
  const userText = createMemo(() =>
    props.exchange.user ? extractMessageText(props.exchange.user.parts, PROMPT_MAX_CHARS) : undefined,
  )
  const assistantMarkdown = createMemo(() =>
    props.exchange.assistant
      ? extractMessageMarkdown(props.exchange.assistant.parts, REPLY_MAX_LINES, REPLY_MAX_CHARS)
      : undefined,
  )

  return (
    <box flexDirection="column" gap={1}>
      <Show when={userText()}>
        <text fg={theme.textMuted} wrapMode="word">
          <span style={{ fg: theme.textMuted }}>› </span>
          {userText()!}
        </text>
      </Show>
      <Show when={assistantMarkdown()}>
        <markdown
          content={assistantMarkdown()!}
          syntaxStyle={syntax()}
          streaming={false}

          tableOptions={{ style: "columns" }}
          conceal={false}
          fg={theme.markdownText}
          bg={theme.backgroundPanel}
        />
      </Show>
      <Show when={!userText() && !assistantMarkdown()}>
        <NonTextHint exchange={props.exchange} />
      </Show>
    </box>
  )
}

function NonTextHint(props: { exchange: { user?: WithParts; assistant?: WithParts } }) {
  const { theme } = useTheme()
  const summary = createMemo(() => {
    const counts: Record<string, number> = {}
    for (const item of [props.exchange.user, props.exchange.assistant]) {
      if (!item) continue
      for (const part of item.parts) {
        counts[part.type] = (counts[part.type] ?? 0) + 1
      }
    }
    return Object.entries(counts)
      .map(([k, n]) => `${n} ${k}`)
      .join(", ")
  })
  return (
    <text fg={theme.textMuted} wrapMode="word">
      <Show when={summary()} fallback="No text content in the latest messages">
        Latest exchange has no text content ({summary()})
      </Show>
    </text>
  )
}
