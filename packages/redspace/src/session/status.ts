import { expired, RunOwner } from "./run-owner"
import { BusEvent } from "@/bus/bus-event"
import { Bus } from "@/bus"
import { InstanceState } from "@/effect/instance-state"
import { SessionID } from "./schema"
import { NonNegativeInt } from "@redcode-ai/core/schema"
import { Clock, Effect, Layer, Context, Schema, ScopedCache } from "effect"

// An accepted manual job can be queued behind an ordinary turn. Only the
// processor running the summary knows which request and retry are on screen.
const Compaction = Schema.Struct({
  modelID: Schema.String,
  attempt: NonNegativeInt,
  timeoutMs: Schema.optional(NonNegativeInt),
})

export const Info = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("idle"),
  }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    compaction: Schema.optional(Compaction),
    attempt: NonNegativeInt,
    message: Schema.String,
    action: Schema.optional(
      Schema.Struct({
        reason: Schema.String,
        provider: Schema.String,
        title: Schema.String,
        message: Schema.String,
        label: Schema.String,
        link: Schema.optional(Schema.String),
      }),
    ),
    next: NonNegativeInt,
    // 261023 Red 进入本状态段的时刻（毫秒）。同类型重写保留段起点，见 set 内注释。
    since: Schema.optional(NonNegativeInt),
  }),
  Schema.Struct({
    type: Schema.Literal("busy"),
    // 261129 Red 请求阶段：一个 60s 的「等待响应」里，本地准备、上传请求体、等上游首
    // token 是三件完全不同的事，界面此前只能显示一个转圈。phase 只描述当前在哪一段，
    // 不参与计费、不进入模型输入；由 processor 在 step 开始与出站中间件上更新。
    phase: Schema.optional(Schema.Literals(["preparing", "uploading", "awaiting", "generating", "validating"])),
    compaction: Schema.optional(Compaction),
    since: Schema.optional(NonNegativeInt),
  }),
]).annotate({ identifier: "SessionStatus" })
export type Info = Schema.Schema.Type<typeof Info>

export const Event = {
  Status: BusEvent.define(
    "session.status",
    Schema.Struct({
      sessionID: SessionID,
      status: Info,
    }),
  ),
  // deprecated
  Idle: BusEvent.define(
    "session.idle",
    Schema.Struct({
      sessionID: SessionID,
    }),
  ),
}

export interface Interface {
  readonly get: (sessionID: SessionID) => Effect.Effect<Info>
  readonly list: () => Effect.Effect<Map<SessionID, Info>>
  readonly listActive: () => Effect.Effect<Array<{ directory: string; sessionID: SessionID; type: "busy" | "retry" }>>
  readonly set: (sessionID: SessionID, status: Info) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/SessionStatus") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service

    const state = yield* InstanceState.make(
      Effect.fn("SessionStatus.state")(() => Effect.succeed(new Map<SessionID, Info>())),
    )

    const get = Effect.fn("SessionStatus.get")(function* (sessionID: SessionID) {
      const data = yield* InstanceState.get(state)
      return data.get(sessionID) ?? { type: "idle" as const }
    })

    const list = Effect.fn("SessionStatus.list")(function* () {
      return new Map(yield* InstanceState.get(state))
    })

    // Inspect live instances only. An ordinary directory lookup boots projects and their plugins.
    const listActive = Effect.fn("SessionStatus.listActive")(function* () {
      const entries = yield* ScopedCache.entries(state.cache)
      return entries.flatMap(([directory, statuses]) =>
        [...statuses].flatMap(([sessionID, { type }]) => type === "idle" ? [] : [{ directory, sessionID, type }]),
      )
    })

  const set = Effect.fn("SessionStatus.set")(function* (sessionID: SessionID, status: Info) {
    const data = yield* InstanceState.get(state)
    const owner = yield* RunOwner
    if (expired(owner, sessionID)) return
    if (status.type === "idle") {
      // Commit locally before notifying observers. A subscriber may start
      // the next run while publish is suspended.
      data.delete(sessionID)
      yield* bus.publish(Event.Status, { sessionID, status })
      if (!data.has(sessionID) && !expired(owner, sessionID)) yield* bus.publish(Event.Idle, { sessionID })
      return
    }
    // 261023 Red 状态段打点：同类型重写保留段起点——retry 每个 attempt 都会 set 一次，
    // 段起点即这轮重试循环的开始；busy↔retry 切换才算新段，新段尊重调用方显式给的
    // since（生产写入方不传，测试用它种入「早已开始的段」）。消费方是 task_status 的
    // 「子代理在同一状态卡了多久」警告，见 tool/task_status.ts。
    const now = yield* Clock.currentTimeMillis
    const previous = data.get(sessionID)
    const continuing = previous && previous.type === status.type && "since" in previous
    const since = continuing ? ((previous as { since?: number }).since ?? now) : (status.since ?? now)
    const stamped = { ...status, since } as Info
    if (expired(owner, sessionID)) return
    data.set(sessionID, stamped)
    yield* bus.publish(Event.Status, { sessionID, status: stamped })
  })

    return Service.of({ get, list, listActive, set })
  }),
)

export const defaultLayer = layer.pipe(Layer.provide(Bus.layer))

export * as SessionStatus from "./status"
