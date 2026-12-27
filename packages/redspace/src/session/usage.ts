import { cacheBuckets } from "@redcode-ai/core/util/cache-rate"
/**
 * 项目维度的用量聚合。
 *
 * 260901 cc 首页那块看板要的「真·累计」不能在前端算：前端只加载了最近 114 个会话
 * （home.tsx 的 statsSessions 走的是已加载的 child store），而库里有 505 个。所以这里出一份
 * 服务端聚合，口径与私仓那个用量看板（~/.redcode/usage-dashboard/server.ts）一致。
 *
 * **按天归集必须走 message 表，不能走 session 表。** session 的 tokens_* 是整个会话的累计值，
 * 按 session.time_created 归日会把「昨天开的、今天还在用」的会话全部算进昨天，日线直接失真。
 * message.data.$.tokens 是每条 assistant 消息自己的量，时间基准才对得上。这条是私仓那份
 * 260812 踩过的坑，原样搬过来。
 *
 * 金额沿用消息归日。按模型同时返回已定格的币种分量，客户端只为无账单的旧金额
 * 查询模型目录。cost 仍为未换算的原始总数，保留旧客户端口径。
 */
import { Database } from "@/storage/db"
import { eq, sql } from "drizzle-orm"
import { Effect, Schema } from "effect"
import { setImmediate } from "node:timers/promises"
import { MessageTable, SessionTable } from "./session.sql"
import { addCost, emptyCostBucket, type CostBucket } from "./cost-bucket"
import type { ProjectID } from "../project/schema"
import type { MessageID, SessionID } from "./schema"
import type { Assistant } from "./message-v2"

export const RangeSchema = Schema.Literals(["all", "30d", "7d"])
export type Range = typeof RangeSchema.Type

const Tokens = Schema.Struct({
  input: Schema.Finite,
  output: Schema.Finite,
  reasoning: Schema.Finite,
  cacheRead: Schema.Finite,
  cacheWrite: Schema.Finite,
  cacheCovered: Schema.optional(Schema.Finite),
})

const CostBuckets = Schema.optional(Schema.Struct({ cny: Schema.Finite, usd: Schema.Finite }))

export const Info = Schema.Struct({
  range: RangeSchema,
  sessions: Schema.Finite,
  /** assistant 消息条数 —— 对应界面上的 "Messages"，不含用户消息。 */
  messages: Schema.Finite,
  tokens: Tokens,
  /** 未折算的原始金额。显示时使用各模型的 costBuckets。 */
  cost: Schema.Finite,
  activeDays: Schema.Finite,
  currentStreak: Schema.Finite,
  longestStreak: Schema.Finite,
  /** 本地时区 0-23；没有任何消息时缺省。 */
  peakHour: Schema.optional(Schema.Finite),
  today: Schema.optional(Schema.String),
  daily: Schema.Array(
    Schema.Struct({
      day: Schema.String,
      messages: Schema.Finite,
      output: Schema.Finite,
      cost: Schema.Finite,
    }),
  ),
  models: Schema.Array(
    Schema.Struct({
      providerID: Schema.String,
      modelID: Schema.String,
      messages: Schema.Finite,
      input: Schema.Finite,
      output: Schema.Finite,
      cost: Schema.Finite,
      costBuckets: CostBuckets,
    }),
  ),
  dailyByModel: Schema.Array(
    Schema.Struct({
      day: Schema.String,
      providerID: Schema.String,
      modelID: Schema.String,
      output: Schema.Finite,
      cost: Schema.optional(Schema.Finite),
      costBuckets: CostBuckets,
    }),
  ),
})
export type Info = typeof Info.Type

const DAY_MS = 86_400_000

function since(range: Range, now: number) {
  if (range === "7d") return now - 7 * DAY_MS
  if (range === "30d") return now - 30 * DAY_MS
  return undefined
}

function localDay(timestamp: number) {
  const date = new Date(timestamp)
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((value, index) => (index === 0 ? String(value) : String(value).padStart(2, "0")))
    .join("-")
}

/**
 * 连续天数。
 *
 * 断点判定用**本地日历日**的字符串差，不是时间戳差——夏令时与跨时区会让 86400000 这个常数
 * 说谎。days 来自 SQLite 的 date(..., 'localtime')，已经是本地日历日。
 */
export function streaks(days: string[], today: string) {
  const sorted = [...new Set(days)].sort()
  if (sorted.length === 0) return { current: 0, longest: 0 }

  const step = (day: string) => {
    const next = new Date(`${day}T00:00:00Z`)
    next.setUTCDate(next.getUTCDate() + 1)
    return next.toISOString().slice(0, 10)
  }

  let longest = 1
  let run = 1
  for (let i = 1; i < sorted.length; i++) {
    if (step(sorted[i - 1]!) === sorted[i]) run++
    else run = 1
    if (run > longest) longest = run
  }

  // 当前连续：从今天往回数；今天还没用过则从昨天起算（当天没开工不该把连续清零）
  const last = sorted[sorted.length - 1]!
  const yesterday = (() => {
    const d = new Date(`${today}T00:00:00Z`)
    d.setUTCDate(d.getUTCDate() - 1)
    return d.toISOString().slice(0, 10)
  })()
  if (last !== today && last !== yesterday) return { current: 0, longest }

  let current = 1
  for (let i = sorted.length - 1; i > 0; i--) {
    if (step(sorted[i - 1]!) !== sorted[i]) break
    current++
  }
  return { current, longest }
}

/**
 * 260904 cc 指纹短路（黄档 A2）。
 *
 * 五个聚合查询的 WHERE 完全相同，各自把同一批 message 行扫一遍，而**每一条都要读
 * `message.data`**——本机副本实测该列合计 171MB，光把它读出来就要 1462ms。逐项冷态：
 *     base 1664ms / daily 292 / byModel 296 / dailyByModel 310 / peakHour 204 = 2766ms
 * （热态 1307ms）。瓶颈是读 blob，不是 `json_extract` 本身：同一批行不碰 data 只 count 是 6ms，
 * 一加 role 过滤就跳到 172ms。所以加索引救不了——`sum` 无论如何都要把行读出来。
 *
 * 指纹**刻意不碰 data、不带 role 过滤、不带 range 过滤**：只数该项目的 message 行数与最大
 * 时间戳，实测 5ms。任何新消息都会让两者之一变化，于是宁可过度失效也不会漏。
 */
function fingerprint(projectID: ProjectID) {
  return Database.use((db) =>
    db
      .select({
        rows: sql<number>`count(*)`,
        latest: sql<number>`coalesce(max(${MessageTable.time_created}), 0)`,
      })
      .from(MessageTable)
      .innerJoin(SessionTable, eq(MessageTable.session_id, SessionTable.id))
      .where(eq(SessionTable.project_id, projectID))
      .get(),
  )
}

// 只缓存 range="all"。7d/30d 的窗口是**相对当前时间滑动**的，message 一行没变、时间往前走
// 结果照样该变，指纹管不住这一维。而 "all" 正好是服务端的默认值（handlers/session.ts），
// 也是最贵的那条（没有时间过滤 = 全表）。
// 有界：一个进程同时开的项目数很小，16 个足够，超了按 LRU 淘汰。
//
// 261021 Red 审计 RC21-04：指纹只数行数与 max(time_created)，看不见原地更新
//   （projectors 的 onConflictDoUpdate 只改 data），也看不见跨天。前者靠写入路径的
//   invalidateSession，后者靠 today 进缓存键。
// 取舍见 docs/notes/archived/bug-fix/2026-10-21-audit-rc21-batch.md。
const CACHE_LIMIT = 16
const cache = new Map<ProjectID, {
  rows: number
  latest: number
  today: string
  version: number
  value: ReturnType<typeof compute>
}>()

/** 供测试与 revert 之类的写入路径手动作废；正常路径靠指纹自己失效。 */
export function invalidate(projectID?: ProjectID) {
  if (projectID === undefined) cache.clear()
  else cache.delete(projectID)
}

/**
 * 261021 Red 审计 RC21-04：消息原地更新（assistant 的 cost/tokens 累计）既不加行数也不动
 *   time_created，指纹必然漏。投影器手里只有 sessionID，这里解析一次项目并作废。
 *   没有缓存时直接返回 —— 流式期间每条消息都会走到这里，不值得为此查库。
 */
export function invalidateSession(sessionID: SessionID) {
  if (cache.size === 0) return
  const projectID = Database.use((db) =>
    db.select({ projectID: SessionTable.project_id }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get(),
  )?.projectID
  if (projectID) cache.delete(projectID as ProjectID)
}

type Query = { projectID: ProjectID; range: Range; now: number }

// The timeline and project come from the covering indexes, not a copied
// timestamp or project ID. The fact contains no prompt, path or tool output.
function scope(input: Query) {
  const start = since(input.range, input.now)
  return sql`FROM session s JOIN message m ON m.session_id = s.id
    LEFT JOIN message_usage u ON u.message_id = m.id
    WHERE s.project_id = ${input.projectID} ${start === undefined ? sql`` : sql`AND m.time_created >= ${start}`}`
}

type Fact = [[string, string, Assistant["tokens"], number], ["CNY" | "USD" | null, number][] | null]
const fact = sql`CASE WHEN json_extract(src.data, '$.role') = 'assistant' THEN json_array(
  json_extract(src.data, '$.providerID', '$.modelID', '$.tokens', '$.cost'),
  json(CASE WHEN json_extract(src.data, '$.cost') THEN (
    SELECT json_group_array(json_extract(p.data, '$.currency', '$.cost'))
    FROM flight_scope sc INDEXED BY flight_scope_message_idx JOIN part p ON p.id = sc.id
    WHERE sc.kind = 'step' AND sc.message_id = src.id
  ) END)
) END`

const fill = Effect.fn("SessionUsage.fill")(function* (input: Query) {
  const missing = Database.use((db) =>
    db.all<{ id: MessageID }>(sql`SELECT m.id ${scope(input)} AND u.message_id IS NULL`),
  )
  // A cancelled request leaves only complete batches. Never hold a transaction
  // over a yield, or let a second reader write back a stale copy of a charge.
  const batch = 256
  for (let i = 0; i < missing.length; i += batch) {
    yield* Effect.promise(() => setImmediate())
    const ids = missing.slice(i, i + batch).map((row) => row.id)
    Database.use((db) =>
      db.run(sql`
        INSERT INTO message_usage (message_id, data)
        SELECT src.id, ${fact} FROM message src
        WHERE src.id IN (SELECT value FROM json_each(${JSON.stringify(ids)}))
          AND NOT EXISTS (SELECT 1 FROM message_usage WHERE message_id = src.id)
      `),
    )
  }
})

function version() {
  return Database.use((db) => db.get<{ data_version: number }>(sql`PRAGMA data_version`)!.data_version)
}

export const aggregate = Effect.fn("SessionUsage.aggregate")(function* (input: Query) {
  const project = input.projectID
  const today = localDay(input.now)
  const hit = input.range === "all" && cache.get(project)
  if (hit && hit.today === today && hit.version === version()) {
    const print = fingerprint(project)
    if (print && hit.rows === print.rows && hit.latest === print.latest) {
      cache.delete(project)
      cache.set(project, hit)
      return hit.value
    }
  }

  const started = performance.now()
  yield* fill(input)
  const filled = performance.now()
  const revision = version()
  const value = compute(input)
  const print = input.range === "all" && fingerprint(project)
  if (print && revision === version()) {
    cache.delete(project)
    cache.set(project, { ...print, today, version: revision, value })
    while (cache.size > CACHE_LIMIT) {
      for (const oldest of cache.keys()) {
        cache.delete(oldest)
        break
      }
    }
  }
  const elapsed = performance.now() - started
  if (elapsed >= 3000) {
    yield* Effect.logWarning("slow project usage").pipe(
      Effect.annotateLogs({
        project,
        range: input.range,
        fillMs: Math.round(filled - started),
        totalMs: Math.round(elapsed),
        messages: value.messages,
      }),
    )
  }
  return value
})

function compute(input: Query) {
  const { range, now } = input
  // Another writer may have inserted or invalidated a row between batches.
  // Resolve just those rows in the same SQLite snapshot as the cached ones.
  const rows = Database.use((db) =>
    db.all<{ sessionID: SessionID; timeCreated: number; data: string | null }>(sql`
      SELECT m.session_id AS sessionID, m.time_created AS timeCreated,
        CASE WHEN u.message_id IS NULL THEN (SELECT ${fact} FROM message src WHERE src.id = m.id)
             ELSE u.data END AS data
      ${scope(input)} AND (u.data IS NOT NULL OR u.message_id IS NULL)
    `),
  )
  const sessions = new Set<string>()
  const totals = {
    input: 0,
    output: 0,
    reasoning: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheCovered: 0,
    cost: 0,
    messages: 0,
  }
  const daily = new Map<string, { messages: number; output: number; cost: number }>()
  type Charge = { providerID: string; modelID: string; output: number; cost: number; costBuckets?: CostBucket }
  const models = new Map<string, Charge & { messages: number; input: number }>()
  const dailyByModel = new Map<string, Charge & { day: string }>()
  const hours = new Map<number, number>()

  for (const row of rows) {
    if (!row.data) continue
    const [[providerID, modelID, tokens, cost], steps] = JSON.parse(row.data) as Fact
    const day = localDay(row.timeCreated)
    const output = tokens.output + tokens.reasoning
    const input = tokens.input + tokens.cache.read + tokens.cache.write
    const modelKey = `${providerID}\u0000${modelID}`
    const dailyModelKey = `${day}\u0000${modelKey}`

    sessions.add(row.sessionID)
    totals.messages += 1
    totals.input += tokens.input
    totals.output += tokens.output
    totals.reasoning += tokens.reasoning
    totals.cacheRead += tokens.cache.read
    totals.cacheWrite += tokens.cache.write
    totals.cacheCovered += cacheBuckets(tokens).covered
    totals.cost += cost

    const dayValue = daily.get(day) ?? { messages: 0, output: 0, cost: 0 }
    dayValue.messages += 1
    dayValue.output += output
    dayValue.cost += cost
    daily.set(day, dayValue)

    const modelValue = models.get(modelKey) ?? {
      providerID,
      modelID,
      messages: 0,
      input: 0,
      output: 0,
      cost: 0,
    }
    modelValue.messages += 1
    modelValue.input += input
    modelValue.output += output
    modelValue.cost += cost
    models.set(modelKey, modelValue)

    const dailyModelValue = dailyByModel.get(dailyModelKey) ?? {
      day,
      providerID,
      modelID,
      output: 0,
      cost: 0,
    }
    dailyModelValue.output += output
    dailyModelValue.cost += cost
    dailyByModel.set(dailyModelKey, dailyModelValue)

    for (const [currency, amount] of steps ?? []) {
      if (!amount || (currency !== "CNY" && currency !== "USD")) continue
      for (const item of [modelValue, dailyModelValue]) {
        addCost((item.costBuckets ??= emptyCostBucket()), currency, amount)
      }
    }

    const hour = new Date(row.timeCreated).getHours()
    hours.set(hour, (hours.get(hour) ?? 0) + 1)
  }

  const days = [...daily.entries()]
    .map(([day, value]) => ({ day, ...value }))
    .sort((a, b) => a.day.localeCompare(b.day))
  const today = localDay(now)
  const streak = streaks(
    days.map((day) => day.day),
    today,
  )
  const peakHour = [...hours.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0]

  return {
    range,
    sessions: sessions.size,
    messages: totals.messages,
    tokens: {
      input: totals.input,
      output: totals.output,
      reasoning: totals.reasoning,
      cacheRead: totals.cacheRead,
      cacheWrite: totals.cacheWrite,
      cacheCovered: totals.cacheCovered,
    },
    cost: totals.cost,
    activeDays: days.length,
    currentStreak: streak.current,
    longestStreak: streak.longest,
    peakHour,
    today,
    daily: days,
    models: [...models.values()].sort((a, b) => b.output - a.output),
    dailyByModel: [...dailyByModel.values()].filter((day) => day.output > 0 || day.cost > 0),
  }
}
