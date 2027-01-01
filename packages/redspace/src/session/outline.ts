/**
 * 会话轮次目录：整份日志的每一轮一条，供侧边导航栏跳转用。
 *
 * 260901 cc 采自 deepseek-harness 的 `2026-08-30-web-turn-rail-outline-jump`。那篇的问题
 * 陈述对我们逐字成立：导航如果从**已加载的消息窗口**推导，而窗口只是日志的一个分页后缀
 * （本仓首屏 `initialMessagePageSize` 条，往前靠「加载更早」一页页翻），那么长会话里导航
 * 只会列出最近几轮 —— 恰恰是最不需要导航就能看到的那部分。所以目录必须**独立于窗口**，
 * 从库里直接查。
 *
 * SQLite 是目录的真源。已经读取的会话保留有界缓存，提交后的消息变更标记最早需要
 * 重算的轮次；只从该轮锚点向后查询，历史轮次不重复提取正文。
 * 预览在 SQL 内先截断，避免把 MB 级消息正文读进 JS。
 *
 * 轮次的定义与时间线一致（`message-timeline.data.ts` 的 `constructMessageRows`）：
 * 一条 user 消息 + 它之后到下一条 user 消息之前的全部 assistant 消息。锚点取 user 消息的
 * id —— 跳转就是跳到它，而且它天然是这一轮在时间线上的第一行。
 */
import { Database } from "@/storage/db"
import { and, asc, eq, inArray, sql } from "drizzle-orm"
import { Schema } from "effect"
import { MessageTable, PartTable, SessionTable, partContent } from "./session.sql"
import { attachedMessage } from "./message-v2"
import type { MessageID, SessionID } from "./schema"

/** SQL 侧的宽松上界，只为限制传输量；真正的预算在下面两条。 */
const SQL_CLIP = 400
/** 提问预览：一行。中文比英文密，比上游的 50 略放宽。 */
const PROMPT_BUDGET = 60
/** 回答预览：UI 上最多三行，按行宽给足。 */
const RESPONSE_BUDGET = 150

export const Entry = Schema.Struct({
  /** 这一轮的 user 消息 id。它同时是跳转锚点与时间线上该轮的第一行。 */
  messageID: Schema.String,
  /** user 消息的 time_created，毫秒。 */
  time: Schema.Finite,
  /** 第几轮，从 1 起。 */
  turn: Schema.Finite,
  prompt: Schema.String,
  promptClipped: Schema.Boolean,
  /** 这一轮最后一条带文字的 assistant 消息的开头。这一轮还没出回答时是空串。 */
  response: Schema.String,
  responseClipped: Schema.Boolean,
})
export type Entry = typeof Entry.Type

export const Info = Schema.Struct({
  sessionID: Schema.String,
  entries: Schema.Array(Entry),
})
export type Info = typeof Info.Type

const ROLE = sql<string>`json_extract(${MessageTable.data}, '$.role')`

/**
 * 260917 Red 真实内容 part 的判据：用户自己写下的，不是合成注入、也没被标记忽略。
 *
 * task 工具的后台完成通知（`Background task completed: …`）与系统提醒都挂在 text part 的
 * `synthetic` 上，而它们同样是 role=user 的消息 —— 只按 role 建轮次，导航里就会冒出
 * 「不是我发的消息」。TUI 的 dialog-timeline 与 GUI 的 extractPromptFromParts / dialog-fork
 * 早就是这条口径（`!synthetic && !ignored`），这里与它们对齐。
 */
const REAL_PART = sql`not (json_extract(${PartTable.data}, '$.synthetic') is 1 or json_extract(${PartTable.data}, '$.ignored') is 1)`

type Cursor = { id: string; time: number }

function suffix(db: Database.TxOrDb, sessionID: SessionID, from?: Cursor) {
  // By message_id the lookup can seek directly and stop at the first real text.
  // SQLite's unary + keeps the redundant session check but prevents choosing the
  // session-wide part index for every correlated lookup.
  const text = sql<string | null>`(
    SELECT substr(json_extract(${partContent}, '$.text'), 1, ${SQL_CLIP})
    FROM ${PartTable}
    WHERE ${PartTable.message_id} = ${MessageTable.id}
      AND +${PartTable.session_id} = ${sessionID}
      AND json_extract(${PartTable.data}, '$.type') = 'text' AND ${REAL_PART}
    ORDER BY ${PartTable.id} LIMIT 1
  )`
  return db
    .select({ id: MessageTable.id, time: MessageTable.time_created, role: ROLE, text })
    .from(MessageTable)
    .where(
      and(
        eq(MessageTable.session_id, sessionID),
        attachedMessage,
        from ? sql`(${MessageTable.time_created}, ${MessageTable.id}) >= (${from.time}, ${from.id})` : undefined,
        // 只含 synthetic/ignored part 的 user 行不是玩家发起的一轮。
        sql`(${ROLE} <> 'user' OR EXISTS (
          SELECT 1 FROM ${PartTable} WHERE ${PartTable.message_id} = ${MessageTable.id} AND ${REAL_PART}
        ))`,
      ),
    )
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
}

/** 折成一行并压掉连续空白 —— 预览里换行会把三行的预算浪费在一个代码块的缩进上。 */
function flatten(text: string) {
  return text.replace(/\s+/gu, " ").trim()
}

function clip(text: string, budget: number) {
  const flat = flatten(text)
  // 按码点切，别按 UTF-16 码元 —— emoji 和部分 CJK 是代理对，切一半会留下半个字符。
  const points = Array.from(flat)
  if (points.length <= budget) return { text: flat, clipped: false }
  return { text: points.slice(0, budget).join("").trimEnd(), clipped: true }
}

export type Row = { id: string; time: number; role: string }

/**
 * 把「按时间排好的消息行 + 每条消息的正文开头」折成轮次目录。
 *
 * 与库解耦是为了能测：轮次编号、最后一条带文字的 assistant 才算回答、
 * 孤儿 assistant（没有前导 user，比如从中间截断的历史）不能凭空造一轮 —— 这几条
 * 都只跟折叠逻辑有关，不跟 SQL 有关。
 */
export function fold(sessionID: string, rows: Row[], text: Map<string, string>): Info {
  // Schema.Struct 出来的类型是只读的，而这里要在遇到后续 assistant 消息时回填 response，
  // 所以累加器用可变形状，最后整体当作 Entry[] 交出去。
  return append(sessionID, [], rows, (row) => text.get(row.id))
}

function append<R extends Row>(
  sessionID: string,
  entries: { -readonly [K in keyof Entry]: Entry[K] }[],
  rows: R[],
  text: (row: R) => string | null | undefined,
): Info {
  for (const row of rows) {
    if (row.role === "user") {
      const prompt = clip(text(row) ?? "", PROMPT_BUDGET)
      entries.push({
        messageID: row.id,
        time: row.time,
        turn: entries.length + 1,
        prompt: prompt.text,
        promptClipped: prompt.clipped,
        response: "",
        responseClipped: false,
      })
      continue
    }
    // assistant：覆盖本轮的回答预览，于是留下的是**最后一条**带文字的那条，
    // 与上游「最新的 text-bearing assistant 消息在 turn/end 时落定」同一口径。
    const current = entries.at(-1)
    if (!current) continue
    const body = text(row)
    if (!body) continue
    const response = clip(body, RESPONSE_BUDGET)
    current.response = response.text
    current.responseClipped = response.clipped
  }

  return { sessionID, entries }
}

const MAX_CACHED_SESSIONS = 8
const MAX_CACHED_TURNS = 24_000
const MAX_DIRTY_MESSAGES = 128

type Cached = { info: Info; dirty: Set<MessageID> }
type Cache = {
  db: ReturnType<typeof Database.Client>
  version: number
  turns: number
  sessions: Map<SessionID, Cached>
}
let cache: Cache | undefined

function forget(state: Cache, sessionID: SessionID) {
  const previous = state.sessions.get(sessionID)
  if (!previous) return
  state.turns -= previous.info.entries.length
  state.sessions.delete(sessionID)
}

// Projectors and direct branch writes must not publish invalidations
// from inside the event transaction: it can still fail or be rolled back.
export function changed(sessionID: SessionID, messageID?: MessageID) {
  const state = cache
  const existing = state?.sessions.get(sessionID)
  if (!state || !existing || (messageID && existing.dirty.has(messageID))) return
  Database.effect(() => {
    const entry = state.sessions.get(sessionID)
    if (!entry) return
    if (!messageID || entry.dirty.size >= MAX_DIRTY_MESSAGES) {
      forget(state, sessionID)
      return
    }
    entry.dirty.add(messageID)
  })
}

function compare(a: Cursor, b: Cursor) {
  // Match SQLite's BINARY ordering even for imported, non-ASCII IDs.
  return a.time - b.time || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))
}

function oldestChange(db: Database.TxOrDb, sessionID: SessionID, dirty: Set<MessageID>): Cursor | undefined {
  const rows = db
    .select({ id: MessageTable.id, time: MessageTable.time_created })
    .from(MessageTable)
    .where(and(eq(MessageTable.session_id, sessionID), inArray(MessageTable.id, [...dirty])))
    .orderBy(asc(MessageTable.time_created), asc(MessageTable.id))
    .all()
  // A deleted message no longer has an ordering tuple. Rebuild instead of
  // guessing which cached turn to truncate.
  if (rows.length === dirty.size) return rows[0]
}

function firstAffectedTurn(entries: Info["entries"], dirty: Cursor) {
  let lo = 0
  let hi = entries.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    const entry = entries[mid]!
    if (compare({ time: entry.time, id: entry.messageID }, dirty) < 0) lo = mid + 1
    else hi = mid
  }
  // Reread the preceding user too. The changed row could stop being a user
  // turn (e.g. its last real part was removed), joining the two turns.
  return lo - 1
}

function rebuild(db: Database.TxOrDb, sessionID: SessionID, previous?: Cached) {
  if (previous && !previous.dirty.size) return previous.info
  const changed = previous && oldestChange(db, sessionID, previous.dirty)
  const index = changed && previous ? firstAffectedTurn(previous.info.entries, changed) : -1
  const entries = previous?.info.entries ?? []
  const from = index >= 0 ? entries[index] : undefined
  const prefix = from ? entries.slice(0, index) : []
  // The suffix starts with the retained anchor user and cannot overwrite the
  // response on a cached prefix entry.
  return append(
    sessionID,
    prefix,
    suffix(db, sessionID, from && { id: from.messageID, time: from.time }),
    (row) => row.text,
  )
}

function dataVersion(db: Database.TxOrDb) {
  return db.get<{ data_version: number }>(sql`PRAGMA data_version`)!.data_version
}

export function build(sessionID: SessionID): Info {
  return Database.use((db) => {
    const root = Database.Client()
    // A caller inside an open transaction can see uncommitted edits; its
    // reads must neither use nor populate the process-wide committed cache.
    if (db !== root) return rebuild(db, sessionID)

    const version = dataVersion(root)
    if (!cache || cache.db !== root || cache.version !== version) {
      cache = { db: root, version, sessions: new Map(), turns: 0 }
    }
    // Project deletion can cascade without emitting a per-session event.
    if (!root.select({ id: SessionTable.id }).from(SessionTable).where(eq(SessionTable.id, sessionID)).get()) {
      forget(cache, sessionID)
      return { sessionID, entries: [] }
    }

    const info = rebuild(root, sessionID, cache.sessions.get(sessionID))
    if (dataVersion(root) !== version) {
      // A different process committed between our reads. The single full
      // query gets a coherent snapshot; the next request can warm it again.
      cache = undefined
      return rebuild(root, sessionID)
    }
    forget(cache, sessionID)
    if (info.entries.length > MAX_CACHED_TURNS) return info
    while (
      cache.sessions.size &&
      (cache.sessions.size >= MAX_CACHED_SESSIONS || cache.turns + info.entries.length > MAX_CACHED_TURNS)
    ) {
      forget(cache, cache.sessions.keys().next().value!)
    }
    cache.sessions.set(sessionID, { info, dirty: new Set() })
    cache.turns += info.entries.length
    return info
  })
}
