import { codeGreetings } from "@/i18n/code-greetings"
import { codeGreetingKeys, greetingBucket } from "@/utils/greeting"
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
// createWorktree：首发时先在该项目下新建工作树；directory 仍是草稿分桶用的项目目录。
export type HomeDraftTarget = { ownerID: string; directory: string; sessionID: string; createWorktree?: boolean }
/** 返回 V1 凭条只需要可复原的 owner + 路由占位，不写目录正文。 */
export type HomeDraftRoute = { ownerID: string; sessionID: string }

export type HomeUsageRange = "all" | "30d" | "7d"
export const HOME_USAGE_RANGES: readonly HomeUsageRange[] = ["all", "30d", "7d"]
export const HOME_SESSION_LIMIT = 64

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

export function sessionOwnerMatches(session: Session, ownerID: string, chatDirectory?: string) {
  return chatDirectory !== undefined
    ? session.mode === "chat" &&
        session.companionID === ownerID &&
        pathKey(session.directory) === pathKey(chatDirectory)
    : session.mode !== "chat" && session.projectID === ownerID
}

export function sessionBelongs(session: Session, projectID: string, archived = false, chatDirectory?: string) {
  if (!session?.id || !session.directory || session.parentID) return false
  if (!sessionOwnerMatches(session, projectID, chatDirectory)) return false
  return archived ? session.time?.archived != null : session.time?.archived == null
}

/** 按会话 ID 合并事件更新，保留最近更新的会话。 */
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
  statuses: Readonly<Record<string, Pick<SessionStatus, "type">>>,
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

export async function loadHomeSessions(
  client: OpencodeClient,
  input: { directory: string; projectID: string; archived: boolean; chat?: boolean; limit?: number },
  signal: AbortSignal,
) {
  const options = { signal, throwOnError: true } as const
  const limit = input.limit ?? HOME_SESSION_LIMIT
  const result =
    input.archived || input.chat
      ? await client.experimental.session.list(
          {
            directory: input.directory,
            roots: true,
            ...(input.archived && { archivedOnly: true }),
            mode: input.chat ? "chat" : "code",
            ...(input.chat && { companionID: input.projectID, withUserMessages: true }),
            limit,
          },
          options,
        )
      : await client.session.list({ directory: input.directory, scope: "project", roots: true, limit }, options)
  return (result.data ?? [])
    .filter((session) =>
      sessionBelongs(session, input.projectID, input.archived, input.chat ? input.directory : undefined),
    )
    .sort(compareSessions)
}

export const ISLAND_PAGE_SIZE = 20

export async function loadIslandPage(
  client: OpencodeClient,
  input: { directory: string; projectID: string; archived: boolean; chat: boolean; cursor?: string },
  signal: AbortSignal,
) {
  const options = { signal, throwOnError: true } as const
  const query = { directory: input.directory, roots: true, limit: ISLAND_PAGE_SIZE, cursor: input.cursor }
  const result = input.chat
    ? await client.experimental.session.list({
        ...query,
        mode: "chat",
        companionID: input.projectID,
        withUserMessages: true,
        ...(input.archived && { archivedOnly: true }),
      }, options)
    : await client.session.list({
        ...query, scope: "project", mode: "code", archivedOnly: input.archived,
      }, options)
  return {
    rows: (result.data ?? []).filter((row) =>
      sessionBelongs(row, input.projectID, input.archived, input.chat ? input.directory : undefined),
    ).sort(compareSessions),
    next: result.response?.headers.get("x-next-cursor") ?? undefined,
  }
}

export async function loadDirectoryActivity(client: OpencodeClient, directory: string, signal: AbortSignal) {
  const options = { signal, throwOnError: true } as const
  const [statuses, permissions, questions] = await Promise.all([
    client.session.status({ directory }, options),
    client.permission.list({ directory }, options),
    client.question.list({ directory }, options),
  ])
  if (!statuses.data || typeof statuses.data !== "object" || Array.isArray(statuses.data) ||
    !Array.isArray(permissions.data) || !Array.isArray(questions.data)) throw new Error("Invalid directory activity")
  return { statuses: statusMapOf(statuses.data), attention: attentionRequests(permissions.data, questions.data) }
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

/** Use the server's calendar date and its per-model records. Older services
 * omit these fields; in that case the overview keeps its labelled range total. */
export function todayCostCNY(usage: Usage, currencies: CurrencyDirectory) {
  if (!usage.today || !Array.isArray(usage.dailyByModel) || !Array.isArray(usage.daily)) return
  const day = usage.daily.find((item) => item.day === usage.today)
  if (!day || day.cost === 0) return 0
  if (!Number.isFinite(day.cost)) return
  let raw = 0
  let total = 0
  for (const item of usage.dailyByModel) {
    if (item.day !== usage.today) continue
    if (item.cost === undefined || !Number.isFinite(item.cost)) return
    if (!item.cost) continue
    const model = currencies.get(item.providerID)?.[item.modelID]
    if (!model) return
    const currency = model.cost?.currency ?? "USD"
    if (currency !== "USD" && currency !== "CNY") return
    raw += item.cost
    total += currency === "CNY" ? item.cost : item.cost * USD_TO_CNY
  }
  if (Math.abs(day.cost - raw) > Math.max(1, day.cost) * 1e-9) return
  return total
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
    if (record.createWorktree !== undefined && typeof record.createWorktree !== "boolean") return
    return {
      projectID: record.projectID,
      directory: record.directory || undefined,
      sessionID: record.sessionID || undefined,
      createWorktree: record.createWorktree === true,
    }
  } catch {
    // 损坏的选择只影响「回到上次的项目」，不阻塞首页。
    return
  }
}

export function writeHomePlace(
  serverKey: string,
  place: { projectID: string; directory: string; sessionID: string; createWorktree?: boolean },
) {
  try {
    if (typeof localStorage === "undefined") return
    localStorage.setItem(`${HOME_PLACE}${serverKey}`, JSON.stringify(place))
  } catch {
    // 只影响下次回到首页时的项目选择。
  }
}

export const HOME_EVENT_TYPES: ReadonlySet<Event["type"]> = new Set([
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
    projectDirectoryError: "无法打开本地目录",
    useProject: "在此新建",
    worktree: "工作树",
    branch: "当前分支",
    mainWorktree: "主工作区",
    createWorktree: "新建工作树",
    createWorktreeHint: "第一句话发送时新建工作树，会话在里面开始。",
    openFolder: "打开文件夹…",
    folderError: "无法在这个目录建立工作区。",
    noProject: "还没有可用项目",
    openFolderAction: "打开文件夹",
    noProjectHint: "打开一个 Git 项目或文件夹，第一句话会创建在它下面。",
    greetings: {
      morning: "早，今天先动哪一块？",
      noon: "中午好，先吃饭。",
      afternoon: "下午好，接着来。",
      evening: "晚上好，收个尾？",
      night: "夜深了，慢慢来。",
    },
    archiveTab: "已归档",
    archiveAction: "归档",
    restoreAction: "恢复",
    search: "搜索本项目会话",
    working: "工作中",
    running: "运行中",
    retrying: "重试中",
    activity: "会话动态",
    awaitingApproval: "待授权",
    awaitingAnswer: "待回答",
    awaitingBoth: "待授权 · 待回答",
    changedLines: (added: number, removed: number) => `新增 ${added} 行，删除 ${removed} 行`,
    idle: "空闲",
    emptyList: "暂无会话",
    today: "今天",
    todayCost: "今日花费",
    yesterday: "昨天",
    listError: "会话列表读取失败。",
    noMatches: "没有匹配的会话。",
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
    projectDirectoryError: "Could not open local directory",
    useProject: "Start here",
    worktree: "Worktree",
    branch: "Current branch",
    mainWorktree: "Main worktree",
    createWorktree: "New worktree",
    createWorktreeHint: "A new worktree is created when you send your first message.",
    openFolder: "Open folder…",
    folderError: "Could not create a workspace in that folder.",
    noProject: "No project yet",
    openFolderAction: "Open folder",
    noProjectHint: "Open a Git project or folder; your first message will be created there.",
    greetings: {
      morning: "Morning. What should we pick up first?",
      noon: "Noon. Eat something first.",
      afternoon: "Afternoon. Let's keep going.",
      evening: "Evening. Shall we wrap this up?",
      night: "Late night. Take it slow.",
    },
    archiveTab: "Archived",
    archiveAction: "Archive",
    restoreAction: "Restore",
    search: "Search project sessions",
    working: "Working",
    running: "Running",
    retrying: "Retrying",
    activity: "Session activity",
    awaitingApproval: "Awaiting approval",
    awaitingAnswer: "Awaiting answer",
    awaitingBoth: "Awaiting approval & answer",
    changedLines: (added: number, removed: number) => `${added} lines added, ${removed} removed`,
    idle: "Idle",
    emptyList: "Nothing here",
    today: "Today",
    todayCost: "Spent today",
    yesterday: "Yesterday",
    listError: "Could not read the session list.",
    noMatches: "No matching sessions.",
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
    projectDirectoryError: "ローカルフォルダーを開けませんでした",
    useProject: "ここで開始",
    worktree: "ワークツリー",
    branch: "現在のブランチ",
    mainWorktree: "メインワークツリー",
    createWorktree: "新しいワークツリー",
    createWorktreeHint: "最初のメッセージを送信するときに新しいワークツリーを作成します。",
    openFolder: "フォルダーを開く…",
    folderError: "このフォルダーではワークスペースを作れません。",
    noProject: "利用できるプロジェクトがありません",
    openFolderAction: "フォルダーを開く",
    noProjectHint: "Git プロジェクトかフォルダーを開くと、最初のメッセージがその下に作成されます。",
    greetings: {
      morning: "おはよう。今日はどれから始めますか？",
      noon: "お昼です。先にご飯を。",
      afternoon: "こんにちは。続きを進めましょう。",
      evening: "こんばんは。そろそろ締めますか？",
      night: "夜も更けました。ゆっくりいきましょう。",
    },
    archiveTab: "アーカイブ",
    archiveAction: "保管",
    restoreAction: "戻す",
    search: "プロジェクトの会話を検索",
    working: "作業中",
    running: "実行中",
    retrying: "再試行中",
    activity: "セッションの動き",
    awaitingApproval: "許可待ち",
    awaitingAnswer: "回答待ち",
    awaitingBoth: "許可・回答待ち",
    changedLines: (added: number, removed: number) => `${added} 行追加、${removed} 行削除`,
    idle: "待機中",
    emptyList: "ここにはありません",
    today: "今日",
    todayCost: "今日の費用",
    yesterday: "昨日",
    listError: "セッション一覧を読み込めませんでした。",
    noMatches: "一致するセッションがありません。",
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

export function greetingFor(locale: GuiV2Locale, hour: number, roll = Math.random()) {
  const keys = codeGreetingKeys(hour)
  const index = Math.floor(roll * (keys.length + 1))
  if (index === keys.length) return workbenchLabels(locale).greetings[greetingBucket(hour)]
  return codeGreetings[locale][keys[index] ?? keys[0]!]
}
