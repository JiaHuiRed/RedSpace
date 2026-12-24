import { expect, spyOn } from "bun:test"
import { Effect, Layer, Option, Stream } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Agent } from "@/agent/agent"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { ModelID, ProviderID } from "@/provider/schema"
import { Goal } from "@/session/goal"
import { GoalContinuation } from "@/session/goal-continuation"
import { MessageV2 } from "@/session/message-v2"
import { SessionRunState } from "@/session/run-state"
import { SessionPrompt } from "@/session/prompt"
import { SessionReminders } from "@/session/reminders"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { Session } from "@/session/session"
import { testEffect } from "../lib/effect"

const runs = Layer.mock(SessionRunState.Service, {
  exits: Effect.succeed(Stream.never),
  isBusy: () => Effect.succeed(false),
})
const it = testEffect(Layer.empty)
const sessionID = SessionID.make("ses_turn_consumers")
const session = { id: sessionID, agent: "redmind" } as Session.Info
function message(text: string, record = false): MessageV2.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      sessionID,
      role: "user",
      agent: "redmind",
      time: { created: Date.now() },
      model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") },
    },
    parts: [
      {
        id: PartID.ascending(),
        sessionID,
        messageID: id,
        type: "text",
        text,
        ...(record ? { synthetic: true, metadata: { task_steer_record: { state: "queued" } } } : {}),
      },
    ],
  }
}

function reply(parent: MessageV2.WithParts, overrides?: Partial<MessageV2.Assistant>): MessageV2.WithParts {
  return {
    info: {
      id: MessageID.ascending(),
      role: "assistant",
      parentID: parent.info.id,
      sessionID,
      agent: "redmind",
      mode: "redmind",
      modelID: ModelID.make("test"),
      providerID: ProviderID.make("test"),
      time: { created: Date.now(), completed: Date.now() },
      path: { cwd: ".", root: "." },
      cost: 0,
      tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
      finish: "stop",
      ...overrides,
    },
    parts: [],
  }
}

it.live("goal continuation and budget wrap-up both yield to cancellations and unanswered input", () =>
  Effect.gen(function* () {
    const task = message("work")
    const cancelled = reply(task, {
      error: MessageV2.fromError(new DOMException("Aborted", "AbortError"), { providerID: ProviderID.make("test") }),
    })
    const queued = message("queued")
    if (queued.info.role === "user") queued.info.delivery = "queued"
    const budget = 200_000
    for (const tokens of [0, budget]) {
      let prompts = 0
      let marks = 0
      const messages = [task]
      const layer = GoalContinuation.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            runs,
            Layer.mock(Bus.Service, { publish: () => Effect.void }),
            Layer.mock(Config.Service, {
              get: () => Effect.succeed({ experimental: { goal_auto_continue: true } } as Config.Info),
            }),
            Layer.mock(Goal.Service, {
              get: () => Effect.succeed({ text: "task", status: "active", tokens_used: tokens, turn_count: 1 }),
              mark: () =>
                Effect.sync(() => {
                  marks++
                }),
              tick: () => Effect.void,
            }),
            Layer.mock(Session.Service, {
              get: () => Effect.succeed(session),
              findMessage: (_id, predicate) => Effect.sync(() => Option.fromNullishOr(messages.findLast(predicate))),
            }),
            Layer.mock(SessionPrompt.Service, {
              prompt: () =>
                Effect.sync(() => {
                  prompts++
                  return message("follow up")
                }),
              loop: () => Effect.succeed(task),
            }),
          ),
        ),
      )
      yield* Effect.gen(function* () {
        const service = yield* GoalContinuation.Service
        for (const last of [
          cancelled,
          reply(task, { finish: "tool-calls" }),
          reply(task, { summary: true }),
          reply(task, { agent: "plan" }),
          queued,
          message("wait"),
        ]) {
          messages.push(last)
          yield* service.maybeContinue({ sessionID, messageID: last.info.id, reason: "completed" })
          expect(prompts).toBe(0)
          expect(marks).toBe(0)
          messages.pop()
        }
        const finished = reply(task)
        messages.push(finished)
        const messageID = finished.info.id
        for (const reason of ["verification_failed", "verification_blocked", "no_progress", "already_settled"] as const)
          yield* service.maybeContinue({ sessionID, messageID, reason })
        yield* service.maybeContinue({ sessionID, messageID: cancelled.info.id, reason: "completed" })
        expect(prompts).toBe(0)
        expect(marks).toBe(0)
        yield* service.maybeContinue({ sessionID, messageID, reason: "completed" })
        expect(prompts).toBe(1)
        expect(marks).toBe(tokens === budget ? 1 : 0)
      }).pipe(Effect.provide(layer))
    }
  }),
)

it.live("parent steering records do not pause goal continuation; real user input still does", () =>
  Effect.gen(function* () {
    const original = message("original task")
    const messages = [original, reply(original)]
    let now = Date.now()
    const clock = spyOn(Date, "now").mockImplementation(() => now)
    yield* Effect.addFinalizer(() => Effect.sync(() => clock.mockRestore()))
    let prompts = 0
    const layer = GoalContinuation.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          runs,
          Layer.mock(Bus.Service, { publish: () => Effect.void }),
          Layer.mock(Config.Service, {
            get: () => Effect.succeed({ experimental: { goal_auto_continue: true } } as Config.Info),
          }),
          Layer.mock(Goal.Service, {
            get: () => Effect.succeed({ text: "original goal", status: "active", tokens_used: 0, turn_count: 0 }),
            tick: () => Effect.void,
          }),
          Layer.mock(Session.Service, {
            get: () => Effect.succeed(session),
            findMessage: (_id, predicate) =>
              Effect.sync(() => {
                const found = messages.toReversed().find(predicate)
                return found ? Option.some(found) : Option.none()
              }),
          }),
          Layer.mock(SessionPrompt.Service, {
            prompt: (input) =>
              Effect.sync(() => {
                expect(JSON.stringify(input.parts)).toContain("<goal>original goal</goal>")
                expect(input.parts).toMatchObject([{ synthetic: true, metadata: { goal_continuation: true } }])
                expect(JSON.stringify(input.parts)).not.toMatch(/goal_(done|set|clear)/)
                prompts++
                const next = message("goal continuation")
                messages.push(next)
                return next
              }),
            loop: () => Effect.succeed(messages[0]),
          }),
        ),
      ),
    )
    yield* Effect.gen(function* () {
      const continuation = yield* GoalContinuation.Service
      const complete = () => continuation.maybeContinue({
        sessionID,
        messageID: messages.findLast((m) => m.info.role === "assistant")!.info.id,
        reason: "completed",
      })
      yield* complete()
      expect(prompts).toBe(1)
      messages.push(reply(messages.at(-1)!))
      messages.push(message("user steered child", true))
      now += 31_000
      yield* complete()
      expect(prompts).toBe(2)
      const later = message("new parent task")
      messages.push(later, reply(later))
      now += 31_000
      yield* complete()
      expect(prompts).toBe(2)
    }).pipe(Effect.provide(layer))
  }),
)

it.live("plan reminders belong to the current user turn, leaving the visible trace intact", () =>
  Effect.gen(function* () {
    const original = message("original task")
    const trace = message("user steered child", true)
    yield* SessionReminders.apply({ messages: [original, trace], agent: { name: "plan" } as Agent.Info, session }).pipe(
      Effect.provide(
        Layer.mergeAll(RuntimeFlags.layer({}), AppFileSystem.defaultLayer, Layer.mock(Session.Service, {})),
      ),
    )
    expect(original.parts.length).toBe(2)
    expect(trace.parts.length).toBe(1)
    expect(trace.parts[0]).toMatchObject({
      text: "user steered child",
      metadata: { task_steer_record: { state: "queued" } },
    })
  }),
)
