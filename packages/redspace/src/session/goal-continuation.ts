import { isUserTurn } from "@redcode-ai/core/util/message-turn"
import { Context, Effect, Layer, Option, Scope, Stream } from "effect"

import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { TuiEvent } from "@/cli/cmd/tui/event"
import * as Recovery from "./recovery"
import { Goal } from "./goal"
import { Session } from "./session"
import { SessionPrompt } from "./prompt"
import { SessionStatus } from "./status"
import { MessageID, SessionID } from "./schema"

const MAX_GOAL_TURNS = 20
const MIN_CONTINUE_INTERVAL_MS = 30_000
const DEFAULT_TOKEN_BUDGET = 200_000

const steering = (text: string) =>
  `[自动续跑] 会话空闲，但你仍钉着目标：<goal>${text}</goal>。请继续推进。完成后报告结果，目标有变时说明变化。`

const budgetFinish = (budget: number) =>
  `[自动续跑] 目标 token 预算已用尽（${budget} tokens），goal 已标记 budget_limited。请向用户总结当前进度与剩余工作。`

export interface Interface {
  readonly maybeContinue: (sessionID: SessionID) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@redcode/GoalContinuation") {}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const config = yield* Config.Service
    const goal = yield* Goal.Service
    const sessions = yield* Session.Service
    const ops = yield* SessionPrompt.Service
    const scope = yield* Scope.Scope

    // 会话内的防重复状态；重启后的恢复决策以 Recovery 为准。
    const lastSteer = new Map<SessionID, MessageID>()
    const lastRunAt = new Map<SessionID, number>()

    const maybeContinue = Effect.fn("GoalContinuation.maybeContinue")(function* (sessionID: SessionID) {
      // 配置读取失败按关闭处理，避免中断后续 idle 订阅。
      const cfg = yield* config.get().pipe(Effect.catch(() => Effect.succeed({} as Config.Info)))
      if (cfg.experimental?.goal_auto_continue !== true) return

      const g = yield* goal.get(sessionID)
      if (!g || g.status !== "active" || Recovery.waiting(sessionID)) return

      if (g.turn_count >= MAX_GOAL_TURNS) return

      const now = Date.now()
      const last = lastRunAt.get(sessionID)
      if (last !== undefined && now - last < MIN_CONTINUE_INTERVAL_MS) return

      // idle also follows cancellation, a failed request or a paused tool chain.
      // Only a normal reply can trigger either continuation or the final budget
      // message. A child's steering receipt does not belong to the parent turn.
      const latest = yield* sessions
        .findMessage(sessionID, (m) => m.info.role === "assistant" || isUserTurn(m.info, m.parts))
        .pipe(Effect.orDie)
      if (Option.isNone(latest)) return
      const reply = latest.value.info
      if (
        reply.role !== "assistant" ||
        reply.error ||
        reply.summary ||
        reply.agent === "plan" ||
        !reply.time.completed ||
        reply.finish !== "stop"
      )
        return
      const prev = lastSteer.get(sessionID)
      if (prev !== undefined && reply.parentID !== prev) return

      // 预算耗尽后只安排一次收尾；先成功写入消息再停用目标。
      const budget = cfg.experimental?.goal_token_budget ?? DEFAULT_TOKEN_BUDGET
      if (g.tokens_used >= budget) {
        const agent = (yield* sessions.get(sessionID).pipe(Effect.orDie)).agent
        const message = yield* ops
          .prompt({
            sessionID,
            noReply: true,
            agent,
            parts: [{ type: "text", synthetic: true, text: budgetFinish(budget) }],
          })
          .pipe(Effect.catch(() => Effect.succeed(undefined)))
        if (message === undefined) return
        lastSteer.set(sessionID, message.info.id)
        yield* goal.mark(sessionID, "budget_limited")
        yield* bus.publish(TuiEvent.ToastShow, {
          title: "目标预算用尽",
          message: "goal 已标记 budget_limited",
          variant: "warning",
          duration: 5000,
        })
        yield* ops.loop({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
        return
      }

      lastRunAt.set(sessionID, now)
      const agent = (yield* sessions.get(sessionID).pipe(Effect.orDie)).agent
      const message = yield* ops
        .prompt({
          sessionID,
          noReply: true,
          agent,
          parts: [{ type: "text", synthetic: true, text: steering(g.text) }],
        })
        .pipe(Effect.catch(() => Effect.succeed(undefined)))
      if (message === undefined) return
      lastSteer.set(sessionID, message.info.id)
      // tick 非幂等，每次成功注入只计一轮。
      yield* goal.tick(sessionID)
      yield* bus.publish(TuiEvent.ToastShow, {
        title: "目标自动续跑",
        message: g.text.length > 40 ? `${g.text.slice(0, 40)}…` : g.text,
        variant: "info",
        duration: 3000,
      })
      yield* ops.loop({ sessionID }).pipe(Effect.ignore, Effect.forkIn(scope, { startImmediately: true }))
    })

    // 完成、取消和异常都可能触发 idle。
    yield* (yield* bus.subscribe(SessionStatus.Event.Idle)).pipe(
      Stream.tap(({ properties }) => maybeContinue(properties.sessionID).pipe(Effect.ignore)),
      Stream.runDrain,
      Effect.forkScoped,
    )

    return Service.of({ maybeContinue })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(Goal.defaultLayer),
  Layer.provide(Bus.layer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(Session.defaultLayer),
  Layer.provide(SessionPrompt.defaultLayer),
)

export * as GoalContinuation from "./goal-continuation"
