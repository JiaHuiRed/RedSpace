import { readCommentPart } from "@/utils/comment-note"
import { createMemo, mapArray, type Accessor } from "solid-js"
import { addCache, cacheBuckets, cacheHitPercent, emptyCache } from "@redcode-ai/core/util/cache-rate"
import type {
  AssistantMessage,
  Goal,
  OpencodeClient,
  Part,
  Provider,
  ProviderQuota,
  Session,
  Todo,
  ToolPart,
  UserMessage,
} from "@redcode-ai/sdk/v2/client"
import {
  contextUsageTier,
  getSessionContextMetrics,
  sessionTokenTotals,
  type TokenAggregate,
} from "@/components/session/session-context-metrics"
import { pathKey } from "@/utils/path-key"
import type { SessionFeedRow } from "./session-feed"
import { computerDetail } from "./computer-record"

/**
 * GUI V2 会话指标的唯一数据口径。
 *
 * 这里只放纯函数：输入是 reader 传入的已加载窗口与可选的服务端会话聚合，
 * 不读 V1 的全局 store、不另拉历史、不订阅 SSE。数组来源只有 reader 的 feed，
 * 聚合账本只有 session 行与 session.children（按会话行记账，不是消息子集）。
 */

export type ReaderCostCurrency = "USD" | "CNY"

/** 当轮/当步的实时窗口指标；累计账本不从这里取。 */
export type ReaderContextView = {
  message?: AssistantMessage
  providerLabel?: string
  modelLabel?: string
  /** 最后一条带 tokens.context 的 assistant：提示词真实占用。 */
  window?: number
  /** 该 assistant 记录的模型窗口上限（config.providers 的 limit.context）。 */
  limit?: number
  /** window / limit，允许短暂超过 100。 */
  usage?: number
  firstChunkMs?: number
  decodeRate?: number
  stalled: boolean
  costCurrency: ReaderCostCurrency
}

/**
 * 服务端会话行聚合 + 子会话行；压缩只改上下文，不改这本账。
 *
 * children 为 undefined 表示查询失败/尚未拿到，子代理用量未知。此时 total 保持
 * undefined，绝不把“本会话”冒充成“含子代理”的累计总量。
 */
export type ReaderCumulativeUsage = {
  tokens: { session?: number; subagent?: number; total?: number }
  subagentsKnown: boolean
  cost?: ReaderCost
  cache?: ReturnType<typeof cacheSummary>
}

export type ReaderCost = {
  /** 任一桶存在时按原币种分桶显示（不换算、不混算）。 */
  buckets?: { cny: number; usd: number }
  /**
   * 回填前的旧标量账或没有币种的子会话成本。currency 是调用方给出的显示币种，
   * 仅在旧行上使用；新会话行会走 buckets。
   */
  legacy?: { value: number; currency: ReaderCostCurrency }
  /** true：子会话行查询失败，这笔成本只覆盖本会话，不是完整总账。 */
  unknownSubagents?: boolean
}

export type ReaderTurnTool = {
  id: string
  messageID: string
  tool: string
  title: string
  status: ToolPart["state"]["status"]
}

/** 一个 user 之后的所有 assistant step 合成一轮；归属以 assistant.parentID 为准。 */
export type ReaderTurn = {
  user: UserMessage
  assistants: AssistantMessage[]
  tools: ReaderTurnTool[]
  /** user.created → 最后一步 completed；只在真实终态给出。 */
  durationMs?: number
  /**
   * 真实终态：所有已加载 step 都 completed，且最后一步不是 finish="tool-calls"。
   * tool-calls 之后引擎还会再跑一步，不能提前叫完成。
   */
  complete: boolean
  /** 未到真实终态（运行中、等待下一步或被中止）。 */
  running: boolean
  /** 最后一步的 finish；tool-calls/undefined/length/error 等原样保留。 */
  finish?: string
  model?: { providerID: string; modelID: string; variant?: string }
  text: string
}

export type ReaderTurnStats = {
  durationMs?: number
  running: boolean
  tools: number
  model?: string
}

const EMPTY_ROWS: readonly SessionFeedRow[] = []

const tokenTotal = (tokens: TokenAggregate) =>
  tokens.input + tokens.output + tokens.reasoning + tokens.cache.read + tokens.cache.write

/**
 * 同目录的 provider 目录缓存 60 秒。设置里改了模型/上限后不能永久沿用旧值；
 * 失败不缓存，下一次组件挂载或打开浮层会重试。
 */
const PROVIDER_CATALOG_TTL_MS = 60_000
export type ProviderCatalog = { providers?: Provider[]; default?: Record<string, string> }
type CatalogEntry = {
  promise: Promise<ProviderCatalog | undefined>
  providers?: Promise<Provider[] | undefined>
  expiresAt: number
}
type CatalogCache = { entries: Map<string, CatalogEntry>; nextExpiry: number }
let providerCatalogs = new WeakMap<OpencodeClient, CatalogCache>()
// 设置保存模型/供应商偏好后发同窗口事件；不失效共享缓存，弹层会继续显示旧目录。
if (typeof window !== "undefined") {
  window.addEventListener("gui-v2:catalog-changed", () => {
    providerCatalogs = new WeakMap()
  })
}

function catalogEntry(
  client: OpencodeClient,
  directory: string,
  force = false,
  purpose?: "composer-suggestion",
  signal?: AbortSignal,
): CatalogEntry {
  const key = `${pathKey(directory)}\0${purpose ?? ""}`
  let cache = providerCatalogs.get(client)
  if (!cache) {
    cache = { entries: new Map(), nextExpiry: Infinity }
    providerCatalogs.set(client, cache)
  }
  const now = Date.now()
  const { entries } = cache
  // 仅在首个目录到期后顺带清扫。尚在请求的条目始终可复用，完成后才开始计算 TTL。
  if (now >= cache.nextExpiry) {
    cache.nextExpiry = Infinity
    for (const [path, item] of entries) {
      if (item.expiresAt <= now) entries.delete(path)
      else cache.nextExpiry = Math.min(cache.nextExpiry, item.expiresAt)
    }
  }
  const existing = entries.get(key)
  if (!force && existing) return existing

  const entry: CatalogEntry = {
    expiresAt: Infinity,
    promise: Promise.resolve()
      .then(() => client.config.providers({ directory, purpose }, { throwOnError: true, signal }))
      .then((result) => {
        entry.expiresAt = Date.now() + PROVIDER_CATALOG_TTL_MS
        cache.nextExpiry = Math.min(cache.nextExpiry, entry.expiresAt)
        return result.data
      })
      .catch(() => {
        if (entries.get(key) === entry) entries.delete(key)
        return undefined
      }),
  }
  entries.set(key, entry)
  return entry
}

export function loadProviderCatalog(...args: Parameters<typeof catalogEntry>) {
  return catalogEntry(...args).promise
}

export function loadReaderProviders(
  client: OpencodeClient,
  directory: string,
  force = false,
): Promise<Provider[] | undefined> {
  const entry = catalogEntry(client, directory, force)
  return (entry.providers ??= entry.promise.then((data) => data?.providers))
}

export function readerRows(props: { rows?: readonly SessionFeedRow[]; feed?: { rows: readonly SessionFeedRow[] } }) {
  return props.rows ?? props.feed?.rows ?? EMPTY_ROWS
}

/** 复用 V1 的纯指标计算；providers 只用来解析 model.limit.context 与显示名。 */
export function readerContextView(rows: readonly SessionFeedRow[], providers: Provider[] | undefined): ReaderContextView {
  const messages = rows.map((row) => row.info)
  const metrics = getSessionContextMetrics(messages, providers ?? [])
  const context = metrics.context
  return {
    message: context?.message,
    providerLabel: context?.providerLabel,
    modelLabel: context?.modelLabel,
    window: context?.window,
    limit: context?.limit,
    usage: context?.usage ?? undefined,
    firstChunkMs: context?.firstChunkMs ?? undefined,
    decodeRate: context?.decodeRate ?? undefined,
    stalled: context?.stalled ?? false,
    costCurrency: metrics.costCurrency,
  }
}

/**
 * 累计用量只读服务端会话行：会话自身 tokens 与 children 全量行。
 * 本会话聚合缺失时 total 保持 undefined，绝不拿已加载消息子集冒充累计。
 */
export function readerCumulativeUsage(
  session: Session | undefined,
  children: readonly Session[] | undefined,
  fallbackCurrency: ReaderCostCurrency = "USD",
): ReaderCumulativeUsage {
  const tokens = session?.tokens
  const sessionTokens = tokens ? tokenTotal(tokens) : undefined
  // TUI Hit/Miss：会话行的 input 不含写入；写入同样未命中，计入未命中总数一次。
  const cache = tokens && cacheBuckets(tokens)
  const subagentsKnown = children !== undefined
  const totals = subagentsKnown
    ? sessionTokenTotals(sessionTokens, children)
    : { session: sessionTokens, subagent: undefined, total: undefined }
  return {
    tokens: {
      session: totals.session ?? undefined,
      subagent: totals.subagent,
      total: totals.total ?? undefined,
    },
    subagentsKnown,
    cost: readerCost(session, children, fallbackCurrency),
    cache: cache && cacheSummary(cache),
  }
}

/**
 * 成本按桶优先。旧行没有 costCny/costUsd 时退回标量 + 调用方给的币种；
 * 子会话同样分三路并入，避免把人民币账套成美元。
 *
 * children 为 undefined 时返回的只是本会话成本，并打上 unknownSubagents，
 * 调用方不能把它显示成“总成本”。
 */
export function readerCost(
  session: Session | undefined,
  children: readonly Session[] | undefined,
  fallbackCurrency: ReaderCostCurrency = "USD",
): ReaderCost | undefined {
  const hasSessionBuckets = session?.costCny !== undefined || session?.costUsd !== undefined
  const buckets = {
    cny: session?.costCny ?? 0,
    usd: session?.costUsd ?? 0,
  }
  if (children === undefined) {
    if (hasSessionBuckets) return { buckets, unknownSubagents: true }
    if (session?.cost !== undefined) {
      return { legacy: { value: session.cost, currency: fallbackCurrency }, unknownSubagents: true }
    }
    return { unknownSubagents: true }
  }
  let legacy = hasSessionBuckets ? 0 : (session?.cost ?? 0)
  let hasChildBuckets = false
  for (const child of children) {
    if (child.costCny !== undefined || child.costUsd !== undefined) {
      hasChildBuckets = true
      buckets.cny += child.costCny ?? 0
      buckets.usd += child.costUsd ?? 0
      continue
    }
    legacy += child.cost ?? 0
  }
  if (!hasSessionBuckets && !hasChildBuckets && session?.cost === undefined && legacy === 0) return undefined
  return {
    ...(hasSessionBuckets || hasChildBuckets ? { buckets } : {}),
    ...(legacy > 0 ? { legacy: { value: legacy, currency: fallbackCurrency } } : {}),
  }
}

const quotaNumber = (value: number | "Infinity" | "-Infinity" | "NaN") => (typeof value === "number" ? value : 0)

export type ReaderQuotaWindow = {
  key: "primary" | "secondary" | "monthly" | "reserve"
  window: NonNullable<ProviderQuota["primary"]>
}

export function readerQuotaWindows(quota: ProviderQuota): ReaderQuotaWindow[] {
  return (
    [
      { key: "primary", window: quota.primary },
      { key: "secondary", window: quota.secondary },
      { key: "monthly", window: quota.monthly },
      { key: "reserve", window: quota.reserve },
    ] as const
  )
    .filter((row): row is ReaderQuotaWindow => row.window !== undefined)
    .map((row) => ({ key: row.key, window: row.window }))
}

/** 胶囊收起态的单个数字：所有套餐窗口里用得最多的那个。 */
export function readerQuotaPeak(quotas: readonly ProviderQuota[]): number | undefined {
  let peak: number | undefined
  for (const quota of quotas) {
    for (const row of readerQuotaWindows(quota)) {
      const percent = quotaNumber(row.window.usedPercent)
      peak = peak === undefined ? percent : Math.max(peak, percent)
    }
  }
  return peak
}

export function readerQuotaPercent(percent: number) {
  return percent.toLocaleString(undefined, { maximumFractionDigits: 1 })
}

export function readerQuotaDuration(minutes: number) {
  if (minutes >= 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`
  if (minutes % 60 === 0) return `${minutes / 60}h`
  return `${minutes}m`
}

export function readerQuotaTone(percent: number) {
  return percent >= 90 ? "danger" : percent >= 70 ? "warning" : "info"
}

function readerTool(part: ToolPart): ReaderTurnTool | undefined {
  // 与 session-content 的可见工具口径一致：todowrite 是执行器内部清单，
  // 未完成的 question 还不算一条真实工具记录。
  if (part.tool === "todowrite") return undefined
  if (part.tool === "question" && part.state.status !== "completed" && part.state.status !== "error") return undefined
  const state = part.state
  // error 状态没有 title 字段；只有 completed/running 的 state 带标题。
  const title = computerDetail(part)?.title ?? (state.status === "completed" || state.status === "running" ? state.title?.trim() : "")
  return {
    id: part.id,
    messageID: part.messageID,
    tool: part.tool,
    title: title || part.tool,
    status: state.status,
  }
}

function readerUserText(row: SessionFeedRow): string {
  const text = row.parts
    .filter((part): part is Extract<Part, { type: "text" }> => part.type === "text" && /\S/.test(part.text))
    .map((part) => readCommentPart(part)?.comment ?? part.text.trim())
    .join("\n")
  if (text) return text
  const files = row.parts
    .filter((part): part is Extract<Part, { type: "file" }> => part.type === "file")
    .map((part) => part.filename)
    .filter((name): name is string => !!name?.trim())
  return files.join(", ")
}

/**
 * 以 user 消息切轮：归属以 assistant.parentID 为准，不能假设 A 的续步一定排在 B
 * 之后就算给 B；user 行被分页裁掉时宁可不出这一轮，也不拿 assistant 拼整轮。
 * 一个 user 后面可能跟着多个 assistant step（工具、再思考、最终回复都各是一条
 * assistant），轮末耗时与工具次数必须跨全部 step 计算。
 */
type ReaderTurnBucket = { user: SessionFeedRow; assistants: SessionFeedRow[] }

function groupReaderTurns(rows: readonly SessionFeedRow[]) {
  const bucketByUser = new Map<string, ReaderTurnBucket>()
  const order: string[] = []
  for (const row of rows) {
    if (row.info.role !== "user") continue
    bucketByUser.set(row.info.id, { user: row, assistants: [] })
    order.push(row.info.id)
  }
  for (const row of rows) {
    if (row.info.role !== "assistant") continue
    bucketByUser.get(row.info.parentID)?.assistants.push(row)
  }

  return { order, bucketByUser }
}

function summarizeReaderTurn(bucket: ReaderTurnBucket): ReaderTurn {
  const { user, assistants } = bucket
  const info = user.info as UserMessage
  const steps = assistants.map((row) => row.info as AssistantMessage)
  const tools: ReaderTurnTool[] = []
  for (const row of assistants) {
    for (const part of row.parts) {
      if (part.type !== "tool") continue
      const tool = readerTool(part)
      if (tool) tools.push(tool)
    }
  }
  const completed = steps
    .map((step) => step.time.completed)
    .filter((value): value is number => typeof value === "number")
  const finish = steps.at(-1)?.finish
  // tool-calls 之后引擎还会再跑一步；这不是终态，不能提前给整轮耗时。
  const complete =
    steps.length > 0 && steps.every((step) => typeof step.time.completed === "number") && finish !== "tool-calls"
  const running = !complete
  const durationMs = complete ? Math.max(0, Math.max(...completed) - info.time.created) : undefined
  let model: ReaderTurn["model"]
  for (const step of steps) {
    if (step.modelID && step.providerID) {
      model = {
        providerID: step.providerID,
        modelID: step.modelID,
        ...(step.variant ? { variant: step.variant } : {}),
      }
    }
  }
  return {
    user: info,
    assistants: steps,
    tools,
    durationMs,
    complete,
    running,
    finish,
    model,
    text: readerUserText(user),
  }
}

export function buildReaderTurns(rows: readonly SessionFeedRow[]): ReaderTurn[] {
  const { order, bucketByUser } = groupReaderTurns(rows)
  return order.map((id) => summarizeReaderTurn(bucketByUser.get(id)!))
}

/** Keep completed turn summaries stable when a different turn's tool state changes. */
export function createReaderTurns(rows: Accessor<readonly SessionFeedRow[]>) {
  const groups = createMemo(() => groupReaderTurns(rows()))
  const summaries = mapArray(
    () => groups().order,
    (id) => {
      const bucket = createMemo(() => groups().bucketByUser.get(id), undefined, {
        equals: (a, b) =>
          a === b ||
          (!!a &&
            !!b &&
            a.user === b.user &&
            a.assistants.length === b.assistants.length &&
            a.assistants.every((step, i) => step === b.assistants[i])),
      })
      return createMemo(() => {
        const value = bucket()
        return value && summarizeReaderTurn(value)
      })
    },
  )
  return createMemo(() => summaries().flatMap((summary) => summary() ?? []))
}

/** 父组件给 TurnUsage/轮末统计定位：只有该轮最后一条 assistant 才挂整轮统计。 */
export function readerTurnEndingAt(turns: readonly ReaderTurn[], messageID: string): ReaderTurn | undefined {
  return turns.find((turn) => turn.assistants.at(-1)?.id === messageID)
}

export function readerTurnStats(turn: ReaderTurn): ReaderTurnStats {
  return {
    durationMs: turn.durationMs,
    running: turn.running,
    tools: turn.tools.length,
    model: turn.model?.modelID,
  }
}

/** Keep the full rate unknown for a partial sample. The detail view may
 * show a rate for reported input only, alongside its token-weighted coverage. */
function cacheSummary({ read, miss, write, covered }: ReturnType<typeof emptyCache>) {
  const total = read + miss + write
  if (covered <= 0 || covered > total || covered < read) return undefined
  const percent = cacheHitPercent({ read, miss: covered - read, write: 0 }, 2)
  if (covered === total) return { read, miss: miss + write, percent }
  return {
    percent: undefined,
    reportedPercent: percent,
    coverage: cacheHitPercent({ read: covered, miss: total - covered, write: 0 }, 2),
  }
}

export function readerTurnCache(turn: ReaderTurn | undefined) {
  if (!turn) return
  const totals = emptyCache()
  for (const { tokens } of turn.assistants) addCache(totals, tokens)
  return cacheSummary(totals)
}

export function readerTurnCacheHit(turn: ReaderTurn | undefined) {
  return readerTurnCache(turn)?.percent
}

/** Only show a turn subtotal when every nonzero recorded step has a known currency.
 * Do not add child-session charges or convert/mix currencies. */
export function readerTurnCost(turn: ReaderTurn, providers: readonly Provider[] | undefined) {
  if (!turn.complete || !providers || !turn.assistants.length) return
  const buckets = { cny: 0, usd: 0 }
  for (const step of turn.assistants) {
    if (!Number.isFinite(step.cost) || step.cost < 0) return
    if (step.cost === 0) continue
    const model = providers.find((provider) => provider.id === step.providerID)?.models[step.modelID]
    if (!model) return
    const currency = model.cost?.currency ?? "USD"
    if (currency === "CNY") buckets.cny += step.cost
    else if (currency === "USD") buckets.usd += step.cost
    else return
  }
  return buckets.cny || buckets.usd ? buckets : undefined
}

export function readerPlanProgress(todos: readonly Todo[]) {
  let done = 0
  let inProgress = 0
  for (const todo of todos) {
    if (todo.status === "completed") done++
    else if (todo.status === "in_progress") inProgress++
  }
  return { total: todos.length, done, inProgress }
}

export function readerGoalVisible(goal: Goal | undefined): goal is Goal {
  return !!goal && goal.status !== "cleared" && !!goal.text.trim()
}

export { contextUsageTier }
