import { describe, expect } from "bun:test"
import { Effect, Fiber } from "effect"
import { applyUsage } from "@/session/projectors"
import { Database, sql } from "@/storage/db"
import { Session as SessionNs } from "@/session/session"
import * as SessionUsage from "@/session/usage"
import { InstanceState } from "@/effect/instance-state"
import { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, type SessionID } from "@/session/schema"
import * as Log from "@redcode-ai/core/util/log"
import { testEffect } from "../lib/effect"

void Log.init({ print: false })

const it = testEffect(SessionNs.defaultLayer)

// 260904 cc 用量聚合的指纹短路（黄档 A2）。
//
// 五个聚合查询各把同一批 message 行扫一遍，每条都要读 `message.data`——本机副本实测该列
// 合计 171MB，光读出来就 1462ms，整套冷态 2766ms / 热态 1307ms。指纹只数行数与最大时间戳、
// 不碰 data，热态中位 5.55ms：用 5ms 决定那 1.3s 要不要做。
//
// 命中与否用**返回对象的引用**判定：命中返回同一个对象，重算必然是新对象。

const assistant = Effect.fn("Test.assistant")(function* (
  sessionID: SessionID,
  created: number,
  output: number,
  cost = 1,
  covered?: number,
) {
  const session = yield* SessionNs.Service
  const id = MessageID.ascending()
  yield* session.updateMessage({
    id,
    sessionID,
    role: "assistant",
    time: { created, completed: created + 10 },
    agent: "test",
    mode: "",
    modelID: "test-model",
    providerID: "test-provider",
    path: { cwd: "/", root: "/" },
    cost,
    tokens: { input: 10, output, reasoning: 0, cache: { read: 0, write: 0, miss: 10, ...(covered === undefined ? {} : { covered }) } },
  } as unknown as MessageV2.Info)
  return id
})

// 261021 Red 审计 RC21-04：同一 id 的原地更新走 projectors 的 onConflictDoUpdate，
// 既不加行数也不动 time_created —— 指纹对它完全无感。
const updateAssistant = Effect.fn("Test.updateAssistant")(function* (
  id: MessageID,
  sessionID: SessionID,
  created: number,
  output: number,
  cost: number,
) {
  const session = yield* SessionNs.Service
  yield* session.updateMessage({
    id,
    sessionID,
    role: "assistant",
    time: { created, completed: created + 10 },
    agent: "test",
    mode: "",
    modelID: "test-model",
    providerID: "test-provider",
    path: { cwd: "/", root: "/" },
    cost,
    tokens: { input: 10, output, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
  } as unknown as MessageV2.Info)
})

const withSession = <A, E, R>(fn: (sessionID: SessionID) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.gen(function* () {
      const session = yield* SessionNs.Service
      return (yield* session.create({})).id
    }),
    fn,
    (sessionID) =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        yield* session.remove(sessionID).pipe(Effect.ignore)
      }),
  )

const projectID = Effect.gen(function* () {
  return (yield* InstanceState.context).project.id
})

describe("SessionUsage.aggregate 指纹短路", () => {
  it.instance("旧库分批补账时让出执行权，回读包含让出期间的修改，不复制用户正文", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        const now = Date.now()
        const first = yield* assistant(sessionID, now, 2)
        const usage = () => SessionUsage.aggregate({ projectID: project, range: "all", now })
        const cached = () => Database.use((db) => db.all<{ data: string | null }>(sql`
          SELECT u.data FROM message_usage u JOIN message m ON m.id = u.message_id
          WHERE m.session_id = ${sessionID}
        `))
        yield* usage()
        expect(cached()).toHaveLength(1)
        Database.use((db) => db.run(sql`
          INSERT INTO message (id, session_id, time_created, time_updated, data)
          VALUES (${MessageID.ascending()}, ${sessionID}, ${now}, ${now}, '{"role":"user","prompt":"not for billing"}')
        `))
        const loading = yield* usage().pipe(Effect.forkChild({ startImmediately: true }))
        expect(cached()).toHaveLength(1)
        Database.use((db) => db.run(sql`
          UPDATE message SET data = json_set(data, '$.tokens.output', 17) WHERE id = ${first}
        `))
        expect(cached()).toHaveLength(0)
        const result = yield* Fiber.join(loading)
        expect(result.tokens.output).toBe(17)
        expect(result.messages).toBe(1)
        expect(cached()).toEqual([{ data: null }])
        SessionUsage.invalidate(project)
        expect(yield* usage()).toEqual(result)
        expect(cached()).toHaveLength(2)
      }),
    ),
  )

  it.instance("persists weighted coverage, reverses it with step costs and keeps old zero rows unknown", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const session = yield* SessionNs.Service
        const project = yield* projectID
        const now = Date.now()
        yield* assistant(sessionID, now, 1, 0, 10)
        yield* assistant(sessionID, now + 10, 1, 0)
        const totals = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })
        expect(totals.tokens).toMatchObject({ cacheCovered: 10, input: 20, cacheRead: 0 })
        const recorded = { cost: 1, tokens: { input: 100, output: 1, reasoning: 0, cache: { read: 900, write: 0, covered: 1000 } } }
        const missing = { cost: 2, tokens: { input: 1000, output: 1, reasoning: 0, cache: { read: 0, write: 0, covered: 0 } } }
        const zero = { cost: 3, tokens: { input: 500, output: 1, reasoning: 0, cache: { read: 0, write: 0, covered: 500 } } }
        Database.use((db) => {
          applyUsage(db, sessionID, recorded)
          applyUsage(db, sessionID, missing)
          applyUsage(db, sessionID, zero)
        })
        const saved = yield* session.get(sessionID)
        expect(saved.tokens).toMatchObject({ input: 1600, cache: { read: 900, covered: 1500 } })
        expect(saved.cost).toBe(6)
        Database.use((db) => {
          applyUsage(db, sessionID, zero, -1)
          applyUsage(db, sessionID, missing, -1)
        })
        const reverted = yield* session.get(sessionID)
        expect(reverted.tokens).toMatchObject({ input: 100, cache: { read: 900, covered: 1000 } })
        expect(reverted.cost).toBe(1)
      }),
    ),
  )

  it.instance("同一指纹下第二次调用直接复用上一次的结果", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        yield* assistant(sessionID, Date.now(), 100)

        const first = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: Date.now() })
        const second = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: Date.now() })

        // 同一个对象引用 = 没有重算
        expect(second).toBe(first)
        expect(first.tokens.output).toBe(100)
      }),
    ),
  )

  it.instance("来了新消息，指纹变了就重算", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        yield* assistant(sessionID, Date.now(), 100)
        const before = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: Date.now() })

        yield* assistant(sessionID, Date.now() + 1, 40)
        const after = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: Date.now() })

        expect(after).not.toBe(before)
        expect(before.tokens.output).toBe(100)
        expect(after.tokens.output).toBe(140)
      }),
    ),
  )

  // 7d/30d 的窗口是**相对当前时间滑动**的：message 一行没变、时间往前走结果照样该变，
  // 指纹管不住这一维，所以这两档刻意不进缓存。
  it.instance("带时间窗的档位不走缓存", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        yield* assistant(sessionID, Date.now(), 100)

        const first = yield* SessionUsage.aggregate({ projectID: project, range: "7d", now: Date.now() })
        const second = yield* SessionUsage.aggregate({ projectID: project, range: "7d", now: Date.now() })

        expect(second).not.toBe(first)
        expect(second).toEqual(first)
      }),
    ),
  )

  it.instance("invalidate 之后强制重算", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        yield* assistant(sessionID, Date.now(), 100)

        const first = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: Date.now() })
        SessionUsage.invalidate(project)
        const second = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: Date.now() })

        expect(second).not.toBe(first)
        expect(second).toEqual(first)
      }),
    ),
  )

  it.instance("一次扫描同时生成日线、模型和峰值维度", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        const now = Date.now()
        yield* assistant(sessionID, now, 100)

        const result = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })
        const date = new Date(now)
        const day = [date.getFullYear(), date.getMonth() + 1, date.getDate()]
          .map((value, index) => (index === 0 ? String(value) : String(value).padStart(2, "0")))
          .join("-")

        expect(result.daily).toEqual([{ day, messages: 1, output: 100, cost: 1 }])
        expect(result.models).toEqual([
          { providerID: "test-provider", modelID: "test-model", messages: 1, input: 10, output: 100, cost: 1 },
        ])
        expect(result.dailyByModel).toEqual([{ day, providerID: "test-provider", modelID: "test-model", output: 100, cost: 1 }])
        expect(result.today).toBe(day)
        expect(result.peakHour).toBe(date.getHours())
      }),
    ),
  )

  it.instance("charges for requests with zero output still appear in the daily model ledger", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        const now = Date.now()
        yield* assistant(sessionID, now, 0, 0.5)
        const result = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })
        expect(result.dailyByModel).toEqual([
          { day: result.today, providerID: "test-provider", modelID: "test-model", output: 0, cost: 0.5 },
        ])
      }),
    ),
  )

  // 261021 Red 审计 RC21-04：后台生成期间打开首页会缓存中间值，生成完成后（原地累计
  // cost/tokens）再查必须拿到新账，不能等到项目出现下一条新消息。
  it.instance("同一消息原地更新后不复用旧账", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        const now = Date.now()
        const id = yield* assistant(sessionID, now, 100)
        const before = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })
        expect(before.tokens.output).toBe(100)

        yield* updateAssistant(id, sessionID, now, 500, 5)
        const after = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })

        expect(after).not.toBe(before)
        expect(after.tokens.output).toBe(500)
        expect(after.cost).toBe(5)
        expect(after.messages).toBe(1)
      }),
    ),
  )

  it.instance("消息删除后重算", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        const now = Date.now()
        const id = yield* assistant(sessionID, now, 100)
        const before = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })
        expect(before.tokens.output).toBe(100)

        const session = yield* SessionNs.Service
        yield* session.removeMessage({ sessionID, messageID: id })
        const after = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })

        expect(after).not.toBe(before)
        expect(after.tokens.output).toBe(0)
        expect(after.messages).toBe(0)
      }),
    ),
  )

  // 261021 Red 审计 RC21-04：range="all" 的 currentStreak 依赖「今天」。没有新消息，
  // 跨天也必须按新日期算 —— 指纹（行数 + 最大创建时间）看不出这一维。
  it.instance("没有新消息但跨天后重算连续天数", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        SessionUsage.invalidate()
        const now = Date.now()
        yield* assistant(sessionID, now, 100)

        const first = yield* SessionUsage.aggregate({ projectID: project, range: "all", now })
        expect(first.currentStreak).toBe(1)

        const later = yield* SessionUsage.aggregate({ projectID: project, range: "all", now: now + 3 * 86_400_000 })
        expect(later).not.toBe(first)
        expect(later.currentStreak).toBe(0)
        expect(later.tokens.output).toBe(100)
      }),
    ),
  )
})

describe("SessionUsage.aggregate 历史费用", () => {
  it.instance("同一模型跨币种、跨日按消息记账，修正分片币种后刷新缓存", () =>
    withSession((sessionID) =>
      Effect.gen(function* () {
        const project = yield* projectID
        const session = yield* SessionNs.Service
        const now = Date.now()
        const before = yield* assistant(sessionID, now - 8 * 86_400_000, 1, 3)
        const today = yield* assistant(sessionID, now, 0, 2)
        const step = (
          messageID: MessageID,
          currency: "CNY" | "USD" | undefined,
          cost: number,
          id = PartID.ascending(),
        ) =>
          session.updatePart({
            id,
            sessionID,
            messageID,
            type: "step-finish",
            reason: "stop",
            currency,
            cost,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          })
        const original = PartID.ascending()
        yield* step(before, "CNY", 3, original)
        yield* step(today, "CNY", 0.5)
        yield* step(today, "USD", 1.5)

        const usage = (range: SessionUsage.Range = "all") => SessionUsage.aggregate({ projectID: project, range, now })
        const all = yield* usage()
        expect(yield* session.get(sessionID)).toMatchObject({ costCny: 3.5, costUsd: 1.5 })
        expect(all.models[0]).toMatchObject({ cost: 5, costBuckets: { cny: 3.5, usd: 1.5 } })
        expect(all.dailyByModel.find((row) => row.day === all.today)).toMatchObject({
          output: 0,
          cost: 2,
          costBuckets: { cny: 0.5, usd: 1.5 },
        })
        expect((yield* usage("7d")).models[0]?.costBuckets).toEqual({ cny: 0.5, usd: 1.5 })
        expect(yield* usage()).toBe(all)

        yield* step(before, "USD", 3, original)
        expect((yield* usage()).models[0]?.costBuckets).toEqual({ cny: 0.5, usd: 4.5 })

        yield* step(before, undefined, 3, original)
        expect((yield* usage()).models[0]).toMatchObject({ cost: 5, costBuckets: { cny: 0.5, usd: 1.5 } })
        const late = PartID.ascending()
        yield* step(before, "CNY", 3, late)
        expect((yield* usage()).models[0]?.costBuckets).toEqual({ cny: 3.5, usd: 1.5 })
        yield* session.removePart({ sessionID, messageID: before, partID: late })
        expect((yield* usage()).models[0]?.costBuckets).toEqual({ cny: 0.5, usd: 1.5 })
      }),
    ),
  )
})
