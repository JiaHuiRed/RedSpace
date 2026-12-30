import { afterEach, expect } from "bun:test"
import { Cause, Effect, Exit, Fiber, Layer, Queue } from "effect"
import { Question } from "../../src/question"
import { GlobalBus } from "../../src/bus/global"
import { InstanceRef } from "../../src/effect/instance-ref"
import { InstanceRuntime } from "../../src/project/instance-runtime"
import { QuestionID } from "../../src/question/schema"
import { disposeAllInstances, provideInstance, reloadTestInstance, tmpdirScoped } from "../fixture/fixture"
import { SessionID } from "../../src/session/schema"
import { pendingRequests } from "../fixture/pending"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Bus } from "../../src/bus"

const it = testEffect(
  Layer.mergeAll(Question.layer.pipe(Layer.provideMerge(Bus.layer)), CrossSpawnSpawner.defaultLayer),
)

const askEffect = (input: Parameters<Question.Interface["ask"]>[0]) => Question.Service.use((svc) => svc.ask(input))
const replyEffect = (input: Parameters<Question.Interface["reply"]>[0]) => Question.Service.use((svc) => svc.reply(input))
const rejectEffect = (id: QuestionID) => Question.Service.use((svc) => svc.reject(id))
const listEffect = Question.Service.use((svc) => svc.list())
const waitForPending = pendingRequests(Question.Event.Asked.type, listEffect, "2 seconds")

function actionQuestions() {
  return [
    {
      question: "What would you like to do?", header: "Action",
      options: [
        { label: "Option 1", description: "First option" },
        { label: "Option 2", description: "Second option" },
      ],
    },
  ]
}

function askAction(questions = actionQuestions()) {
  return askEffect({ sessionID: SessionID.make("ses_test"), questions })
}

afterEach(async () => {
  await disposeAllInstances()
})

/** Reject all pending questions so dangling Deferred fibers don't hang the test. */
const rejectAll = Effect.gen(function* () {
  yield* Effect.forEach(yield* listEffect, (req) => rejectEffect(req.id), { discard: true })
})

it.instance("ask - remains pending until answered", function* () {
  const fiber = yield* askAction().pipe(Effect.forkScoped)

  expect(yield* waitForPending(1)).toHaveLength(1)
  yield* rejectAll
  expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
})

it.instance("ask - adds to pending list", function* () {
  const questions = actionQuestions()
  const fiber = yield* askAction(questions).pipe(Effect.forkScoped)

  const pending = yield* waitForPending(1)
  expect(pending.length).toBe(1)
  expect(pending[0].questions).toEqual(questions)
  yield* rejectAll
  expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
})

it.instance("interrupted ask broadcasts dismissal and rejects late answers", function* () {
  const sessionID = SessionID.make("ses_test")
  const fiber = yield* askEffect({
    sessionID,
    questions: [{ question: "Proceed?", header: "Action", options: [{ label: "Yes", description: "Proceed" }] }],
  }).pipe(Effect.forkScoped)
  const [{ id: requestID }] = yield* waitForPending(1)
  const dismissed = yield* Queue.unbounded<void>()
  const onRejected = (event: { payload: { type: string; properties?: { sessionID?: SessionID; requestID?: QuestionID } } }) => {
    const payload = event.payload
    if (
      payload.type === Question.Event.Rejected.type &&
      payload.properties?.sessionID === sessionID &&
      payload.properties.requestID === requestID
    ) {
      Queue.offerUnsafe(dismissed, undefined)
    }
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => GlobalBus.on("event", onRejected)),
    () => Effect.sync(() => GlobalBus.off("event", onRejected)),
  )
  yield* Fiber.interrupt(fiber)
  expect(yield* listEffect).toHaveLength(0)
  const late = yield* replyEffect({ requestID, answers: [["Yes"]] }).pipe(Effect.exit)
  expect(Exit.isFailure(late)).toBe(true)
  yield* Queue.take(dismissed).pipe(Effect.timeout("2 seconds"))
})

// reply tests

it.instance("reply - resolves the pending ask with answers", function* () {
  const fiber = yield* askAction().pipe(Effect.forkScoped)

  const requestID = (yield* waitForPending(1))[0].id

  yield* replyEffect({ requestID, answers: [["Option 1"]] })

  expect(yield* Fiber.join(fiber)).toEqual([["Option 1"]])
})

it.instance("reply - removes from pending list", function* () {
  const fiber = yield* askAction().pipe(Effect.forkScoped)

  const pending = yield* waitForPending(1)
  expect(pending.length).toBe(1)

  yield* replyEffect({ requestID: pending[0].id, answers: [["Option 1"]] })
  yield* Fiber.join(fiber)

  expect((yield* listEffect).length).toBe(0)
})

it.instance("reply - fails for unknown requestID", function* () {
  const exit = yield* replyEffect({
    requestID: QuestionID.make("que_unknown"), answers: [["Option 1"]],
  }).pipe(Effect.exit)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) {
    expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Question.NotFoundError", requestID: "que_unknown" })
  }
})

// reject tests

it.instance("reject - throws RejectedError", function* () {
  const fiber = yield* askAction().pipe(Effect.forkScoped)

  yield* rejectEffect((yield* waitForPending(1))[0].id)

  const exit = yield* Fiber.await(fiber)
  expect(exit._tag).toBe("Failure")
  if (exit._tag === "Failure") expect(exit.cause.toString()).toContain("QuestionRejectedError")
})

it.instance("reject - removes from pending list", function* () {
  const fiber = yield* askAction().pipe(Effect.forkScoped)

  const pending = yield* waitForPending(1)
  expect(pending.length).toBe(1)

  yield* rejectEffect(pending[0].id)
  expect((yield* Fiber.await(fiber))._tag).toBe("Failure")

  expect((yield* listEffect).length).toBe(0)
})

it.instance("reject - fails for unknown requestID", function* () {
  const exit = yield* rejectEffect(QuestionID.make("que_unknown")).pipe(Effect.exit)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) {
    expect(Cause.squash(exit.cause)).toMatchObject({ _tag: "Question.NotFoundError", requestID: "que_unknown" })
  }
})

// multiple questions tests

it.instance("ask - handles multiple questions", function* () {
  const questions = [
    {
      question: "What would you like to do?", header: "Action",
      options: [
        { label: "Build", description: "Build the project" },
        { label: "Test", description: "Run tests" },
      ],
    },
    {
      question: "Which environment?", header: "Env",
      options: [
        { label: "Dev", description: "Development" },
        { label: "Prod", description: "Production" },
      ],
    },
  ]

  const fiber = yield* askEffect({ sessionID: SessionID.make("ses_test"), questions }).pipe(Effect.forkScoped)

  const pending = yield* waitForPending(1)

  yield* replyEffect({ requestID: pending[0].id, answers: [["Build"], ["Dev"]] })

  expect(yield* Fiber.join(fiber)).toEqual([["Build"], ["Dev"]])
})

// list tests

it.instance("list - returns all pending requests", function* () {
  const fiber1 = yield* askEffect({
    sessionID: SessionID.make("ses_test1"),
    questions: [{ question: "Question 1?", header: "Q1", options: [{ label: "A", description: "A" }] }],
  }).pipe(Effect.forkScoped)

  const fiber2 = yield* askEffect({
    sessionID: SessionID.make("ses_test2"),
    questions: [{ question: "Question 2?", header: "Q2", options: [{ label: "B", description: "B" }] }],
  }).pipe(Effect.forkScoped)

  expect((yield* waitForPending(2)).length).toBe(2)
  yield* rejectAll
  expect((yield* Fiber.await(fiber1))._tag).toBe("Failure")
  expect((yield* Fiber.await(fiber2))._tag).toBe("Failure")
})

it.instance("list - returns empty when no pending", function* () {
  expect((yield* listEffect).length).toBe(0)
})

it.live("questions stay isolated by directory", function* () {
  const one = yield* tmpdirScoped({ git: true })
  const two = yield* tmpdirScoped({ git: true })

  const fiber1 = yield* askEffect({
    sessionID: SessionID.make("ses_one"),
    questions: [{ question: "Question 1?", header: "Q1", options: [{ label: "A", description: "A" }] }],
  }).pipe(provideInstance(one), Effect.forkScoped)

  yield* waitForPending(1).pipe(provideInstance(one))
  const listeners = GlobalBus.listenerCount("event")
  const waiting = yield* waitForPending(2).pipe(provideInstance(one), Effect.forkScoped)
  yield* pollWithTimeout(
    Effect.sync(() => (GlobalBus.listenerCount("event") > listeners ? true : undefined)),
    "cross-instance question waiter was not subscribed",
  )

  const fiber2 = yield* askEffect({
    sessionID: SessionID.make("ses_two"),
    questions: [{ question: "Question 2?", header: "Q2", options: [{ label: "B", description: "B" }] }],
  }).pipe(provideInstance(two), Effect.forkScoped)

  // 261009 Red list 经 owners 回退跨实例互见（恢复拉取依赖它），隔离语义钉在
  // 归属与路由上：各会话的请求都能定位，reject 各自只影响自己的 fiber。
  const all = yield* Fiber.join(waiting)
  const oneReq = all.find((x) => x.sessionID === SessionID.make("ses_one"))
  const twoReq = all.find((x) => x.sessionID === SessionID.make("ses_two"))
  if (!oneReq || !twoReq) return yield* Effect.die(new Error("fixture requests missing"))

  yield* rejectEffect(oneReq.id).pipe(provideInstance(one))
  yield* rejectEffect(twoReq.id).pipe(provideInstance(two))

  expect((yield* Fiber.await(fiber1))._tag).toBe("Failure")
  expect((yield* Fiber.await(fiber2))._tag).toBe("Failure")
})

it.live("list - routes to the owning instance like reply does", function* () {
  const one = yield* tmpdirScoped({ git: true })
  const two = yield* tmpdirScoped({ git: true })

  const fiber = yield* askEffect({
    sessionID: SessionID.make("ses_worktree"),
    questions: [{ question: "Asked from another instance?", header: "Q", options: [{ label: "A", description: "A" }] }],
  }).pipe(provideInstance(two), Effect.forkScoped)

  const own = yield* waitForPending(1).pipe(provideInstance(two))
  expect(own).toHaveLength(1)

  // 261009 Red 恢复拉取的跨实例回退：reply/reject 早已能借 owners 找到别的实例，
  // list 看不到的话，客户端刷新后就丢弹窗而模型仍在等。
  const fromOther = yield* listEffect.pipe(provideInstance(one))
  expect(fromOther.map((x) => x.id)).toContain(own[0].id)

  yield* rejectEffect(own[0].id).pipe(provideInstance(one))
  expect((yield* Fiber.await(fiber))._tag).toBe("Failure")
})

it.live("pending question rejects on instance dispose", function* () {
  const dir = yield* tmpdirScoped()
  // finalizer 的广播走 GlobalBus（实例条目失效中，Bus.publish 的 get-or-create 不可靠），
  // 测试断言也对着客户端实际消费的这条通道。
  const seen: QuestionID[] = []
  const onRejected = (event: { payload: { type: string; properties: { requestID?: QuestionID } } }) => {
    if (event.payload.type === "question.rejected" && event.payload.properties.requestID) {
      seen.push(event.payload.properties.requestID)
    }
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => GlobalBus.on("event", onRejected)),
    () => Effect.sync(() => GlobalBus.off("event", onRejected)),
  )
  const fiber = yield* askEffect({
    sessionID: SessionID.make("ses_dispose"),
    questions: [{ question: "Dispose me?", header: "Dispose", options: [{ label: "Yes", description: "Yes" }] }],
  }).pipe(provideInstance(dir), Effect.forkScoped)

  const pending = yield* waitForPending(1).pipe(provideInstance(dir))
  expect(pending).toHaveLength(1)
  const ctx = yield* InstanceRef.pipe(provideInstance(dir))
  if (!ctx) return yield* Effect.die(new Error("missing test instance"))
  yield* Effect.promise(() => InstanceRuntime.disposeInstance(ctx))

  const exit = yield* Fiber.await(fiber)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
  // 261009 Red finalizer 必须广播 rejected：否则客户端 store 里的弹窗永久残留。
  expect(seen).toContain(pending[0].id)
})

it.live("pending question rejects on instance reload", function* () {
  const dir = yield* tmpdirScoped()
  const fiber = yield* askEffect({
    sessionID: SessionID.make("ses_reload"),
    questions: [{ question: "Reload me?", header: "Reload", options: [{ label: "Yes", description: "Yes" }] }],
  }).pipe(provideInstance(dir), Effect.forkScoped)

  expect(yield* waitForPending(1).pipe(provideInstance(dir))).toHaveLength(1)
  yield* Effect.promise(() => reloadTestInstance({ directory: dir }))

  const exit = yield* Fiber.await(fiber)
  expect(Exit.isFailure(exit)).toBe(true)
  if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Question.RejectedError)
})
