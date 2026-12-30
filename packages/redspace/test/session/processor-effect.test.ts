import { LLMEvent } from "@redcode-ai/llm"
import { expect, test } from "bun:test"
import { tool } from "ai"
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer } from "effect"
import path from "path"
import z from "zod"
import { Bus } from "../../src/bus"
import { InstanceState } from "@/effect/instance-state"
import { Permission } from "../../src/permission"
import { ModelID } from "../../src/provider/schema"
import { Session } from "@/session/session"
import * as Flight from "@/session/flight-recorder"
import * as FlightRequestWriter from "@/session/flight-request-writer"
import { LLM } from "../../src/session/llm"
import { LLMAISDK } from "../../src/session/llm/ai-sdk"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { SessionRetry } from "../../src/session/retry"
import { SessionPrompt } from "../../src/session/prompt"
import { PartID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import * as Log from "@redcode-ai/core/util/log"
import { provideTmpdirServer, TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, pollWithTimeout, testEffect } from "../lib/effect"
import { httpError, raw, reply, TestLLMServer } from "../lib/llm-server"
import * as Stream from "effect/Stream"
import { SAME_RESULT, reminderFor } from "@/session/repeat-tool-reminder"
import { polling, tracker } from "@/session/repeat-tool-results"
import * as ToolFailureGuard from "@/session/tool-failure-guard"
import { agent, assistant, providerCfg, ref, user } from "../fixture/session"
import { processorLayer, processorServices, processorTurn } from "../fixture/processor"

void Log.init({ print: false })

const cfg = providerCfg()

const waitFor = <A>(check: Effect.Effect<A | undefined>, message: string) =>
  pollWithTimeout(check, message, "500 millis")

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, processorLayer.pipe(Layer.provide(LLM.defaultLayer))))

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

it.live("session.prompt adds one result notice to the next request for grep, glob, grep", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const chat = yield* sessions.create({ title: "Repeat lookup" })
        yield* Effect.promise(() => Bun.write(path.join(dir, "probe.txt"), "target"))
        yield* llm.tool("grep", { pattern: "target", include: "probe.txt" })
        yield* llm.tool("glob", { pattern: "*.txt" })
        yield* llm.tool("grep", { include: "probe.txt", pattern: "target" })
        yield* llm.text("done")
        const result = yield* prompt.prompt({
          sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "find target" }],
        })
        expect(result.info.role === "assistant" && result.info.error).toBeUndefined()
        const requests = yield* llm.inputs
        expect(requests).toHaveLength(4)
        expect(JSON.stringify(requests[2]?.messages)).not.toContain(SAME_RESULT)
        expect(JSON.stringify(requests[3]?.messages).split(SAME_RESULT)).toHaveLength(2)
        const history = yield* sessions.messages({ sessionID: chat.id })
        const durations = history.flatMap(({ info, parts }) =>
          info.role === "assistant" && parts.some((p) => p.type === "tool") ? [info.time.toolMs] : [],
        )
        expect(durations).toHaveLength(3)
        expect(durations.some((ms) => ms !== undefined && ms > 0)).toBe(true)
        expect(JSON.stringify(requests[3]?.messages)).not.toContain("toolMs")
      }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
    { config: providerCfg },
  ),
)

it.live("result history counts ten settled batches, not calls, and isolates turns and outcomes", () =>
  provideTmpdirServer(
    ({ dir }) =>
      Effect.gen(function* () {
        const { session } = yield* processorServices
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "search")
        const batch = () => assistant(chat.id, parent.id, dir)
        const first = yield* batch()
        const add = (msg: MessageV2.Assistant, query: string, pending = false) =>
          session.updatePart({
            id: PartID.ascending(), messageID: msg.id, sessionID: chat.id,
            type: "tool", tool: "lookup", callID: crypto.randomUUID(),
            state: pending
              ? { status: "pending", input: { query }, raw: "" }
              : { status: "completed", input: { query }, output: "same", title: "", metadata: {}, time: { start: 0, end: 1 } },
          })
        yield* add(first, "a")
        yield* add(first, "a")
        const busy = yield* batch()
        yield* add(busy, "a")
        yield* add(busy, "pending", true)
        for (let i = 0; i < 9; i++) {
          const msg = yield* batch()
          for (let n = 0; n < 3; n++) yield* add(msg, `other-${n}`)
        }
        const now = yield* batch()
        const check = tracker(chat.id, parent.id, now.id)
        expect(check("lookup", { query: "a" }, "completed", "changed")).toBeUndefined()
        expect(check("lookup", { query: "a" }, "error", "same")).toBeUndefined()
        expect(check("lookup", { query: "a" }, "completed", "same")).toBe(SAME_RESULT)
        expect(check("lookup", { query: "a" }, "completed", "same")).toBeUndefined()
        expect(check("lookup", { query: "other-0" }, "completed", "same")).toBeUndefined()
        const next = yield* user(chat.id, "try again")
        expect(tracker(chat.id, next.id, now.id)("lookup", { query: "a" }, "completed", "same")).toBeUndefined()
        yield* add(now, "different")
        const later = yield* batch()
        expect(tracker(chat.id, parent.id, later.id)("lookup", { query: "a" }, "completed", "same")).toBeUndefined()
      }),
    { config: providerCfg },
  ),
)

test("only status reads and actual background job polling are exempt", () => {
  expect(polling("task_status", { task_id: "a", wait: true })).toBe(true)
  expect(polling("task_status", { task_id: "a", message: "resume" })).toBe(false)
  expect(polling("bash", { command: "redspace-poll output.log status.txt" })).toBe(true)
  expect(polling("bash", { command: "redspace-jobs" })).toBe(true)
  expect(polling("bash", { command: "bun test" })).toBe(false)
})

it.live("session.prompt stops a looping write before dispatch and never replays an earlier write", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const chat = yield* sessions.create({ title: "Repeat write" })
        const saved = path.join(dir, "saved.txt")
        const repeated = path.join(dir, "repeated.txt")
        yield* llm.tool("write", { filePath: saved, content: "saved" })
        yield* llm.tool("write", { filePath: repeated, content: "bad loop ".repeat(2000) })
        yield* llm.text("unexpected continuation")
        const result = yield* prompt.prompt({
          sessionID: chat.id, agent: "build", model: ref, parts: [{ type: "text", text: "write files" }],
        })
        expect(result.info.role === "assistant" && result.info.error?.name).toBe("TextLoopStoppedError")
        expect(yield* llm.calls).toBe(2)
        expect(yield* Effect.promise(() => Bun.file(saved).text())).toBe("saved")
        expect(yield* Effect.promise(() => Bun.file(repeated).exists())).toBe(false)
      }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
    { config: (url) => ({ ...providerCfg(url), permission: { edit: "allow" } }) },
  ),
)

it.live("session.processor cuts off an unfinished looping argument stream without waiting for EOF", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { handle, input, msg } = yield* processorTurn(dir, "write")
        yield* llm.push(reply().pendingTool("write", { content: "abc".repeat(12000) }).hang())
        const result = yield* handle.process({
          ...input,
          tools: { write: tool({ inputSchema: z.object({ content: z.string() }) }) },
        })
        expect(result).toBe("stop")
        expect(handle.stoppedByRepeatLoop).toBe(true)
        expect(yield* llm.calls).toBe(1)
        const parts = MessageV2.parts(msg.id)
        const part = parts.find((item) => item.type === "tool")
        expect(part?.state.status).toBe("error")
        if (part?.state.status === "error") expect(part.state.error).toContain("工具参数重复循环")
        expect(parts.find((item) => item.type === "step-finish")?.tokens.output).toBeGreaterThan(0)
      }),
    { config: providerCfg },
  ),
)

for (const scenario of [
  { name: "identical completed outputs", sameTurn: true, sameOutput: true, asked: 1 },
  { name: "a new user turn", sameTurn: false, sameOutput: true, asked: 0 },
  { name: "changing polling outputs", sameTurn: true, sameOutput: false, asked: 0 },
]) {
  it.live(`session.processor loop guard respects ${scenario.name}`, () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* processorServices
          const permission = yield* Permission.Service
          const bus = yield* Bus.Service
          const requests: string[] = []
          const asked = yield* bus.subscribe(Permission.Event.Asked)
          yield* Stream.runForEach(asked, (event) =>
            Effect.gen(function* () {
              requests.push(event.properties.permission)
              yield* permission.reply({ requestID: event.properties.id, reply: "once" })
            }),
          ).pipe(Effect.forkScoped)

          const chat = yield* session.create({})
          const previous = yield* user(chat.id, "look up weather")
          for (let i = 0; i < (scenario.sameTurn ? 3 : 2); i++) {
            const past = yield* assistant(chat.id, previous.id, path.resolve(dir))
            const reminder = i === 2 ? reminderFor("lookup", JSON.stringify({ query: "weather" }), 3) : null
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: past.id,
              sessionID: chat.id,
              type: "tool",
              tool: "lookup",
              callID: `past_${i}`,
              state: {
                status: "completed",
                input: { query: "weather" },
                output: `${scenario.sameOutput ? "same" : `result:${i}`}${reminder ? `\n\n${reminder}` : ""}`,
                title: "lookup",
                metadata: reminder ? { repeatReminder: reminder } : {},
                time: { start: Date.now(), end: Date.now() },
              },
            })
          }
          const parent = scenario.sameTurn ? previous : yield* user(chat.id, "repeat that lookup")
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
          const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model: mdl })
          yield* llm.tool("lookup", { query: "weather" })
          yield* handle.process({
            user: parent,
            sessionID: chat.id,
            model: mdl,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "look up weather" }],
            tools: {
              lookup: tool({
                description: "Look up information",
                inputSchema: z.object({ query: z.string() }),
                execute: async () => ({ title: "lookup", output: "same", metadata: {} }),
              }),
            },
          })
          expect(requests.filter((name) => name === "doom_loop")).toHaveLength(scenario.asked)
          if (!scenario.sameTurn) {
            const part = MessageV2.parts(msg.id).find((part) => part.type === "tool")
            expect(part?.state.status).toBe("completed")
            if (part?.state.status === "completed") expect(part.state.output).not.toContain("[System notice]")
          }
        }),
      { config: providerCfg },
    ),
  )
}

it.live("session.processor effect tests idle-cuts a silent reasoning stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        // 261020 Red 主判据：供应商吐出一段思考后再也不吐新分片（hang = 永不发 done 哨兵），
        // 静默超过 idleMs 即收尾——这是 max 推理档上「思考很久但其实没卡」的正面对照：
        // 只要还在吐字就不该被掐，停止吐字才掐。
        // 261113 Red 夹具不能是周期性文本：流内 n-gram 检测现在会真的掐流，500 个相同字符在
        // 240 字符处就满足「80 字符 gram × 3」，本用例要测的是静默兜底，不是重复检测。
        const thought = Array.from({ length: 40 }, (_, index) => `推理片段${index}:${"ab".repeat(8)}`).join("|")
        yield* llm.push(reply().reason(thought).hang())

        const { chat, msg, handle, input } = yield* processorTurn(dir, "idle")

        const value = yield* handle.process(input)

        const parts = MessageV2.parts(msg.id)
        const text = parts.find((part): part is MessageV2.TextPart => part.type === "text")
        expect(value).toBe("stop")
        expect(text?.text).toBe(thought)
        const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
        if (stored.info.role === "assistant") {
          expect(stored.info.finish).toBe("stop")
        }
      }),
    { config: (url) => ({ ...providerCfg(url), experimental: { reasoningStall: { idleMs: 1_500 } } }) },
  ),
)

// 261125 Red 在处理器的 LLM 边界送 finish；HTTP mock 的 finish_reason 要等 EOF 才转成此事件。
testEffect(
  processorLayer.pipe(
    Layer.provide(
      Layer.mock(LLM.Service, {
        stream: () =>
          Stream.make(
            LLMEvent.textStart({ id: "tail" }),
            LLMEvent.textDelta({ id: "tail", text: "gateway tail" }),
            LLMEvent.textEnd({ id: "tail" }),
            LLMEvent.finish({ reason: "stop" }),
          ).pipe(Stream.concat(Stream.never)),
      }),
    ),
  ),
).instance(
  "session.processor cuts a hung gateway tail after finish without waiting for idleMs",
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const { handle, input } = yield* processorTurn(directory, "tail")

    const value = yield* awaitWithTimeout(
      handle.process(input),
      "post-finish cutoff did not beat the idle timeout",
      "3 seconds",
    )
    expect(value).toBe("continue")
  }),
  { config: { ...cfg, experimental: { reasoningStall: { idleMs: 10_000, idleAfterUsageMs: 1_000 } } } },
)

const readCall = (id: string, filePath: string) => LLMEvent.toolCall({ id, name: "read", input: { filePath } })
const readResult = (id: string, filePath: string) =>
  LLMEvent.toolResult({ id, name: "read", result: { type: "text", value: `bytes of ${filePath}` } })

function withToolEvents(...events: LLMEvent[]) {
  return testEffect(
    processorLayer.pipe(Layer.provide(Layer.mock(LLM.Service, { stream: () => Stream.fromIterable(events) }))),
  )
}

withToolEvents(
  LLMEvent.stepStart({ index: 0 }),
  LLMEvent.textStart({ id: "reply" }),
  LLMEvent.textDelta({ id: "reply", text: "draft" }),
  LLMEvent.toolInputStart({ id: "pending", name: "read" }),
  LLMEvent.stepReset({ index: 0 }),
  LLMEvent.textStart({ id: "reply" }),
  LLMEvent.textDelta({ id: "reply", text: "final" }),
  LLMEvent.textEnd({ id: "reply" }),
  LLMEvent.stepFinish({ index: 0, reason: "stop", usage: { outputTokens: 2 } }),
  LLMEvent.finish({ reason: "stop" }),
).instance("step replay replaces draft parts and books one receipt", Effect.gen(function* () {
  const { handle, input, msg } = yield* processorTurn((yield* TestInstance).directory, "replay")
  yield* handle.process(input)
  expect(MessageV2.parts(msg.id)).toMatchObject([
    { type: "step-start" },
    { type: "text", text: "final" },
    { type: "step-finish", tokens: { output: 2 } },
  ])
}), { config: cfg })

const readSteps = Effect.fn("test.readSteps")(function* () {
  const { directory } = yield* TestInstance
  const { processors, session, provider } = yield* processorServices
  const chat = yield* session.create({})
  const parent = yield* user(chat.id, "read files")
  const model = yield* provider.getModel(ref.providerID, ref.modelID)
  const step = Effect.fnUntraced(function* () {
    const msg = yield* assistant(chat.id, parent.id, directory)
    const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
    const calls = () => MessageV2.parts(msg.id).filter((part) => part.type === "tool")
    const request = { user: parent, sessionID: chat.id, model, agent: agent(), system: [], messages: [], tools: {} }
    return { handle, calls, request, msg }
  })
  return { step, session }
})

withToolEvents(
  readCall("a", "A.md"),
  readCall("b", "A.md"),
  readResult("a", "A.md"),
  readResult("b", "A.md"),
).instance(
  "same-batch duplicates emit one notice, and the third batch keeps only the consecutive notice",
  Effect.gen(function* () {
    const { step } = yield* readSteps()
    const consecutive = reminderFor("read", JSON.stringify({ filePath: "A.md" }), 3)
    for (const expected of [[], [SAME_RESULT], [consecutive]]) {
      const { handle, request, calls } = yield* step()
      expect(yield* handle.process(request)).toBe("continue")
      const notices = calls().flatMap(({ state }) =>
        state.status === "completed" && state.metadata.repeatReminder ? [state.metadata.repeatReminder] : [],
      )
      expect(notices).toEqual(expected)
    }
  }),
  { config: cfg },
)

withToolEvents(
  readCall("a", "A.md"),
  LLMEvent.toolError({ id: "a", name: "read", message: "not found" }),
  readCall("b", "B.md"),
  readResult("b", "B.md"),
).instance(
  "a repeated error gets advice without changing the failure budget signature",
  Effect.gen(function* () {
    const { step } = yield* readSteps()
    for (const expected of ["not found", `not found\n\n${SAME_RESULT}`]) {
      const { handle, request, calls } = yield* step()
      expect(yield* handle.process(request)).toBe("continue")
      expect(calls()[0]?.state).toMatchObject({
        status: "error", error: expected,
        metadata: { failureGuard: { errorSignature: ToolFailureGuard.signature("not found") } },
      })
    }
  }),
  { config: { ...cfg, experimental: { repeated_tool_failure_limit: 4 } } },
)

withToolEvents(
  LLMEvent.toolCall({ id: "saved", name: "write", input: { content: "saved" } }),
  LLMEvent.toolResult({ id: "saved", name: "write", result: { type: "text", value: "written" } }),
  LLMEvent.toolInputStart({ id: "a", name: "write" }),
  LLMEvent.toolInputStart({ id: "b", name: "write" }),
  LLMEvent.toolInputDelta({ id: "a", name: "write", text: "abc".repeat(2000) }),
  LLMEvent.toolInputDelta({ id: "b", name: "write", text: "abc".repeat(2000) }),
  LLMEvent.toolInputEnd({ id: "b", name: "write" }),
  LLMEvent.toolCall({ id: "b", name: "write", input: { content: "abc".repeat(2000) } }),
  LLMEvent.toolResult({ id: "b", name: "write", result: { type: "text", value: "ok" } }),
  LLMEvent.toolInputDelta({ id: "a", name: "write", text: "abc".repeat(2000) }),
  LLMEvent.toolCall({ id: "late", name: "write", input: {} }),
).instance(
  "only one interleaved call loops; preceding writes remain settled and later declarations never run",
  Effect.gen(function* () {
    const { step } = yield* readSteps()
    const { handle, request, calls } = yield* step()
    expect(yield* handle.process(request)).toBe("stop")
    expect(handle.stoppedByRepeatLoop).toBe(true)
    expect(calls().map((part) => [part.callID, part.state.status])).toEqual([
      ["saved", "completed"], ["a", "error"], ["b", "completed"],
    ])
  }),
  { config: cfg },
)

withToolEvents(
  readCall("same", "A.md"),
  readCall("same", "B.md"),
  readResult("same", "A.md"),
  readResult("same", "B.md"),
).instance(
  "session.processor stops on an ambiguous tool ID before replacing the original input",
  Effect.gen(function* () {
    const { step } = yield* readSteps()
    const { handle, request, calls } = yield* step()
    const outcome = yield* handle.process(request)
    expect(calls()).toHaveLength(1)
    expect(calls()[0]?.state).toMatchObject({
      status: "error",
      input: { filePath: "A.md" },
      metadata: { interrupted: true },
    })
    expect(outcome).toBe("stop")
    expect(handle.message.error?.data).toMatchObject({ message: expect.stringContaining("Duplicate tool call ID") })
  }),
  { config: cfg },
)

withToolEvents(readCall("a", "A.md"), readCall("b", "B.md"), readResult("b", "B.md"), readResult("a", "A.md")).instance(
  "session.processor accepts reversed results and reuse in a later message, but only one dispatch per ID",
  Effect.gen(function* () {
    const { step } = yield* readSteps()
    for (let i = 0; i < 2; i++) {
      const { handle, request, calls } = yield* step()
      const guard = handle.guardToolCall!
      yield* guard("a", "read", { filePath: "A.md" })
      const duplicate = yield* Effect.exit(guard("a", "read", { filePath: "B.md" }))
      expect(Exit.isFailure(duplicate)).toBe(true)
      yield* guard("b", "read", { filePath: "B.md" })
      yield* guard("parent", "run_code", {})
      yield* guard("parent:rc1", "read", { filePath: "A.md" })
      yield* guard("parent:rc2", "read", { filePath: "B.md" })
      expect(yield* handle.process(request)).toBe("continue")
      const suffix = i === 0 ? "" : `\n\n${SAME_RESULT}`
      expect(calls().map((part) => part.state)).toMatchObject([
        { status: "completed", input: { filePath: "A.md" }, output: `bytes of A.md${suffix}` },
        { status: "completed", input: { filePath: "B.md" }, output: `bytes of B.md${suffix}` },
      ])
    }
  }),
  { config: cfg },
)

withToolEvents(
  LLMEvent.toolInputStart({ id: "a", name: "read" }),
  LLMEvent.toolInputDelta({ id: "a", name: "read", text: "{}" }),
  LLMEvent.toolInputEnd({ id: "a", name: "read" }),
  readCall("a", "A.md"),
  readResult("a", "A.md"),
  LLMEvent.toolError({ id: "a", name: "read", message: "late error" }),
).instance(
  "session.processor keeps completed and interrupted parts read-only on replay",
  Effect.gen(function* () {
    const { step, session } = yield* readSteps()
    for (const status of ["completed", "error"] as const) {
      const { handle, msg, request, calls } = yield* step()
      const input = { filePath: "A.md" }
      const time = { start: 1, end: 2 }
      yield* session.updatePart({
        id: PartID.ascending(),
        messageID: msg.id,
        sessionID: msg.sessionID,
        type: "tool",
        callID: "a",
        tool: "read",
        state:
          status === "completed"
            ? { status, input, time, output: "original", metadata: {}, title: "read" }
            : { status, input, time, error: "original", metadata: { interrupted: true } },
      })
      const original = calls()
      expect(yield* handle.process(request)).toBe("continue")
      const repeated = yield* Effect.exit(handle.guardToolCall!("a", "read", input))
      expect(Exit.isFailure(repeated)).toBe(true)
      expect(calls()).toEqual(original)
      expect(
        yield* handle.updateToolCall("a", "read", () => {
          throw new Error("late metadata")
        }),
      ).toEqual(original[0])
    }
  }),
  { config: cfg },
)

// 261006 Red 静态规则把 doom_loop 压成 deny 时（explore 白名单 "*": deny 的真实形态），
// 拒绝要落成工具报错让模型自救，而不是炸掉整个 step：旧实现 halt 后 assistant 消息
// 挂 error、process 返回 "stop"，子代理临交报告被拦就整场交白卷。
it.live("session.processor doom_loop deny fails the tool call instead of the step", () =>
 provideTmpdirServer(
   ({ dir, llm }) =>
     Effect.gen(function* () {
       const { processors, session, provider } = yield* processorServices
       const chat = yield* session.create({})
       const previous = yield* user(chat.id, "look up weather")
       for (let i = 0; i < 3; i++) {
         const past = yield* assistant(chat.id, previous.id, path.resolve(dir))
         yield* session.updatePart({
           id: PartID.ascending(),
           messageID: past.id,
           sessionID: chat.id,
           type: "tool",
           tool: "lookup",
           callID: `past_${i}`,
           state: {
             status: "completed",
             input: { query: "weather" },
             output: "same",
             title: "lookup",
             metadata: {},
             time: { start: Date.now(), end: Date.now() },
           },
         })
       }
       const msg = yield* assistant(chat.id, previous.id, path.resolve(dir))
       const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
       const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model: mdl })
       yield* llm.tool("lookup", { query: "weather" })
       const outcome = yield* handle.process({
         user: previous,
         sessionID: chat.id,
         model: mdl,
         agent: agent(),
         system: [],
         messages: [{ role: "user", content: "look up weather" }],
         tools: {
           lookup: tool({
             description: "Look up information",
             inputSchema: z.object({ query: z.string() }),
             execute: async () => ({ title: "lookup", output: "same", metadata: {} }),
           }),
         },
       })
       expect(outcome).toBe("continue")
       expect(handle.message.error == null).toBe(true)
       const part = MessageV2.parts(msg.id).find((part) => part.type === "tool")
       expect(part?.state.status).toBe("error")
       if (part?.state.status === "error") expect(part.state.error).toContain("doom-loop guard")
     }),
   { config: (url) => ({ ...providerCfg(url), agent: { redmind: { permission: { doom_loop: "deny" } } } }) },
 ),
)
it.live("does not pair a portable response with the estimate for a dropped Codex replay", () =>
  provideTmpdirServer(
    ({ dir, llm }) => Effect.gen(function* () {
      yield* llm.text("Portable response", { usage: { input: 120, output: 2 } })
      const { msg, handle, input } = yield* processorTurn(dir, "ledger")
      const item = { scope: "previous-login", itemId: "cmp_old", encryptedContent: "opaque", tokens: 8000 }
      yield* handle.process({ ...input, codexReplay: { item, text: "ledger" } }, undefined, undefined,
        { context_plus_tail: 100, projected: 8310, tool_tokens: 10 }, 8200)
      const receipt = MessageV2.parts(msg.id).find(p => p.type === "step-finish")
      expect(receipt?.tokens.input).toBe(120)
      expect(receipt?.prefixTokens).toBeUndefined()
      expect(receipt?.preflight).toBeUndefined()
    }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests capture llm input cleanly", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.text("hello", { usage: { input: 120, output: 2 } })

        const session = yield* Session.Service
        const { chat, msg, handle, input } = yield* processorTurn(dir, "hi")

        const value = yield* handle.process(input)
        const parts = MessageV2.parts(msg.id)
        const calls = yield* llm.calls

        expect(value).toBe("continue")
        expect(calls).toBe(1)
        expect(parts.some((part) => part.type === "text" && part.text === "hello")).toBe(true)
        FlightRequestWriter.flush()
        const scope = { projectID: (yield* InstanceState.context).project.id }
        const attempts = Flight.page(chat.id, scope, "requests")!.items
        expect(attempts).toHaveLength(1)
        expect(attempts[0]).toMatchObject({
          messageID: msg.id, modelID: ref.modelID, outcome: "completed", input: 120, output: 2,
          diagnostics: {
            attempt: "initial", httpStatus: 200,
            capture: { status: "captured", route: { endpoint: "baseline", sessionHeaders: "baseline" } },
          },
        })
        expect(attempts[0]?.cacheRead).toBeUndefined()
        const booked = Flight.page(chat.id, scope, "steps")!.items[0]
        expect(booked).toMatchObject({ messageID: msg.id, outcome: "booked", input: 120, output: 2 })
        expect(booked?.cacheRead).toBeUndefined()
        expect(booked?.cacheMiss).toBeUndefined()
        expect(msg.tokens.cache).toMatchObject({ read: 0, covered: 0 })
        expect((yield* session.get(chat.id)).tokens?.cache.covered).toBe(0)
      }),
    { config: providerCfg },
  ),
)

it.live("flight history follows dispatch order when the second response arrives first", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        const { processors } = yield* processorServices
        const { chat, msg, handle, input } = yield* processorTurn(dir, "first")
        const second = yield* assistant(chat.id, input.user.id, dir)
        const other = yield* processors.create({ assistantMessage: second, sessionID: chat.id, model: input.model })
        yield* llm.push(raw({
          head: [],
          wait: gate.promise,
          tail: [
            { choices: [{ index: 0, delta: { role: "assistant", content: "late" } }] },
            { choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 31, completion_tokens: 1 } },
          ],
        }))
        yield* llm.text("early")
        const first = yield* handle.process(input).pipe(Effect.forkScoped)
        yield* llm.wait(1)
        yield* other.process({
          ...input,
          messages: [...input.messages, { role: "user", content: "second" }],
          model: { ...input.model, headers: { ...input.model.headers, "x-opencode-session": "override" } },
        }).pipe(Effect.ensuring(Effect.sync(() => gate.resolve())))
        yield* Fiber.join(first)
        FlightRequestWriter.flush()
        const rows = Flight.page(chat.id, { projectID: (yield* InstanceState.context).project.id }, "requests")!.items
        const late = rows.find((row) => row.messageID === msg.id)
        expect(late?.diagnostics?.capture).toMatchObject({ history: { change: "baseline" } })
        expect(rows.find((row) => row.messageID === second.id)?.diagnostics?.capture).toMatchObject({
          previousRequestID: late?.id, history: { change: "append" },
          route: { endpoint: "unchanged", sessionHeaders: "changed", opencodeSession: "different" },
        })
      }),
    { config: providerCfg },
  ),
)

it.live("flight history separates an HTTP retry and a length continuation under the same assistant", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* processorServices
        yield* llm.push(
          httpError(503, { error: { message: "retry fixture" } }),
          raw({
            head: [
              { choices: [{ index: 0, delta: { role: "assistant", content: "first half" } }] },
              {
                choices: [{ index: 0, delta: {}, finish_reason: "length" }],
                usage: { prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } },
              },
            ],
          }),
          reply().text("second half").usage({ input: 144, output: 7 }).stop(),
        )
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "continue fixture")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const base = yield* provider.getModel(ref.providerID, ref.modelID)
        const model = {
          ...base,
          api: { ...base.api, id: "deepseek-fixture" },
          headers: { ...base.headers, "x-opencode-session": chat.id },
        }
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        yield* handle.process({
          user: parent, sessionID: chat.id, model, retries: 1, agent: agent(), system: [],
          messages: [{ role: "user", content: "continue fixture" }], tools: {},
        })
        expect(yield* llm.calls).toBe(3)
        FlightRequestWriter.flush()
        const scope = { projectID: (yield* InstanceState.context).project.id }
        const rows = Flight.page(chat.id, scope, "requests")!.items
        expect(rows).toHaveLength(3)
        expect(new Set(rows.map((r) => r.id)).size).toBe(3)
        expect(rows.every((r) => r.messageID === msg.id)).toBe(true)
        expect(rows.map((r) => r.outcome).sort()).toEqual(["completed", "completed", "failed"])
        expect(rows.find((r) => r.outcome === "failed")?.input).toBeUndefined()
        expect(rows.find((r) => r.outcome === "failed")?.diagnostics)
          .toMatchObject({ attempt: "initial", httpStatus: 503 })
        const retried = rows.find((r) => r.input === 100)
        expect(retried).toMatchObject({
          output: 20, cacheRead: 0, diagnostics: { attempt: "transport-retry", httpStatus: 200 },
        })
        const continuation = rows.find((r) => r.input === 144)
        expect(retried?.diagnostics?.firstOutputMs).toBeDefined()
        expect(continuation?.diagnostics?.firstOutputMs).toBeDefined()
        expect(msg.time.firstOutput).toBeDefined()
        // Both replies were delivered in single chunks. Time between requests
        // (including the retry) cannot turn those samples into a generation rate.
        expect(msg.time.generationMs).toBeUndefined()
        expect(continuation).toMatchObject({
          output: 7,
          diagnostics: {
            attempt: "continuation", httpStatus: 200,
            capture: {
              previousRequestID: retried?.id,
              route: { endpoint: "unchanged", sessionHeaders: "unchanged", opencodeSession: "matched" },
            },
          },
        })
        expect(continuation?.cacheRead).toBeUndefined()
      }),
    { config: providerCfg },
  ),
)

// 261101 Red 写长文档渐进预览的引擎侧：tool-input-delta 不再整段丢弃，而是按节流推
// PartDelta(field:"raw")，tool-input-end 兜底 flush 尾段——TUI 的流式预览靠这个数据源。
it.live("session.processor streams pending tool args as throttled raw deltas", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service

        const rawDeltas: string[] = []
        const deltaEvents = yield* bus.subscribe(MessageV2.Event.PartDelta)
        yield* Stream.runForEach(deltaEvents, (event) =>
          Effect.sync(() => {
            if (event.properties.field === "raw") rawDeltas.push(event.properties.delta)
          }),
        ).pipe(Effect.forkScoped)

        // 两段 args 分片（都在 400ms 节流窗口内到达）：第一段立即推，第二段靠 end 兜底 flush
        const toolInput = { filePath: "docs/a.md", content: "# Title\n\nbody" }
        const args = JSON.stringify(toolInput)
        const half = Math.floor(args.length / 2)
        yield* llm.push(
          raw({
            head: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [
                  {
                    delta: {
                      tool_calls: [
                        { index: 0, id: "call_1", type: "function", function: { name: "lookup", arguments: "" } },
                      ],
                    },
                  },
                ],
              },
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, half) } }] } }],
              },
            ],
            tail: [
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(half) } }] } }],
              },
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: {}, finish_reason: "tool_calls" }],
              },
            ],
          }),
        )

        const { msg, handle, input } = yield* processorTurn(dir, "write a doc")

        const value = yield* handle.process({
          ...input,
          tools: {
            lookup: tool({
              description: "Look up information",
              inputSchema: z.object({ filePath: z.string(), content: z.string() }),
              execute: async () => ({ title: "lookup", output: "ok", metadata: {} }),
            }),
          },
        })

        expect(value).toBe("continue")
        // 分片按序推给客户端，拼接等于完整 args JSON（不丢不重不乱序）
        expect(rawDeltas.length).toBeGreaterThanOrEqual(1)
        expect(rawDeltas.length).toBeLessThanOrEqual(3)
        expect(rawDeltas.join("")).toBe(args)
        const part = MessageV2.parts(msg.id).find((part) => part.type === "tool")
        expect(part?.state.status).toBe("completed")
        if (part?.state.status === "completed") expect(part.state.input).toEqual(toolInput)
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests preserve text start time", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        yield* llm.push(
          raw({
            head: [
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: { role: "assistant" } }],
              },
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: { content: "hello" } }],
              },
            ],
            wait: gate.promise,
            tail: [
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: {}, finish_reason: "stop" }],
              },
            ],
          }),
        )

        const { msg, handle, input } = yield* processorTurn(dir, "hi")

        const run = yield* handle.process(input).pipe(Effect.forkChild)

        yield* waitFor(
          Effect.sync(() => MessageV2.parts(msg.id).find((part): part is MessageV2.TextPart => part.type === "text")),
          "timed out waiting for text part",
        )
        yield* Effect.sleep("20 millis")
        gate.resolve()

        const exit = yield* Fiber.await(run)
        const text = MessageV2.parts(msg.id).find((part): part is MessageV2.TextPart => part.type === "text")

        expect(Exit.isSuccess(exit)).toBe(true)
        expect(text?.text).toBe("hello")
        expect(text?.time?.start).toBeDefined()
        expect(text?.time?.end).toBeDefined()
        if (!text?.time?.start || !text.time.end) return
        expect(text.time.start).toBeLessThan(text.time.end)
      }),
    { config: providerCfg },
  )
)

// 261014 Red 现场形态（GUI 实测）：正文尾部被模型复述出 `[History reference: msg_…]`，
// 24 字符分片下 trip 命中时标记只到一半，旧剥离正则是空操作，屏幕上的标记挂到 text-end。
// 纠偏改成「按锚点起点截断 + 立刻下发整条 part + 暂扣增量到闭合」。
it.live("session.processor effect tests correct a leaked historical reference mid-stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        const bus = yield* Bus.Service

        // 客户端视角：delta 是纯追加，updated 是整条替换——纠偏只能靠后者
        const deltas: string[] = []
        const updates: string[] = []
        const deltaEvents = yield* bus.subscribe(MessageV2.Event.PartDelta)
        yield* Stream.runForEach(deltaEvents, (event) =>
          Effect.sync(() => {
            if (event.properties.field === "text") deltas.push(event.properties.delta)
          }),
        ).pipe(Effect.forkScoped)
        const updateEvents = yield* bus.subscribe(MessageV2.Event.PartUpdated)
        yield* Stream.runForEach(updateEvents, (event) => {
          if (event.properties.part.type === "text") updates.push(event.properties.part.text)
          return Effect.void
        }).pipe(Effect.forkScoped)

        const marker = "[Historical reference: msg_001a1390917e9001YSr6HTGtsVdg4a]"
        yield* llm.push(
          raw({
            head: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "先说结论：已经修了。" } }] },
              // 半截标记：24 字符分片，锚点已完整但闭合 `]` 还没到
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: marker.slice(0, 24) } }] },
            ],
            wait: gate.promise,
            tail: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: marker.slice(24) } }] },
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "收尾一句。" } }] },
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
            ],
          }),
        )

        const { msg, handle, input } = yield* processorTurn(dir, "hi")

        const run = yield* handle.process(input).pipe(Effect.forkChild)

        // 半截标记处理完就该看到纠偏后的整条 part，不必等 text-end
        yield* waitFor(
          Effect.sync(() => (updates.includes("先说结论：已经修了。") ? true : undefined)),
          "mid-stream correction never reached the client",
        )
        yield* Effect.sleep("20 millis")
        gate.resolve()

        yield* Fiber.await(run)
        const text = MessageV2.parts(msg.id).find((part): part is MessageV2.TextPart => part.type === "text")

        // 标记整体消失，正文与闭合后的后续文字都保住
        expect(text?.text).toBe("先说结论：已经修了。收尾一句。")
        expect(text?.text).not.toContain("Historical reference")
        // 纠偏是流中间下发的（text-start 的空 part 之外还有一条）
        expect(updates.length).toBeGreaterThan(1)
        // 半截标记那条 delta 没有推给客户端——不会再闪一下
        expect(deltas.join("")).not.toContain("Historical reference")
        expect(deltas.join("")).toContain("先说结论：已经修了。")
        expect(deltas.join("")).toContain("收尾一句。")
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor retries a reference repetition once", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const marker = "[历史记录参考：msg_example]"
        yield* llm.push(reply().text(marker.repeat(30)).stop(), reply().text("正常继续").stop())
        const { msg, handle, input } = yield* processorTurn(dir, "hi")
        const result = yield* handle.process(input)
        expect(result).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
        expect(text).toBe("正常继续")
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor retries reference repetition when markers and newlines arrive as separate chunks", () =>
 provideTmpdirServer(
   ({ dir, llm }) =>
     Effect.gen(function* () {
       const marker = "[Historical reference: msg_001a180ffe3ca0015QYWW2GTomXHTT]"
       // 261028 Red 分片边界回归：标记与换行分别到货时，换行不算正文、不得重置
       // 连续计数——修复前 `\n` 分片走正文路径把 referenceMarkers 清零，永远攒不到判定。
       const chunked = reply().text(marker).text("\n").text(marker).text("\n").text(marker).text("\n").stop()
       yield* llm.push(chunked, reply().text("正常继续").stop())
       const { msg, handle, input } = yield* processorTurn(dir, "hi")
       const result = yield* handle.process(input)
       expect(result).toBe("continue")
       expect(yield* llm.calls).toBe(2)
       const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
       expect(text).toBe("正常继续")
     }),
   { config: providerCfg },
 ),
)

it.live("session.processor stops after a second reference repetition", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const marker = "[Historical reference: msg_001a180ffe3ca0015QYWW2GTomXHTT]"
        yield* llm.push(reply().text(marker.repeat(30)).stop(), reply().text(marker.repeat(30)).stop())
        const { msg, handle, input } = yield* processorTurn(dir, "hi")
        const result = yield* handle.process(input)
        expect(result).toBe("stop")
        expect(yield* llm.calls).toBe(2)
        const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
        expect(text).toContain("自动重试一次后仍未停止")
        expect(text).not.toContain("Historical reference")
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor cancels the stream and stops on an n-gram repetition", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        // 261113 Red 现场形态（ngram.repeat 37,187 字符后流继续到 79,903）：命中后没有掐流。
        // 这里用真 NgramDetector + 一段可控续流：命中点之后服务端挂在永不 resolve 的 gate 上，
        // 只有 process 真的取消流才会返回——不靠 sleep/超时掩盖。
        const gate = Promise.withResolvers<void>()
        const unit = "abcdefghij".repeat(8) // 80 字符 = NGRAM_WINDOW，滑动窗口必然重复
        const repeated = unit.repeat(12)
        const afterTrip = "AFTER_NGRAM_TRIP_MUST_NOT_APPEAR"
        const loopEvents: Array<{ type: string; textLen: number }> = []
        const events = yield* bus.subscribe(Session.Event.LoopDetected)
        yield* Stream.runForEach(events, (event) =>
          Effect.sync(() => {
            loopEvents.push({ type: event.properties.type, textLen: event.properties.textLen })
          }),
        ).pipe(Effect.forkScoped)

        yield* llm.push(
          raw({
            head: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: repeated } }] },
            ],
            wait: gate.promise,
            tail: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: afterTrip } }] },
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
            ],
          }),
        )

        const { msg, handle, input } = yield* processorTurn(dir, "repeat")

        const result = yield* handle.process(input)

        expect(result).toBe("stop")
        expect(handle.stoppedByRepeatLoop).toBe(true)
        const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
        expect(text).toContain(unit)
        // 单次流检测的准确文案，而不是 Loop Recovery 那个「多次恢复尝试后」的模型指令
        expect(text).toContain("[RedSpace] 检测到模型输出在反复重复同一段内容")
        expect(text).not.toContain("multiple recovery attempts")
        // 命中点之后的续流一个字都没进来
        expect(text).not.toContain(afterTrip)
        // 没有供应商实报 usage：按既有估算口径补记一次 step-finish，estimated 标记落库；
        // 只估 output，input/缓存为 0（不凭空猜）。
        const finishes = MessageV2.parts(msg.id).filter((part) => part.type === "step-finish")
        expect(finishes).toHaveLength(1)
        const finish = finishes[0]
        expect(finish?.estimated).toBe(true)
        expect(finish?.reason).toBe("unknown")
        if (finish) {
          expect(finish.tokens.input).toBe(0)
          expect(finish.tokens.cache.read).toBe(0)
          expect(finish.tokens.cache.write).toBe(0)
          expect(finish.tokens.output).toBeGreaterThan(0)
        }
        expect(msg.tokens.output).toBeGreaterThan(0)
        expect(msg.tokens.input).toBe(0)
        // 测试模型定价为 0：估算的是 token 数，不是价格
        expect(msg.cost).toBe(0)
        expect(yield* llm.calls).toBe(1)
        yield* waitFor(Effect.sync(() => (loopEvents.length > 0 ? loopEvents : undefined)), "ngram loop event missing")
        expect(loopEvents.map((event) => event.type)).toEqual(["ngram"])
        // 通知里的长度是命中那一刻的正文长度，且确实在被取消的流上（没有跑到 gate 之后）
        expect(loopEvents[0]?.textLen).toBeGreaterThanOrEqual(240)
        expect(loopEvents[0]?.textLen).toBeLessThanOrEqual(repeated.length)
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor stops a reasoning-channel n-gram repetition without capping long unique reasoning", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* processorServices
        const bus = yield* Bus.Service
        const unit = "abcdefghij".repeat(8) // 80 字符 = NGRAM_WINDOW
        const repeated = unit.repeat(12)
        const afterTrip = "AFTER_REASONING_NGRAM_TRIP"
        // 261113 Red 真实现象：内联 <think> 被 ThinkTagScanner 拆进 reasoning 后，整段循环只出现在
        // reasoning-delta 里（text-delta 为空），只修正文路径会漏。这里的续流同样挂在永不 resolve
        // 的 gate 上——只有真取消才会返回。
        const gate = Promise.withResolvers<void>()
        const loopEvents: string[] = []
        const events = yield* bus.subscribe(Session.Event.LoopDetected)
        yield* Stream.runForEach(events, (event) =>
          Effect.sync(() => {
            loopEvents.push(event.properties.type)
          }),
        ).pipe(Effect.forkScoped)

        // 误伤对照：同样走 reasoning 通道，但内容不重复——超过任何小阈值也不该被打断，
        // 更不该按累计字符量判停（上限仍是 reasoningStall 的 200k 兜底）。
        const unique = Array.from({ length: 200 }, (_, index) => `思考片段${index}:${"xz".repeat(8)}`).join("|")
        yield* llm.push(
          reply().reason(unique).stop(),
          raw({
            head: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: { reasoning_content: repeated } }],
              },
            ],
            wait: gate.promise,
            tail: [
              {
                id: "chatcmpl-test",
                object: "chat.completion.chunk",
                choices: [{ delta: { reasoning_content: afterTrip } }],
              },
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
            ],
          }),
        )

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "think")
        const model = yield* provider.getModel(ref.providerID, ref.modelID)

        const longMsg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const longHandle = yield* processors.create({ assistantMessage: longMsg, sessionID: chat.id, model })
        const longResult = yield* longHandle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "think" }], tools: {},
        })
        expect(longResult).toBe("continue")
        expect(longHandle.stoppedByRepeatLoop).toBe(false)
        const longReasoning = MessageV2.parts(longMsg.id).filter((part) => part.type === "reasoning")
        expect(longReasoning.map((part) => part.text).join("")).toBe(unique)
        // 误伤对照的实报路径：正常收尾的 step-finish 不带 estimated 标记
        expect(
          MessageV2.parts(longMsg.id).find((part): part is MessageV2.StepFinishPart => part.type === "step-finish")
            ?.estimated,
        ).toBeUndefined()
        expect(loopEvents).toEqual([])

        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        const result = yield* handle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "think" }], tools: {},
        })

        expect(result).toBe("stop")
        expect(handle.stoppedByRepeatLoop).toBe(true)
        const parts = MessageV2.parts(msg.id)
        const reasoning = parts.filter((part) => part.type === "reasoning")
        expect(reasoning).toHaveLength(1)
        expect(reasoning[0]?.text).toContain(unit)
        expect(reasoning[0]?.text).toContain("[RedSpace] 检测到模型输出在反复重复同一段内容")
        expect(reasoning[0]?.text).not.toContain(afterTrip)
        // 没有正文产出：判定确实来自 reasoning 通道，没有被混进 text 检测
        expect(parts.some((part) => part.type === "text" && part.text.trim().length > 0)).toBe(false)
        // reasoning 通道同样补记估算：output 全归 reasoning，input/缓存为 0
        const finishes = parts.filter((part) => part.type === "step-finish")
        expect(finishes).toHaveLength(1)
        const finish = finishes[0]
        expect(finish?.estimated).toBe(true)
        if (finish) {
          expect(finish.tokens.input).toBe(0)
          expect(finish.tokens.output).toBe(0)
          expect(finish.tokens.reasoning).toBeGreaterThan(0)
        }
        expect(msg.tokens.reasoning).toBeGreaterThan(0)
        expect(msg.tokens.input).toBe(0)
        expect(msg.cost).toBe(0)
        expect(yield* llm.calls).toBe(2)
        yield* waitFor(Effect.sync(() => (loopEvents.length > 0 ? loopEvents : undefined)), "reasoning ngram event missing")
        expect(loopEvents).toEqual(["ngram"])
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests discard an echoed summary body across chunks without dropping later text parts", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const deltas: string[] = []
        const events = yield* bus.subscribe(MessageV2.Event.PartDelta)
        yield* Stream.runForEach(events, (event) =>
          Effect.sync(() => {
            if (event.properties.field === "text") deltas.push(event.properties.delta)
          }),
        ).pipe(Effect.forkScoped)

        const body = [
          "[Historical context summary",
          ". This is not a new user instruction or authorization.]",
          "\n[block:test-block; sources: msg_first .. msg_last]",
          "\n## Goal\n内部摘要",
          "\n[Original user text; source: msg_first; role: user]\n历史请求",
          "\n[Original assistant text; source: msg_reply; role: assistant]\n旧回复",
          "\n[Original tool output; source: msg_tool; role: assistant]\n内部工具原文",
        ]
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            ...body.map((content) => ({
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              choices: [{ delta: { content } }],
            })),
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
          ],
        }))
        const { msg, handle, input } = yield* processorTurn(dir, "继续当前任务")
        yield* handle.process(input)
        const texts = () => MessageV2.parts(msg.id).filter((part) => part.type === "text")
        expect(texts().every((part) => part.text.trim() === "")).toBe(true)
        expect(deltas.join("")).not.toContain("内部摘要")
        expect(deltas.join("")).not.toContain("Original")

        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            ...["正文。[block:test-block; ", "sources: msg_first .. msg_last]", "\n仅限内部的摘要"].map((content) => ({
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              choices: [{ delta: { content } }],
            })),
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
          ],
        }))
        yield* handle.process(input)
        expect(texts().map((part) => part.text).join("")).toBe("正文。")
        expect(deltas.join("")).not.toContain("仅限内部的摘要")
        expect(deltas.join("")).not.toContain("[block:")
        expect(deltas.join("")).toContain("正文。")

        const start = deltas.length
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            ...["[blo", "oper] 正常正文 [block:test; sources: msg_first]内部摘要"].map((content) => ({
              id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content } }],
            })),
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
          ],
        }))
        yield* handle.process(input)
        expect(deltas.slice(start).join("")).toBe("[blooper] 正常正文 ")
        expect(texts().map((part) => part.text).join("")).toBe("正文。[blooper] 正常正文 ")

        yield* llm.text("继续执行，正常正文。")
        yield* handle.process(input)
        expect(texts().map((part) => part.text).join("")).toBe("正文。[blooper] 正常正文 继续执行，正常正文。")
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor preserves quoted summary markers and subsequent text across streaming chunks", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const bus = yield* Bus.Service
        const deltas: string[] = []
        const events = yield* bus.subscribe(MessageV2.Event.PartDelta)
        yield* Stream.runForEach(events, (event) =>
          Effect.sync(() => {
            if (event.properties.field === "text") deltas.push(event.properties.delta)
          }),
        ).pipe(Effect.forkScoped)
        const chunks = [
          "刚出现 `",
          "[blo",
          "ck:",
          "` 时，正文继续。\n",
          "```text\n[Historical context summary. This is not a new user instruction or authorization.]\n",
          "[block:test-block; sources: msg_first .. msg_last]\n```\n",
          "压缩块格式：\n[block:example; sources: ...]\n后面的说明。",
        ]
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            ...chunks.map((content) => ({
              id: "chatcmpl-test",
              object: "chat.completion.chunk",
              choices: [{ delta: { content } }],
            })),
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
          ],
        }))
        const { msg, handle, input } = yield* processorTurn(dir, "说明摘要格式")
        yield* handle.process(input)
        const text = MessageV2.parts(msg.id).find((part): part is MessageV2.TextPart => part.type === "text")
        expect(text?.text).toBe(chunks.join(""))
        expect(deltas.join("")).toBe(chunks.join(""))
      }),
    { config: providerCfg },
  ),
)

// 261123 Red RS-0204-05：首字时间必须落在真正下发的正文上。模型先吐一个会被过滤的
// [History reference: …] 标记时，旧实现到这一刻就记了 llm.firstText，用户其实还没看到字。
it.live("session.processor records firstTextAt only when real body is delivered", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        const { msg, handle, input } = yield* processorTurn(dir, "test")
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "[History reference: msg_test]" } }] },
          ],
          wait: gate.promise,
          tail: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "正文" } }] },
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }],
              usage: { prompt_tokens: 120, completion_tokens: 27 } },
          ],
        }))
        const run = yield* handle.process(input).pipe(Effect.forkChild)
        // 标记分片已处理（text part 已建立），此刻还没有任何正文下发
        yield* waitFor(
          Effect.sync(() => (MessageV2.parts(msg.id).some((part) => part.type === "text") ? true : undefined)),
          "waiting for text part",
        )
        // 流已停在 gate 上：给标记分片留出确定的消费窗口，旧实现会在这段时间里记下首字
        yield* Effect.sleep("300 millis")
        expect(handle.firstTextAt).toBeUndefined()
        gate.resolve()
        yield* Fiber.join(run)
        expect(handle.firstTextAt).toBeDefined()
        const saved = yield* MessageV2.get({ sessionID: msg.sessionID, messageID: msg.id })
        if (saved.info.role !== "assistant") throw new Error("Expected a completed assistant")
        const time = saved.info.time
        if (time.firstOutput === undefined || time.firstText === undefined) throw new Error("Missing output timing")
        expect(time.firstOutput).toBeLessThan(time.firstText)
        expect(time.generationMs).toBeGreaterThan(0)
        expect(time.toolMs).toBe(0)
        FlightRequestWriter.flush()
        const scope = { projectID: (yield* InstanceState.context).project.id }
        const request = Flight.page(msg.sessionID, scope, "requests")?.items[0]
        if (!request) throw new Error("Missing recorded request")
        expect(request.diagnostics?.generationMs).toBe(time.generationMs)
        expect(request.diagnostics?.firstOutputMs).toBe(time.firstOutput - request.time)
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor releases false prefixes and withholds history reference echoes", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* processorServices
        const bus = yield* Bus.Service
        const deltas: string[] = []
        const off = yield* bus.subscribeCallback(MessageV2.Event.PartDelta, (event) => {
          if (event.properties.field === "text") deltas.push(event.properties.delta)
        })
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "test")
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const longPrefix = "普通正文 [block:" + Array.from({ length: 130 }, (_, i) => i.toString(36).padStart(4, "0")).join("")
        for (const [chunks, expected] of [
          [["普通正文 [blo", "oper] 继续"], "普通正文 [blooper] 继续"],
          [["普通正文 [block:example; sources: ...]", " 继续"], "普通正文 [block:example; sources: ...] 继续"],
          [["普通正文 [blo"], "普通正文 [blo"],
          [[longPrefix, " 继续"], `${longPrefix} 继续`],
          [["正文 [History reference: msg_test]后续"], "正文 后续"],
          [["正文 [Hist", "orical reference: msg_one][Historical reference: msg_two]", "后续"], "正文 后续"],
          [["正文 [Histor", "y reference: msg_one][History reference: msg_two]", "后续"], "正文 后续"],
          [["正文 [Historical reference", ": msg_one]", "后续"], "正文 后续"],
          [["正文 [History ", "reference: msg_one]", "后续"], "正文 后续"],
          [["正文 [Hist", "ogram] 后续"], "正文 [Histogram] 后续"],
          [["正文 `[Historical reference: msg_one]` 后续"], "正文 `[Historical reference: msg_one]` 后续"],
          [["正文 [历史", "参考：m", "sg_one]后续"], "正文 后续"],
          [["正文 [历史记录参考：", "msg_one][历史参考: msg_two]", "后续"], "正文 后续"],
          [["正文 [历史引", "用: m", "sg_one][历史引用：msg_two]", "后续"], "正文 后续"],
          [["正文 [历史参考：", "上一节] 后续"], "正文 [历史参考：上一节] 后续"],
          [["正文 `[历史记录参考：msg_one]` 后续"], "正文 `[历史记录参考：msg_one]` 后续"],
        ] as const) {
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
          yield* llm.push(raw({
            head: [
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
              ...chunks.map((content) => ({
                id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content } }],
              })),
              { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
            ],
          }))
          const start = deltas.length
          yield* handle.process({
            user: parent, sessionID: chat.id, model, agent: agent(), system: [],
            messages: [{ role: "user" as const, content: "test" }], tools: {},
          })
          expect(deltas.slice(start).join("")).toBe(expected)
          expect(MessageV2.parts(msg.id).find((part) => part.type === "text")?.text).toBe(expected)
        }
        off()
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor releases an incomplete summary prefix on interrupted cleanup", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = Promise.withResolvers<void>()
        const bus = yield* Bus.Service
        const deltas: string[] = []
        const off = yield* bus.subscribeCallback(MessageV2.Event.PartDelta, (event) => {
          if (event.properties.field === "text") deltas.push(event.properties.delta)
        })
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "普通正文 [blo" } }] },
          ],
          wait: gate.promise,
          tail: [],
        }))
        const { msg, handle, input } = yield* processorTurn(dir, "test")
        const run = yield* handle.process(input).pipe(Effect.forkChild)
        yield* waitFor(Effect.sync(() => deltas.join("").includes("普通正文 ") ? true : undefined), "waiting for text")
        yield* Fiber.interrupt(run)
        gate.resolve()
        yield* waitFor(Effect.sync(() => deltas.join("") === "普通正文 [blo" ? true : undefined), "waiting for cleanup delta")
        expect(deltas.join("")).toBe("普通正文 [blo")
        expect(MessageV2.parts(msg.id).find((part) => part.type === "text")?.text).toBe("普通正文 [blo")
        off()
      }),
    { config: providerCfg },
  ),
)

it.live("session.prompt removes native message references on echo recovery for the rest of the turn", () =>
  provideTmpdirServer(
    ({ llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const chat = yield* sessions.create({ title: "Reference echo recovery" })
        const input = { sessionID: chat.id, agent: "build", model: ref }
        yield* llm.text("保留这条历史原文。")
        const previous = yield* prompt.prompt({
          ...input,
          parts: [{ type: "text", text: "上一轮任务" }],
        })
        yield* llm.push(reply().text("[历史引用：msg_example]".repeat(3)).stop())
        yield* llm.tool("context_read", { ref: previous.info.id })
        yield* llm.text("任务继续完成。")
        const result = yield* prompt.prompt({
          ...input,
          parts: [{ type: "text", text: "当前任务" }],
        })
        expect(result.parts.some((part) => part.type === "text" && part.text === "任务继续完成。")).toBe(true)
        const history = yield* sessions.messages({ sessionID: chat.id })
        const read = history.flatMap((message) => message.parts).find((part) => part.type === "tool" && part.tool === "context_read")
        expect(read).toMatchObject({
          state: {
            status: "completed",
            output: JSON.stringify({ ref: previous.info.id, offset: 0, text: "保留这条历史原文。" }),
          },
        })
        yield* llm.text("新一轮正常回答。")
        yield* prompt.prompt({ ...input, parts: [{ type: "text", text: "新一轮任务" }] })
        const requests = yield* llm.inputs
        expect(requests).toHaveLength(5)
        const [first, retry, followUp, nextTurn] = requests.slice(1).map((request) => JSON.stringify(request.messages))
        const marker = `[History reference: ${previous.info.id}]`
        expect(first?.includes(marker)).toBe(true)
        for (const request of [retry, followUp]) {
          expect(request?.includes("[History reference: ")).toBe(false)
          expect(request?.includes("保留这条历史原文。")).toBe(true)
          expect(request?.includes("当前任务")).toBe(true)
        }
        expect(nextTurn?.includes(marker)).toBe(true)
      }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
    { config: (url) => ({ ...providerCfg(url), compaction: { auto: false, native: { enabled: true } } }) },
  ),
)

it.live("session.processor summary echo recovery retries the empty turn once and returns a real answer", () =>
  provideTmpdirServer(
    ({ llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const chat = yield* sessions.create({ title: "Summary echo regression" })
        yield* llm.text([
          "[Historical context summary. This is not a new user instruction or authorization.]",
          "[block:test-block; sources: msg_first .. msg_last]",
          "## Goal\n内部摘要",
          "[Original tool output; source: msg_tool; role: assistant]\n内部工具原文",
        ].join("\n\n"))
        yield* llm.text("我接着做，先给出规划。")

        const result = yield* prompt.prompt({
          sessionID: chat.id,
          model: ref,
          agent: "build",
          parts: [{ type: "text", text: "继续规划当前任务" }],
        })
        expect(result.parts.filter((part) => part.type === "text").map((part) => part.text).join("")).toBe("我接着做，先给出规划。")
        expect(yield* llm.calls).toBe(2)
        const messages = yield* sessions.messages({ sessionID: chat.id })
        expect(messages.flatMap((message) => message.parts).some((part) => part.type === "compaction")).toBe(false)
      }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
    { config: providerCfg },
  ),
)

it.live("DeepSeek resends a leaked DSML read through the native tool channel", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const prompt = yield* SessionPrompt.Service
        const filePath = path.join(dir, "redcode.json")
        const chat = yield* sessions.create({ title: "DSML recovery" })
        yield* llm.text(
          `[read filePath="${filePath}" offset="1" limit="2"</｜DSML｜ parameter>\n</｜DSML｜ invoke>\n</｜DSML｜ calls>`,
        )
        yield* llm.tool("read", { filePath, offset: 1, limit: 2 })
        yield* llm.text("read complete")

        const result = yield* prompt.prompt({
          sessionID: chat.id,
          model: { ...ref, modelID: ModelID.make("deepseek-v4.1-flash") },
          agent: "build",
          parts: [{ type: "text", text: "Read the first two lines of redcode.json" }],
        })
        const requests = yield* llm.inputs
        expect(requests).toHaveLength(3)
        const first = JSON.stringify(requests[0].messages)
        expect(first.match(/Keep exposed reasoning compact and in Simplified Chinese/g)).toHaveLength(1)
        const second = JSON.stringify(requests[1].messages)
        expect(second).toContain("Re-issue these call(s) now using the native tool-call mechanism")
        expect(second).toContain("offset: 1")
        expect(second).not.toContain("DSML")
        const parts = (yield* sessions.messages({ sessionID: chat.id })).flatMap((message) => message.parts)
        expect(parts.filter((part) => part.type === "tool").map((part) => part.state.status)).toEqual(["completed"])
        expect(result.parts.some((part) => part.type === "text" && part.text === "read complete")).toBe(true)
      }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
    {
      config: (url) => {
        const base = providerCfg(url).provider.test
        const model = { ...base.models["test-model"], id: "deepseek-v4.1-flash" }
        return { provider: { test: { ...base, models: { [model.id]: model } } } }
      },
    },
  ),
)

it.live("session.processor effect tests stop after token overflow requests compaction", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* processorServices

        yield* llm.text("after", { usage: { input: 100, output: 0 } })

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "compact")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const base = yield* provider.getModel(ref.providerID, ref.modelID)
        const mdl = { ...base, limit: { context: 20, output: 10 } }
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "compact" }],
          tools: {},
        })

        const parts = MessageV2.parts(msg.id)

        expect(value).toBe("compact")
        expect(parts.some((part) => part.type === "text" && part.text === "after")).toBe(true)
        expect(parts.some((part) => part.type === "step-finish")).toBe(true)
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests capture reasoning from http mock", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.push(reply().reason("think").text("done").stop())

        const { msg, handle, input } = yield* processorTurn(dir, "reason")

        const value = yield* handle.process(input)

        const parts = MessageV2.parts(msg.id)
        const reasoning = parts.find((part): part is MessageV2.ReasoningPart => part.type === "reasoning")
        const text = parts.find((part): part is MessageV2.TextPart => part.type === "text")

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(1)
        expect(reasoning?.text).toBe("think")
        expect(text?.text).toBe("done")
      }),
    { config: providerCfg },
  ),
)

// retry.test.ts covers the backoff schedule. Keep the real clock for HTTP and
// stream deadlines, and yield instead of waiting through the first retry.
const skipFirstRetryDelay = Effect.updateService(Clock.Clock, (live) => {
  const clock: Clock.Clock = Object.create(live)
  clock.sleep = (duration) =>
    Duration.toMillis(duration) === SessionRetry.RETRY_INITIAL_DELAY ? Effect.yieldNow : live.sleep(duration)
  return clock
})

it.live("retries a broken HTTP stream during write arguments and executes the replacement only once", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { msg, handle, input } = yield* processorTurn(dir, "write once")
        const writes: string[] = []
        input.tools.write = tool({
          inputSchema: z.object({ value: z.string() }),
          execute: async ({ value }) => {
            writes.push(value)
            return { title: "write", output: "done", metadata: {} }
          },
        })
        const gate = Promise.withResolvers<void>()
        const partial = reply().pendingTool("write", { value: "unfinished" }).reset().item()
        if (partial.type !== "sse") throw new Error("Expected a streaming tool call")
        yield* llm.push(raw({ head: [...partial.head, ...partial.tail], wait: gate.promise, reset: true }))
        yield* llm.tool("write", { value: "final" })
        const run = yield* handle.process(input).pipe(skipFirstRetryDelay, Effect.forkScoped)
        yield* pollWithTimeout(
          Effect.sync(() => MessageV2.parts(msg.id).find((p) => p.type === "tool" && p.state.status === "pending")),
          "write arguments did not reach the processor", "5 seconds",
        ).pipe(Effect.ensuring(Effect.sync(() => gate.resolve())))
        const result = yield* Fiber.join(run)
        expect(result).toBe("continue")
        expect(handle.message.error).toBeUndefined()
        expect(yield* llm.calls).toBe(2)
        expect(writes).toEqual(["final"])
        expect(MessageV2.parts(msg.id).filter((part) => part.type === "tool")).toMatchObject([
          { tool: "write", state: { status: "completed", input: { value: "final" } } },
        ])
      }),
    { config: providerCfg },
  ),
)

const draft = LLMEvent.toolInputStart({ id: "draft", name: "write" })
const saved = LLMEvent.toolCall({ id: "saved", name: "write", input: { value: "kept" } })
const receipt = (isError = false) => LLMEvent.toolResult({
  id: "saved", name: "write", result: { type: "json", value: { output: "written", metadata: { isError } } },
})
const remote = Effect.runSync(LLMAISDK.toLLMEvents(LLMAISDK.adapterState(), {
  type: "tool-input-start", id: "remote", toolName: "write", providerExecuted: true,
}))
for (const [scenario, events, action] of [
  ["draft", [draft], "replay"],
  ["input ended", [draft, LLMEvent.toolInputEnd({ id: "draft", name: "write" })], "replay"],
  ["second interruption", [draft], "exhausted"],
  ["unknown", [draft], "stop"],
  ["input hook", [draft], "stop"],
  ["provider", remote, "stop"],
  ["SDK ahead", [draft], "stop"],
  ["dispatch ahead", [draft], "stop"],
  ["running write", [saved], "stop"],
  ["mixed", [saved, receipt(), draft], "stop"],
  ["failed receipt", [saved, receipt(true)], "stop"],
  ["completed", [saved, receipt()], "advance"],
  ["read", [readCall("lookup", "a.txt")], "advance"],
  ["read impostor", [readCall("lookup", "a.txt")], "stop"],
] as const) {
  let requests = 0
  let dispatch = Effect.void
  const llm = Layer.mock(LLM.Service, {
    stream: (request) => {
      if (++requests > (action === "exhausted" ? 2 : 1)) return Stream.make(LLMEvent.stepFinish({ index: 0, reason: "stop" }))
      if (scenario === "SDK ahead") request.onToolExecutionStart?.("other")
      return Stream.make(LLMEvent.stepStart({ index: 0 }), ...events).pipe(
        Stream.concat(Stream.fromEffect(dispatch.pipe(Effect.andThen(Effect.fail(new LLM.StreamIdleTimeoutError(1000)))))),
      )
    },
  })
  testEffect(processorLayer.pipe(Layer.provide(llm))).instance(`stream interruption: ${scenario}`, Effect.gen(function* () {
    const { handle, msg, input } = yield* processorTurn((yield* TestInstance).directory, "retry")
    if (scenario !== "unknown") input.tools.write = tool({
      inputSchema: z.object({}), execute: async () => "ok",
      onInputStart: scenario === "input hook" ? () => {} : undefined,
    })
    if (!handle.guardToolCall) throw new Error("Missing dispatch guard")
    if (scenario === "read" || scenario === "read impostor")
      dispatch = handle.guardToolCall("lookup", "read", {}, scenario === "read")
    if (scenario === "dispatch ahead") dispatch = handle.guardToolCall("other", "write", {})
    if (events[0] === saved)
      dispatch = handle.guardToolCall("saved", "write", {})
    const outcome = yield* handle.process(input).pipe(skipFirstRetryDelay)
    const calls = MessageV2.parts(msg.id).filter((part) => part.type === "tool")
    expect(requests).toBe(action === "replay" || action === "exhausted" ? 2 : 1)
    expect(outcome).toBe(action === "replay" || action === "advance" ? "continue" : "stop")
    if (action === "replay") expect(calls).toHaveLength(0)
    if (action === "advance") expect(handle.message.finish).toBe("tool-calls")
    if (scenario === "mixed" || scenario === "completed")
      expect(calls[0]?.state).toMatchObject({ status: "completed", output: "written" })
    if (outcome === "stop") expect(handle.message.error).toBeDefined()
    else expect(handle.message.error).toBeUndefined()
  }), { config: cfg })
}

it.live("session.processor effect tests reset reasoning state across retries", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.push(reply().reason("one").reset(), reply().reason("two").stop())

        const { msg, handle, input } = yield* processorTurn(dir, "reason")

        const value = yield* handle.process(input).pipe(skipFirstRetryDelay)

        const parts = MessageV2.parts(msg.id)
        const reasoning = parts.filter((part): part is MessageV2.ReasoningPart => part.type === "reasoning")

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        expect(reasoning.some((part) => part.text === "two")).toBe(true)
        expect(reasoning.some((part) => part.text === "onetwo")).toBe(false)
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests do not retry unknown json errors", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.error(400, { error: { message: "no_kv_space" } })

        const { handle, input } = yield* processorTurn(dir, "json")

        const value = yield* handle.process(input)

        expect(value).toBe("stop")
        expect(yield* llm.calls).toBe(1)
        expect(handle.message.error?.name).toBe("APIError")
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests retry recognized structured json errors", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.error(429, { type: "error", error: { type: "too_many_requests" } })
        yield* llm.text("after")

        const { msg, handle, input } = yield* processorTurn(dir, "retry json")

        const value = yield* handle.process(input).pipe(skipFirstRetryDelay)

        const parts = MessageV2.parts(msg.id)

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        expect(parts.some((part) => part.type === "text" && part.text === "after")).toBe(true)
        expect(handle.message.error).toBeUndefined()
      }),
    { config: providerCfg },
  ),
)

for (const [scenario, stepModel] of [
  ["reasoning only", false],
  ["truncated tool", false],
  ["truncated tool", true],
  ["valid tool", true],
  ["repeated EOF", false],
] as const) {
  it.live(`handles a missing finish reason after ${scenario}${stepModel ? " on Step" : ""}`, () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* processorServices
          const head = { id: "chatcmpl-test", object: "chat.completion.chunk" }
          const chunks: unknown[] = [{ ...head, choices: [{ delta: { reasoning_content: "checking" } }] }]
          if (scenario === "truncated tool" || scenario === "valid tool") {
            chunks.push(
              {
                ...head,
                choices: [{
                  delta: {
                    tool_calls: [
                      { index: 0, id: "call_probe", type: "function", function: { name: "write", arguments: "" } },
                    ],
                  },
                }],
              },
              {
                ...head,
                choices: [{
                  delta: {
                    tool_calls: [
                      { index: 0, function: { arguments: scenario === "valid tool" ? '{"value":"complete"}' : '{"value":' } },
                    ],
                  },
                }],
              },
            )
          }
          yield* llm.push(raw({ chunks }))
          if (scenario === "repeated EOF") yield* llm.push(raw({ chunks }))
          yield* llm.text("recovered")

          const chat = yield* session.create({})
          const parent = yield* user(chat.id, "check")
          const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
          const model = yield* provider.getModel(ref.providerID, stepModel ? ModelID.make("step-5") : ref.modelID)
          const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
          let executions = 0
          const result = yield* handle.process({
            user: parent,
            sessionID: chat.id,
            model,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "check" }],
            tools: {
              write: tool({
                inputSchema: z.object({ value: z.string() }),
                execute: async () => {
                  executions++
                  return { title: "probe", output: "executed", metadata: {} }
                },
              }),
            },
          }).pipe(skipFirstRetryDelay)

          const parts = MessageV2.parts(msg.id)
          const requests = yield* llm.inputs
          const hint = "50 generated lines"
          expect(JSON.stringify(requests[0].messages)).not.toContain(hint)
          if (stepModel && scenario === "truncated tool") {
            const firstMessages = requests[0].messages
            const retryMessages = requests[1].messages
            if (!Array.isArray(firstMessages) || !Array.isArray(retryMessages))
              throw new Error("Expected message arrays in both requests")
            expect(retryMessages.slice(0, -1)).toEqual(firstMessages)
            expect(retryMessages.at(-1)).toMatchObject({
              role: "system",
              content: expect.stringContaining(hint),
            })
          } else {
            expect(JSON.stringify(requests)).not.toContain(hint)
          }
          expect(JSON.stringify(parts)).not.toContain(hint)
          // This SDK defers execution until a model-call-end that permits it. Still preserve
          // valid calls on EOF; only explicit invalid calls can override the replay guard.
          expect(executions).toBe(0)
          if (scenario === "valid tool") {
            expect(result).toBe("stop")
            expect(yield* llm.calls).toBe(1)
            expect(parts.some((part) => part.type === "tool")).toBe(true)
            expect(handle.message.error?.data).toMatchObject({ message: "模型响应在收到结束标记前中断。" })
            return
          }
          if (scenario === "repeated EOF") {
            expect(result).toBe("stop")
            expect(yield* llm.calls).toBe(2)
            expect(handle.message.error?.data).toMatchObject({ message: "模型响应在收到结束标记前中断。" })
            return
          }
          expect(result).toBe("continue")
          expect(yield* llm.calls).toBe(2)
          expect(parts.some((part) => part.type === "tool")).toBe(false)
          expect(parts.some((part) => part.type === "text" && part.text === "recovered")).toBe(true)
          expect(handle.message.error).toBeUndefined()
        }),
      {
        config: (url) => {
          const config = providerCfg(url)
          return {
            ...config,
            provider: {
              test: {
                ...config.provider.test,
                models: {
                  ...cfg.provider.test.models,
                  "step-5": { ...cfg.provider.test.models["test-model"], id: "step-5" },
                },
              },
            },
          }
        },
      },
    ),
  )
}

it.live("session.processor effect tests publish retry status updates", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* processorServices
        const bus = yield* Bus.Service

        yield* llm.error(503, { error: "boom" })
        yield* llm.text("")

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "retry")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const states: number[] = []
        const off = yield* bus.subscribeCallback(SessionStatus.Event.Status, (evt) => {
          if (evt.properties.sessionID !== chat.id) return
          if (evt.properties.status.type === "retry") states.push(evt.properties.status.attempt)
        })
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "retry" }],
          tools: {},
        }).pipe(skipFirstRetryDelay)

        off()

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        expect(states).toStrictEqual([1])
        FlightRequestWriter.flush()
        const rows = Flight.page(chat.id, { projectID: (yield* InstanceState.context).project.id }, "requests")!.items
        expect(rows.find((r) => r.outcome === "failed")?.diagnostics)
          .toMatchObject({ attempt: "initial", httpStatus: 503 })
        expect(rows.find((r) => r.outcome === "completed")?.diagnostics)
          .toMatchObject({ attempt: "session-retry", httpStatus: 200 })
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests compact on structured context overflow", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.error(400, { type: "error", error: { code: "context_length_exceeded" } })

        const { handle, input } = yield* processorTurn(dir, "compact json")

        const value = yield* handle.process(input)

        expect(value).toBe("compact")
        expect(yield* llm.calls).toBe(1)
        expect(handle.message.error).toBeUndefined()
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests complete AI SDK tool calls when native flag is off", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        yield* llm.tool("lookup", { query: "weather" })

        const { msg, handle, input } = yield* processorTurn(dir, "tool")

        const value = yield* handle.process({
          ...input,
          tools: {
            lookup: tool({
              description: "Look up information",
              inputSchema: z.object({ query: z.string() }),
              execute: async (input) => ({
                title: "Weather lookup",
                output: `result:${input.query}`,
                metadata: { source: "test" },
              }),
            }),
          },
        })

        const parts = MessageV2.parts(msg.id)
        const call = parts.find((part): part is MessageV2.ToolPart => part.type === "tool")

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(1)
        expect(call?.callID).toBe("call_1")
        expect(call?.tool).toBe("lookup")
        expect(call?.state.status).toBe("completed")
        if (call?.state.status !== "completed") return
        expect(call.state.input).toEqual({ query: "weather" })
        expect(call.state.output).toBe("result:weather")
        expect(call.state.title).toBe("Weather lookup")
        expect(call.state.metadata).toEqual({ source: "test" })
        expect(call.state.time.start).toBeDefined()
        expect(call.state.time.end).toBeDefined()
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests mark pending tools as aborted on cleanup", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* processorServices

        yield* llm.toolHang("bash", { cmd: "pwd" })

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "tool abort")
        const prior = yield* assistant(chat.id, parent.id, path.resolve(dir))
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: prior.id,
          sessionID: chat.id,
          type: "tool",
          callID: "prior-interrupt",
          tool: "bash",
          state: {
            status: "error",
            input: {},
            error: "Tool execution aborted",
            metadata: {
              interrupted: true,
              failureGuard: { coreSignature: ToolFailureGuard.coreSignature("*", "Tool execution aborted"), count: 4 },
            },
            time: { start: Date.now(), end: Date.now() },
          },
        })
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: prior.id,
          sessionID: chat.id,
          type: "tool",
          callID: "parallel-interrupt",
          tool: "read",
          state: {
            status: "error",
            input: {},
            error: "Tool execution aborted",
            metadata: {
              interrupted: true,
              failureGuard: { coreSignature: ToolFailureGuard.coreSignature("*", "Tool execution aborted"), count: 4 },
            },
            time: { start: Date.now(), end: Date.now() },
          },
        })
        const success = yield* assistant(chat.id, parent.id, path.resolve(dir))
        expect(ToolFailureGuard.interruptCount({
          sessionID: chat.id,
          parentID: parent.id,
          messageID: success.id,
          coreSignature: ToolFailureGuard.coreSignature("*", "Tool execution aborted"),
        })).toBe(4)
        yield* session.updatePart({
          id: PartID.ascending(),
          messageID: success.id,
          sessionID: chat.id,
          type: "tool",
          callID: "success",
          tool: "read",
          state: {
            status: "completed",
            input: {},
            output: "ok",
            title: "ok",
            metadata: {},
            time: { start: Date.now(), end: Date.now() },
          },
        })
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const run = yield* handle
          .process({
            user: parent,
            sessionID: chat.id,
            model: mdl,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "tool abort" }],
            tools: {},
          })
          .pipe(Effect.forkChild)

        yield* llm.wait(1)
        yield* waitFor(
          Effect.sync(() => MessageV2.parts(msg.id).find((part): part is MessageV2.ToolPart => part.type === "tool")),
          "timed out waiting for tool part",
        )
        yield* Fiber.interrupt(run)

        const exit = yield* Fiber.await(run)
        const parts = MessageV2.parts(msg.id)
        const call = parts.find((part): part is MessageV2.ToolPart => part.type === "tool")

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        }
        expect(yield* llm.calls).toBe(1)
        expect(call?.state.status).toBe("error")
        if (call?.state.status === "error") {
          // 261108 Red 中断文本带进度后缀（第 N/limit 次）；261119 9a510720 文案改为「未结算 ≠ 未发生」。
          expect(call.state.error).toContain("Tool execution was interrupted before it settled")
          expect(call.state.metadata?.interrupted).toBe(true)
          expect(call.state.metadata?.failureGuard).toMatchObject({ count: 1 })
          expect(call.state.time.end).toBeDefined()
        }
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests record aborted errors and idle state", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const seen = Promise.withResolvers<void>()
        const { processors, session, provider } = yield* processorServices
        const bus = yield* Bus.Service
        const sts = yield* SessionStatus.Service

        yield* llm.hang

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "abort")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const errs: string[] = []
        const off = yield* bus.subscribeCallback(Session.Event.Error, (evt) => {
          if (evt.properties.sessionID !== chat.id) return
          if (!evt.properties.error) return
          errs.push(evt.properties.error.name)
          seen.resolve()
        })
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const run = yield* handle
          .process({
            user: parent,
            sessionID: chat.id,
            model: mdl,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "abort" }],
            tools: {},
          })
          .pipe(Effect.forkChild)

        yield* llm.wait(1)
        yield* Fiber.interrupt(run)

        const exit = yield* Fiber.await(run)
        yield* Effect.promise(() => seen.promise)
        const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
        const state = yield* sts.get(chat.id)
        off()

        expect(Exit.isFailure(exit)).toBe(true)
        if (Exit.isFailure(exit)) {
          expect(Cause.hasInterruptsOnly(exit.cause)).toBe(true)
        }
        expect(handle.message.error?.name).toBe("MessageAbortedError")
        expect(stored.info.role).toBe("assistant")
        if (stored.info.role === "assistant") {
          expect(stored.info.error?.name).toBe("MessageAbortedError")
        }
        expect(state).toMatchObject({ type: "idle" })
        expect(errs).toContain("MessageAbortedError")
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests mark interruptions aborted without manual abort", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const sts = yield* SessionStatus.Service

        yield* llm.hang

        const { chat, msg, handle, input } = yield* processorTurn(dir, "interrupt")

        const run = yield* handle.process(input).pipe(Effect.forkChild)

        yield* llm.wait(1)
        yield* Fiber.interrupt(run)

        const exit = yield* Fiber.await(run)
        const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
        const state = yield* sts.get(chat.id)

        expect(Exit.isFailure(exit)).toBe(true)
        expect(handle.message.error?.name).toBe("MessageAbortedError")
        expect(stored.info.role).toBe("assistant")
        if (stored.info.role === "assistant") {
          expect(stored.info.error?.name).toBe("MessageAbortedError")
        }
        expect(state).toMatchObject({ type: "idle" })
      }),
    { config: providerCfg },
  ),
)

it.live("session.processor effect tests stall-cuts a reasoning-only stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        // 260818 Red reasoning 流级 stall 兜底：只有超长思考、没有正文/工具，
        // step-finish 永不到达 —— 处理器应在阈值处中断，把思考提升为可见正文，
        // finish 置 "stop" 正常收尾，而不是让 turn 永远挂着。
        // 261020 Red 字符量退居高额兜底（默认 200K），这里把配置压到 30001 仍测同一条路径。
        // 261113 Red 夹具必须非周期：重复文本会先被流内 n-gram 检测掐掉，测不到 maxChars 兜底。
        const thought = Array.from(
          { length: 1500 },
          (_, index) => `思考片段${String(index).padStart(4, "0")}:${"cd".repeat(6)}`,
        ).join("|")
        expect(thought.length).toBeGreaterThan(30_001)
        yield* llm.push(reply().reason(thought).stop())

        const { chat, msg, handle, input } = yield* processorTurn(dir, "stall")

        const value = yield* handle.process(input)

        const parts = MessageV2.parts(msg.id)
        const text = parts.find((part): part is MessageV2.TextPart => part.type === "text")

        // stall 兜底以 "stop" 收尾（runLoop 走正常 break 分支），而不是卡死
        expect(value).toBe("stop")
        expect(yield* llm.calls).toBe(1)
        // 思考被提升为可见正文，用户看得到东西而不是对着空白等死
        expect(text?.text).toBe(thought)
        // finish 已落库，runLoop 下一轮能正常 break
        const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
        if (stored.info.role === "assistant") {
          expect(stored.info.finish).toBe("stop")
        }
      }),
    // 261020 Red 字符量退居高额兜底（默认 200K），这里压到 30001 复测同一条路径
    { config: (url) => ({ ...providerCfg(url), experimental: { reasoningStall: { maxChars: 30_001 } } }) },
  ),
)

// 261120 Red task 同步中断句柄提示：只有带 sessionId 的 part 才拼指引，其余工具不受影响。
test("interruptedChildHint adds task_status pointer only when child session id is present", () => {
  const hint = SessionProcessor.interruptedChildHint({ sessionId: "ses_child_123", parentSessionId: "ses_parent" })
  expect(hint).toContain("ses_child_123")
  expect(hint).toContain("task_status")
  expect(SessionProcessor.interruptedChildHint({ source: "test" })).toBe("")
  expect(SessionProcessor.interruptedChildHint({})).toBe("")
})
