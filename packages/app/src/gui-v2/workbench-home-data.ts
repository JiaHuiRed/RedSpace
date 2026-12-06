import type {
  Event,
  OpencodeClient,
  PermissionRequest,
  QuestionRequest,
  Session,
  SessionStatus,
} from "@redcode-ai/sdk/v2/client"
import { USD_TO_CNY } from "@redcode-ai/core/currency"
import { pathKey } from "@/utils/path-key"
import { guiV2Locale, type GuiV2Locale } from "./strings"
import type { Usage } from "@/pages/home-usage.data"

// Code 首页的视图数据：完全走 SDK，按当前项目/目录取数。
// 不复用 V1 Provider，只复用 V1 的纯数据层（用量聚合的分档与图表形状）。

export type WorkbenchStatus = "loading" | "error" | "unauthorized" | "ready" | "refreshing" | "stale"
export type WorkbenchConnection = "loading" | "ready" | "error"
export type Collection = "working" | "idle" | "archived"
export type CollectionPhase = "unloaded" | "loading" | "ready" | "error"

/** 首页草稿目标：owner 是项目，directory 是精确目录，sessionID 是草稿路由占位。 */
export type HomeDraftTarget = { ownerID: string; directory: string; sessionID: string }
/** 返回 V1 凭条只需要可复原的 owner + 路由占位，不写目录正文。 */
export type HomeDraftRoute = { ownerID: string; sessionID: string }

export type HomeUsageRange = "all" | "30d" | "7d"
export const HOME_USAGE_RANGES: readonly HomeUsageRange[] = ["all", "30d", "7d"]
export const HOME_SESSION_LIMIT = 64
// 历史默认只展示最近 9 条，进行中的会话始终完整显示。
export const HOME_IDLE_LIMIT = 9

const HOME_PLACE = "RedCode.gui-v2.workbench-home.v1:"

export function usableDirectory(directory: string | undefined): directory is string {
  return !!directory && pathKey(directory) !== pathKey("/")
}

export function directoryName(directory: string) {
  return (
    directory
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() || directory
  )
}

const dayStamp = new Intl.DateTimeFormat(intlLocale(guiV2Locale), { month: "2-digit", day: "2-digit" })
const hourStamp = new Intl.DateTimeFormat(intlLocale(guiV2Locale), { hour: "2-digit", minute: "2-digit" })

function sameDay(a: Date, b: Date) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

export function sessionStamp(session: Session) {
  const value = session.time?.updated ?? session.time?.created
  if (!value) return ""
  const date = new Date(value)
  const now = new Date()
  const labels = workbenchLabels(guiV2Locale)
  if (sameDay(date, now)) return `${labels.today} ${hourStamp.format(date)}`
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)
  return sameDay(date, yesterday) ? labels.yesterday : dayStamp.format(date)
}

export function compareSessions(a: Session, b: Session) {
  return (b.time?.updated ?? b.time?.created ?? 0) - (a.time?.updated ?? a.time?.created ?? 0)
}

export function sessionBelongs(session: Session, projectID: string, archived = false) {
  if (!session?.id || !session.directory || session.parentID) return false
  if (session.projectID !== projectID) return false
  if (session.mode === "chat") return false
  return archived ? session.time?.archived != null : session.time?.archived == null
}

/** 看板收到事件后按会话 ID 就地替换，不重建整行；超出上限的旧行丢掉。 */
export function upsertHomeSession(rows: readonly Session[], session: Session, limit = HOME_SESSION_LIMIT) {
  const next = rows.filter((row) => row.id !== session.id)
  next.push(session)
  return next.sort(compareSessions).slice(0, limit)
}

export function removeHomeSession(rows: readonly Session[], sessionID: string) {
  return rows.filter((row) => row.id !== sessionID)
}

export function statusMapOf(value: unknown): Record<string, SessionStatus> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {}
  const next: Record<string, SessionStatus> = {}
  for (const [id, status] of Object.entries(value as Record<string, unknown>)) {
    if (!status || typeof status !== "object") continue
    const type = (status as { type?: unknown }).type
    if (type !== "idle" && type !== "busy" && type !== "retry") continue
    next[id] = status as SessionStatus
  }
  return next
}

/** 按 requestID 记录挂起的权限和提问，同一会话可以同时有多条。 */
export type AttentionRequests = { permissions: Record<string, string>; questions: Record<string, string> }

export function attentionRequests(
  permissions: readonly PermissionRequest[],
  questions: readonly QuestionRequest[],
): AttentionRequests {
  const next: AttentionRequests = { permissions: {}, questions: {} }
  for (const item of permissions ?? []) {
    if (item?.id && item.sessionID) next.permissions[item.id] = item.sessionID
  }
  for (const item of questions ?? []) {
    if (item?.id && item.sessionID) next.questions[item.id] = item.sessionID
  }
  return next
}

export function attentionOf(permissions: readonly PermissionRequest[], questions: readonly QuestionRequest[]) {
  const requests = attentionRequests(permissions, questions)
  return {
    permissions: new Set(Object.values(requests.permissions)),
    questions: new Set(Object.values(requests.questions)),
  }
}

type PendingSessions = { permissions: ReadonlySet<string>; questions: ReadonlySet<string> }

export function pendingReason(sessionID: string, pending: PendingSessions) {
  const question = pending.questions.has(sessionID)
  if (pending.permissions.has(sessionID)) return question ? "awaitingBoth" : "awaitingApproval"
  if (question) return "awaitingAnswer"
}

export function laneBuckets(
  rows: readonly Session[],
  statuses: Readonly<Record<string, SessionStatus>>,
  attention: PendingSessions,
) {
  const waiting: Session[] = []
  const running: Session[] = []
  const idle: Session[] = []
  for (const session of rows) {
    const status = statuses[session.id]?.type
    if (pendingReason(session.id, attention)) waiting.push(session)
    else if (status === "busy" || status === "retry") running.push(session)
    else idle.push(session)
  }
  return { working: [...waiting, ...running], idle }
}

export function filterHomeSessions(rows: readonly Session[], query: string) {
  const needle = query.trim().toLowerCase()
  if (!needle) return [...rows]
  return rows.filter((row) => (row.title ?? "").toLowerCase().includes(needle))
}

export async function loadHomeSessions(
  client: OpencodeClient,
  input: { directory: string; projectID: string; archived: boolean; limit?: number },
  signal: AbortSignal,
) {
  const options = { signal, throwOnError: true } as const
  const limit = input.limit ?? HOME_SESSION_LIMIT
  const result = input.archived
    ? await client.experimental.session.list(
        { directory: input.directory, roots: true, archivedOnly: true, mode: "code", limit },
        options,
      )
    : await client.session.list({ directory: input.directory, scope: "project", roots: true, limit }, options)
  return (result.data ?? [])
    .filter((session) => sessionBelongs(session, input.projectID, input.archived))
    .sort(compareSessions)
}

export async function loadHomeStatuses(client: OpencodeClient, directory: string, signal: AbortSignal) {
  const result = await client.session.status({ directory }, { signal, throwOnError: true })
  return statusMapOf(result.data)
}

export async function loadHomeAttention(client: OpencodeClient, directory: string, signal: AbortSignal) {
  const options = { signal, throwOnError: true } as const
  const [permissions, questions] = await Promise.all([
    client.permission.list({ directory }, options),
    client.question.list({ directory }, options),
  ])
  return attentionRequests(permissions.data ?? [], questions.data ?? [])
}

export async function loadHomeUsage(
  client: OpencodeClient,
  directory: string,
  range: HomeUsageRange,
  signal: AbortSignal,
) {
  const result = await client.session.usage({ directory, range }, { signal, throwOnError: true })
  return result.data
}

type CurrencyModels = Record<string, { cost?: { currency?: string } } | undefined>
export type CurrencyDirectory = Map<string, CurrencyModels>

/** 供应商目录只用来判断模型计价币种；缺目录时按 USD 口径处理。 */
export async function loadCurrencyDirectory(client: OpencodeClient, directory: string, signal: AbortSignal) {
  const result = await client.provider.list({ directory }, { signal, throwOnError: true })
  const all = (result.data as { all?: unknown } | undefined)?.all
  const map: CurrencyDirectory = new Map()
  if (!Array.isArray(all)) return map
  for (const provider of all) {
    if (!provider || typeof provider !== "object") continue
    const record = provider as { id?: unknown; models?: unknown }
    if (typeof record.id !== "string" || !record.models || typeof record.models !== "object") continue
    map.set(record.id, record.models as CurrencyModels)
  }
  return map
}

/** 服务端只出原始 cost（混合币种），按供应商目录折算，与 V1 首页同一口径。 */
export function sumCostCNY(usage: Usage, currencies: CurrencyDirectory) {
  return (usage.models ?? []).reduce((sum, model) => {
    const currency = currencies.get(model.providerID)?.[model.modelID]?.cost?.currency
    return sum + (currency === "CNY" ? model.cost : model.cost * USD_TO_CNY)
  }, 0)
}

export function readHomePlace(serverKey: string) {
  try {
    if (typeof localStorage === "undefined") return
    const raw = localStorage.getItem(`${HOME_PLACE}${serverKey}`)
    if (!raw) return
    const value: unknown = JSON.parse(raw)
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (typeof record.projectID !== "string" || !record.projectID) return
    if (record.directory !== undefined && typeof record.directory !== "string") return
    if (record.sessionID !== undefined && typeof record.sessionID !== "string") return
    return {
      projectID: record.projectID,
      directory: record.directory || undefined,
      sessionID: record.sessionID || undefined,
    }
  } catch {
    // 损坏的选择只影响「回到上次的项目」，不阻塞首页。
    return
  }
}

export function writeHomePlace(serverKey: string, place: { projectID: string; directory: string; sessionID: string }) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(`${HOME_PLACE}${serverKey}`, JSON.stringify(place))
  } catch {
    // 只影响下次回到首页时的项目选择。
  }
}

const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000
const HOME_STREAM_YIELD_MS = 8
const HOME_EVENT_TYPES: ReadonlySet<Event["type"]> = new Set([
  "session.created",
  "session.updated",
  "session.deleted",
  "session.status",
  "session.idle",
  "permission.asked",
  "permission.replied",
  "question.asked",
  "question.replied",
  "question.rejected",
])

/**
 * 首页看板的一条事件连接：只订阅、不改服务端。断线按既有退避重连；
 * 连接建立后由调用方重新取一次快照，补上断开期间的变化。
 */
export function subscribeHomeEvents(
  client: OpencodeClient,
  handle: (event: Event | "connected", directory?: string) => void,
  signal: AbortSignal,
) {
  void (async () => {
    let delay = RECONNECT_BASE_MS
    while (!signal.aborted) {
      const attempt = new AbortController()
      const abort = () => attempt.abort()
      signal.addEventListener("abort", abort)
      try {
        const events = await client.global.event({
          headers: { Accept: "text/event-stream; attachments=reference; sync=omit" },
          signal: attempt.signal,
          sseMaxRetryAttempts: 2,
        })
        let sliceStart = performance.now()
        for await (const event of events.stream) {
          if (signal.aborted) break
          if (performance.now() - sliceStart >= HOME_STREAM_YIELD_MS) {
            await new Promise<void>((resume) => setTimeout(resume, 0))
            if (signal.aborted) break
            sliceStart = performance.now()
          }
          if (event.payload.type === "server.connected") {
            delay = RECONNECT_BASE_MS
            handle("connected")
            continue
          }
          delay = RECONNECT_BASE_MS
          const payload = event.payload as Event
          if (HOME_EVENT_TYPES.has(payload.type)) handle(payload, event.directory)
        }
      } catch {
        // 断流重连；取消时直接退出，不把取消当失败事件。
        if (signal.aborted) break
      } finally {
        signal.removeEventListener("abort", abort)
        attempt.abort()
      }
      if (signal.aborted) break
      await new Promise<void>((resume) => setTimeout(resume, delay))
      delay = Math.min(delay * 2, RECONNECT_MAX_MS)
    }
  })()
}

/**
 * 首页用量面板的折叠态。V1 默认收起；V2 的宽窗首页把用量放在右栏直接展示，
 * 不再要求用户先点开，所以默认展开，只在用户显式收起后记住。
 */
export const HOME_USAGE_COLLAPSED_KEY = "RedCode.gui-v2.home-usage-collapsed"

export function readHomeUsageCollapsed() {
  try {
    if (typeof localStorage === "undefined") return false
    const value = localStorage.getItem(HOME_USAGE_COLLAPSED_KEY)
    if (value === null) return false
    return value !== "0"
  } catch {
    return false
  }
}

export function writeHomeUsageCollapsed(collapsed: boolean) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(HOME_USAGE_COLLAPSED_KEY, collapsed ? "1" : "0")
  } catch {
    // 折叠态写不进去只影响下次展开。
  }
}

const LABELS = {
  zh: {
    projects: "项目",
    project: "当前项目",
    allProjects: "全部项目",
    openProject: "打开项目目录",
    useProject: "在此新建",
    worktree: "工作树",
    branch: "当前分支",
    mainWorktree: "主工作区",
    openFolder: "打开文件夹…",
    folderError: "无法在这个目录建立工作区。",
    noProject: "还没有可用项目",
    noProjectHint: "打开一个 Git 项目或文件夹，第一句话会创建在它下面。",
    greetings: ["早，今天先动哪一块？", "中午好，先吃饭。", "下午好，接着来。", "晚上好，收个尾？", "夜深了，慢慢来。"],
    board: "会话看板",
    archived: "已归档会话",
    archiveTab: "已归档",
    archiveAction: "归档",
    restoreAction: "恢复",
    search: "搜索会话",
    archive: "查看已归档会话",
    unarchive: "显示会话看板",
    archiveSession: "归档会话",
    unarchiveSession: "取消归档",
    working: "工作中",
    running: "运行中",
    retrying: "重试中",
    activity: "会话动态",
    awaitingApproval: "待授权",
    awaitingAnswer: "待回答",
    awaitingBoth: "待授权 · 待回答",
    history: "历史对话",
    changedLines: (added: number, removed: number) => `新增 ${added} 行，删除 ${removed} 行`,
    idle: "空闲",
    emptyLane: "暂无会话",
    hidden: (count: number) => `另有 ${count} 条较早的空闲会话`,
    today: "今天",
    yesterday: "昨天",
    boardError: "会话列表读取失败。",
    boardEmpty: "这个工作区还没有会话。",
    boardFilterEmpty: "没有匹配的会话。",
    archivedEmpty: "还没有已归档会话。",
    compacting: "压缩中",
    actionError: "操作没有完成，请重试。",
    usage: "用量",
    collapseUsage: "收起用量",
    expandUsage: "展开用量",
    overview: "总览",
    models: "模型",
    all: "全部",
    month: "30 天",
    week: "7 天",
    sessions: "会话数",
    messages: "请求数",
    output: "产出 Tokens",
    cacheRead: "缓存读取",
    activeDays: "活跃天数",
    currentStreak: "当前连续",
    longestStreak: "最长连续",
    peakHour: "峰值时段",
    cacheHit: "缓存命中",
    cost: "花费",
    days: (count: number) => `${count} 天`,
    other: "其他",
    tokensIn: "输入",
    tokensOut: "输出",
    usageError: "用量读取失败。",
    retry: "重试",
  },
  en: {
    projects: "Projects",
    project: "Project",
    allProjects: "All projects",
    openProject: "Open project directory",
    useProject: "Start here",
    worktree: "Worktree",
    branch: "Current branch",
    mainWorktree: "Main worktree",
    openFolder: "Open folder…",
    folderError: "Could not create a workspace in that folder.",
    noProject: "No project yet",
    noProjectHint: "Open a Git project or folder; your first message will be created there.",
    greetings: [
      "Morning. What should we pick up first?",
      "Noon. Eat something first.",
      "Afternoon. Let's keep going.",
      "Evening. Shall we wrap this up?",
      "Late night. Take it slow.",
    ],
    board: "Session board",
    archived: "Archived sessions",
    archiveTab: "Archived",
    archiveAction: "Archive",
    restoreAction: "Restore",
    search: "Search sessions",
    archive: "View archived sessions",
    unarchive: "Show session board",
    archiveSession: "Archive session",
    unarchiveSession: "Unarchive session",
    working: "Working",
    running: "Running",
    retrying: "Retrying",
    activity: "Session activity",
    awaitingApproval: "Awaiting approval",
    awaitingAnswer: "Awaiting answer",
    awaitingBoth: "Awaiting approval & answer",
    history: "Conversation history",
    changedLines: (added: number, removed: number) => `${added} lines added, ${removed} removed`,
    idle: "Idle",
    emptyLane: "Nothing here",
    hidden: (count: number) => `${count} more older idle sessions`,
    today: "Today",
    yesterday: "Yesterday",
    boardError: "Could not read the session list.",
    boardEmpty: "No sessions in this workspace yet.",
    boardFilterEmpty: "No matching sessions.",
    archivedEmpty: "No archived sessions yet.",
    compacting: "Compacting",
    actionError: "That action did not complete. Try again.",
    usage: "Usage",
    collapseUsage: "Collapse usage",
    expandUsage: "Expand usage",
    overview: "Overview",
    models: "Models",
    all: "All",
    month: "30 days",
    week: "7 days",
    sessions: "Sessions",
    messages: "Requests",
    output: "Output tokens",
    cacheRead: "Cache read",
    activeDays: "Active days",
    currentStreak: "Current streak",
    longestStreak: "Longest streak",
    peakHour: "Peak hour",
    cacheHit: "Cache hit",
    cost: "Cost",
    days: (count: number) => `${count} days`,
    other: "Other",
    tokensIn: "in",
    tokensOut: "out",
    usageError: "Could not read usage.",
    retry: "Retry",
  },
  ja: {
    projects: "プロジェクト",
    project: "プロジェクト",
    allProjects: "すべてのプロジェクト",
    openProject: "プロジェクトのディレクトリを開く",
    useProject: "ここで開始",
    worktree: "ワークツリー",
    branch: "現在のブランチ",
    mainWorktree: "メインワークツリー",
    openFolder: "フォルダーを開く…",
    folderError: "このフォルダーではワークスペースを作れません。",
    noProject: "利用できるプロジェクトがありません",
    noProjectHint: "Git プロジェクトかフォルダーを開くと、最初のメッセージがその下に作成されます。",
    greetings: [
      "おはよう。今日はどれから始めますか？",
      "お昼です。先にご飯を。",
      "こんにちは。続きを進めましょう。",
      "こんばんは。そろそろ締めますか？",
      "夜も更けました。ゆっくりいきましょう。",
    ],
    board: "セッションボード",
    archived: "アーカイブ済み",
    archiveTab: "アーカイブ",
    archiveAction: "保管",
    restoreAction: "戻す",
    search: "セッションを検索",
    archive: "アーカイブを表示",
    unarchive: "セッションボードに戻す",
    archiveSession: "セッションをアーカイブ",
    unarchiveSession: "アーカイブを解除",
    working: "作業中",
    running: "実行中",
    retrying: "再試行中",
    activity: "セッションの動き",
    awaitingApproval: "許可待ち",
    awaitingAnswer: "回答待ち",
    awaitingBoth: "許可・回答待ち",
    history: "会話履歴",
    changedLines: (added: number, removed: number) => `${added} 行追加、${removed} 行削除`,
    idle: "待機中",
    emptyLane: "ここにはありません",
    hidden: (count: number) => `古い待機セッションが他に ${count} 件あります`,
    today: "今日",
    yesterday: "昨日",
    boardError: "セッション一覧を読み込めませんでした。",
    boardEmpty: "このワークスペースにはまだセッションがありません。",
    boardFilterEmpty: "一致するセッションがありません。",
    archivedEmpty: "アーカイブ済みのセッションはまだありません。",
    compacting: "圧縮中",
    actionError: "操作を完了できませんでした。もう一度お試しください。",
    usage: "使用量",
    collapseUsage: "使用量を折りたたむ",
    expandUsage: "使用量を展開",
    overview: "概要",
    models: "モデル",
    all: "すべて",
    month: "30 日",
    week: "7 日",
    sessions: "セッション数",
    messages: "リクエスト数",
    output: "出力 Tokens",
    cacheRead: "キャッシュ読み取り",
    activeDays: "利用日数",
    currentStreak: "現在の連続",
    longestStreak: "最長の連続",
    peakHour: "ピーク時間",
    cacheHit: "キャッシュ命中",
    cost: "費用",
    days: (count: number) => `${count} 日`,
    other: "その他",
    tokensIn: "入力",
    tokensOut: "出力",
    usageError: "使用量を読み込めませんでした。",
    retry: "再試行",
  },
} as const

export function workbenchLabels(locale: GuiV2Locale) {
  return LABELS[locale]
}

export function intlLocale(locale: GuiV2Locale) {
  return locale === "zh" ? "zh-CN" : locale === "ja" ? "ja-JP" : "en-US"
}

export function greetingFor(locale: GuiV2Locale, hour: number) {
  const labels = workbenchLabels(locale)
  const index = hour >= 5 && hour < 11 ? 0 : hour >= 11 && hour < 13 ? 1 : hour >= 13 && hour < 18 ? 2 : hour >= 18 && hour < 23 ? 3 : 4
  return labels.greetings[index] ?? labels.greetings[0]
}
