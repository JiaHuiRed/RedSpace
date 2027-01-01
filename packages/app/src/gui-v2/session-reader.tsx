import type { WorkspaceFocus } from "@redcode-ai/core/util/workspace-focus"
import { workspaceAppearance } from "./workspace-settings-state"
import { HISTORY_MIME, useReaderActions } from "./reader-actions"
import { composerIntent, runDirect, type DirectAction } from "./composer-intent"
import { errorDetail, responseStatus } from "./session-error"
import { describeTurnError } from "./turn-failure"
import { SideDock } from "./side-dock"
import { SideChatEntry, SideSelection } from "./side-chat-entry"
import { quoteGroup } from "./group-chat"
import { SideChatPanel } from "./side-chat"
import { createSideChat, type SideChat } from "./side-chat-store"
import { appendSideChatQuote, sideChatContext, sideChatSelection } from "./side-chat-context"
import { SessionTabDock } from "./session-tab-dock"
import { ComputerAccessory, ComputerContext } from "./computer-use"
import { createSessionVoice, type VoiceRecording } from "./session-voice"
import { onIdentityChanged } from "./account-change"
import { LocalDocumentReferenceContext, SelectedFilePathContext, VoiceContext } from "./desktop-bridge"
import { CODEX_VIDEO_REFERENCE_MIME, supportsMediaClips } from "@redcode-ai/core/util/media-reference"
import type { Command, MessageVersionGroup, OpencodeClient, Part, Provider, Session, TextPart } from "@redcode-ai/sdk/v2/client"
import { imeComposing } from "@redcode-ai/ui/hooks"
import { MarkedProvider } from "@redcode-ai/ui/context/marked"
import {
  createEffect,
  createMemo,
  createSignal,
  createUniqueId,
  For,
  on,
  onCleanup,
  onMount,
  Show,
  useContext,
  untrack,
  type JSX,
} from "solid-js"
import { createStore } from "solid-js/store"
import { buildContextParts } from "@/components/prompt-input/build-request-parts"
import { formatCommentNote } from "@/utils/comment-note"
import { classifyClipboard, normalizePaste } from "@/components/prompt-input/paste"
import { encodeFilePath } from "@/context/file/path"
import type { SearchState, SessionSearchHit } from "@/pages/session/search-scope"
import { submitAcknowledgedChat } from "@/utils/chat-send-ack"
import { compareTime, Identifier } from "@/utils/id"
import { pathKey } from "@/utils/path-key"
import { ReaderReflow } from "./workspace-rail"
import { VisualDeliveries, replyDeliveries } from "./visual-deliveries"
import { VISUAL_PROTOTYPE_REQUEST } from "./webqa-annotation"
import { previewTargetFromLink } from "./deliverable-preview-target"
import { WorkspaceInspector } from "./workspace-split"
import { WorkspacePetContext } from "./workspace-pet"
import { createSoulAssistant } from "./session-soul-assistant"
import type { DesktopLifecycle } from "./desktop-lifecycle"
import type { RegisterHandoff } from "./session-draft"
import type { SessionEventSource } from "./session-event-source"
import { createSessionFeed, type SessionFeed, type SessionFeedRow } from "./session-feed"
import { rewindSuccessor } from "./rewind-window"
import { RewindConfirm, RevisionConfirm, type Revision } from "./rewind-confirm"
import { SessionControls } from "./session-controls"
import { ProjectPanel, WorkspaceFileReview } from "./project-panel"
import { CLIPBOARD_MIME, clipboardText, useIslandClipboard, type ClipboardItem } from "./island-clipboard"
import { commentContext, createReviewDraft, type ReviewAnchor, type ReviewComment } from "./review-comments"
import { ReviewCommentList } from "./review-comment-list"
import { SessionMessageContent, TurnErrorNotice, type SessionMessageActions } from "./session-content"
import { ComposerCompletion, type CompletionItem } from "./composer-completion"
import { activeTrigger, replaceTrigger, type Trigger } from "./composer-triggers"
import { insertSkillText, SkillDeck, type SkillCommand } from "./skill-deck"
import { TurnDeliverablesPanel } from "./turn-deliverables-panel"
import { TurnVerificationPanel } from "./turn-verification-panel"
import { collectTurnChecks } from "./turn-verification"
import { collectTurnDeliverables, type TurnFile } from "./turn-deliverables"
import { projectHtmlPreviewTarget, type HtmlPreviewTarget } from "./html-preview-path"
import { SessionQueue } from "./session-queue"
import { SessionBackground } from "./session-background"
import { SessionRevert, type RevertItem } from "./session-revert"
import { SessionSearch } from "./session-search"
import { SessionTurnRail } from "./session-turn-rail"
import { markSearchPart } from "./reader-search-mark"
import { createReadSlot } from "./reader-requests"
import { readerWindow } from "./reader-window"
import { createReaderTurns, loadReaderProviders, readerTurnEndings } from "./reader-insights"
import { ReaderCapsules, ReaderContextUsage, ReaderTurnStats } from "./reader-insights-view"
import { SessionAgentPicker, SessionModelPicker, type ModelSelection } from "./session-model"
import { companionSelection } from "@redcode-ai/core/util/companion-agent"
import { createSessionQuota } from "./session-quota"
import { checksum } from "@redcode-ai/core/util/encode"
import { sessionView, type SessionViewState } from "./session-view"
import {
  newDraftAttemptKey,
  newDraftFilesKey,
  newDraftKey,
  newDraftTextKey,
  notifyDraftChange,
  onDraftChange,
  readDraftIdentity,
  readParkedDrafts,
  type ParkedDraft,
  readDraftSession,
  readDraftText,
  readDraftWorktree,
  readStoredSend,
  readerDraftKey,
  readerUnconfirmedKey,
  writeDraftFiles,
  writeDraftIdentity,
  writeDraftSession,
  writeDraftText,
  writeDraftWorktree,
  writeStoredSend,
  type DraftSession,
  type StoredSend,
} from "./session-draft"
import { windowSend } from "./draft-storage"
import {
  boundComposerFiles,
  type ComposerFile,
  ComposerFilesButton,
  ComposerFileTray,
  createComposerFiles,
  readComposerFiles,
  type WriteAttachment,
} from "./composer-files"
import { setSessionArchived } from "./session-archive"
import {
  isTypingKey,
  matchesSendShortcut, matchesWorkspaceShortcut, queueOnceKey, shortcutTooltip,
  bindShortcut, findTextKey, nextMatchKey, previousMatchKey, previousTurnKey, nextTurnKey, focusDraftKey,
  shortcutAria,
  shortcutLabel,
  workspaceSendBinding,
} from "./workspace-shortcuts"
import { guiV2Locale, t } from "./strings"
import { DailyFiles } from "./daily-files"
import { DailyGreeting } from "./daily-controls"
import { sessionStarters } from "./session-starters"
import { deferSuggestion } from "@redcode-ai/core/composer-suggestion-policy"
import { acceptHint, createComposerNextStep, failureSuggestion, suggestionMode } from "./composer-next-step"
import { ReminderReceipts } from "./reminder-receipt"
import { OfficeProgress } from "./office-progress"
import { SessionRecovery } from "./session-recovery"
import "./session-reader.css"

export type SessionReaderProps = {
  desktop?: DesktopLifecycle
  registerHandoff?: RegisterHandoff
  client: OpencodeClient
  directory: string
  // 新建草稿没有会话 ID；真实首发送才创建会话。`new` 是路由占位，不能当 sessionID 使用。
  sessionID?: string
  session?: Session
  companionName?: string
  companionAvatar?: string
  dailyHistory?: (avatar?: string) => JSX.Element
  compact?: boolean
  homeContext?: () => JSX.Element
  titleRow?: HTMLElement
  serverKey: string
  mode?: "code" | "chat"
  writeAttachment?: WriteAttachment
  onUnauthorized?: () => void
  // 分叉会新建会话；导航由宿主决定，reader 不直接改 hash。
  eventSource?: SessionEventSource
  onOpenSession?: (session: Session) => void
  onTitleChange?: (id: string, title: string) => void
  // 会话行身份：prompt_async 不会从 session 继承 agent（服务端落到 default agent），
  // 已有身份由宿主传回来，Chat 不沿用全局 Code 默认角色。
  agent?: string
  model?: ModelSelection
  variant?: string
  soul?: string
  draft?: SessionDraftContext
}

export type SessionDraftContext = {
  mode: "code" | "chat"
  ownerID: string
  directory: string
  // 首发时先在这个项目下新建工作树，会话建在新目录里；草稿桶仍按原目录分桶。
  createWorktree?: boolean
  // 首条消息确认后再交给宿主导航；草稿组件不直接改 hash，避免导航竞态。
  onCreated: (session: DraftSession) => void
  // 宿主判断当前路由是否仍是这份草稿；用户已切走时不搬动下一稿、不导航。
  isCurrent?: () => boolean
}

type SendAttempt = Omit<StoredSend, "status"> & { focus?: WorkspaceFocus }
type SendSelection = { model?: ModelSelection; variant?: string; agent?: string; delivery?: "steer" | "queue" }

// 等附件落盘后再收尾时保留当时的持久身份，附件写完再复核一次写权限。
type PendingDraftRoute = { target: DraftSession; attempt: SendAttempt }

// 旧发送被明确放弃或同桶已开始下一次发送后，迟到的 create/get 结果只能留在原命令里。
const ATTEMPT_ABANDONED = Symbol("draft-attempt-abandoned")

const AT_BOTTOM_PX = 24
const TURN_RAIL_MIN_WIDTH = 1560
// 滚动停下这么久后记一次锚行；卸载前再补一次。
const ANCHOR_MS = 150
// 一次性发送对应的本地键由 session-draft 统一构造，V1 导入读取同一份形状。
export type UnconfirmedSend = StoredSend
export { readerDraftKey, readerUnconfirmedKey }

// 两套键（已有会话 / 新建草稿）共用同一个磁盘形状，避免刷新对账出现第二种解析。
const readUnconfirmed = readStoredSend
const writeUnconfirmed = writeStoredSend
const readDraft = readDraftText
const writeDraft = writeDraftText

// 204 后的读取失败和 408 都不能证明后台没在执行。
function rejectedSend(postAccepted: boolean, status: number | undefined) {
  return !postAccepted && status !== undefined && status >= 400 && status < 500 && status !== 408
}

function sameAttempt(current: SendAttempt | undefined, attempt: SendAttempt) {
  return current?.messageID === attempt.messageID && current.partID === attempt.partID
}

// Receipt of the exact submitted text (or first file on a file-only message) proves
// this command reached the session. It is not a receipt for model execution.
function receipt(part: Part, sessionID: string, attempt: SendAttempt) {
  if (part.sessionID !== sessionID || part.messageID !== attempt.messageID || part.id !== attempt.partID) return false
  if (attempt.voice) return part.type === "file" && part.mime === "audio/wav" && part.filename === "voice.wav"
  if (attempt.text.trim()) return part.type === "text" && part.text === attempt.text
  if (attempt.files?.length) return part.type === "file" && part.filename === attempt.files[0]?.filename
  const note = attempt.comments?.[0]
  return !!note && part.type === "text" && part.text === formatCommentNote(commentContext(note))
}

async function messageExists(
  client: OpencodeClient,
  directory: string,
  sessionID: string,
  attempt: SendAttempt,
  signal?: AbortSignal,
) {
  const result = await client.session.message(
    { directory, sessionID, messageID: attempt.messageID, view: "display", attachments: "reference" },
    signal ? { throwOnError: false, signal } : { throwOnError: false },
  )
  if (result.data) {
    if (result.data.info.role !== "user" || result.data.info.id !== attempt.messageID) return false
    return result.data.parts.some((part) => receipt(part, sessionID, attempt))
  }
  if (result.response.status === 404) return false
  throw result.error
}

// 新建草稿没有会话数据面：空 feed 只提供“就绪 + 0 行”的既有投影，不创建 SSE 或读取。
const EMPTY_FEED: SessionFeed = {
  rows: [],
  status: "ready",
  more: false,
  loadingOlder: false,
  newer: false,
  lastError: undefined,
  loadOlder: async () => {},
  loadLatest: async () => {},
  loadAround: async () => false,
  retry: () => {},
  subscribe: () => () => {},
}

function draftSessionOf(session: Session): DraftSession {
  return {
    id: session.id,
    directory: session.directory,
    projectID: session.projectID,
    mode: session.mode === "chat" ? "chat" : "code",
    ...(typeof session.companionID === "string" ? { companionID: session.companionID } : {}),
    ...(typeof session.soul === "string" ? { soul: session.soul } : {}),
  }
}

// exact folder 是必要非充分：还要同项目/伙伴、根会话、未归档，避免把别的项目
// 或子代理会话当成这次首发的结果。directory 是会话应落在的目录：新建工作树时是新目录。
function draftSessionBelongs(session: Session, draft: SessionDraftContext, directory = draft.directory) {
  if (session.parentID) return false
  if (session.time?.archived != null) return false
  if (pathKey(session.directory) !== pathKey(directory)) return false
  if (draft.mode === "chat") return session.mode === "chat" && session.companionID === draft.ownerID
  return session.mode !== "chat" && session.projectID === draft.ownerID
}

// 桶里的 prepared 必须仍属于本桶的 mode/owner/directory，坏记录不能把发送带到别的工作区。
// 首发新建了工作树时，prepared 落在桶里记下的新目录，同样算本桶。
function preparedForBucket(bucket: string | undefined, draft: SessionDraftContext) {
  if (!bucket) return
  const stored = readDraftSession(bucket)
  if (!stored) return
  const worktree = readDraftWorktree(bucket)
  const same = (directory: string) => pathKey(directory) === pathKey(stored.directory)
  if (!same(draft.directory) && !(worktree && same(worktree))) return
  if (stored.mode !== draft.mode) return
  if (draft.mode === "chat" && stored.companionID !== draft.ownerID) return
  if (draft.mode === "code" && stored.projectID !== draft.ownerID) return
  return stored
}

function sendParts(attempt: SendAttempt, directory: string, wav?: string) {
  const metadata = attempt.focus && { workspace_focus: attempt.focus }
  return [
    ...(wav ? [{ id: attempt.partID, type: "file" as const, mime: "audio/wav", filename: "voice.wav", url: wav }] : []),
    ...(attempt.text.trim()
      ? [{ id: attempt.partID, type: "text" as const, text: attempt.text, ...(metadata && { metadata }) }]
      : metadata ? [{ type: "text" as const, text: "", synthetic: true, ignored: true, metadata }] : []),
    ...buildContextParts((attempt.comments ?? []).map(commentContext), directory),
    // 桌面附件有 .attachments 路径，服务端按 file:// 读；Web 附件带着 data URL，
    // 服务端 prompt 已有 data: 分支（text/plain 解码成合成文本，其余交给 provider）。
    ...(attempt.files ?? []).flatMap((file) => {
      const url = file.path ? `file://${encodeFilePath(file.path)}` : file.dataUrl
      if (!url) return []
      return [{ id: file.id, type: "file" as const, mime: file.mime, filename: file.filename, url }]
    }),
  ]
}

type Anchor = { id: string; contentTop: number }

// A hidden Electron window may not paint another frame. Leaving the reader must still release the pending jump.
const nextFrame = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) return resolve()
    const finish = () => {
      signal.removeEventListener("abort", cancel)
      resolve()
    }
    const cancel = () => {
      cancelAnimationFrame(frame)
      finish()
    }
    const frame = requestAnimationFrame(finish)
    signal.addEventListener("abort", cancel, { once: true })
  })

function ArchivedSessionBar(props: {
  client: OpencodeClient
  session: Session
  onRestore: (session: Session) => void
  onUnauthorized?: () => void
}) {
  const [state, setState] = createSignal<"ready" | "saving" | "error">("ready")
  const controller = new AbortController()
  onCleanup(() => controller.abort())
  async function restore() {
    if (state() === "saving") return
    setState("saving")
    try {
      const row = await setSessionArchived(props.client, props.session, false, controller.signal)
      if (!controller.signal.aborted) props.onRestore(row)
    } catch (error) {
      if (controller.signal.aborted) return
      if (responseStatus(error) === 401 && props.onUnauthorized) return props.onUnauthorized()
      setState("error")
    }
  }
  return (
    <div class="session-reader-archive" data-slot="archived-session">
      <span>{t("reader.archived")}</span>
      <Show when={state() === "error"}>
        <span role="alert">{t("reader.restoreFailed")}</span>
      </Show>
      <button type="button" class="gui-v2-button" disabled={state() === "saving"} onClick={() => void restore()}>
        {t("reader.restore")}
      </button>
    </div>
  )
}

export function SessionReader(props: SessionReaderProps) {
  // 阅读意图、锚行与展开状态存在组件外：离开再回来时恢复（审计 F02）。新建草稿没有历史，不记。
  const view =
    props.draft || !props.sessionID ? undefined : sessionView(props.serverKey, props.directory, props.sessionID)
  // 视口只由这里滚动：stick=true 表示跟尾部；用户上翻后变为 false，流式增长不拉回。
  // feed 只读取这个既有意图：满窗读历史时保住已有行，标 newer，等显式回底再换尾窗。
  let stick = view?.follow ?? true
  // 上次离开时在读历史：首屏就绪后把保存的锚行放回原偏移。用户滚动或「回最新」会取消它。
  let restoreTarget = stick ? undefined : view?.anchor
  const locations = createReadSlot()
  let searchMark: ReturnType<typeof markSearchPart>
  // 桌面侧栏显式开合时，由 rail 持有回调；没有 Provider 时不注册任何观察。
  const dock = useContext(SideDock)
  const adjacentWorkspace = () => props.compact && props.dailyHistory ? dock?.focus() : undefined
  const reflow = useContext(ReaderReflow)
  const sessionTabDock = useContext(SessionTabDock)
  const inspector = useContext(WorkspaceInspector)
  const readerActions = useReaderActions()
  const searchHost = createMemo(() => props.dailyHistory ? props.titleRow : undefined)
  const [searchRequest, setSearchRequest] = createSignal<{ query?: string; fill?: boolean }>()
  let matches: SearchState | undefined
  let matchPosition = -1
  function rememberMatches(page: SearchState | undefined) {
    if (matches !== page) matchPosition = -1
    matches = page
  }
  const localPet = useContext(WorkspacePetContext)?.baby
  function submitOptions(signal: AbortSignal, attempt: SendAttempt, voiceRoute?: string) {
    // The composer has already handed off its files. Use the submitted snapshot, not the next draft.
    const video = attempt.files?.some((file) => file.mime === CODEX_VIDEO_REFERENCE_MIME) && attachments.localMedia()
    return {
      signal,
      throwOnError: true as const,
      ...((localPet || video || voiceRoute) && ["desktop:local", "sidecar"].includes(props.serverKey)
        ? { headers: { "x-redspace-input": "desktop", ...(voiceRoute && { "x-redspace-voice": voiceRoute }) } }
        : {}),
    }
  }
  const fileReview = useContext(WorkspaceFileReview)
  const islandClipboard = useIslandClipboard()
  const [reviewFocus, setReviewFocus] = createSignal<ReviewAnchor>()
  const soulAssistant = createSoulAssistant(
    () => props.client,
    () => props.soul,
    () => props,
    () => props.mode === "code" && !props.draft,
  )
  const assistant = createMemo(() => {
    if (props.companionName) return { name: props.companionName, src: props.companionAvatar }
    return soulAssistant()
  })
  // 新建草稿在首条消息确认前没有会话：不建 feed、不读历史，只沿用一个空的 ready 投影。
  const liveSessionID = props.draft ? undefined : props.sessionID
  const feed: SessionFeed = liveSessionID
    ? createSessionFeed(props.client, props.directory, liveSessionID, {
        source: props.eventSource,
        following: () => stick,
        anchor: () => view?.anchor?.id,
        networkGeneration: () => props.desktop?.networkGeneration,
        cache: { server: props.serverKey, revision: props.session?.time.updated },
      })
    : EMPTY_FEED
  const quota = createSessionQuota(props.client, props.directory, feed)
  const bridge = useContext(VoiceContext)
  const voiceChat = !!bridge && props.mode === "chat" && ["desktop:local", "sidecar"].includes(props.serverKey)
  const [turnProviders, setTurnProviders] = createSignal<Provider[]>()
  onMount(() => {
    if (!liveSessionID && !voiceChat) return
    let current: ReturnType<typeof loadReaderProviders>
    const refresh = (force = false) => {
      setTurnProviders(undefined)
      const request = current = loadReaderProviders(props.client, props.directory, force)
      void request.then((value) => {
        if (!disposed && request === current) setTurnProviders(value)
      })
    }
    refresh()
    if (!voiceChat) return
    const reload = () => refresh(true)
    onCleanup(onIdentityChanged(reload))
    window.addEventListener("gui-v2:catalog-changed", reload)
    onCleanup(() => {
      window.removeEventListener("gui-v2:catalog-changed", reload)
    })
  })
  const turns = createReaderTurns(() => feed.rows)
  const outlineTail = createMemo<string | undefined>((previous) => {
    if (feed.newer) return previous
    const tail = turns().at(-1)
    // The dock previews replies too. Refresh on completion, not on each streamed token.
    if (props.compact && tail?.complete) return tail.assistants.at(-1)?.id
    return tail?.user.id ?? previous
  })
  const [outlineBranch, setOutlineBranch] = createSignal(0)
  const [railFits, setRailFits] = createSignal(false)
  const [dockFits, setDockFits] = createSignal<boolean>()
  // 版本与目录都可能遍历整段历史。先拿到首屏和尾部消息 ID，避免用空版本先查一次目录。
  const navigationReady = () => feed.status === "ready"
  const endings = createMemo(() => readerTurnEndings(turns()))
  const compactSteps = createMemo(() => {
    const ids = new Set<string>()
    if (workspaceAppearance().detailedUsage) return ids
    for (const turn of endings().values()) {
      if (!turn.model || turn.assistants.some((step) => step.error || step.modelID !== turn.model!.modelID ||
        step.providerID !== turn.model!.providerID || step.variant !== turn.model!.variant)) continue
      for (const step of turn.assistants) ids.add(step.id)
    }
    return ids
  })
  const latestEnding = createMemo(() => feed.newer ? undefined : [...endings().keys()].at(-1))
  // 轮次工件与技能面板都只看已加载窗口：不另拉历史，也不依赖 V1 的全局 store。
  const feedParts = createMemo(() => new Map(feed.rows.map((row) => [row.info.id, row.parts] as const)))
  const loadedSkills = () => {
    const names = new Set<string>()
    for (const row of feed.rows) {
      if (row.info.role !== "assistant") continue
      for (const part of row.parts) {
        if (part.type !== "tool" || part.tool !== "skill" || part.state.status !== "completed") continue
        const name = part.state.metadata.name
        if (typeof name === "string" && name.trim()) names.add(name)
      }
    }
    return [...names]
  }
  const [latestSession, setLatestSession] = createSignal(props.session)
  const archived = createMemo(() => latestSession()?.time?.archived != null)
  if (liveSessionID)
    onCleanup(
      feed.subscribe((event) => {
        if (event.type === "message.branches.switched") {
          if (event.properties.sessionID !== liveSessionID) return
          void refreshBranch()
          void loadVersions()
          return
        }
        if (event.type !== "session.updated") return
        const { info } = event.properties
        if (info.id !== liveSessionID) return
        if (info.title) props.onTitleChange?.(info.id, info.title)
        if (props.session) setLatestSession(info)
      }),
    )
  // 新建草稿按 server + mode + owner + 精确目录分桶；已有会话仍按 server + 目录 + 会话分桶，
  // 两套键不共享，因此旧会话草稿与同目录新草稿不会互相覆盖。
  const bucket = props.draft
    ? newDraftKey(props.serverKey, props.draft.mode, props.draft.ownerID, props.draft.directory)
    : undefined
  const draftKey = liveSessionID
    ? readerDraftKey(props.serverKey, props.directory, liveSessionID)
    : newDraftTextKey(bucket!)
  const unconfirmedKey = liveSessionID
    ? readerUnconfirmedKey(props.serverKey, props.directory, liveSessionID)
    : newDraftAttemptKey(bucket!)
  const changeKey = bucket ?? unconfirmedKey
  const attachmentsKey = liveSessionID ? `${draftKey}:files` : newDraftFilesKey(bucket!)
  const notes =
    liveSessionID && !props.compact
      ? createReviewDraft(`${draftKey}:comments`, (query, signal) =>
          props.client.find
            .files({ directory: props.directory, query, dirs: "true", limit: 10 }, { signal, throwOnError: true })
            .then((result) => result.data),
          props.client,
        )
      : undefined
  createEffect(() => {
    if (!liveSessionID || !notes || !fileReview || archived()) return
    onCleanup(fileReview.register(liveSessionID, notes))
  })
  const hasNotes = () => !!notes?.items().length
  const initialDraft = readDraft(draftKey)
  const attachments = createComposerFiles({
    workspace: props.session?.workspaceID,
    directory: props.directory,
    storageKey: attachmentsKey,
    draftKey,
    writeAttachment: props.session?.workspaceID ? undefined : props.writeAttachment,
    localDocumentReferences: props.session?.workspaceID ? undefined : useContext(LocalDocumentReferenceContext),
    code: () => !props.session?.parentID,
    codexVideoModel: () => {
      if ((props.mode ?? props.session?.mode) === "chat" || props.session?.companionID) return false
      const model = identity().model
      return model?.providerID === "openai" && model.modelID === "gpt-6.3-astra"
    },
    pathForSelectedFile: props.session?.workspaceID ? undefined : useContext(SelectedFilePathContext),
    client: props.client,
  })

  const clipboardAvailable = () => !disposed && !!draftElement && !archived() && !sending() && !attachments.busy() && !pendingRoute()
  async function insertClipboard(items: readonly ClipboardItem[]) {
    if (!clipboardAvailable()) return false
    const version = draftVersion
    const files = items.flatMap((item) => item.file ? [item.file] : [])
    if (files.length) {
      await attachments.add(files)
      if (disposed || draftVersion !== version || attachments.error() || !draftElement || archived() || pendingRoute()) return false
    }
    const text = clipboardText(items)
    if (text && draftElement) {
      const next = [draftElement.value.trimEnd(), text].filter(Boolean).join("\n\n")
      setCompletion(undefined)
      draftElement.value = next
      draftElement.setSelectionRange(next.length, next.length)
      draftVersion++
      setHasText(true)
      scheduleDraft(next)
      flushDraft()
    }
    draftElement?.focus({ preventScroll: true })
    return true
  }
  createEffect(() => {
    if (!props.compact && islandClipboard) onCleanup(islandClipboard.register({ available: clipboardAvailable, insert: insertClipboard }))
  })
  let clipboardLocation: string | undefined
  createEffect(() => {
    const source = islandClipboard?.state.sourceTarget
    if (!source || source.token === clipboardLocation || source.sessionID !== liveSessionID ||
      source.workspace !== props.session?.workspaceID ||
      (source.directory && pathKey(source.directory) !== pathKey(props.directory)) || feed.status !== "ready") return
    if (source.path && source.revision && source.revision !== "file" && notes && !archived()) {
      const line = source.line ?? 1
      setReviewFocus({ path: source.path, source: source.revision, side: source.side ?? "additions", start: line, end: line, preview: source.preview ?? "", patchRow: source.patchRow })
      islandClipboard?.located(source.token)
      return
    }
    if (!source.messageID || source.path) return
    clipboardLocation = source.token
    void jumpToTurn(source.messageID).finally(() => islandClipboard?.located(source.token))
  })

  const [visualPrototypeTurn, setVisualPrototypeTurn] = createSignal<string>()
  createEffect(() => {
    if (props.compact || !liveSessionID || archived() || !inspector?.registerVisualDraft) return
    onCleanup(inspector.registerVisualDraft({ directory: props.directory, sessionID: liveSessionID }, (note) => {
      if (!draftElement || attachments.busy() || pendingRoute()) return false
      const next = [draftElement.value.trimEnd(), note.text].filter(Boolean).join("\n\n")
      setCompletion(undefined)
      draftElement.value = next
      draftElement.setSelectionRange(next.length, next.length)
      draftVersion++
      setHasText(true)
      scheduleDraft(next)
      if ("file" in note) void attachments.add([note.file])
      draftElement.focus({ preventScroll: true })
      return true
    }, () => feed.rows))
  })

  let viewport: HTMLDivElement | undefined
  let content: HTMLDivElement | undefined
  let rowList: HTMLDivElement | undefined
  const rowWindow = readerWindow(
    () => feed.rows,
    (row) => row.info.id,
    () => stick && !!feed.preview,
  )
  let windowFrame: number | undefined
  let rowListWidth = 0
  if (liveSessionID) onCleanup(feed.subscribe((event) => {
    const part = event.type === "message.part.updated" ? event.properties.part :
      event.type === "message.part.delta" || event.type === "message.part.removed" ? event.properties : undefined
    if (part?.sessionID === liveSessionID) rowWindow.invalidateRow(part.messageID)
  }))
  // A turn jump owns a row ID, not a provisional scrollTop clamped by estimated spacers.
  let turnAnchor: string | undefined

  function alignTurnAnchor() {
    const element = viewport
    const top = turnAnchor ? rowWindow.top(turnAnchor) : undefined
    if (!element?.clientHeight || !turnAnchor || top === undefined) return false
    // Materialize around the target first, independent of where the browser clamped the viewport.
    rowWindow.refresh(top, element.clientHeight)
    const row = findRow(turnAnchor)
    if (!row) return false
    const offset = row.getBoundingClientRect().top - element.getBoundingClientRect().top
    if (Math.abs(offset) > 1) element.scrollTop += offset
    lastTop = element.scrollTop
    return true
  }

  function refreshWindow(preserve = true) {
    const element = viewport
    const list = rowList
    if (!element?.clientHeight || !list || props.desktop?.displayActive === false) return
    if (turnAnchor && preserve) {
      if (alignTurnAnchor()) return
      turnAnchor = undefined
    }
    const base = element.getBoundingClientRect().top
    const anchor = !stick && preserve ? visibleAnchor() : undefined
    const previousTop = element.scrollTop
    // 跳转后锚点上方可能仍有未测高的行：raw scrollTop 映射到估算索引会漂移。窗口必须把阅读
    // 锚点所在行留在挂载范围，否则补偿失去节点，刚定位的搜索标记也会被当成离屏内容清掉。
    rowWindow.refresh(base - list.getBoundingClientRect().top, element.clientHeight, anchor?.id)
    if (searchMark?.part.isConnected) searchMark.refresh()
    else if (searchMark) clearSearchMark()
    if (!anchor?.node.isConnected) return
    const desired = anchor.contentTop - previousTop
    const delta = anchor.node.getBoundingClientRect().top - base - desired
    if (Math.abs(delta) < 1) return
    element.scrollTop += delta
    lastTop = element.scrollTop
  }

  function scheduleWindow() {
    if (windowFrame !== undefined) return
    windowFrame = requestAnimationFrame(() => {
      windowFrame = undefined
      if (!disposed && !prepending) refreshWindow()
    })
  }

  // Locate loaded but unmounted messages by stable ID, then mount the destination before opening a tool.
  function mountRow(id: string, offset = 0) {
    const element = viewport
    const list = rowList
    const top = rowWindow.top(id)
    if (!element || !list || top === undefined) return
    if (!findRow(id)) {
      element.scrollTop += list.getBoundingClientRect().top - element.getBoundingClientRect().top + top - offset
      lastTop = element.scrollTop
      refreshWindow(false)
    }
    return findRow(id)
  }
  let draft = initialDraft
  let draftDirty = false
  let draftTimer: ReturnType<typeof setTimeout> | undefined
  const [stuck, setStuck] = createSignal(stick)
  const [latestFailed, setLatestFailed] = createSignal(false)
  const [missingPassage, setMissingPassage] = createSignal(false)
  let retryBranch = false
  let firstReady = false
  let previewReady = false
  let autoFocused = false
  let lastTop = 0
  let disposed = false
  let anchorTimer: ReturnType<typeof setTimeout> | undefined
  let settledAnchor: { node: HTMLElement; offset: number } | undefined
  let prepending = false
  // A newer navigation owns the viewport, including when it targets a row already on screen.
  let readGeneration = 0
  let followFrame: number | undefined
  let keepTailAfterSend = false

  // 发送态与草稿版本分开：确认期间继续输入的新草稿不能被迟到的受理结果清掉。
  const [sending, setSending] = createSignal(false)
  const [sendError, setSendError] = createSignal<string | null>(null)
  const sessionError = createMemo(() => {
    const live = feed.lastError
    if (!live?.failure || !stuck() || feed.newer || feed.preview) return live
    // The same failure can arrive on both SSE and the saved assistant row.
    // Keep the banner when reading history, not twice at the live edge.
    const last = feed.rows.at(-1)?.info
    if (last?.role === "assistant" && last.error && describeTurnError(last.error).message === live.message) return
    return live
  })
  const [action, setAction] = createStore({
    prefix: /^[!/]/.test(initialDraft) ? initialDraft : "",
    literal: false,
    review: false,
    queued: false,
    undo: undefined as { text: string; literal: boolean } | undefined,
    failed: false,
  })
  const [hasText, setHasText] = createSignal(initialDraft.trim().length > 0)
  // 新建草稿把非默认的模型/effort/agent 存在本机草稿桶；离开/刷新后恢复，再用于首次发送。
  const storedIdentity = props.draft && bucket ? readDraftIdentity(bucket) : undefined
  let restoreModelForSend: (() => Promise<void>) | undefined
  const [identity, setIdentity] = createSignal<{ model?: ModelSelection; variant?: string }>({
    model: props.draft ? (storedIdentity?.model ?? props.model) : props.model,
    variant: props.draft ? (storedIdentity?.variant ?? props.variant) : props.variant,
  })
  const computer = useContext(ComputerContext)
  const sideMode = props.mode ?? props.draft?.mode ?? (props.session?.mode === "chat" ? "chat" : "code")
  const companion = sideMode === "chat" && !props.session?.parentID
  const selectedAgent = liveSessionID && !props.compact ? computer?.restoredAgent(liveSessionID, props.agent) : undefined
  const [role, setRole] = createSignal(
    (props.draft ? storedIdentity?.agent : selectedAgent) ?? props.agent ?? (props.mode === "code" ? "redmind" : undefined),
  )
  const agent = () => companion ? companionSelection(role()) : role()
  // 已创建但首条消息尚未确认的会话：失败/未知后重试复用它，不另建一条空会话。
  const storedSession = props.draft ? preparedForBucket(bucket, props.draft) : undefined
  const [prepared, setPrepared] = createSignal<DraftSession | undefined>(storedSession)
  const [keptDestination, setKeptDestination] = createSignal<DraftSession>()
  // 首条消息已确认但下一稿还在上传：等上传落盘再搬进目标会话，避免转路由时丢文件。
  const [pendingRoute, setPendingRoute] = createSignal<PendingDraftRoute | undefined>()
  const [running, setRunning] = createSignal(false)
  // One clock for the visible live message and its thinking blocks; history uses recorded timestamps.
  const liveTimedMessage = createMemo(() => {
    if (!running() || feed.newer) return
    const message = feed.rows.findLast((row) => row.info.role === "assistant")?.info
    if (message?.role === "assistant" && message.time.completed === undefined) return message.id
  })
  const [timingNow, setTimingNow] = createSignal(Date.now())
  createEffect(on(liveTimedMessage, (id) => {
    if (!id) return
    setTimingNow(Date.now())
    const timer = setInterval(() => setTimingNow(Date.now()), 1_000)
    onCleanup(() => clearInterval(timer))
  }))
  const [stopTarget, setStopTarget] = createSignal<HTMLDivElement>()
  const [interrupting, setInterrupting] = createSignal(false)
  const [stopping, setStopping] = createSignal(false)
  // 唯一未确认项；存在时禁止下一次发送直接覆盖，必须先取回或明确放弃。
  const parkedKey = draftKey + ":parked"
  let parkedRaw = readDraft(parkedKey)
  const [parked, setParked] = createSignal(readParkedDrafts(parkedRaw, props.directory))
  const [unconfirmed, setUnconfirmed] = createSignal<UnconfirmedSend | undefined>(
    readUnconfirmed(unconfirmedKey, props.directory),
  )
  let draftElement: HTMLTextAreaElement | undefined
  const [composing, setComposing] = createSignal(false)
  let inFlight = false
  let draftVersion = 0
  const hasPayload = () => hasText() || attachments.files().length > 0 || hasNotes()
  const sendable = () =>
    !composing() && !archived() && !attachments.busy() && !pendingRoute() && hasPayload() && attachments.canSubmit()
  const primaryStop = () => running() && !sending() && !hasPayload()
  const latestVisible = () => !stuck() && hasRows() && !latestFailed()

  function atBottom(element: HTMLDivElement, tolerance = AT_BOTTOM_PX) {
    return element.scrollHeight - element.scrollTop - element.clientHeight <= tolerance
  }

  function followNow() {
    const element = viewport
    if (!element || !stick || props.desktop?.displayActive === false) return
    element.scrollTop = element.scrollHeight
    // scrollHeight 已完成布局。先补齐新行的高度，避免按估算位置卸掉视口内的长消息再重建。
    rowWindow.measure()
    refreshWindow(false)
    // Mounting estimated tail rows can resize or clamp the viewport synchronously.
    element.scrollTop = element.scrollHeight
    lastTop = element.scrollTop
  }

  // 唯一的贴底调度器：一次布局后校正，不做多层 rAF 嵌套。
  function scheduleFollow() {
    if (followFrame !== undefined || props.desktop?.displayActive === false) return
    followFrame = requestAnimationFrame(() => {
      followFrame = undefined
      if (disposed) return
      followNow()
    })
  }

  // 跟随意图的唯一写入口：视口变量、按钮状态与组件外的视图状态一起更新。
  function setFollowing(next: boolean) {
    if (next) turnAnchor = undefined
    stick = next
    if (view) view.follow = next
    if (stuck() !== next) setStuck(next)
  }

  function followLatest() {
    setFollowing(true)
    // 一个同步贴底 + 一次布局后校正；没有嵌套 rAF。
    followNow()
    scheduleFollow()
  }

  function keepFollowingOnSend() {
    if (!stick) return
    // Clicking Send can move the transcript while the composer and queue reflow.
    // Only a new interaction with the transcript can end follow in this case.
    keepTailAfterSend = true
    scheduleFollow()
  }

  function onScroll() {
    const element = viewport
    if (!element || props.desktop?.displayActive === false) return
    if (turnAnchor) {
      // Resize/clamp events after a jump are not an intent to resume following the tail.
      scheduleWindow()
      return
    }
    const top = element.scrollTop
    if (Math.abs(top - lastTop) > 1) settledAnchor = undefined
    if (!locations.active) {
      if (top < lastTop - 2) {
        // A shorter fold or a larger viewport can clamp scrollTop to a lower
        // maximum. That is still the tail, not a user scrolling into history.
        // Use only a rounding pixel here so a small intentional upward scroll still detaches.
        if (stick && !atBottom(element, 1)) {
          if (keepTailAfterSend) scheduleFollow()
          else setFollowing(false)
        }
      } else if (!stick && !feed.newer && atBottom(element)) {
        setFollowing(true)
        // A natural scroll that re-enters the tail tolerance must settle at the actual bottom.
        scheduleFollow()
      }
    }
    lastTop = top
    refreshWindow()
    scheduleAnchor()
  }

  function visibleAnchor() {
    const element = viewport
    if (!element) return
    const base = element.getBoundingClientRect().top
    const scrollTop = element.scrollTop
    for (const row of element.querySelectorAll<HTMLElement>('[data-slot="row"]')) {
      const rect = row.getBoundingClientRect()
      if (rect.bottom <= base + 1) continue
      if (rect.top >= base + element.clientHeight && element.clientHeight > 0) break
      const id = row.dataset.rowId
      if (!id) continue
      const offset = rect.top - base
      // Keep the original target across reflows. A half-pixel scrollTop delta can
      // round up in both directions, moving the same row a pixel per panel toggle.
      const targetOffset = settledAnchor?.node === row && Math.abs(settledAnchor.offset - offset) < 1
        ? settledAnchor.offset
        : offset
      return { id, node: row, contentTop: offset + scrollTop, targetOffset }
    }
  }

  function anchorRow(): Anchor | undefined {
    const anchor = visibleAnchor()
    return anchor ? { id: anchor.id, contentTop: anchor.contentTop } : undefined
  }

  function findRow(id: string) {
    if (!rowList) return
    const rows = rowList.querySelectorAll<HTMLElement>(':scope > .session-reader-window-item > [data-slot="row"]')
    return Array.from(rows).find((row) => row.dataset.rowId === id)
  }

  function clearSearchMark() {
    searchMark?.clear()
    searchMark = undefined
  }

  function onReaderInput() {
    setMissingPassage(false)
    keepTailAfterSend = false
    restoreTarget = undefined
    if (turnAnchor) {
      turnAnchor = undefined
      settledAnchor = undefined
    }
    locations.abort()
  }

  function beginNavigation() {
    onReaderInput()
    clearSearchMark()
    settledAnchor = undefined
    return ++readGeneration
  }

  function beginLocate(options?: { requested?: AbortSignal; preview?: boolean }) {
    if (!options?.preview) beginNavigation()
    const run = locations.begin(options?.requested)
    return {
      signal: run.signal,
      finish() {
        if (run.end()) rememberAnchor()
      },
    }
  }

  function openPart(row: HTMLElement, id: string) {
    // Search only the reader's own parts and disclosures, never similarly named markup inside Markdown.
    const part = [...row.querySelectorAll<HTMLElement>(
      ":scope > .session-reader-row-body > [data-part-id], " +
      ":scope > .session-reader-row-body > .session-reader-tool-group > .session-reader-tool-items > [data-part-id]",
    )].find((el) => el.dataset.partId === id)
    if (part?.dataset.slot === "tool") {
      const group = part.parentElement?.parentElement
      group?.querySelector<HTMLButtonElement>(':scope > [data-action="toggle-tool-group"][aria-expanded="false"]')?.click()
      part.querySelector<HTMLButtonElement>(':scope > .gui-v2-tool-head > button[aria-expanded="false"]')?.click()
    }
    return part
  }

  async function readRow(messageID: string, signal: AbortSignal, offset = 0) {
    // Even an already-loaded destination supersedes an in-flight return to the tail.
    if (await feed.loadAround(messageID, signal)) {
      if (!signal.aborted && !disposed) return mountRow(messageID, offset)
    }
  }

  async function locateSearchHit(hit: SessionSearchHit, query: string, requested: AbortSignal) {
    if (requested.aborted || !viewport || hit.sessionID !== liveSessionID) return false
    const run = beginLocate({ requested })
    const { signal } = run
    try {
      const row = await readRow(hit.messageID, signal)
      signal.throwIfAborted()
      if (!row) return false
      setFollowing(false)
      const part = openPart(row, hit.partID)
      if (!part) return false
      // The virtual row and any tool fold have mounted; let Markdown commit its text before matching.
      await nextFrame(signal)
      signal.throwIfAborted()
      if (disposed || !part.isConnected) return false
      searchMark = markSearchPart(part, query)
      if (matches?.q === query) matchPosition = matches.hits.indexOf(hit)
      if (!searchMark) return false
      const rect = searchMark.range.getClientRects()[0] ?? part.getBoundingClientRect()
      // Leave some of the original context above the hit, including the tool's header where it fits.
      viewport.scrollTop += rect.top - viewport.getBoundingClientRect().top - Math.min(160, viewport.clientHeight / 3)
      const pre = searchMark.range.startContainer.parentElement?.closest("pre")
      if (pre && pre.scrollWidth > pre.clientWidth) {
        const bounds = pre.getBoundingClientRect()
        if (rect.left < bounds.left || rect.right > bounds.right) pre.scrollLeft += rect.left - bounds.left - 8
      }
      lastTop = viewport.scrollTop
      // Mounting the overscan above this point can change the spacer height. Keep the
      // visible anchor we just scrolled to, as when jumping from the turn outline.
      refreshWindow()
      return true
    } finally {
      run.finish()
    }
  }

  function scrollToRow(row: HTMLElement, partID?: string) {
    if (!viewport) return
    const target = (partID && openPart(row, partID)) || row
    viewport.scrollTop += target.getBoundingClientRect().top - viewport.getBoundingClientRect().top
    lastTop = viewport.scrollTop
    refreshWindow()
  }

  function jumpToRow(messageID: string, partID?: string) {
    if (!viewport || rowWindow.top(messageID) === undefined) return
    beginNavigation()
    setFollowing(false)
    const row = mountRow(messageID)
    if (!row) return
    scrollToRow(row, partID)
    rememberAnchor()
  }

  async function jumpToTurn(messageID: string) {
    if (!viewport) return false
    const run = beginLocate()
    try {
      const found = await feed.loadAround(messageID, run.signal)
      if (run.signal.aborted || disposed) return
      if (!found) return false
      setFollowing(false)
      turnAnchor = messageID
      if (!alignTurnAnchor()) {
        turnAnchor = undefined
        return false
      }
      scheduleWindow()
      return true
    } catch {
      return run.signal.aborted ? undefined : false
    } finally {
      run.finish()
    }
  }

  // 「来源」定位到真实工具步骤，或最终回复里的链接文字。
  function revealDeliverable(file: TurnFile) {
    jumpToRow(file.messageID, file.partID)
    const row = findRow(file.messageID)
    if (!row) return
    const part = openPart(row, file.partID)
    const source = feedParts().get(file.messageID)?.find((item) => item.id === file.partID)
    const query = file.change === "linked" ? file.label : source?.type === "tool" && source.tool
    if (!part || !query) return
    clearSearchMark()
    searchMark = markSearchPart(part, query)
  }

  // 记下第一个可见行与它在视口里的偏移；跟随尾部时不需要锚点。
  function rememberAnchor() {
    const element = viewport
    if (!element?.isConnected || !element.clientHeight || stick || locations.active) return
    if (turnAnchor) {
      if (view) view.anchor = { id: turnAnchor, offset: 0 }
      return
    }
    const anchor = visibleAnchor()
    if (!anchor) return
    const offset = anchor.targetOffset
    settledAnchor = { node: anchor.node, offset }
    if (view) view.anchor = { id: anchor.id, offset }
  }

  function scheduleAnchor() {
    if (anchorTimer !== undefined) return
    anchorTimer = setTimeout(() => {
      anchorTimer = undefined
      if (!disposed) rememberAnchor()
    }, ANCHOR_MS)
  }

  // A search can leave its anchor thousands of messages back. Reopen the same bounded window
  // rather than paging from the tail or dropping the anchor after six pages.
  async function restoreReading(target: NonNullable<SessionViewState["anchor"]>, preview = false) {
    const element = viewport
    if (!element) return
    const run = beginLocate({ preview })
    try {
      await nextFrame(run.signal)
      if (run.signal.aborted) return
      // A cached window is display-only. Position it without cancelling the fresh
      // journal/snapshot read or treating cached message IDs as verified branch rows.
      const node = preview ? mountRow(target.id, target.offset) : await readRow(target.id, run.signal, target.offset)
      if (run.signal.aborted) return
      if (node) {
        element.scrollTop += node.getBoundingClientRect().top - element.getBoundingClientRect().top - target.offset
        lastTop = element.scrollTop
        refreshWindow()
        return
      }
    } catch {
      // A missing anchor or unavailable history leaves the existing window intact.
    } finally {
      run.finish()
    }
    if (!preview && !run.signal.aborted && !disposed) await jumpLatest()
  }

  createEffect(
    on(
      () => props.desktop?.displayActive,
      (active, previous) => {
        if (active === false) {
          rememberAnchor()
          locations.abort()
          return
        }
        if (previous !== false || !firstReady) return
        if (!stick && view?.anchor) void restoreReading(view.anchor)
        else scheduleFollow()
      },
      { defer: true },
    ),
  )

  async function loadOlder() {
    if (prepending || feed.loadingOlder || !feed.more || feed.status !== "ready") return
    const element = viewport
    const before = element ? { scrollTop: element.scrollTop, height: element.scrollHeight } : undefined
    const anchor = anchorRow()
    const oldVirtualTop = anchor && rowWindow.top(anchor.id)
    const generation = beginNavigation()
    // 显式读旧页即停止追尾；新到的尾部消息不能把正在读的行抽走。
    setFollowing(false)
    prepending = true

    try {
      await feed.loadOlder()
    } catch {
      prepending = false
      // feed 自己负责错误态；分页失败时保留当前画面，不制造未处理拒绝。
      return
    }

    requestAnimationFrame(() => {
      prepending = false
      if (disposed || !element) return
      // 用户可能在请求期间继续滚动，或已点“回最新”。后者以新意图为准，旧补偿作废。
      if (generation !== readGeneration || stick) return
      const current = element.scrollTop
      const base = element.getBoundingClientRect().top
      // 前插后旧索引可能指向新页。先按 ID 挂回锚行，再量真实位移；
      // 直接按估算高度滚动会在长消息、交付卡片附近跳过整轮。
      const top = anchor && rowWindow.top(anchor.id)
      if (anchor && top !== undefined) rowWindow.refresh(top, element.clientHeight, anchor.id)
      const node = anchor && findRow(anchor.id)
      if (anchor && node) {
        // 用行在内容坐标里的位移补偿：当前 scrollTop 已包含请求期间的用户滚动，
        // 不能用点击前的视口位置直接夺回滚动。
        const contentTop = node.getBoundingClientRect().top - base + element.scrollTop
        element.scrollTop = current + (contentTop - anchor.contentTop)
      } else if (oldVirtualTop !== undefined && top !== undefined) {
        element.scrollTop = current + top - oldVirtualTop
      } else if (before) {
        // 锚行被窗口替换时退化为保持“距底距离”；仍以当前滚动位置为基准。
        element.scrollTop = element.scrollHeight - (before.height - current)
      }
      lastTop = element.scrollTop
      refreshWindow()
      rememberAnchor()
    })
  }

  async function jumpLatest() {
    const generation = beginNavigation()
    const reload = feed.newer || feed.loadingOlder || latestFailed() || retryBranch
    setLatestFailed(false)
    if (reload) {
      try {
        await feed.loadLatest(retryBranch ? "branch" : undefined)
        if (generation === readGeneration) retryBranch = false
      } catch (error) {
        if (
          !disposed &&
          generation === readGeneration &&
          !(error instanceof DOMException && error.name === "AbortError")
        )
          setLatestFailed(true)
        return
      }
    }
    if (disposed || generation !== readGeneration) return
    followLatest()
  }

  function clearDraftTimer() {
    if (draftTimer === undefined) return
    clearTimeout(draftTimer)
    draftTimer = undefined
  }

  function flushDraft() {
    if (!draftDirty) return
    // 只有本窗口真的编辑过才写；未编辑窗口卸载不得覆盖另一个窗口的新草稿。
    if (writeDraft(draftKey, draft)) draftDirty = false
  }

  function scheduleDraft(value: string, literal = false) {
    setAction({
      prefix: /^[!/]/.test(value) ? value : "",
      literal,
      review: false,
      undo: undefined,
      ...(!value.trim() ? { queued: false } : {}),
    })
    draft = value
    draftDirty = true
    clearDraftTimer()
    draftTimer = setTimeout(() => {
      draftTimer = undefined
      flushDraft()
    }, 200)
  }

  function takeDraft() {
    // 发送瞬间就释放编辑框；原文进未确认槽，确认往返期间可以继续写下一句。
    setCompletion(undefined)
    if (draftElement) draftElement.value = ""
    setAction({ prefix: "", literal: false, review: false, queued: false, undo: undefined })
    writeDraft(draftKey, "")
    draft = ""
    draftDirty = false
    clearDraftTimer()
    setHasText(false)
    attachments.replace([])
    if (hasNotes()) notes?.replace([])
    return ++draftVersion
  }

  function draftCleared() {
    return !!draftElement && !draftElement.value && !attachments.files().length && !attachments.busy() && !hasNotes()
  }

  function restoreIntoDraft(attempt: ParkedDraft) {
    if (!draftCleared()) return false
    draftElement!.value = attempt.text
    draftVersion++
    setHasText(!!attempt.text.trim())
    if (attempt.files?.length) attachments.replace(attempt.files)
    if (attempt.comments?.length) notes?.replace(attempt.comments)
    scheduleDraft(attempt.text, attempt.literal)
    return true
  }

  function clearUnconfirmed(attempt: SendAttempt) {
    const stored = windowSend(unconfirmedKey)?.send ?? readUnconfirmed(unconfirmedKey, props.directory)
    if (sameAttempt(stored, attempt)) {
      writeUnconfirmed(unconfirmedKey, undefined)
      notifyDraftChange(changeKey)
    }
    setUnconfirmed((current) => sameAttempt(current, attempt) ? undefined : current)
  }

  // 先清未确认槽再写回草稿槽：Web data URL 在两槽各留一份会翻倍占 localStorage。
  function recoverAttempt(attempt: SendAttempt) {
    if (attempt.voice || !draftCleared()) return false
    clearUnconfirmed(attempt)
    return restoreIntoDraft(attempt)
  }

  function saveParked(list: ParkedDraft[]) {
    const raw = list.length ? JSON.stringify(list) : ""
    // Do not overwrite another window's changes or silently drop part of a draft.
    if (readDraft(parkedKey) !== parkedRaw || !writeDraft(parkedKey, raw, false)) {
      setSendError(t("reader.parkFailed"))
      return false
    }
    parkedRaw = raw
    setParked(list)
    return true
  }

  function retrieveDraft(item?: ParkedDraft) {
    if (!draftElement || sending() || attachments.busy() || composing() || pendingRoute()) return
    const stored = unconfirmed()
    if (!item && (!stored || stored.voice || !sameAttempt(readUnconfirmed(unconfirmedKey, props.directory), stored))) return
    const next = item ?? stored
    if (!next || (item && !parked().includes(item))) return
    const remaining = parked().filter((draft) => draft !== item)
    if (!draftCleared()) {
      const current = { text: draftElement.value, files: attachments.files(), comments: notes?.items(), literal: action.literal }
      if (boundComposerFiles(current.files).dropped) {
        setSendError(t("reader.parkFailed"))
        return
      }
      if (!saveParked([current, ...remaining])) return
      takeDraft()
    } else if (item && !saveParked(remaining)) return
    if (!item && stored) clearUnconfirmed(stored)
    restoreIntoDraft(next)
    flushDraft()
    if (!unconfirmed()) setSendError(null)
    draftElement.focus()
  }

  function discardUnconfirmed() {
    const stored = unconfirmed()
    if (!stored || sending()) return
    clearUnconfirmed(stored)
    setSendError(null)
  }

  // Explicit, successful withdrawal only. A 404 or a lost response must not discard the user's only copy.
  function forgetUnconfirmed(messageID: string) {
    const current = unconfirmed()
    const copy = current?.messageID === messageID ? current : readUnconfirmed(unconfirmedKey, props.directory)
    if (copy?.messageID !== messageID) return
    clearUnconfirmed(copy)
    if (!unconfirmed()) setSendError(null)
  }

  // 回滚、恢复和切版本都可能改工作树或换分支：同一时刻只放行一个，结果以服务端返回的会话为准。
  const [rewind, setRewind] = createStore<{
    reverting?: string
    restoring?: string
    switching?: string
    forking?: boolean
    error?: string
    revision?: { messageID: string; value: Revision }
    revising?: boolean
    revisionError?: string
  }>({})
  const [rewindTarget, setRewindTarget] = createSignal<string>()
  const [versionGroups, setVersionGroups] = createSignal<MessageVersionGroup[]>([])
  let versionRead: AbortController | undefined

  const revertPoint = () => latestSession()?.revert

  async function refreshBranch() {
    const revision = outlineBranch() + 1
    matches = undefined
    matchPosition = -1
    setOutlineBranch(revision)
    retryBranch = true
    try {
      await feed.loadLatest("branch")
      if (disposed || revision !== outlineBranch()) return
      retryBranch = false
      setLatestFailed(false)
    } catch (error) {
      if (!disposed && revision === outlineBranch() && !(error instanceof DOMException && error.name === "AbortError"))
        setLatestFailed(true)
    }
  }

  // 版本导航是可选元数据，不影响阅读和发送。
  async function loadVersions(checkSelection = false) {
    const sessionID = liveSessionID
    if (!sessionID || disposed) return
    versionRead?.abort()
    feed.rememberVersions?.(undefined)
    const request = (versionRead = new AbortController())
    try {
      const result = await props.client.session.messageVersions(
        { directory: props.directory, sessionID },
        { signal: request.signal, throwOnError: true },
      )
      if (request.signal.aborted) return
      // 端点缺失或代理返回非数组时按「没有兄弟版本」处理，不让导航元数据拖垮阅读器。
      if (!Array.isArray(result.data)) return
      const previous = versionGroups()
      setVersionGroups(result.data)
      feed.rememberVersions?.(result.data)
      if (checkSelection) {
        const selected = new Set(previous.map((group) => group.current))
        if (selected.size !== result.data.length || result.data.some((group) => !selected.has(group.current)))
          void refreshBranch()
      }
    } catch {
      // 读不到就保留上一次的版本组：服务端暂时不可达不代表没有分支。
    } finally {
      if (versionRead === request) versionRead = undefined
    }
  }

  function versionsFor(messageID: string) {
    const group = versionGroups().find((entry) => entry.versions.some((version) => version.messageID === messageID))
    if (!group) return
    const index = group.versions.findIndex((version) => version.messageID === messageID)
    if (index < 0) return
    const step = (delta: number) => {
      const next = group.versions[index + delta]
      if (next) void switchVersion(next.messageID)
    }
    return { index: index + 1, count: group.versions.length, prev: () => step(-1), next: () => step(1) }
  }

  // 正文取最长的那条非合成文本，与 V1 还原提示词的口径一致；附件不在此处还原。
  function messageText(row: SessionFeedRow) {
    const part = row.parts
      .filter((item): item is TextPart => item.type === "text" && !item.synthetic && !item.ignored)
      .reduce<TextPart | undefined>(
        (best, item) => (!best || item.text.length > best.text.length ? item : best),
        undefined,
      )
    return part?.text ?? ""
  }

  // steering 回执是系统写的记录，不是用户可回滚的一轮；等待发送的消息还没进入分支。
  function rewindable(row: SessionFeedRow) {
    if (row.info.role !== "user") return false
    if (row.info.delivery === "queued" || row.info.delivery === "pending_steer") return false
    return !row.parts.some((part) => part.type === "text" && part.metadata?.task_steer_record !== undefined)
  }

  // 回滚的正文就是要改的那份：替换当前草稿里的附件与行评，避免带着错的上下文重发。
  function fillDraft(value: string) {
    if (!draftElement) return
    setCompletion(undefined)
    draftElement.value = value
    draftVersion++
    setHasText(!!value.trim())
    scheduleDraft(value)
    attachments.replace([])
    if (hasNotes()) notes?.replace([])
    draftElement.focus({ preventScroll: true })
  }

  function draftReceiver() {
    const version = draftVersion
    const files = attachments.files()
    const comments = notes?.items()
    const addingFile = attachments.busy()
    return (text: string) => {
      if (
        addingFile ||
        version !== draftVersion ||
        files !== attachments.files() ||
        comments !== notes?.items() ||
        attachments.busy()
      )
        return
      fillDraft(text)
    }
  }

  function actionError(error: unknown, conflict: string, fallback: string) {
    const cause = error instanceof Error ? error.cause : undefined
    const body = cause && typeof cause === "object" && "body" in cause ? cause.body : undefined
    if (body && typeof body === "object" && "kind" in body) {
      if (body.kind === "snapshot-partial") return t("reader.rewind.partial")
      if (body.kind === "snapshot") {
        if ("field" in body && typeof body.field === "string") return `${t("reader.rewind.conflict")} ${body.field}`
        return t("reader.rewind.snapshot")
      }
    }
    return responseStatus(error) === 409 ? conflict : fallback
  }

  // 服务端要求不在运行：和 V1 一样先停下当前回复，再改分支或工作树。
  // POST /abort 只代表受理，等状态真的空闲（最多两秒）再去改，避免撞上 409。
  async function settle() {
    const sessionID = liveSessionID
    if (!sessionID || !running()) return
    await props.client.session
      .abort({ directory: props.directory, sessionID }, { throwOnError: false })
      .catch(() => undefined)
    const until = Date.now() + 2000
    while (running() && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 80))
  }

  function locked() {
    return !!rewind.reverting || !!rewind.restoring || !!rewind.switching || !!rewind.revising
  }

  const canRevise = () => liveSessionID && !archived() && !revertPoint() && !running() && !sending() &&
    !stopping() && !unconfirmed() && !locked() && feed.status === "ready"
  const editable = createMemo(() => {
    if (feed.newer) return
    const row = feed.rows.findLast((item) => item.info.role === "user")
    if (!row || !rewindable(row) || row.parts.some((p) => p.type !== "text" && p.type !== "file" && p.type !== "agent")) return
    const text = row.parts.filter((p) => p.type === "text" && !p.synthetic && !p.ignored)
    if (text.length === 1) return row.info.id
  })
  const fileTurns = createMemo(() => {
    const ids = new Set<string>()
    // The display feed intentionally omits raw patch parts. Only completed
    // writes are candidates; the server checks the actual snapshots on use.
    for (const { info, parts } of feed.rows) {
      if (info.role !== "assistant") continue
      if (parts.some((p) => p.type === "tool" && p.state.status === "completed" &&
        ["edit", "write", "apply_patch"].includes(p.tool) && !p.state.metadata?.blocked && p.state.metadata?.changed !== false))
        ids.add(info.parentID)
    }
    return ids
  })

  function openRevision(messageID: string, value: Revision) {
    if (canRevise()) setRewind({ revision: { messageID, value }, revisionError: undefined, error: undefined })
  }

  async function revise(messageID: string, body: Revision) {
    const sessionID = liveSessionID
    if (!sessionID || rewind.revising) return
    if (!canRevise() || (body.action === "edit" && editable() !== messageID)) {
      setRewind("revisionError", t("reader.revise.stale"))
      return
    }
    setRewind({ revising: true, revisionError: undefined })
    try {
      await props.client.session.revise({ directory: props.directory, sessionID, messageID, body }, { throwOnError: true })
      if (disposed || liveSessionID !== sessionID) return
      setRewind("revision", undefined)
      if (body.action === "edit") {
        keepFollowingOnSend()
        await refreshBranch()
        void loadVersions()
      }
    } catch (error) {
      if (!disposed && liveSessionID === sessionID)
        setRewind("revisionError", actionError(error, t("reader.revise.stale"), t("reader.revise.failed")))
    } finally {
      if (!disposed) setRewind("revising", false)
    }
  }

  // 回滚：边界消息起的内容移出当前分支（库里仍保留），正文回到编辑框等待重发。
  async function revertTo(messageID: string) {
    const sessionID = liveSessionID
    if (!sessionID || locked()) return
    const receive = draftReceiver()
    setRewind({ reverting: messageID, error: undefined })
    try {
      await settle()
      const result = await props.client.session.revert(
        { directory: props.directory, sessionID, messageID },
        { throwOnError: true },
      )
      if (disposed || liveSessionID !== sessionID) return
      setLatestSession(result.data)
      const row = feed.rows.find((item) => item.info.id === messageID)
      receive(row ? messageText(row) : "")
      void loadVersions()
    } catch (error) {
      if (disposed || liveSessionID !== sessionID) return
      setRewind({ error: actionError(error, t("reader.revert.running"), t("reader.revert.failed")) })
    } finally {
      if (!disposed) setRewind("reverting", undefined)
    }
  }

  function safeRestoreTarget(id: string) {
    return rewindSuccessor(feed.rows, revertPoint()?.messageID, id, feed.newer, rewindable)
  }

  // 恢复某条：只有已确认的后继可以作为新边界。
  async function restoreTo(id: string) {
    const sessionID = liveSessionID
    if (!sessionID || locked()) return
    const boundary = revertPoint()?.messageID
    if (!safeRestoreTarget(id)) return
    const receive = draftReceiver()
    setRewind({ restoring: id, error: undefined })
    try {
      await settle()
      if (disposed || revertPoint()?.messageID !== boundary) return
      const target = safeRestoreTarget(id)
      if (!target) return
      const { next } = target
      const result = next
        ? await props.client.session.revert(
            { directory: props.directory, sessionID, messageID: next.info.id },
            { throwOnError: true },
          )
        : await props.client.session.unrevert({ directory: props.directory, sessionID }, { throwOnError: true })
      if (disposed || liveSessionID !== sessionID) return
      setLatestSession(result.data)
      receive(next ? messageText(next) : "")
    } catch (error) {
      if (disposed || liveSessionID !== sessionID) return
      setRewind({ error: actionError(error, t("reader.revert.running"), t("reader.revert.failed")) })
    } finally {
      if (!disposed) setRewind("restoring", undefined)
    }
  }

  async function restoreAll() {
    const sessionID = liveSessionID
    if (!sessionID || locked()) return
    const receive = draftReceiver()
    setRewind({ restoring: "all", error: undefined })
    try {
      await settle()
      const result = await props.client.session.unrevert(
        { directory: props.directory, sessionID },
        { throwOnError: true },
      )
      if (disposed || liveSessionID !== sessionID) return
      setLatestSession(result.data)
      receive("")
    } catch (error) {
      if (disposed || liveSessionID !== sessionID) return
      setRewind({ error: actionError(error, t("reader.revert.running"), t("reader.revert.failed")) })
    } finally {
      if (!disposed) setRewind("restoring", undefined)
    }
  }

  // 切版本会换分支并可能改文件：旧窗口的行不再可信，重读尾部再刷新版本组。
  async function switchVersion(messageID: string) {
    const sessionID = liveSessionID
    if (!sessionID || locked()) return
    setRewind({ switching: messageID, error: undefined })
    try {
      await settle()
      const previousBranch = outlineBranch()
      const result = await props.client.session.selectVersion(
        { directory: props.directory, sessionID, messageID },
        { throwOnError: true },
      )
      if (disposed || liveSessionID !== sessionID) return
      setLatestSession(result.data)
      // The shared stream may already have refreshed this successful selection.
      if (previousBranch === outlineBranch()) {
        await refreshBranch()
        void loadVersions()
      }
    } catch (error) {
      if (disposed || liveSessionID !== sessionID) return
      setRewind({ error: actionError(error, t("reader.version.running"), t("reader.version.failed")) })
    } finally {
      if (!disposed) setRewind("switching", undefined)
    }
  }

  // 恢复栏只覆盖已加载窗口：回滚点更早时用「全部恢复」，不假装能列出整个会话。
  const rolled = createMemo<RevertItem[]>(() => {
    const point = revertPoint()
    if (!point) return []
    const rows = feed.rows
    const index = rows.findIndex((row) => row.info.id === point.messageID)
    if (index < 0) return []
    const suffix = rows.slice(index)
    const lastUser = suffix.findLastIndex((row) => row.info.role === "user")
    return suffix
      .filter((row, i) => (!feed.newer || i < lastUser) && rewindable(row))
      .map((row) => ({
        id: row.info.id,
        text:
          messageText(row)
            .match(/\S[^\r\n]*/)?.[0]
            .trimEnd() ??
          row.parts.find((part) => part.type === "file")?.filename ??
          t("reader.file"),
      }))
  })

  // 稳定对象：行只读取函数返回的当前值，不因每次渲染重建 props 而重算。
  // 分叉复制目标之前的历史，所选消息本身只进新会话草稿，等用户改完再发。
  async function forkAt(messageID: string) {
    const sessionID = liveSessionID
    if (!sessionID || !props.onOpenSession || rewind.forking) return
    const route = location.hash
    const row = feed.rows.find((item) => item.info.id === messageID)
    const text = row ? messageText(row) : ""
    setRewind({ forking: true, error: undefined })
    try {
      const { data } = await props.client.session.fork(
        { directory: props.directory, sessionID, messageID },
        { throwOnError: true },
      )
      const targetDirectory = data.directory ?? props.directory
      const key = readerDraftKey(props.serverKey, targetDirectory, data.id)
      if (text.trim() && !readDraft(key)) writeDraft(key, text, false)
      if (!disposed && route === location.hash) props.onOpenSession(data)
    } catch (error) {
      if (disposed) return
      const detail = errorDetail(error)
      const base = t("reader.fork.failed")
      setRewind({ error: detail ? `${base} ${detail}` : base })
    } finally {
      if (!disposed) setRewind("forking", false)
    }
  }

  const messageActions: SessionMessageActions = {
    edit: (row) => {
      if (canRevise() && editable() === row.info.id)
        return () => openRevision(row.info.id, { action: "edit", text: messageText(row) })
    },
    files: (row) => {
      const info = row.info
      if (canRevise() && info.role === "user" && (info.filesUndone || fileTurns().has(info.id)))
        return () => openRevision(info.id, { action: info.filesUndone ? "restore-files" : "undo-files" })
    },
    revert: (id) => { if (!locked() && !archived()) setRewindTarget(id) },
    reverting: () => rewind.reverting,
    rewindable,
    versions: versionsFor,
    switching: () => rewind.switching,
    fork: (id) => void forkAt(id),
    forking: () => !!rewind.forking,
  }

  // 刷新后只看一次：找到本次稳定 part 就放下一条，找不到就保持未确认等用户取回/放弃。
  async function reconcileUnconfirmed(stored: UnconfirmedSend) {
    setUnconfirmed(stored)
    if (stored.status === "failed") {
      setSendError(t("reader.sendError"))
      return
    }
    const target = props.draft ? prepared() : undefined
    if (props.draft && !target) {
      // 创建请求本身结果未知：没有会话可以对账，保留本地未确认副本。
      setSendError(t("reader.sendUnknown"))
      return
    }
    const sessionID = props.draft ? target!.id : liveSessionID
    if (!sessionID) return
    const found = await messageExists(props.client, target?.directory ?? props.directory, sessionID, stored).catch(() => false)
    if (disposed) return
    const current = readUnconfirmed(unconfirmedKey, props.directory)
    if (!current || !sameAttempt(current, stored)) return
    if (found) {
      if (props.draft && target) completeDraft(target, stored)
      else clearUnconfirmed(stored)
      return
    }
    setUnconfirmed(current)
    setSendError(current.status === "failed" ? t("reader.sendError") : t("reader.sendUnknown"))
  }

  function rememberIdentity(next: { model?: ModelSelection; variant?: string; agent?: string }) {
    if (bucket) writeDraftIdentity(bucket, next)
  }

  function chooseModel(model: ModelSelection | undefined, variant?: string, persistDraft = true) {
    setIdentity({ model, variant })
    if (persistDraft) rememberIdentity({ model, variant, agent: agent() })
  }

  function chooseAgent(next: string | undefined) {
    setRole(next)
    rememberIdentity({ ...identity(), agent: agent() })
  }

  function filesFit(files: readonly ComposerFile[], directory: string) {
    const restored = readComposerFiles(files, directory)
    return restored.length === files.length && restored.every((file, index) => file.id === files[index]?.id)
  }

  function rememberSelection(state: SessionViewState, field: HTMLTextAreaElement, focus = false) {
    const digest = checksum(field.value)
    state.selection = digest || focus ? {
      length: field.value.length, checksum: digest ?? "", start: field.selectionStart, end: field.selectionEnd,
      direction: field.selectionDirection, top: field.scrollTop, focus,
    } : undefined
  }

  // The home editor and the session reader do not share a component lifetime.
  // Hand off only the cursor, keyed exactly like the transferred draft.
  function enterCreated(target: DraftSession) {
    if (draftElement && document.activeElement === draftElement) {
      rememberSelection(sessionView(props.serverKey, target.directory, target.id), draftElement, true)
    }
    props.draft?.onCreated(target)
  }

  // 未确认的首发若已拿到会话 ID，用户可显式打开会话继续对账；不自动跳转、不重发。
  function openPrepared() {
    const target = prepared()
    if (!target || sending() || disposed) return
    if (props.draft?.isCurrent?.() === false) return
    const stored = unconfirmed()
    if (stored) {
      const key = readerUnconfirmedKey(props.serverKey, target.directory, target.id)
      const existing = readUnconfirmed(key, target.directory)
      // 目标槽已有别的 attempt 时不覆盖也不丢本地副本；本次只导航。
      if (!existing || sameAttempt(existing, stored)) {
        const saved = existing && !windowSend(key)
        if (!filesFit(stored.files ?? [], target.directory) || (!saved && !writeUnconfirmed(key, stored))) {
          setSendError(t("reader.transferFailed"))
          return
        }
        clearUnconfirmed(stored)
      }
    }
    enterCreated(target)
  }

  // 原实例卸载后仍按同一份记录对账。用户取回、放弃或换稿后，旧实例不再拥有发送权。
  function ownsAttempt(attempt: SendAttempt) {
    const local = windowSend(unconfirmedKey)
    if (local) return !local.replaced && sameAttempt(local.send, attempt)
    return sameAttempt(readUnconfirmed(unconfirmedKey, props.directory), attempt)
  }

  function settleSendError(
    input: { attempt: SendAttempt; version: number },
    postAccepted: boolean,
    error: unknown,
    detail = describeTurnError(error).message,
  ) {
    // 最后一次对账期间可能已收到回执、撤回消息或换稿。
    if (!ownsAttempt(input.attempt)) return
    const rejected = rejectedSend(postAccepted, responseStatus(error))
    if (rejected) {
      const failed: UnconfirmedSend = { ...input.attempt, status: "failed" }
      if (disposed || draftVersion !== input.version || !recoverAttempt(input.attempt)) {
        writeUnconfirmed(unconfirmedKey, failed, true)
        notifyDraftChange(changeKey)
      }
    }
    if (disposed) return
    const message = rejected ? t("reader.sendError") : t("reader.sendUnknown")
    setSendError(detail && detail !== message ? `${message} ${detail}` : message)
  }

  // 写 prepared 和收尾还要求桶里没有属于另一条会话的 prepared，防止旧完成覆盖新发送。
  function matchesPrepared(target: DraftSession) {
    if (!bucket) return true
    const current = preparedForBucket(bucket, props.draft!)
    return !current || current.id === target.id
  }

  // 先以目标阅读器的规则验证整稿。源槽留到两项都写成，第二项失败时撤回刚写的正文。
  function moveNextDraft(target: DraftSession) {
    if (attachments.error() || parked().length) return false
    const next = draftElement?.value ?? draft
    const files = attachments.files()
    if (!next && !files.length) return true
    const key = readerDraftKey(props.serverKey, target.directory, target.id)
    const fileKey = `${key}:files`
    if (readDraft(key) || readDraft(fileKey) || readDraft(`${key}:comments`)) return false
    if (boundComposerFiles(files).dropped || !filesFit(files, target.directory)) return false
    if (next && !writeDraft(key, next, false)) return false
    if (files.length && !writeDraftFiles(fileKey, files, false)) {
      if (next) writeDraft(key, "")
      return false
    }
    if (next) {
      writeDraft(draftKey, "")
      draft = ""
      draftDirty = false
      clearDraftTimer()
    }
    if (files.length) attachments.replace([])
    return true
  }

  // 确认后的收尾：清槽、把下一稿带进新会话，再交给宿主导航。上传未完成时先等它落盘。
  function finishDraft(target: DraftSession, attempt: SendAttempt) {
    clearUnconfirmed(attempt)
    if (bucket) {
      writeDraftSession(bucket, undefined)
      // 执行模式是当前工作区的选择，新会话不应随旧草稿清掉它。
      const lastAgent = props.mode === "code" ? readDraftIdentity(bucket)?.agent : undefined
      writeDraftIdentity(bucket, lastAgent ? { agent: lastAgent } : undefined)
      writeDraftWorktree(bucket, undefined)
      notifyDraftChange(bucket)
    }
    setPrepared(undefined)
    if (disposed || props.draft?.isCurrent?.() === false) return
    if (!moveNextDraft(target)) {
      flushDraft()
      setKeptDestination(target)
      return
    }
    enterCreated(target)
  }

  function completeDraft(target: DraftSession, attempt: SendAttempt) {
    // 被放弃/被新一轮接替：迟到结果不能写桶、交 prompt 或导航。
    if (!ownsAttempt(attempt)) return
    // 槽仍是这次 attempt，但同桶 prepared 已属于别的会话：只清自己的槽，不动新桶。
    if (!matchesPrepared(target)) {
      clearUnconfirmed(attempt)
      return
    }
    if (attachments.busy()) {
      // 下一稿的附件还在写盘：先留在草稿页，完成后自动搬进新会话再转路由。
      setPendingRoute({ target, attempt })
      return
    }
    finishDraft(target, attempt)
  }

  // 上传完成后再收尾；落盘前用户可能已放弃本次发送或开始下一稿，必须重新核对身份。
  createEffect(() => {
    const pending = pendingRoute()
    if (!pending || attachments.busy() || disposed) return
    setPendingRoute(undefined)
    completeDraft(pending.target, pending.attempt)
  })

  async function deliverDraft(input: {
    direct?: DirectAction
    audio?: VoiceRecording
    client: OpencodeClient
    directory: string
    attempt: SendAttempt
    selection: SendSelection
    version: number
  }) {
    const draft = props.draft!
    let target = prepared()
    // 会话真正落在的目录：首发要求新建工作树时是新目录，其余情况就是草稿目录。
    let directory = target?.directory ?? input.directory
    let postAccepted = false
    let preparingAudio = !!input.audio
    const owns = () => ownsAttempt(input.attempt)
    // 身份一旦被放弃或接替，迟到的 create/get 结果不得再写桶、交 prompt 或跳转。
    const abandon = () => {
      target = undefined
      throw ATTEMPT_ABANDONED
    }
    // 首发要求新建工作树：先建目录并把结果记进草稿桶；重试时复用，不再建第二个。
    const ensureWorktree = async (signal: AbortSignal) => {
      const remembered = bucket ? readDraftWorktree(bucket) : undefined
      if (remembered) return remembered
      const { data } = await input.client.worktree.create({ directory: input.directory }, { signal, throwOnError: true })
      if (signal.aborted || !owns()) abandon()
      if (!data?.directory) throw new Error(t("reader.worktreeCreateError"))
      if (bucket) writeDraftWorktree(bucket, data.directory)
      return data.directory
    }
    const prepare = async (signal: AbortSignal) => {
      // 回车时只等可用模型目录，未返回的伙伴偏好不能阻塞首发。
      if (restoreModelForSend && !input.selection.model) {
        await restoreModelForSend()
        if (!owns() || signal.aborted) abandon()
        if (disposed) throw new Error(t("reader.sendError"))
        input.selection = { ...input.selection, ...identity() }
      }
      // 重试先认上一次已成功创建的会话；只有服务端明确 404 才重建，401/5xx/网络失败都不另建。
      if (target) {
        const existing = await input.client.session.get(
          { directory, sessionID: target.id },
          { signal, throwOnError: false },
        )
        if (input.audio && signal.aborted) abandon()
        if (!existing.data) {
          if (existing.response?.status === 404) {
            if (!owns() || !matchesPrepared(target)) abandon()
            if (bucket) {
              writeDraftSession(bucket, undefined)
              notifyDraftChange(bucket)
            }
            setPrepared(undefined)
            target = undefined
            directory = input.directory
          } else {
            throw existing.error ?? new Error(t("reader.sendUnknown"))
          }
        } else if (!draftSessionBelongs(existing.data, draft, directory)) {
          // 目录/项目/伙伴对不上不是“会话没了”，不能借此再建一条。保留 prepared 等显式处理。
          throw new Error(t("sessions.createError"))
        } else {
          const next = draftSessionOf(existing.data)
          if (!owns() || !matchesPrepared(next)) abandon()
          target = next
          directory = next.directory
          setPrepared(next)
          if (bucket) writeDraftSession(bucket, next)
          if (bucket) notifyDraftChange(bucket)
        }
      }
      if (!target) {
        if (draft.createWorktree) {
          directory = await ensureWorktree(signal)
          if (signal.aborted || !owns()) abandon()
        }
        const { data } = await input.client.session.create(
          {
            directory,
            mode: draft.mode,
            // Chat 的 Soul 由 companionID 服务端绑定，不能通过 create 换绑。
            ...(draft.mode === "chat" ? { companionID: draft.ownerID } : {}),
            ...(input.selection.agent ? { agent: input.selection.agent } : {}),
            ...(input.selection.model
              ? {
                  model: {
                    id: input.selection.model.modelID,
                    providerID: input.selection.model.providerID,
                    ...(input.selection.variant ? { variant: input.selection.variant } : {}),
                  },
                }
              : {}),
          },
          { signal, throwOnError: true },
        )
        if (input.audio && signal.aborted) abandon()
        if (!draftSessionBelongs(data, draft, directory)) throw new Error(t("sessions.createError"))
        const next = draftSessionOf(data)
        if (!owns() || !matchesPrepared(next)) abandon()
        target = next
        if (bucket) writeDraftSession(bucket, target)
        setPrepared(target)
        if (bucket) notifyDraftChange(bucket)
      }
      if (signal.aborted || !owns()) return abandon()
      return target
    }
    // A canceled preparation has no message to reconcile. Release the slot even if the SDK ignores abort.
    const prepareVoice = async (signal: AbortSignal, consent: AbortSignal) => {
      if (consent.aborted) return abandon()
      const cancelled = Promise.withResolvers<never>()
      const revoke = () => cancelled.reject(ATTEMPT_ABANDONED)
      consent.addEventListener("abort", revoke, { once: true })
      try {
        return await Promise.race([prepare(AbortSignal.any([signal, consent])), cancelled.promise])
      } finally {
        consent.removeEventListener("abort", revoke)
      }
    }
    try {
      // Commands return their own result. Polling for the raw draft would never acknowledge them.
      if (input.direct) {
        const session = await prepare(AbortSignal.timeout(30_000))
        await runDirect(input.client, directory, session.id, input.direct, input.selection)
        completeDraft(session, input.attempt)
        return
      }
      await submitAcknowledgedChat({
        timeoutMessage: t("reader.sendUnknown"),
        timeoutMs: 30_000,
        pollMs: 1_000,
        submit: async (signal) => {
          const audio = input.audio
          const session = await (audio ? prepareVoice(signal, audio.consent) : prepare(signal))
          if (audio) {
            const model = audioModel()
            if (audio.consent.aborted || signal.aborted || disposed || !canRecord() || !owns() ||
              model?.route !== audio.route || model.id !== input.selection.model?.modelID) return abandon()
            preparingAudio = false
          }
          await input.client.session.promptAsync(
            {
              directory,
              sessionID: session.id,
              messageID: input.attempt.messageID,
              // 行内评论是按草稿目录写的，文件引用仍按原目录组装。
              parts: sendParts(input.attempt, input.directory, audio?.wav),
              ...input.selection,
            },
            submitOptions(signal, input.attempt, audio?.route),
          )
          postAccepted = true
        },
        lookup: async (signal) =>
          !preparingAudio && target && owns() ? messageExists(input.client, directory, target.id, input.attempt, signal) : false,
        // 草稿没有会话 feed；确认走 1s 一次的稳定 part 查询，HTTP 204 本身不算确认。
        subscribe: () => () => {},
      })
      if (target) completeDraft(target, input.attempt)
    } catch (error) {
      if (preparingAudio) {
        if (!owns()) return
        clearUnconfirmed(input.attempt)
        if (!disposed && !input.audio?.consent.aborted && error !== ATTEMPT_ABANDONED) setSendError(t("reader.sendError"))
        return
      }
      if (error === ATTEMPT_ABANDONED || !owns()) return
      // 网络不确定只按稳定 ID 对账一次；绝不自动重发。
      const confirmed = !input.direct && target
        ? await messageExists(input.client, directory, target.id, input.attempt).catch(() => false)
        : false
      if (confirmed && target) {
        completeDraft(target, input.attempt)
        return
      }
      settleSendError(input, postAccepted, error)
    }
  }

  type ExistingDelivery = {
    audio?: VoiceRecording
    client: OpencodeClient
    directory: string
    sessionID: string
    attempt: SendAttempt
    selection: SendSelection
    interrupt: boolean
  }

  function postExisting(input: ExistingDelivery, accepted?: () => void) {
    return submitAcknowledgedChat({
      timeoutMessage: t("reader.sendUnknown"),
      timeoutMs: 30_000,
      pollMs: 1_000,
      submit: async (signal) => {
        const payload = {
          directory: input.directory,
          sessionID: input.sessionID,
          messageID: input.attempt.messageID,
          parts: sendParts(input.attempt, input.directory, input.audio?.wav),
          ...input.selection,
        }
        const options = submitOptions(signal, input.attempt, input.audio?.route)
        // The backend owns cancel → new prompt as one operation. Never race two HTTP calls.
        if (input.interrupt) await input.client.session.interruptPrompt(payload, options)
        else await input.client.session.promptAsync(payload, options)
        accepted?.()
      },
      lookup: (signal) => messageExists(input.client, input.directory, input.sessionID, input.attempt, signal),
      subscribe: (notify) =>
        feed.subscribe((event) => {
          if (event.type === "message.part.updated") {
            const part = event.properties.part
            if (receipt(part, input.sessionID, input.attempt)) notify({ type: "accepted" })
          }
          if (
            // An error event from the canceled turn is not a receipt for the new draft.
            !input.interrupt &&
            event.type === "session.error" &&
            event.properties.sessionID === input.sessionID &&
            event.properties.error
          )
            notify({ type: "error", error: event.properties.error })
        }),
    })
  }

  async function deliverExisting(input: ExistingDelivery & { version: number }) {
    const errorBaseline = feed.lastError?.id
    let postAccepted = false
    try {
      await postExisting(input, () => {
        postAccepted = true
      })
      clearUnconfirmed(input.attempt)
    } catch (error) {
      // 网络不确定只按稳定 ID 对账一次；绝不自动重发。
      const confirmed = await messageExists(input.client, input.directory, input.sessionID, input.attempt).catch(
        () => false,
      )
      if (confirmed) {
        clearUnconfirmed(input.attempt)
        return
      }
      const fresh = !input.interrupt && feed.lastError && feed.lastError.id !== errorBaseline ? feed.lastError.message : undefined
      settleSendError(input, postAccepted, error, fresh)
    }
  }

  // The menu and keyboard completions share one directory-scoped command list.
  const [commandList, setCommandList] = createSignal<Command[]>()
  const skillCommands = createMemo<SkillCommand[]>(() =>
    (commandList() ?? [])
      .filter((item) => item.name && !/\s/.test(item.name))
      .map((item) => ({
        id: item.name,
        trigger: item.name,
        source: item.source ?? "command",
        title: item.name,
        ...(item.description ? { description: item.description } : {}),
      })),
  )
  let commandRead: AbortController | undefined
  async function loadCommands() {
    commandRead?.abort()
    commandRead = new AbortController()
    const { signal } = commandRead
    setCommandList(undefined)
    setAction("failed", false)
    try {
      const { data } = await props.client.command.list({ directory: props.directory }, { signal, throwOnError: true })
      if (!Array.isArray(data)) throw new Error("Invalid command list")
      if (!signal.aborted) setCommandList(data)
    } catch {
      if (!signal.aborted) {
        setAction("failed", true)
        setCommandList([])
      }
    }
  }
  // Keep a connection free for the transcript. An explicit slash command can still load immediately.
  createEffect(() => {
    if (commandRead || (feed.status === "loading" && !action.prefix.startsWith("/"))) return
    void loadCommands()
  })
  const direct = createMemo(() => action.literal ? undefined : composerIntent(action.prefix, commandList()))
  createEffect(() => {
    if (!running()) setAction("queued", false)
  })

  // ── / 命令与 @ 文件补全 ────────────────────────────────────────────
  // 方向键选择候选时不移动光标。松键与单击同一位置都应保留选择和在途查询。
  const [completion, setCompletion] = createSignal<Trigger | undefined>(undefined, {
    equals: (a, b) => a?.kind === b?.kind && a?.end === b?.end && a?.query === b?.query,
  })
  const [completionActive, setCompletionActive] = createSignal(0)
  const [fileFailed, setFileFailed] = createSignal(false)
  const [fileItems, setFileItems] = createSignal<CompletionItem[]>()
  // undefined 表示还在等结果；只有明确的空列表才允许把未匹配的词当作正文发送。
  const completionItems = createMemo<CompletionItem[] | undefined>(() => {
    const trigger = completion()
    if (!trigger) return []
    if (trigger.kind === "mention") return fileItems()
    const needle = trigger.query.toLowerCase()
    return commandList()
      ?.filter((item) => item.name.toLowerCase().includes(needle))
      .slice(0, 20)
      .map((item) => ({ id: item.name, label: `/${item.name}`, detail: item.description }))
  })

  // 已查完且没有文件候选时，@ 只是正文。命令、查询中和读取失败仍需先处理。
  const passiveMention = () => completion()?.kind === "mention" && !fileFailed() && completionItems()?.length === 0
  const completing = () => !!completion() && !passiveMention()

  function refreshCompletion() {
    if (composing()) return
    if (draftElement) setCompletion(action.literal ? undefined : activeTrigger(draftElement.value, draftElement.selectionStart))
  }

  createEffect(on(completion, (trigger) => {
    setCompletionActive(0)
    setFileFailed(false)
    setFileItems(undefined)
    if (trigger?.kind !== "mention") return
    const request = new AbortController()
    const timer = setTimeout(async () => {
      try {
        const { data } = await props.client.find.files(
          { directory: props.directory, query: trigger.query, type: "file", limit: 20 },
          { throwOnError: true, signal: request.signal },
        )
        if (!request.signal.aborted) setFileItems((data ?? []).map((path) => ({ id: path, label: path })))
      } catch {
        if (!request.signal.aborted) {
          setFileFailed(true)
          setFileItems([])
        }
      }
    }, 150)
    onCleanup(() => {
      clearTimeout(timer)
      request.abort()
    })
  }))

  // 选中后光标留在原处（不提焦点到列表），继续敲参数或下一句。
  function pickCompletion(item: CompletionItem) {
    const trigger = completion()
    if (!trigger || !draftElement || !completionItems()?.includes(item)) return
    const next = replaceTrigger(draftElement.value, trigger, trigger.kind === "command" ? item.id : `@${item.id}`)
    // 正文保留 @path；输入框附件层决定按工作区路径引用，还是沿用文本附件展开。
    if (trigger.kind === "mention" && !attachProjectFile(item.id)) return
    draftElement.value = next.value
    draftElement.setSelectionRange(next.caret, next.caret)
    draftVersion++
    setHasText(next.value.trim().length > 0)
    scheduleDraft(next.value)
    setCompletion(undefined)
    draftElement.focus({ preventScroll: true })
  }

  // 打开候选时接管方向键与 Enter/Tab，避免 Enter 直接把半截命令发出去。
  function completionKey(event: KeyboardEvent): boolean {
    if (!completion()) return false
    if (event.key === "Escape") {
      event.preventDefault()
      setCompletion(undefined)
      return true
    }
    const items = completionItems()
    if (!items) {
      if (event.key !== "Enter" || event.shiftKey) return false
      event.preventDefault()
      return true
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!items.length) return false
      event.preventDefault()
      const step = event.key === "ArrowDown" ? 1 : -1
      setCompletionActive((index) => (index + step + items.length) % items.length)
      return true
    }
    if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
      const item = items[completionActive()]
      if (!item) return false
      event.preventDefault()
      pickCompletion(item)
      return true
    }
    return false
  }

  // 用户已经开始写下一稿时不覆盖；原文由错误提示说明，不能悄悄塞回别人的新内容里。
  function restoreText(text: string) {
    if (disposed || !draftElement || draftElement.value) return
    draftElement.value = text
    setHasText(!!text.trim())
    scheduleDraft(text)
    draftElement.focus({ preventScroll: true })
  }

  function canInsertSkill() {
    return !direct() && !attachments.files().length && !attachments.busy() && !hasNotes() && !pendingRoute()
  }

  function replaceDraft(value: string, undo?: string, literal = false) {
    if (!draftElement || disposed) return
    const previous = undo === undefined ? undefined : { text: undo, literal: action.literal }
    draftElement.value = value
    draftElement.setSelectionRange(value.length, value.length)
    draftVersion++
    setHasText(!!value.trim())
    scheduleDraft(value, literal)
    setAction("undo", previous)
    setCompletion(undefined)
    draftElement.focus({ preventScroll: true })
  }

  function attachProjectFile(path: string) {
    const absolute = /^(?:[A-Za-z]:)?[\\/]/.test(path) ? path : `${props.directory.replace(/[\\/]+$/, "")}/${path}`
    return attachments.attachPath({ filename: path.split(/[\\/]/).pop() || path, mime: "text/plain", path: absolute })
  }

  function referenceFile(path: string) {
    if (disposed || !draftElement || direct() || pendingRoute() || !attachProjectFile(path)) {
      setSendError(t("compose.fileError"))
      return false
    }
    const before = draftElement.value.slice(0, draftElement.selectionStart)
    const after = draftElement.value.slice(draftElement.selectionStart)
    const prefix = before + (before && !/\s$/.test(before) ? " " : "") + "@" + path + (/^\s/.test(after) ? "" : " ")
    replaceDraft(prefix + after)
    draftElement.setSelectionRange(prefix.length, prefix.length)
    setSendError(null)
    return true
  }

  createEffect(() => {
    if (props.compact || !readerActions || props.session?.parentID || props.desktop?.displayActive === false || archived()) return
    readerActions.register({
      client: props.client,
      projectID: props.session?.projectID ?? props.draft?.ownerID,
      directory: props.directory,
      sessionID: liveSessionID,
      workspace: props.session?.workspaceID,
      quote: quoteHistory,
      find: (query) => setSearchRequest({ query }),
      reference: referenceFile,
      templates: () => canInsertSkill() ? skillCommands().map((command) => ({
        name: "/" + command.trigger,
        description: command.description,
        insert: () => { if (!disposed && skillCommands().includes(command)) insertSkill(command) },
      })) : [],
      evidence: jumpToRow,
      recent: () => [...endings().values()].slice(-10).flatMap((turn) => collectTurnChecks({
        userMessageID: turn.user.id,
        directory: props.directory,
        messages: turn.assistants,
        parts: (id) => feedParts().get(id) ?? [],
      })).slice(-3).reverse(),
    })
  })

  function beginFileSearch() {
    if (!draftElement) return
    const before = draftElement.value
    replaceDraft(before + (before && !/\s$/.test(before) ? " @" : "@"), before)
    refreshCompletion()
  }

  function insertSkill(command: SkillCommand) {
    if (!draftElement || !canInsertSkill()) return
    const before = draftElement.value
    const prefix = insertSkillText(command.trigger)
    replaceDraft(prefix.text + before, before)
    draftElement.setSelectionRange(prefix.caret, prefix.caret)
  }

  // 主动开启新一轮时离开历史；只补充正在执行的这一轮时，尊重当前阅读位置。
  function followSubmission(leaveHistory: boolean) {
    if (liveSessionID && leaveHistory && !stick) void jumpLatest()
    keepFollowingOnSend()
  }

  async function sendDirect(input: DirectAction, original: string) {
    const sessionID = liveSessionID
    if (!sessionID) return
    const wasReverted = !!revertPoint()
    followSubmission(true)
    const version = takeDraft()
    setSendError(null)
    inFlight = true
    setSending(true)
    try {
      await runDirect(props.client, props.directory, sessionID, input, { ...identity(), agent: agent() })
    } catch (error) {
      if (disposed) return
      const detail = errorDetail(error)
      const base = t(input.kind === "shell" ? "reader.shell.failed" : "reader.command.failed")
      setSendError(detail ? `${base} ${detail}` : base)
      if (draftVersion === version && !attachments.files().length && !attachments.busy() && !hasNotes())
        restoreText(original)
    } finally {
      inFlight = false
      setSending(false)
      if (wasReverted && !disposed) void loadVersions()
    }
  }

  async function send(intent: "queue" | "normal" | "interrupt" | "confirmed-shell" = "normal") {
    if (inFlight || pendingRoute() || composing()) return
    const interrupt = intent === "interrupt"
    if (intent === "queue" && (!liveSessionID || props.session?.parentID ||
      !running() || stopping() || direct() || completing() || sending() || unconfirmed())) return
    if (interrupt && (!liveSessionID || !running() || stopping())) return
    // 未处理的 A 不能被 B 的 attempt 直接覆盖：先取回或明确放弃。
    const blocked = unconfirmed() ?? readUnconfirmed(unconfirmedKey, props.directory)
    if (blocked) {
      setUnconfirmed(blocked)
      setSendError(blocked.status === "failed" ? t("reader.sendError") : t("reader.sendUnknown"))
      return
    }
    const text = draftElement?.value ?? draft
    if (!sendable()) return

    if (completion()) {
      if (fileFailed()) return
      const items = completionItems()
      if (!items) return
      const selected = items[completionActive()]
      if (selected) return pickCompletion(selected)
    }
    const request = action.literal ? undefined : composerIntent(text, commandList())
    if (request) {
      if (request.kind === "unknown" || running() || interrupt) return
      if (attachments.files().length || hasNotes()) {
        setSendError(t("reader.command.attachments"))
        return
      }
      if (request.kind === "shell") {
        if (props.draft?.createWorktree && !prepared()) return
        if (intent !== "confirmed-shell" || !action.review) {
          setAction("review", true)
          return
        }
      }
      if (liveSessionID) return sendDirect(request, text)
    }

    // 点击那一刻固定会话/目录/身份：确认往返期间切走，不能把 A 的内容发进 B。
    // 每次显式发送都是新 attempt：服务端没有按 messageID 幂等执行，旧 ID 不能复用。
    const client = props.client
    const directory = props.directory
    // 先移交编辑框，再发请求；后端确认可能超过 8 秒，期间用户可以从空白写下一句。
    // Part IDs belong to the new message, not to the recoverable attachment chip.
    const files = attachments.files().map((f) => ({ ...f, id: Identifier.ascending("part") }))
    const comments = notes?.items().map((note) => ({ ...note, id: Identifier.ascending("part") })) ?? []
    const attempt: SendAttempt = {
      text,
      focus: adjacentWorkspace(),
      messageID: Identifier.ascending("message"),
      partID: text.trim() ? Identifier.ascending("part") : (files[0]?.id ?? comments[0]!.id),
      ...(comments.length ? { comments } : {}),
      ...(files.length ? { files } : {}),
    }
    const selection: SendSelection = {
      ...identity(),
      agent: agent(),
      ...(liveSessionID && running() && !interrupt ? { delivery: intent === "queue" || action.queued ? "queue" : "steer" } : {}),
    }
    if (text.includes(VISUAL_PROTOTYPE_REQUEST) && files.some((file) => file.filename === "webqa-before.jpg"))
      setVisualPrototypeTurn(attempt.messageID)
    const wasReverted = !!revertPoint()
    // 先清附件槽再写未确认槽：Web 附件的 data URL 同源复制两份会翻倍占 localStorage，
    // 而 attempt 已在内存里握着正文，清空附件槽不影响本次发送。
    followSubmission(interrupt || !running())
    const version = takeDraft()
    const pending: UnconfirmedSend = { ...attempt, status: "pending" }
    if (!writeUnconfirmed(unconfirmedKey, pending, true)) {
      restoreIntoDraft(attempt)
      setSendError(t("reader.windowFull"))
      return
    }
    setKeptDestination(undefined)
    notifyDraftChange(changeKey)

    inFlight = true
    setSending(true)
    setInterrupting(interrupt)
    setSendError(null)

    try {
      if (props.draft)
        await deliverDraft({ client, directory, attempt, selection, version, direct: request })
      else await deliverExisting({ client, directory, sessionID: liveSessionID!, attempt, selection, version, interrupt })
    } finally {
      inFlight = false
      setInterrupting(false)
      setSending(false)
      // 回滚后的重发会把旧后缀分岛、新消息接成兄弟版本；确认后刷新版本组。
      if (liveSessionID && wasReverted && !disposed) void loadVersions()
    }
  }

  createEffect(() => {
    const status = feed.status
    const rows = feed.rows.length
    if (autoFocused || status !== "ready" || rows > 0) return
    autoFocused = true
    // 只接管“页面没有焦点”的空会话首屏；输出、重连、切到旧历史或已有焦点时绝不抢。
    if (typeof document === "undefined") return
    const active = document.activeElement
    if (active && active !== document.body) return
    draftElement?.focus({ preventScroll: true })
  })

  // 已挂载的新 reader 也观察现有 feed/snapshot：旧实例随后确认并清掉磁盘槽时，
  // 本实例同 ID 的锁仍要解除（不能只依赖一次性的 hydrate GET）。不另开流或定时器。
  createEffect(() => {
    const pending = unconfirmed()
    if (!pending || pending.status !== "pending" || !liveSessionID) return
    const sessionID = liveSessionID
    const confirmed = feed.rows.some(
      (row) =>
        row.info.role === "user" &&
        row.info.id === pending.messageID &&
        row.parts.some((part) => receipt(part, sessionID, pending)),
    )
    if (!confirmed) return
    clearUnconfirmed(pending)
    setSendError(null)
  })

  createEffect(() => {
    const status = feed.status
    const rows = feed.rows
    if (rows.length === 0 || firstReady) return
    if (status === "loading" && feed.preview && !previewReady) {
      previewReady = true
      if (restoreTarget && rows.some((row) => row.info.id === restoreTarget!.id))
        void restoreReading(restoreTarget, true)
      else if (stick) {
        followNow()
        scheduleFollow()
      }
      return
    }
    if (status !== "ready") return
    firstReady = true
    const target = restoreTarget
    restoreTarget = undefined
    if (target) return void restoreReading(target)
    // 首开落在尾部：同步贴底一次，下一次布局后的校正由 ResizeObserver 或这里排队。
    followNow()
    scheduleFollow()
  })

  createEffect(() => {
    // ID-keyed measurements survive prepend plus tail trim, even if the count is unchanged.
    feed.rows.map((row) => row.info.id)
    rowWindow.prune()
    scheduleWindow()
  })

  createEffect(
    on(navigationReady, (ready) => {
      if (!liveSessionID || !ready) return
      const groups = feed.cachedVersions
      if (groups) setVersionGroups(groups)
      else void loadVersions()
      const stop = feed.subscribeConnected?.(() => void loadVersions(true))
      if (stop) onCleanup(stop)
    }),
  )

  onMount(() => {
    window.addEventListener("gui-v2:commands-changed", loadCommands)
    const remeasure = () => {
      rowWindow.invalidateWidth()
      if (stick) scheduleFollow()
      else scheduleWindow()
    }
    document.fonts?.addEventListener?.("loadingdone", remeasure)
    onCleanup(() => document.fonts?.removeEventListener?.("loadingdone", remeasure))
    rowWindow.observe(() => {
      if (stick) scheduleFollow()
      else scheduleWindow()
    })
    if (draftElement) {
      const saved = view?.selection
      if (view) view.selection = undefined
      if (saved && saved.length === draftElement.value.length && saved.checksum === (checksum(draftElement.value) ?? "")) {
        if (saved.focus && document.activeElement === document.body) draftElement.focus({ preventScroll: true })
        draftElement.setSelectionRange(saved.start, saved.end, saved.direction)
        draftElement.scrollTop = saved.top
      }
    }
    if (props.registerHandoff)
      onCleanup(
        props.registerHandoff((targetBucket, text) => {
            if (disposed || !props.draft || bucket !== targetBucket || !draftElement) return "not-mounted"
            if (
              inFlight ||
              imeComposing(draftElement) ||
              draftElement.value ||
              draft ||
              attachments.files().length ||
              attachments.busy() ||
              hasNotes() ||
              unconfirmed() ||
              readUnconfirmed(unconfirmedKey, props.directory)
            )
              return "occupied"
            draftElement.value = text
            draftVersion++
            setHasText(!!text.trim())
            scheduleDraft(text)
            flushDraft()
            return "applied"
          },
        ),
      )
    // 上次未确认的发送单独存着；刷新后按稳定 ID 对账一次，失败/未知都交给显式操作。
    const stored = readUnconfirmed(unconfirmedKey, props.directory)
    if (stored) void reconcileUnconfirmed(stored)
    // 只跟随本窗口同一份记录，不额外发起对账请求或重发。
    onCleanup(
      onDraftChange(changeKey, () => {
        const previous = unconfirmed()
        const current = readUnconfirmed(unconfirmedKey, props.directory)
        setUnconfirmed(current)
        if (previous && !current) setSendError(null)
        if (current?.status === "failed") setSendError(t("reader.sendError"))
        if (!bucket || !props.draft) return
        const next = preparedForBucket(bucket, props.draft)
        setPrepared(next)
      }),
    )
    // 侧栏只在用户显式开合时调用 hold；change() 同步排版后，本组件是唯一改 scrollTop 的地方。
    if (!props.compact && reflow) {
      const release = reflow((change) => {
        const element = viewport
        if (!element) return change()
        if (stick) {
          change()
          followNow()
          scheduleFollow()
          return
        }
        if (turnAnchor) {
          change()
          refreshWindow()
          return
        }
        // 用户上翻阅读时，以第一个可见真实 row 的视口偏移为锚，change() 后一次性补偿，
        // 不用观察器、定时器或 per-token 工作。
        const anchor = visibleAnchor()
        if (!anchor) return change()
        change()
        if (disposed || !anchor.node.isConnected) return
        const after = anchor.node.getBoundingClientRect().top - element.getBoundingClientRect().top
        element.scrollTop += after - anchor.targetOffset
        lastTop = element.scrollTop
        rememberAnchor()
      })
      onCleanup(release)
    }
    const element = viewport
    if (!element) return
    const reader = element.closest<HTMLElement>('[data-component="session-reader"]')
    const main = liveSessionID ? reader?.closest("main") : undefined
    // 居中正文外的留白属于 main，左右卡片下方的空白属于 stage。
    // 只接管这两个背景，正文、卡片、输入框和侧栏继续使用原生滚动。
    if (main) {
      const stage = element.parentElement
      const scrollGutter = (event: WheelEvent) => {
        if (event.target !== main && event.target !== stage) return
        if (event.defaultPrevented || event.ctrlKey || event.metaKey || event.shiftKey || !event.deltaY) return
        if (Math.abs(event.deltaX) > Math.abs(event.deltaY) || props.desktop?.displayActive === false) return
        const rect = element.getBoundingClientRect()
        if (event.clientY < rect.top || event.clientY >= rect.bottom || element.scrollHeight <= element.clientHeight) return
        const unit = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? element.clientHeight
          : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1
        onReaderInput()
        element.scrollTop += event.deltaY * unit
      }
      main.addEventListener("wheel", scrollGutter, { passive: true })
      onCleanup(() => main.removeEventListener("wheel", scrollGutter))
    }
    const split = liveSessionID ? reader?.closest<HTMLElement>(".gui-v2-split") : undefined
    // Docking changes the observed transcript itself. Apply the layout once outside
    // resize delivery, then align the composer to the space left by the panels.
    let layoutFrame: number | undefined
    const layoutReader = () => {
      layoutFrame = undefined
      if (split && reader) {
        const available = split.clientWidth
        const width = reader.clientWidth
        setRailFits(available >= TURN_RAIL_MIN_WIDTH && width >= 1000)
        setDockFits(available >= 1200 && width >= 860)
      }
      if (reader && main) reader.style.setProperty("--session-reader-compose-width", element.clientWidth + "px")
    }
    layoutReader()
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver((entries) => {
            if (
              layoutFrame === undefined &&
              (split || main) &&
              entries.some(({ target }) => target === split || target === reader || target === element)
            ) {
              layoutFrame = requestAnimationFrame(layoutReader)
            }
            const width = rowList?.clientWidth ?? 0
            if (width > 0 && width !== rowListWidth) {
              if (rowListWidth) rowWindow.invalidateWidth()
              rowListWidth = width
              scheduleWindow()
            }
            if (stick) return scheduleFollow()
            if (turnAnchor) return scheduleWindow()
            // The browser's scroll anchor is disabled. Preserve the settled reading row
            // when an image/font/stream expands above it, not when only the tail grows.
            const anchor = settledAnchor
            if (
              !anchor?.node.isConnected ||
              locations.active ||
              prepending ||
              disposed ||
              props.desktop?.displayActive === false ||
              Math.abs(element.scrollTop - lastTop) > 1
            )
              return
            const offset = anchor.node.getBoundingClientRect().top - element.getBoundingClientRect().top
            if (Math.abs(offset - anchor.offset) < 1) return
            element.scrollTop += offset - anchor.offset
            lastTop = element.scrollTop
          })
    observer?.observe(element)
    if (split && reader) {
      observer?.observe(split)
      observer?.observe(reader)
    } else if (liveSessionID) setRailFits(true)
    if (content) observer?.observe(content)
    const onPageHide = () => {
      rememberAnchor()
      flushDraft()
    }
    window.addEventListener("pagehide", onPageHide)
    onCleanup(() => {
      // 离开视图前记下阅读处；DOM 已脱离文档时沿用滚动停下时记下的那一份。
      rememberAnchor()
      if (view && draftElement) rememberSelection(view, draftElement)
      disposed = true
      commandRead?.abort()
      window.removeEventListener("gui-v2:commands-changed", loadCommands)
      versionRead?.abort()
      locations.abort()
      clearSearchMark()
      window.removeEventListener("pagehide", onPageHide)
      observer?.disconnect()
      if (layoutFrame !== undefined) cancelAnimationFrame(layoutFrame)
      if (windowFrame !== undefined) cancelAnimationFrame(windowFrame)
      if (followFrame !== undefined) cancelAnimationFrame(followFrame)
      followFrame = undefined
      if (anchorTimer !== undefined) clearTimeout(anchorTimer)
      anchorTimer = undefined
      clearDraftTimer()
      // 卸载时补一次写入；输入事件可能还在防抖窗口里。
      flushDraft()
    })
  })

  const hasRows = () => feed.rows.length > 0
  // 右栏预览按目录绑定；没有 WorkspaceInspector（嵌入式读者）时工件卡回退系统打开。
  const openHtml = inspector
    ? (target: HtmlPreviewTarget) => inspector.html(props.directory, target)
    : undefined
  createEffect(() => {
    const pending = visualPrototypeTurn()
    if (!pending) return
    const turn = [...endings().values()].find((turn) => turn.user.id === pending)
    if (!turn) return
    setVisualPrototypeTurn(undefined)
    if (!inspector?.visualHtml) return
    const paths = collectTurnDeliverables({
      userMessageID: pending, directory: props.directory, messages: turn.assistants,
      parts: (id) => feedParts().get(id) ?? [],
    }).filter((file) => file.kind === "page" && /^(?:docs\/)?Visual\//.test(file.path))
    if (paths.length !== 1) return
    const target = projectHtmlPreviewTarget(props.directory, paths[0]!.path)
    if (target) inspector.visualHtml(props.directory, target)
  })
  const openBodyFile = (event: MouseEvent) => {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return
    if (!(event.target instanceof Element)) return
    const anchor = event.target.closest('[data-markdown] a[href]')
    const href = anchor?.getAttribute("href")
    if (!href) return
    const target = previewTargetFromLink(props.directory, href)
    if (target?.kind === "html" && openHtml) {
      event.preventDefault()
      openHtml(target.target)
    } else if (target?.kind === "file" && inspector?.file) {
      event.preventDefault()
      inspector.file(props.directory, target.path, Number(href.match(/#L(\d+)/)?.[1]) || undefined)
    }
  }
  const [suggestionFocused, setSuggestionFocused] = createSignal(false)
  const [suggestionBlocked, setSuggestionBlocked] = createSignal(true)
  const [observedFinish, setObservedFinish] = createSignal<string>()
  if (liveSessionID && props.mode === "code") onCleanup(feed.subscribe((event) => {
    if (event.type !== "message.updated") return
    const info = event.properties.info
    if (info.sessionID === liveSessionID && info.role === "assistant" && info.time.completed &&
      info.finish === "stop" && !info.error && !info.summary) setObservedFinish(info.id)
  }))
  const suggestionTail = createMemo(() => {
    if (!liveSessionID || props.mode !== "code" || !props.session || props.session.parentID ||
      archived() || feed.status !== "ready" || feed.preview || feed.newer) return
    const turn = turns().at(-1)
    const last = turn?.assistants.at(-1)
    if (!turn?.complete || turn.finish !== "stop" || !last?.time.completed ||
      last.error || last.summary || last.id !== feed.rows.at(-1)?.info.id ||
      deferSuggestion(turn.text) ||
      turn.assistants.some((row) => (feedParts().get(row.id) ?? []).some(
        (part) => part.type === "tool" && part.state.input.background === true,
      ))) return null
    return observedFinish() === last.id ? { id: last.id } : null
  }, undefined, { equals: (a, b) => a === b || (!!a && !!b && a.id === b.id) })
  const suggestions = createComposerNextStep({
    tail: suggestionTail,
    available: () => suggestionFocused() && !hasText() && (draftElement?.value ?? draft) === "" && !running() && !suggestionBlocked() &&
      !completion() && !unconfirmed() && !sending() && !attachments.busy() && !attachments.files().length &&
      !hasNotes() && props.desktop?.displayActive !== false,
    mode: () => suggestionMode(props.client),
    rule: () => {
      const turn = turns().at(-1)
      if (!turn) return
      return failureSuggestion(collectTurnChecks({
        userMessageID: turn.user.id,
        directory: props.directory,
        messages: turn.assistants,
        parts: (id) => feedParts().get(id) ?? [],
      }))
    },
    model: async (turnID, signal) => {
      if (!liveSessionID) return
      const { data } = await props.client.session.composerSuggestion(
        { directory: props.directory, sessionID: liveSessionID, turnID },
        { signal, throwOnError: true },
      )
      return signal.aborted ? undefined : data.intent
    },
  })
  const suggestionHint = createUniqueId()
  function acceptSuggestion(event: KeyboardEvent) {
    if (event.key !== "Tab" || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return false
    const text = suggestions.text()
    if (!text || !draftElement || draftElement.value !== "" || !starterReady()) return false
    event.preventDefault()
    suggestions.dismiss()
    pickStarter(text)
    return true
  }

  const homeComposer = () => !!props.homeContext || !!props.dailyHistory
  const starterReady = () =>
    !hasText() && !unconfirmed() && !sending() && !attachments.busy() && !attachments.files().length && !hasNotes()
  function pickStarter(text: string) {
    if (!draftElement || !starterReady() || draftElement.value.trim() || imeComposing(draftElement)) return
    draftElement.value = text
    draftVersion++
    setHasText(true)
    scheduleDraft(text)
    flushDraft()
    draftElement.focus({ preventScroll: true })
    draftElement.setSelectionRange(text.length, text.length)
  }

  const localDeliverables = () => !props.session?.workspaceID && ["desktop:local", "sidecar"].includes(props.serverKey)
  const voiceDraft = props.mode === "chat" && (!liveSessionID || props.compact || !!props.dailyHistory)
  const voiceOwner = props.draft?.ownerID ?? props.session?.companionID
  const audioModel = createMemo(() => {
    const model = identity().model
    if (!voiceChat || !model || model.providerID !== "openai") return
    const entry = turnProviders()?.find((p) => p.id === model.providerID)?.models[model.modelID]
    const route = entry?.options?.redspaceVoiceRoute
    if (entry?.id === model.modelID && supportsMediaClips(entry) && typeof route === "string" && route.trim()) {
      return { id: entry.id, name: entry.name, route }
    }
  }, undefined, { equals: (a, b) => a?.id === b?.id && a?.route === b?.route && a?.name === b?.name })
  const canRecord = () => !!(liveSessionID || voiceDraft) && !props.session?.parentID && !archived() &&
    voiceOwner === (props.draft?.ownerID ?? props.session?.companionID) && props.draft?.isCurrent?.() !== false &&
    ["desktop:local", "sidecar"].includes(props.serverKey)
  const voice = bridge && (liveSessionID || voiceDraft) && createSessionVoice({
    bridge,
    enabled: canRecord,
    sessionID: voiceDraft ? "daily-draft" : liveSessionID!,
    title: () => latestSession()?.title || props.companionName || t("reader.startChat"),
    audioModel,
    scope: { client: props.client, key: draftKey },
    busy: running,
    draftOnly: !!voiceDraft,
    insertDraft: (text) => {
      if (!draftElement || !clipboardAvailable() || imeComposing(draftElement)) return false
      const before = draftElement.value
      replaceDraft([before, text].filter(Boolean).join("\n"), before)
      flushDraft()
      return true
    },
    blocked: () => sending() || stopping() || !!unconfirmed() || !!revertPoint() || !!pendingRoute() ||
      (!!liveSessionID && feed.status !== "ready") || !!feed.preview,
    async send(text, audio) {
      if (audio && (audio.consent.aborted || audioModel()?.route !== audio.route)) return
      // Keep keyboard drafts, files, review comments and direct commands completely out of this attempt.
      const attempt: SendAttempt = {
        text, focus: adjacentWorkspace(), messageID: Identifier.ascending("message"), partID: Identifier.ascending("part"),
        ...(audio && { voice: true }),
      }
      const selection = { ...identity(), agent: agent() }
      const delivery = { client: props.client, directory: props.directory, attempt, selection, audio }
      inFlight = true
      setSending(true)
      try {
        followSubmission(true)
        if (!liveSessionID) {
          if (!audio || !props.draft || readUnconfirmed(unconfirmedKey, props.directory)) throw new Error("No active conversation")
          if (!writeUnconfirmed(unconfirmedKey, { ...attempt, status: "pending" }, true)) {
            setSendError(t("reader.windowFull"))
            return
          }
          notifyDraftChange(changeKey)
          setSendError(null)
          await deliverDraft({ ...delivery, version: draftVersion })
          return
        }
        await postExisting({ ...delivery, sessionID: liveSessionID, interrupt: false })
        return attempt.messageID
      } finally {
        inFlight = false
        if (!disposed) setSending(false)
      }
    },
    reply(messageID) {
      const turn = turns().find((item) => item.user.id === messageID)
      if (!turn?.complete) return
      const end = turn.assistants.at(-1)
      if (!end || end.error || end.parentID !== messageID) return ""
      const parts = feedParts().get(end.id)
      return parts?.flatMap((part) => part.type === "text" && !part.synthetic && !part.ignored ? [part.text] : []).join("\n") || undefined
    },
  })

  // The workspace keys the reader by session. Revoke the side stream on archive,
  // but never recreate it for main-stream tokens, title updates or model changes.
  const showSkills = () => !props.session?.parentID
  const filesOwner = props.session?.companionID ?? (props.draft?.mode === "chat" && props.draft.ownerID)
  const skills = () => (
    <SkillDeck
      commands={skillCommands()}
      loaded={loadedSkills()}
      canInsert={canInsertSkill()}
      withDraft={hasText()}
      showLabel={!!props.homeContext && !liveSessionID}
      onFile={() => beginFileSearch()}
      onRetry={action.failed ? loadCommands : undefined}
      starters={starterReady() && !running() && (!hasRows() || props.dailyHistory) ? sessionStarters[guiV2Locale][sideMode] : undefined}
      onStarter={pickStarter}
      files={filesOwner ? {
        label: guiV2Locale === "zh" ? "最近成品" : "Recent files",
        render: (close) => <DailyFiles owner={filesOwner} directory={props.directory} client={props.client}
          quote={(text) => {
            if (!quoteToDraft(text)) return false
            close()
            return true
          }} />,
      } : undefined}
      onInsert={insertSkill}
    />
  )
  const inlineSkills = () => props.compact && props.dailyHistory && !liveSessionID
  const showSessionTools = () => !!props.session && !!liveSessionID
  const sideEligible = createMemo(() => !!props.session && !props.session.parentID && !archived())
  const sideChat = createMemo(() => {
    if (!liveSessionID || props.compact || !sideEligible() || dock?.group()) return
    return untrack(() => createSideChat({
      client: props.client,
      serverKey: props.serverKey,
      directory: props.directory,
      sessionID: liveSessionID,
      mode: sideMode,
      soul: props.soul,
      companionID: props.session?.companionID,
      model: () => identity().model,
      variant: () => identity().variant,
      context: () => sideChatContext(viewport, feedParts()),
    }))
  })
  const paired = () => dock?.name() && (sideMode === "code" || props.compact) ? dock : undefined
  const sideChatOpen = createMemo(() => !paired() && !!sideChat()?.visible())
  const canQuote = () => clipboardAvailable() && !unconfirmed() && !inFlight && !imeComposing(draftElement) && !direct()
  function quoteHistory(text: string) {
    if (!draftElement?.getClientRects().length || draftElement.disabled || draftElement.readOnly ||
      draftElement.closest("[inert],[hidden]")) return false
    return quoteToDraft(text)
  }
  function quoteToDraft(text: string, file?: File) {
    if ((!text.trim() && !file) || !draftElement || !canQuote()) return false
    if (text.trim()) {
      const before = draftElement.value
      replaceDraft(appendSideChatQuote(before, text) + "\n\n", before, action.literal)
    }
    if (file) void attachments.add([file])
    flushDraft()
    return true
  }
  const editor = { directory: props.directory, insert: quoteToDraft, focus: () => draftElement?.focus({ preventScroll: true }) }
  const panel = (store: SideChat) => (
    <SideChatPanel
      store={store}
      client={props.client}
      mode={sideMode}
      soul={props.soul}
      companionID={props.session?.companionID}
      companionName={props.companionName}
      onQuote={paired()?.toWorkspace.insert ?? quoteToDraft}
      canQuote={canQuote}
      daily={paired()?.toDaily()}
    />
  )
  createEffect(() => {
    if (props.session?.parentID || archived()) return
    if (props.dailyHistory) return dock?.registerDaily(editor)
    const target = paired()
    if (!target || props.compact) return
    const store = sideChat()
    target.registerWorkspace({
      ...editor,
      view: () => ({
        sessionID: liveSessionID,
        title: latestSession()?.title,
        partner: assistant().name,
        activity: running() ? "busy" : feed.status === "ready" ? "idle" : undefined,
      }),
      temporary: store ? { store, render: () => panel(store) } : undefined,
    })
  })
  const crossQuote = createMemo(() => {
    const target = paired()
    if (!target || props.session?.parentID) return
    if (props.compact) return target.workspace() && target.toWorkspace
    return target.toDaily()
  })
  const temporary = () => props.compact ? dock?.store() : sideChat()
  const groupLabel = () => dock?.group() && !props.session?.parentID ? quoteGroup : undefined
  const askTemporary = (text: string) => (groupLabel() ? dock : paired())?.show("temporary", text) ?? !!sideChat()?.open(text)

  let moveTurn: ((current: string, step: number) => Promise<void>) | undefined
  const ownsSearch = () => {
    const side = document.activeElement?.closest("#daily-dock")
    return props.compact ? !!side && !!document.activeElement?.closest("#dock-daily") : !side
  }
  bindShortcut(findTextKey, () => {
    if (!ownsSearch() || !liveSessionID || !viewport?.getClientRects().length) return false
    const selected = window.getSelection()
    const query = selected && viewport.contains(selected.anchorNode) && viewport.contains(selected.focusNode)
      ? selected.toString().trim() : ""
    setSearchRequest({ query: query.length <= 256 ? query : "", fill: true })
  })
  if (!props.compact) {
    bindShortcut(focusDraftKey, () => {
      if (!draftElement) return false
      const side = dock?.state.active === "temporary" ? '#dock-temporary textarea[data-slot="side-chat-input"]'
        : '#dock-daily textarea[data-slot="draft"]'
      const other = dock?.state.open && document.querySelector<HTMLTextAreaElement>(side)
      const target = other && !other.disabled && other.getClientRects().length &&
        (document.activeElement === draftElement || !draftElement.getClientRects().length) ? other : draftElement
      if (target.disabled || !target.getClientRects().length) return false
      target.focus({ preventScroll: true })
    })
    const matchScope = new AbortController()
    onCleanup(() => matchScope.abort())
    // Consume a history link after the initial reading position has settled. A
    // later manual navigation supersedes it through the same slot as local search.
    createEffect(() => {
      const target = readerActions?.passage()
      if (!target || target.hit.sessionID !== liveSessionID || target.client !== props.client ||
        target.projectID !== props.session?.projectID || target.workspace !== props.session?.workspaceID ||
        target.href !== location.hash || pathKey(target.directory) !== pathKey(props.directory) ||
        props.desktop?.displayActive === false || !navigationReady()) return
      readerActions?.clearPassage()
      untrack(() => {
        const located = locateSearchHit(target.hit, target.query, matchScope.signal)
        const generation = readGeneration
        const missing = () => {
          if (!disposed && generation === readGeneration) setMissingPassage(true)
        }
        void located.then((found) => {
          if (!found) missing()
        }, (error) => {
          if (error?.name !== "AbortError") missing()
        })
      })
    })
    function stepMatch(step: number) {
      if (!ownsSearch() || !matches?.hits.length || !viewport?.getClientRects().length) return false
      const n = matches.hits.length
      matchPosition = matchPosition < 0 ? (step > 0 ? 0 : n - 1) : (matchPosition + step + n) % n
      void locateSearchHit(matches.hits[matchPosition]!, matches.q, matchScope.signal).catch(() => {})
    }
    bindShortcut(previousMatchKey, () => stepMatch(-1))
    bindShortcut(nextMatchKey, () => stepMatch(1))
  }
  function currentTurn() {
    if (!viewport) return
    if (turnAnchor) return turnAnchor
    if (props.compact) {
      if (stick && !feed.newer) return turns().at(-1)?.user.id
      const id = visibleAnchor()?.id
      const row = feed.rows.find((item) => item.info.id === id)?.info
      if (row) return row.role === "assistant" ? row.parentID : row.id
    }
    return turns().findLast((turn) =>
      (rowWindow.top(turn.user.id) ?? Infinity) <= viewport!.scrollTop + 10)?.user.id ?? turns()[0]?.user.id
  }
  function stepTurn(step: number) {
    if (!ownsSearch() || !moveTurn || !navigationReady() || completing() || !viewport?.getClientRects().length) return false
    const visible = currentTurn()
    if (visible) void moveTurn(visible, step)
  }
  bindShortcut(previousTurnKey, () => stepTurn(-1))
  bindShortcut(nextTurnKey, () => stepTurn(1))

  const reader = (
    <section
      data-component="session-reader"
      data-state={feed.status}
      data-draft={props.draft ? "" : undefined}
      aria-busy={feed.status === "loading" || feed.loadingOlder}
    >
      <SideSelection
        store={temporary()}
        groupLabel={groupLabel()}
        embedded={!!paired()}
        crossQuote={crossQuote()}
        ask={askTemporary}
        selection={(selection) => viewport && sideChatSelection(viewport, feedParts(), selection)}
      />
      <Show when={(props.mode === "chat" || searchRequest()) && liveSessionID}>
        {(id) => (
          <SessionSearch
            request={searchRequest()}
            onPage={rememberMatches}
            toggleHost={searchHost()}
            onTitles={readerActions?.titles()}
            onCollapse={props.mode === "code" ? () => setSearchRequest(undefined) : undefined}
            client={props.client}
            directory={props.directory}
            sessionID={id()}
            onLocate={locateSearchHit}
            onClear={clearSearchMark}
            collapsible
          />
        )}
      </Show>
      <div class="session-reader-stage">
        <Show when={!props.compact && liveSessionID}>{sessionTabDock?.()}</Show>
        <Show when={(!props.compact || searchHost()) && liveSessionID}>
          {(sessionID) => (
            <SessionTurnRail
              client={props.client}
              directory={props.directory}
              sessionID={sessionID()}
              toggleHost={props.compact ? searchHost() : undefined}
              currentTurn={currentTurn}
              visible={navigationReady() && (props.compact
                ? !dock || (dock.state.open && (dock.state.split || dock.state.active === "daily"))
                : railFits() && !inspector?.isOpen?.() && !sideChatOpen())}
              revision={`${outlineBranch()}:${outlineTail() ?? ""}`}
              onJump={jumpToTurn}
              registerNavigation={(navigate) => { moveTurn = navigate }}
            />
          )}
        </Show>
        {/* Leave enough tail room for a small upward scroll without clipping the final summary. */}
        <div
          class="session-reader-viewport"
          data-slot="viewport"
          style={{ "padding-block-end": hasRows() ? `${AT_BOTTOM_PX + 8}px` : undefined }}
          ref={viewport}
          tabIndex={0}
          aria-label={t("reader.viewport")}
          onScroll={onScroll}
          onWheel={onReaderInput}
          onPointerDown={onReaderInput}
          onKeyDown={onReaderInput}
        >
          {/* 常驻包装层让尺寸观察在加载态也能订阅；状态切换不会把已读行无条件卸掉。 */}
          <div class="session-reader-stream" ref={(el) => {
            content = el
            el.addEventListener("click", openBodyFile, true)
            onCleanup(() => el.removeEventListener("click", openBodyFile, true))
          }}>
            <Show when={props.dailyHistory && !feed.more && !feed.newer && !feed.loadingOlder}>
              {props.dailyHistory?.(props.companionAvatar)}
            </Show>
            <Show when={!hasRows() && feed.status === "loading"}>
              <p class="session-reader-state" role="status">
                {t("loading")}
              </p>
            </Show>
            <Show when={!hasRows() && feed.status === "error"}>
              <div class="session-reader-state" data-state="error" role="alert">
                <p>{t("reader.error")}</p>
                <button type="button" class="gui-v2-button" onClick={() => feed.retry()}>
                  {t("retry")}
                </button>
              </div>
            </Show>
            <Show when={!hasRows() && (props.draft || feed.status === "ready")}>
              <div class="session-reader-welcome" data-state="empty">
                <Show when={homeComposer() || (props.mode === "chat" && props.draft)} fallback={
                  <>
                    <h2>{t(props.mode === "chat" ? "reader.startChat" : "reader.startCode")}</h2>
                    <p>{t("reader.draftHint")}</p>
                  </>
                }>
                  <DailyGreeting mode={props.mode} compact={props.compact} name={props.companionName} />
                </Show>
              </div>
            </Show>
            <Show when={hasRows()}>
              <div class="session-reader-list">
                {/* 固定高度的槽位：more 切换时不往正文上方插入高度，阅读锚点不被打断。 */}
                <div class="session-reader-older-slot">
                  <Show when={feed.more}>
                    <button
                      type="button"
                      class="gui-v2-button session-reader-older"
                      data-slot="older"
                      aria-live="polite"
                      disabled={feed.loadingOlder || feed.status !== "ready"}
                      onClick={() => void loadOlder()}
                    >
                      {feed.loadingOlder ? t("reader.loadingOlder") : feed.olderFailed ? t("reader.olderFailed") : t("reader.older")}
                    </button>
                  </Show>
                </div>
                <MarkedProvider deferMedia workspaceImageLinks>
                  <div
                    class="session-reader-window"
                    ref={rowList}
                    style={{
                      "padding-top": `${rowWindow.before()}px`,
                      "padding-bottom": `${rowWindow.after()}px`,
                    }}
                  >
                    <For each={rowWindow.rows()}>
                      {(row) => {
                        const ending = createMemo(() => endings().get(row.info.id))
                        // 只有该轮全部 assistant 完成后才结算工件，运行中不把半轮结果当最终产出。
                        const outputs = createMemo(() => {
                          const turn = ending()
                          if (!turn) return []
                          return collectTurnDeliverables({
                            userMessageID: turn.user.id,
                            directory: props.directory,
                            messages: turn.assistants,
                            parts: (messageID) => feedParts().get(messageID) ?? [],
                          })
                        })
                        const deliveries = createMemo(() => {
                          const turn = ending()
                          const last = turn?.assistants.at(-1)
                          if (!last || last.error || last.summary || (turn?.finish && turn.finish !== "stop"))
                            return { files: outputs(), images: [] }
                          return replyDeliveries(props.directory, feedParts().get(last.id) ?? [], outputs())
                        })
                        const checks = createMemo(() => {
                          const turn = ending()
                          if (!turn) return []
                          return collectTurnChecks({
                            userMessageID: turn.user.id,
                            directory: props.directory,
                            messages: turn.assistants,
                            parts: (messageID) => feedParts().get(messageID) ?? [],
                          })
                        })
                        return (
                          <div class="session-reader-window-item" ref={(el) => rowWindow.bind(el, row.info.id)}>
                            <SessionMessageContent
                              row={row}
                              rows={feed.rows}
                              compactingSince={latestSession()?.time.compacting}
                              client={props.client}
                              directory={props.directory}
                              sessionID={liveSessionID!}
                              view={view}
                               assistant={assistant()}
                               editAssistant={props.mode === "code" && !props.soul}
                              source={feed.source}
                              actions={messageActions}
                              compactUsage={props.compact || compactSteps().has(row.info.id)}
                              onQuote={canQuote() ? quoteToDraft : undefined}
                              crossQuote={crossQuote()}
                              onSideQuote={temporary() || groupLabel() ? askTemporary : undefined}
                              sideQuoteLabel={groupLabel()}
                              timingNow={liveTimedMessage() === row.info.id ? timingNow : undefined}
                            />
                            <Show when={ending()}>
                              {(turn) => {
                                const stats = () => <ReaderTurnStats turn={turn()} providers={turnProviders()}
                                  primary={latestEnding() === row.info.id} view={view} onTool={jumpToRow} />
                                return <Show when={props.compact} fallback={stats()}>
                                  <details class="daily-stats">
                                    <summary>{guiV2Locale === "zh" ? "本轮详情" : "Turn details"}</summary>
                                    {stats()}
                                  </details>
                                </Show>
                              }}
                            </Show>
                            <Show when={ending()}>
                              <Show when={props.mode === "chat" && ending()?.tools.some((tool) => tool.tool === "reminder")}>
                                <ReminderReceipts turn={ending()!} parts={(id) => feedParts().get(id) ?? []} />
                              </Show>
                              <TurnDeliverablesPanel
                                files={deliveries().files}
                                previews={inspector?.file && deliveries().images.length ? (
                                  <VisualDeliveries client={props.client} directory={props.directory}
                                    turn={row.info.id} images={deliveries().images} open={(path) => inspector.file?.(props.directory, path)} />
                                ) : undefined}
                                client={props.client}
                                local={localDeliverables()}
                                onQuote={quoteToDraft}
                                verification={checks().length ? (
                                  <TurnVerificationPanel
                                    checks={checks()}
                                    onEvidence={jumpToRow}
                                    canPrepare={() => starterReady() && !running() && !archived()}
                                    onPrepare={(prompt) => pickStarter(prompt)}
                                    onLocation={inspector?.file && ((path, line) => inspector.file?.(props.directory, path, line))}
                                  />
                                ) : undefined}
                                directory={props.directory}
                                onOpenHtml={openHtml}
                                onViewFile={inspector?.file && ((path) => inspector.file?.(props.directory, path))}
                                onSource={revealDeliverable}
                              />
                            </Show>
                          </div>
                        )
                      }}
                    </For>
                  </div>
                </MarkedProvider>
                <Show when={feed.newer}>
                  <button
                    type="button"
                    class="session-reader-newer"
                    data-slot="newer"
                    onClick={() => void jumpLatest()}
                  >
                    {t("reader.newer")}
                  </button>
                </Show>
              </div>
            </Show>
          </div>
        </div>
        {/* 已读行在场时，重连/补拉只叠加浮层，不往正文上方插入高度把内容推走。 */}
        <Show when={hasRows() && feed.status === "loading"}>
          <p class="session-reader-overlay" role="status">
            {t("loading")}
          </p>
        </Show>
        <Show when={hasRows() && feed.status === "error"}>
          <div class="session-reader-overlay session-reader-overlay-error" role="alert">
            <span>{t("reader.error")}</span>
            <button type="button" class="gui-v2-button" onClick={() => feed.retry()}>
              {t("retry")}
            </button>
          </div>
        </Show>
        <Show when={missingPassage()}>
          <div class="session-reader-overlay session-reader-overlay-error" role="alert">
            <span>{t("reader.passageMissing")}</span>
            <button type="button" class="gui-v2-button" onClick={() => setMissingPassage(false)}>{t("reader.dismiss")}</button>
          </div>
        </Show>
        <Show when={latestFailed()}>
          <div class="session-reader-overlay session-reader-overlay-error" data-slot="latest-error" role="alert">
            <span>{t("reader.latestError")}</span>
            <button type="button" class="gui-v2-button" onClick={() => void jumpLatest()}>
              {t("retry")}
            </button>
          </div>
        </Show>
        <Show when={!props.compact && props.session && liveSessionID && !archived()}>
          <ReaderCapsules
            serverKey={props.serverKey}
            titleRow={props.titleRow}
            dockFits={dockFits()}
            sideChatOpen={sideChatOpen()}
            client={props.client}
            directory={props.directory}
            sessionID={liveSessionID!}
            session={latestSession()}
            feed={feed}
            quota={quota}
            providerID={identity().model?.providerID}
            busy={running()}
            onJump={jumpToRow}
            onSearchPage={rememberMatches}
            onSearchHit={searchRequest() ? undefined : locateSearchHit}
            onClearSearch={clearSearchMark}
            reviewRequest={reviewFocus()}
            onConstruction={inspector?.construction && (() => inspector.construction?.(props.directory, liveSessionID!))}
            renderReview={(active, preview) => (
              <ProjectPanel
                autoPreview={preview()}
                workspace={props.session?.workspaceID}
                kind="changes"
                embedded
                open={active()}
                client={props.client}
                eventSource={props.eventSource}
                directory={props.directory}
                sessionID={liveSessionID!}
                review={notes}
                focusChange={reviewFocus()}
                onRestoreReview={(anchor) => setReviewFocus({ ...anchor })}
              />
            )}
          />
        </Show>
      </div>
      <Show when={rewind.revision} keyed>
        {(target) => (
          <RevisionConfirm
            revision={target.value}
            busy={!!rewind.revising}
            error={rewind.revisionError}
            onCancel={() => setRewind("revision", undefined)}
            onConfirm={(body) => void revise(target.messageID, body)}
          />
        )}
      </Show>
      <Show when={rewindTarget()} keyed>
        {(id) => (
          <RewindConfirm
            onCancel={() => setRewindTarget(undefined)}
            onConfirm={() => {
              setRewindTarget(undefined)
              if (!archived() && feed.rows.some((row) => row.info.id === id && rewindable(row))) void revertTo(id)
            }}
          />
        )}
      </Show>
      <Show when={liveSessionID && !archived()}>
        <SessionControls
          client={props.client}
          serverKey={props.serverKey}
          directory={props.directory}
          sessionID={liveSessionID!}
          feed={feed}
          compactingSince={latestSession()?.time.compacting}
          timingNow={timingNow}
          onRunningChange={setRunning}
          onSuggestionBlocked={setSuggestionBlocked}
          onStoppingChange={setStopping}
          onRequestResolved={() => {
            if (props.desktop?.displayActive !== false) void jumpLatest()
          }}
          interrupting={interrupting()}
          stopTarget={primaryStop() ? stopTarget() : undefined}
        />
      </Show>
      <Show when={props.mode === "chat" && liveSessionID && !latestSession()?.parentID && !archived() && !running() &&
        !sending() && !feed.newer && !feed.preview && feed.status === "ready"}>
        <OfficeProgress turn={turns().at(-1)} parts={(id) => feedParts().get(id) ?? []} jump={jumpToRow} quote={quoteToDraft} />
      </Show>
      <Show when={props.mode === "code" && !props.compact && liveSessionID && !latestSession()?.parentID && !archived() && !running() && feed.status === "ready"}>
        <SessionRecovery client={props.client} directory={props.directory} sessionID={liveSessionID!} onJump={jumpToRow} />
      </Show>
      <div class="session-reader-compose-shell">
        <div class="session-reader-compose-tools" data-slot="session-delivery">
          <Show when={!archived() && ((showSkills() && !inlineSkills()) || showSessionTools() || (voice && canRecord()))}>
            <aside class="session-reader-accessories" data-slot="composer-accessories">
              <Show when={showSkills()}>
                {skills()}
              </Show>
              <Show when={canRecord()}>{voice && voice.trigger()}</Show>
              <Show when={showSessionTools()}>
                <ReaderContextUsage
                  client={props.client}
                  directory={props.directory}
                  sessionID={liveSessionID!}
                  session={latestSession()}
                  selection={identity()}
                  feed={feed}
                  busy={running()}
                />
                <Show when={!paired() && sideChat()} keyed>
                  {(store) => <SideChatEntry store={store} />}
                </Show>
                <Show when={!props.compact && !props.session?.parentID}>
                  <ComputerAccessory sessionID={liveSessionID!} agent={agent()} originalAgent={props.agent} />
                </Show>
                <SessionBackground
                  client={props.client}
                  directory={props.directory}
                  sessionID={liveSessionID!}
                  busy={running()}
                  source={feed.source}
                />
              </Show>
            </aside>
          </Show>
          {voice && voice.panel()}
          <Show when={!archived() && liveSessionID && (running() || interrupting())}>
            <button
              type="button"
              class="gui-v2-button session-reader-interrupt"
              data-action="interrupt-and-send"
              data-v2-tooltip={t("reader.interruptHint")}
              aria-busy={interrupting()}
              disabled={stopping() || sending() || !sendable() || !!unconfirmed() || !!direct() || completing()}
              onClick={() => void send("interrupt")}
            >
              {t(interrupting() ? "reader.interrupting" : "reader.interruptSend")}
            </button>
          </Show>
          <Show when={hasRows()}>
            {/* Keep the space occupied while following: adding the button must not resize the viewport. */}
            <button
              type="button"
              class="session-reader-jump"
              data-slot="latest"
              aria-hidden={!latestVisible() || undefined}
              disabled={!latestVisible()}
              onClick={() => void jumpLatest()}
            >
              {t("reader.latest")}
            </button>
          </Show>
        </div>
        <Show
          when={!archived()}
          fallback={
            <ArchivedSessionBar
              client={props.client}
              session={latestSession()!}
              onUnauthorized={props.onUnauthorized}
              onRestore={(session) => {
                setLatestSession(session)
                draftElement?.focus({ preventScroll: true })
              }}
            />
          }
        >
        <div
          class="session-reader-composer"
          onDragOver={(e) => {
            if (e.dataTransfer?.types.includes(HISTORY_MIME)) {
              e.preventDefault()
              e.dataTransfer.dropEffect = readerActions?.current()?.quote === quoteHistory && canQuote() ? "copy" : "none"
              return
            }
            // 桌面与 Web 都接收文件：桌面落盘、Web 读成 data URL；归档文件在选择时仍拒绝。
            if (e.dataTransfer?.types.includes("Files") || e.dataTransfer?.types.includes(CLIPBOARD_MIME)) e.preventDefault()
          }}
          onDrop={(e) => {
            if (e.dataTransfer?.types.includes(HISTORY_MIME)) {
              e.preventDefault()
              e.stopPropagation()
              readerActions?.dropQuote(e.dataTransfer, quoteHistory)
              return
            }
            const saved = e.dataTransfer && islandClipboard?.readDrag(e.dataTransfer)
            if (saved?.length) {
              e.preventDefault()
              e.stopPropagation()
              void insertClipboard(saved)
              return
            }
            if (!e.dataTransfer?.files.length) return
            e.preventDefault()
            void attachments.add(Array.from(e.dataTransfer.files))
          }}
        >
          <Show when={notes}>
            {(draft) => (
              <ReviewCommentList notes={draft().items()} onLocate={(note) => {
                if (note.source === "file" && liveSessionID) fileReview?.locate(liveSessionID, note)
                else setReviewFocus({ ...note })
              }} review={draft()} />
            )}
          </Show>
          {/* 回滚栏只列已加载窗口里仍在等待恢复的消息；更早的边界用「全部恢复」兜底。 */}
          <Show when={liveSessionID && !props.session?.parentID}>
            <SessionRevert
              items={rolled()}
              busy={locked()}
              restoring={rewind.restoring}
              onRestore={(id) => void restoreTo(id)}
              onRestoreAll={() => void restoreAll()}
              focusDraft={() => draftElement?.focus({ preventScroll: true })}
            />
            <Show when={rewind.error}>
              {(message) => (
                <p class="session-reader-action-error" role="alert" data-slot="rewind-error">
                  {message()}
                </p>
              )}
            </Show>
          </Show>
          {/* 子代理会话没有队列操作（与 V1 一致）；新建草稿还没有会话，也无从排队。 */}
          <Show when={liveSessionID && !props.session?.parentID}>
            <SessionQueue
              client={props.client}
              directory={props.directory}
              sessionID={liveSessionID!}
              rows={feed.rows}
              onWithdrawn={forgetUnconfirmed}
              focusDraft={() => draftElement?.focus({ preventScroll: true })}
            />
          </Show>
          <Show when={direct() || action.literal || action.undo !== undefined}>
            <div class="compose-intent" data-slot="compose-intent">
              <Show when={direct()}>{(request) => (
                <>
                  <span role="status">
                    {request().kind === "unknown"
                      ? t(action.failed ? "compose.error" : !commandList() ? "compose.loading" : "compose.missing")
                      : running() ? t("compose.wait")
                      : request().kind === "shell"
                        ? props.draft?.createWorktree && !prepared() ? t("compose.tree")
                        : `Shell · ${prepared()?.directory ?? props.directory}`
                        : `${t("compose.run")} · ${action.prefix.split(/\s/, 1)[0]}`}
                  </span>
                  <Show when={action.failed}>
                    <button type="button" onClick={() => void loadCommands()}>{t("retry")}</button>
                  </Show>
                  <Show when={action.review && !running() && request().kind === "shell"}>
                    <code>{action.prefix.slice(1)}</code>
                    <button type="button" data-action="confirm-shell" disabled={sending()} onClick={() => void send("confirmed-shell")}>{t("compose.execute")}</button>
                    <button type="button" onClick={() => setAction("review", false)}>{t("compose.cancel")}</button>
                  </Show>
                  <button type="button" data-action="send-as-text" onClick={() => {
                    setAction({ literal: true, review: false })
                    setCompletion(undefined)
                    setSendError(null)
                    draftElement?.focus()
                  }}>{t("compose.literal")}</button>
                </>
              )}</Show>
              <Show when={action.literal}><span>{t("compose.text")}</span></Show>
              <Show when={action.undo}>
                {(undo) => <button type="button" data-action="undo-insert"
                  onClick={() => replaceDraft(undo().text, undefined, undo().literal)}>{t("compose.undo")}</button>}
              </Show>
            </div>
          </Show>
          <Show when={attachments.files().length || attachments.busy() || attachments.submitError() || attachments.error() || attachments.warning()}>
            <ComposerFileTray files={attachments} onRange={quoteToDraft} />
          </Show>
          <div class="session-reader-next-step-anchor">
          <textarea
            class="session-reader-draft"
            data-slot="draft"
            data-composing={composing() || undefined}
            ref={draftElement}
            aria-label={t("reader.draft.label")}
            aria-describedby={suggestions.text() ? suggestionHint : undefined}
            placeholder={suggestions.text() ? "" : props.dailyHistory
              ? guiV2Locale === "zh"
                ? props.draft ? `想和${props.companionName}聊点什么？` : `给${props.companionName}发消息…`
                : `Message ${props.companionName}…`
              : t("reader.draft.placeholder")}
            onFocus={() => setSuggestionFocused(true)}
            onBlur={() => { setComposing(false); suggestions.dismiss(); setSuggestionFocused(false) }}
            rows={3}
            value={draft}
            onPaste={(e) => {
              if (!e.clipboardData) return
              const { files, text } = classifyClipboard(e.clipboardData)
              if (!files.length) return
              e.preventDefault()
              if (text) {
                const field = e.currentTarget
                const value = normalizePaste(text)
                // Chromium's editing command replaces the selection as one native undo step
                // and fires input. Don't insert a second time when it succeeds.
                if (document.activeElement !== field || !document.execCommand?.("insertText", false, value)) {
                  const start = field.selectionStart
                  field.value = field.value.slice(0, start) + value + field.value.slice(field.selectionEnd)
                  field.setSelectionRange(start + value.length, start + value.length)
                  field.dispatchEvent(
                    new InputEvent("input", { bubbles: true, inputType: "insertFromPaste", data: value }),
                  )
                }
              }
              void attachments.add(files)
            }}
            onInput={(event) => {
              suggestions.dismiss()
              draftVersion++
              setHasText(event.currentTarget.value.trim().length > 0)
              scheduleDraft(event.currentTarget.value)
              refreshCompletion()
            }}
            onClick={() => refreshCompletion()}
            onKeyUp={(event) => {
              if (isTypingKey(event)) return
              if (event.key.startsWith("Arrow") || event.key === "Home" || event.key === "End") refreshCompletion()
            }}
            onKeyDown={(event) => {
              // Leave native IME key events to the OS. A plain Enter delivered
              // between compositionstart and compositionend must not insert a
              // newline into the candidate or submit the draft.
              if (composing()) {
                if (event.key === "Enter" && !event.isComposing && event.keyCode !== 229) event.preventDefault()
                return
              }
              if (isTypingKey(event)) return
              if (event.key === "Escape" && action.review) {
                setAction("review", false)
                event.preventDefault()
                return
              }
              if (completionKey(event)) return
              if (matchesWorkspaceShortcut(queueOnceKey, event)) {
                event.preventDefault()
                void send("queue")
                return
              }
              if (event.key === "Escape" && suggestions.text()) {
                event.preventDefault()
                suggestions.dismiss()
                return
              }
              if (acceptSuggestion(event) || !matchesSendShortcut(event)) return
              if (!sendable() || sending() || unconfirmed()) return
              event.preventDefault()
              void send()
            }}
            onCompositionStart={() => {
              setComposing(true)
              suggestions.dismiss()
              setCompletion(undefined)
            }}
            onCompositionEnd={() => {
              setComposing(false)
              refreshCompletion()
            }}
          />
          <Show when={suggestions.text()}>
            {(value) => (
              <span class="session-reader-next-step" id={suggestionHint} data-slot="composer-next-step">
                {value()}<span class="session-reader-next-step-key" aria-label={acceptHint}>Tab</span>
              </span>
            )}
          </Show>
          </div>
          <Show when={completion()}>
            <ComposerCompletion
              kind={completion()!.kind}
              items={completionItems() ?? []}
              active={completionActive()}
              loading={completionItems() === undefined}
              failed={fileFailed()}
              passive={passiveMention()}
              onPick={pickCompletion}
              onHover={setCompletionActive}
            />
          </Show>
          <div class="session-reader-compose-actions">
            {/* 桌面走落盘 .attachments，Web 走内存 data URL；两种通道都由 composer-files 自己判断。 */}
            <ComposerFilesButton files={attachments} separateTray />
            <Show when={showSkills() && inlineSkills()}>{skills()}</Show>
            <SessionModelPicker
              client={props.client}
              quota={quota}
              directory={props.directory}
              serverKey={props.serverKey}
              initialModel={storedIdentity?.model ?? props.model}
              initialVariant={storedIdentity?.variant ?? props.variant}
              restoreRecent={!!props.draft}
              recentCompanionID={props.draft?.mode === "chat" ? props.draft.ownerID : undefined}
              onRestore={props.draft?.mode === "chat" ? (resolve) => { restoreModelForSend = resolve } : undefined}
              onSelect={chooseModel}
            />
            <Show when={!props.compact || companion}>
              <SessionAgentPicker
                client={props.client}
                directory={props.directory}
                mode={companion ? "chat" : "code"}
                agent={agent()}
                onSelect={chooseAgent}
              />
            </Show>
            <Show when={!liveSessionID && !homeComposer()}>
              <p class="session-reader-hint">
                {workspaceSendBinding() === "enter"
                  ? t("reader.draft.hint")
                  : t("reader.draft.modifiedHint", { key: shortcutLabel(workspaceSendBinding()) })}
              </p>
            </Show>
            <Show
              when={primaryStop()}
              fallback={
                <div class="compose-dispatch">
                <button
                  type="button"
                  class="gui-v2-button session-reader-send"
                  data-action="send-message"
                  aria-keyshortcuts={shortcutAria(workspaceSendBinding())}
                  data-state={sending() ? "sending" : undefined}
                  aria-busy={sending()}
                  disabled={sending() || !sendable() || !!unconfirmed() || !!(completion() && (!completionItems() || fileFailed())) ||
                    (!!direct() && !completionItems()?.length && (running() || direct()?.kind === "unknown" || action.review ||
                      (direct()?.kind === "shell" && !!props.draft?.createWorktree && !prepared())))}
                  onPointerDown={keepFollowingOnSend}
                  onClick={() => void send()}
                >
                  <Show when={props.compact && props.dailyHistory && !sending() && !running() && !direct() && !completionItems()?.length} fallback={
                    sending()
                    ? t("reader.sending")
                    : completionItems()?.length ? t("compose.complete")
                    : direct()?.kind === "shell" ? t("compose.shell")
                    : direct() ? t("compose.run")
                    : action.queued ? t("compose.later") : t(running() ? "reader.sendFollowup" : "reader.send")
                  }>
                    <svg width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" viewBox="0 0 24 24" stroke-linejoin="round">
                      <title>{t("reader.send")}</title><path d="M3 10 21 3 14 21 11 13 3 10ZM11 13 21 3" />
                    </svg>
                  </Show>
                </button>
                <Show when={running() && !props.session?.parentID && !direct() && !completing()}>
                  <select aria-label={t("compose.timing")} data-action="send-timing" title={shortcutTooltip(t("compose.timingHint"), queueOnceKey)}
                    value={action.queued ? "queue" : "steer"}
                    onChange={(event) => setAction("queued", event.currentTarget.value === "queue")}>
                    <option value="steer">{t("compose.steer")}</option>
                    <option value="queue">{t("compose.later")}</option>
                  </select>
                  <span aria-hidden="true">▾</span>
                </Show>
                </div>
              }
            >
              <div ref={setStopTarget} class="session-reader-primary-stop" />
            </Show>
          </div>
          <Show when={props.draft && prepared() && !sending() && !pendingRoute()}>
            <div class="session-reader-draft-actions" data-slot="draft-session">
              <button type="button" class="gui-v2-button" data-action="open-draft-session" onClick={openPrepared}>
                {t("reader.openSession")}
              </button>
            </div>
          </Show>
          <Show when={keptDestination()}>
            {(target) => (
              <div class="session-reader-unconfirmed" data-slot="next-draft-kept">
                <p class="session-reader-unconfirmed-label" role="status">{t("reader.nextDraftKept")}</p>
                <button
                  type="button"
                  class="gui-v2-button"
                  data-action="open-created-session"
                  disabled={attachments.busy() || boundComposerFiles(attachments.files()).dropped > 0}
                  onClick={() => props.draft?.onCreated(target())}
                >
                  {t("reader.openSession")}
                </button>
              </div>
            )}
          </Show>
          <Show when={parked().length}>
            <div class="session-reader-parked" data-slot="parked-draft">
              <For each={parked()}>{(item) => (
                <div class="session-reader-unconfirmed">
                  <p class="session-reader-unconfirmed-label">{t("reader.parked")}</p>
                  <p class="session-reader-unconfirmed-text">{item.text}</p>
                  <Show when={item.files?.length}>
                    <p class="session-reader-unconfirmed-text">{item.files?.map((file) => file.filename).join(", ")}</p>
                  </Show>
                  <ReviewCommentList notes={item.comments ?? []} />
                  <div class="session-reader-unconfirmed-actions">
                    <button type="button" class="gui-v2-button" data-action="restore-parked"
                      disabled={sending() || attachments.busy() || composing()} onClick={() => retrieveDraft(item)}>
                      {hasPayload() ? t("reader.swap") : t("reader.recover")}
                    </button>
                    <button type="button" class="gui-v2-button" data-action="discard-parked"
                      onClick={() => saveParked(parked().filter((draft) => draft !== item))}>{t("reader.discard")}</button>
                  </div>
                </div>
              )}</For>
            </div>
          </Show>
          <Show when={unconfirmed() && windowSend(unconfirmedKey)}>
            <div class="session-reader-unconfirmed" data-slot="send-window-only" role="status">
              {t("reader.windowOnly")}
            </div>
          </Show>
          <Show when={unconfirmed()}>
            {(item) => (
              <div
                class="session-reader-unconfirmed"
                data-slot="unconfirmed"
                data-state={item().status}
                hidden={sending() && !sendError()}
                role="group"
                aria-label={t("reader.unconfirmed")}
              >
                <p class="session-reader-unconfirmed-label">{t("reader.unconfirmed")}</p>
                <p class="session-reader-unconfirmed-text">{item().voice ? (guiV2Locale === "zh" ? "语音消息" : "Voice message") : item().text}</p>
                <Show when={item().files?.length}>
                  <p class="session-reader-unconfirmed-text">
                    {item()
                      .files?.map((f) => f.filename)
                      .join(", ")}
                  </p>
                </Show>
                <ReviewCommentList notes={item().comments ?? []} />
                <div class="session-reader-unconfirmed-actions">
                  <Show when={!item().voice}>
                    <button
                      type="button"
                      class="gui-v2-button"
                      data-action="recover-send"
                      disabled={sending() || attachments.busy() || composing()}
                      onClick={() => retrieveDraft()}
                    >
                      {hasPayload() ? t("reader.parkRecover") : t("reader.recover")}
                    </button>
                  </Show>
                  <button
                    type="button"
                    class="gui-v2-button"
                    data-action="discard-send"
                    disabled={sending()}
                    onClick={discardUnconfirmed}
                  >
                    {t("reader.discard")}
                  </button>
                </div>
              </div>
            )}
          </Show>
          <Show when={sendError()}>
            {(message) => (
              <p class="session-reader-error" data-slot="send-error" role="alert">
                {message()}
              </p>
            )}
          </Show>
          <Show when={!sendError() && sessionError()}>
            {(notice) => <TurnErrorNotice slot="session-error" error={notice()} />}
          </Show>
        </div>
        </Show>
        {props.homeContext?.()}
      </div>
    </section>
  )
  if (!liveSessionID || !props.session || props.session.parentID) return reader
  return (
    <div class="side-chat-host" data-side-chat={sideChatOpen() || undefined}>
      {reader}
      <Show when={sideChat()} keyed>
        {(store) => <Show when={!paired() && store.visible()}>{panel(store)}</Show>}
      </Show>
    </div>
  )
}
