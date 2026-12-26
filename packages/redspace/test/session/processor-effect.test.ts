import { NodeFileSystem } from "@effect/platform-node"
import { LLMEvent } from "@redcode-ai/llm"
import { expect, test } from "bun:test"
import { tool } from "ai"
import { Cause, Clock, Duration, Effect, Exit, Fiber, Layer } from "effect"
import path from "path"
import z from "zod"
import type { Agent } from "../../src/agent/agent"
import { Agent as AgentSvc } from "../../src/agent/agent"
import { Bus } from "../../src/bus"
import { InstanceState } from "@/effect/instance-state"
import { Config } from "@/config/config"
import { Image } from "@/image/image"
import { Permission } from "../../src/permission"
import { Plugin } from "../../src/plugin"
import { Provider } from "@/provider/provider"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Session } from "@/session/session"
import * as Flight from "@/session/flight-recorder"
import * as FlightRequestWriter from "@/session/flight-request-writer"
import { LLM } from "../../src/session/llm"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionProcessor } from "../../src/session/processor"
import { SessionRetry } from "../../src/session/retry"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionStatus } from "../../src/session/status"
import { SessionSummary } from "../../src/session/summary"
import { Snapshot } from "../../src/snapshot"
import * as Log from "@redcode-ai/core/util/log"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { provideTmpdirServer, TestInstance } from "../fixture/fixture"
import { awaitWithTimeout, testEffect } from "../lib/effect"
import { httpError, raw, reply, TestLLMServer } from "../lib/llm-server"
import { SyncEvent } from "@/sync"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { EventV2Bridge } from "@/event-v2-bridge"
import { Snippet } from "@/session/snippet"
import * as Stream from "effect/Stream"
import { reminderFor } from "@/session/repeat-tool-reminder"
import * as ToolFailureGuard from "@/session/tool-failure-guard"

void Log.init({ print: false })

const summary = Layer.succeed(
  SessionSummary.Service,
  SessionSummary.Service.of({
    summarize: () => Effect.void,
    diff: () => Effect.succeed([]),
    computeDiff: () => Effect.succeed([]),
  }),
)

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

const cfg = {
  provider: {
    test: {
      name: "Test",
      id: "test",
      env: [],
      npm: "@ai-sdk/openai-compatible",
      models: {
        "test-model": {
          id: "test-model",
          name: "Test Model",
          attachment: false,
          reasoning: false,
          temperature: false,
          tool_call: true,
          release_date: "2025-01-01",
          limit: { context: 100000, output: 10000 },
          cost: { input: 0, output: 0 },
          options: {},
        },
      },
      options: {
        apiKey: "test-key",
        baseURL: "http://localhost:1/v1",
      },
    },
  },
}

function providerCfg(url: string, experimental?: Config.Info["experimental"]) {
  return {
    ...cfg,
    ...(experimental ? { experimental } : {}),
    provider: {
      ...cfg.provider,
      test: {
        ...cfg.provider.test,
        options: {
          ...cfg.provider.test.options,
          baseURL: url,
        },
      },
    },
  }
}

function agent(): Agent.Info {
  return {
    name: "build",
    mode: "primary",
    options: {},
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  }
}

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const waitFor = <A>(check: Effect.Effect<A | undefined>, message: string) =>
  Effect.gen(function* () {
    const stop = Date.now() + 500
    while (Date.now() < stop) {
      const value = yield* check
      if (value !== undefined) return value
      yield* Effect.sleep("10 millis")
    }
    return yield* Effect.fail(new Error(message))
  })

const user = Effect.fn("TestSession.user")(function* (sessionID: SessionID, text: string) {
  const session = yield* Session.Service
  const msg = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  yield* session.updatePart({
    id: PartID.ascending(),
    messageID: msg.id,
    sessionID,
    type: "text",
    text,
  })
  return msg
})

const assistant = Effect.fn("TestSession.assistant")(function* (
  sessionID: SessionID,
  parentID: MessageID,
  root: string,
) {
  const session = yield* Session.Service
  const msg: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    sessionID,
    mode: "build",
    agent: "build",
    path: { cwd: root, root },
    cost: 0,
    tokens: {
      total: 0,
      input: 0,
      output: 0,
      reasoning: 0,
      cache: { read: 0, write: 0, miss: 0 },
    },
    modelID: ref.modelID,
    providerID: ref.providerID,
    parentID,
    time: { created: Date.now() },
    finish: "end_turn",
  }
  yield* session.updateMessage(msg)
  return msg
})

const status = SessionStatus.layer.pipe(Layer.provideMerge(Bus.layer))
const infra = Layer.mergeAll(NodeFileSystem.layer, CrossSpawnSpawner.defaultLayer)
const deps = Layer.mergeAll(
  Session.defaultLayer,
  Snapshot.defaultLayer,
  AgentSvc.defaultLayer,
  Permission.defaultLayer,
  Plugin.defaultLayer,
  Config.defaultLayer,
  Provider.defaultLayer,
  status,
  SyncEvent.defaultLayer,
  EventV2Bridge.defaultLayer,
  Snippet.defaultLayer,
).pipe(Layer.provideMerge(infra))
const processorLayer = SessionProcessor.layer.pipe(
  Layer.provide(summary),
  Layer.provide(Image.defaultLayer),
  Layer.provide(RuntimeFlags.layer({})),
  Layer.provideMerge(deps),
)

const it = testEffect(Layer.mergeAll(TestLLMServer.layer, processorLayer.pipe(Layer.provide(LLM.defaultLayer))))

const boot = Effect.fn("test.boot")(function* () {
  const processors = yield* SessionProcessor.Service
  const session = yield* Session.Service
  const provider = yield* Provider.Service
  return { processors, session, provider }
})

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

for (const scenario of [
  { name: "identical completed outputs", sameTurn: true, sameOutput: true, asked: 1 },
  { name: "a new user turn", sameTurn: false, sameOutput: true, asked: 0 },
  { name: "changing polling outputs", sameTurn: true, sameOutput: false, asked: 0 },
]) {
  it.live(`session.processor loop guard respects ${scenario.name}`, () =>
    provideTmpdirServer(
      ({ dir, llm }) =>
        Effect.gen(function* () {
          const { processors, session, provider } = yield* boot()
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
      { config: (url) => providerCfg(url) },
    ),
  )
}

it.live("session.processor effect tests idle-cuts a silent reasoning stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        // 261020 Red 主判据：供应商吐出一段思考后再也不吐新分片（hang = 永不发 done 哨兵），
        // 静默超过 idleMs 即收尾——这是 max 推理档上「思考很久但其实没卡」的正面对照：
        // 只要还在吐字就不该被掐，停止吐字才掐。
        // 261113 Red 夹具不能是周期性文本：流内 n-gram 检测现在会真的掐流，500 个相同字符在
        // 240 字符处就满足「80 字符 gram × 3」，本用例要测的是静默兜底，不是重复检测。
        const thought = Array.from({ length: 40 }, (_, index) => `推理片段${index}:${"ab".repeat(8)}`).join("|")
        yield* llm.push(reply().reason(thought).hang())

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "idle")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "idle" }],
          tools: {},
        })

        const parts = MessageV2.parts(msg.id)
        const text = parts.find((part): part is MessageV2.TextPart => part.type === "text")
        expect(value).toBe("stop")
        expect(text?.text).toBe(thought)
        const stored = yield* MessageV2.get({ sessionID: chat.id, messageID: msg.id })
        if (stored.info.role === "assistant") {
          expect(stored.info.finish).toBe("stop")
        }
      }),
    { config: (url) => providerCfg(url, { reasoningStall: { idleMs: 1_500 } }) },
  ),
)

// 261125 Red 在处理器的 LLM 边界送 finish；HTTP mock 的 finish_reason 要等 EOF 才转成此事件。
testEffect(
  processorLayer.pipe(
    Layer.provide(
      Layer.succeed(LLM.Service, {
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
    const { processors, session, provider } = yield* boot()
    const chat = yield* session.create({})
    const parent = yield* user(chat.id, "tail")
    const msg = yield* assistant(chat.id, parent.id, directory)
    const model = yield* provider.getModel(ref.providerID, ref.modelID)
    const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })

    const value = yield* awaitWithTimeout(
      handle.process({
        user: parent,
        sessionID: chat.id,
        model,
        agent: agent(),
        system: [],
        messages: [{ role: "user", content: "tail" }],
        tools: {},
      }),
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
    processorLayer.pipe(Layer.provide(Layer.succeed(LLM.Service, { stream: () => Stream.fromIterable(events) }))),
  )
}

const readSteps = Effect.fn("test.readSteps")(function* () {
  const { directory } = yield* TestInstance
  const { processors, session, provider } = yield* boot()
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
      expect(calls().map((part) => part.state)).toMatchObject([
        { status: "completed", input: { filePath: "A.md" }, output: "bytes of A.md" },
        { status: "completed", input: { filePath: "B.md" }, output: "bytes of B.md" },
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
       const { processors, session, provider } = yield* boot()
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
it.live("session.processor effect tests capture llm input cleanly", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.text("hello", { usage: { input: 120, output: 2 } })

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "hi")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const input = {
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "hi" }],
          tools: {},
        } satisfies LLM.StreamInput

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
        })
        expect(attempts[0]?.cacheRead).toBeUndefined()
        const booked = Flight.page(chat.id, scope, "steps")!.items[0]
        expect(booked).toMatchObject({ messageID: msg.id, outcome: "booked", input: 120, output: 2 })
        expect(booked?.cacheRead).toBeUndefined()
        expect(booked?.cacheMiss).toBeUndefined()
        expect(msg.tokens.cache).toMatchObject({ read: 0, covered: 0 })
        expect((yield* session.get(chat.id)).tokens?.cache.covered).toBe(0)
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("flight history separates an HTTP retry and a length continuation under the same assistant", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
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
        const model = { ...base, api: { ...base.api, id: "deepseek-fixture" } }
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
        expect(rows.find((r) => r.input === 100)).toMatchObject({ output: 20, cacheRead: 0 })
        const continuation = rows.find((r) => r.input === 144)
        expect(continuation).toMatchObject({ output: 7 })
        expect(continuation?.cacheRead).toBeUndefined()
      }),
    { config: (url) => providerCfg(url) },
  ),
)

// 261101 Red 写长文档渐进预览的引擎侧：tool-input-delta 不再整段丢弃，而是按节流推
// PartDelta(field:"raw")，tool-input-end 兜底 flush 尾段——TUI 的流式预览靠这个数据源。
it.live("session.processor streams pending tool args as throttled raw deltas", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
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

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "write a doc")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model: mdl })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "write a doc" }],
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests preserve text start time", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = defer<void>()
        const { processors, session, provider } = yield* boot()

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

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "hi")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const run = yield* handle
          .process({
            user: {
              id: parent.id,
              sessionID: chat.id,
              role: "user",
              time: parent.time,
              agent: parent.agent,
              model: { providerID: ref.providerID, modelID: ref.modelID },
            } satisfies MessageV2.User,
            sessionID: chat.id,
            model: mdl,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "hi" }],
            tools: {},
          })
          .pipe(Effect.forkChild)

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
    { config: (url) => providerCfg(url) },
  )
)

// 261014 Red 现场形态（GUI 实测）：正文尾部被模型复述出 `[History reference: msg_…]`，
// 24 字符分片下 trip 命中时标记只到一半，旧剥离正则是空操作，屏幕上的标记挂到 text-end。
// 纠偏改成「按锚点起点截断 + 立刻下发整条 part + 暂扣增量到闭合」。
it.live("session.processor effect tests correct a leaked historical reference mid-stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = defer<void>()
        const { processors, session, provider } = yield* boot()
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

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "hi")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const run = yield* handle
          .process({
            user: {
              id: parent.id,
              sessionID: chat.id,
              role: "user",
              time: parent.time,
              agent: parent.agent,
              model: { providerID: ref.providerID, modelID: ref.modelID },
            } satisfies MessageV2.User,
            sessionID: chat.id,
            model: mdl,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "hi" }],
            tools: {},
          })
          .pipe(Effect.forkChild)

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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor retries a reference repetition once", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
        const marker = "[历史记录参考：msg_example]"
        yield* llm.push(reply().text(marker.repeat(30)).stop(), reply().text("正常继续").stop())
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "hi")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        const result = yield* handle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "hi" }], tools: {},
        })
        expect(result).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
        expect(text).toBe("正常继续")
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor retries reference repetition when markers and newlines arrive as separate chunks", () =>
 provideTmpdirServer(
   ({ dir, llm }) =>
     Effect.gen(function* () {
       const { processors, session, provider } = yield* boot()
       const marker = "[Historical reference: msg_001a180ffe3ca0015QYWW2GTomXHTT]"
       // 261028 Red 分片边界回归：标记与换行分别到货时，换行不算正文、不得重置
       // 连续计数——修复前 `\n` 分片走正文路径把 referenceMarkers 清零，永远攒不到判定。
       const chunked = reply().text(marker).text("\n").text(marker).text("\n").text(marker).text("\n").stop()
       yield* llm.push(chunked, reply().text("正常继续").stop())
       const chat = yield* session.create({})
       const parent = yield* user(chat.id, "hi")
       const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
       const model = yield* provider.getModel(ref.providerID, ref.modelID)
       const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
       const result = yield* handle.process({
         user: parent, sessionID: chat.id, model, agent: agent(), system: [],
         messages: [{ role: "user" as const, content: "hi" }], tools: {},
       })
       expect(result).toBe("continue")
       expect(yield* llm.calls).toBe(2)
       const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
       expect(text).toBe("正常继续")
     }),
   { config: (url) => providerCfg(url) },
 ),
)

it.live("session.processor stops after a second reference repetition", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
        const marker = "[Historical reference: msg_001a180ffe3ca0015QYWW2GTomXHTT]"
        yield* llm.push(reply().text(marker.repeat(30)).stop(), reply().text(marker.repeat(30)).stop())
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "hi")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        const result = yield* handle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "hi" }], tools: {},
        })
        expect(result).toBe("stop")
        expect(yield* llm.calls).toBe(2)
        const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
        expect(text).toContain("自动重试一次后仍未停止")
        expect(text).not.toContain("Historical reference")
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor cancels the stream and stops on an n-gram repetition", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
        const bus = yield* Bus.Service
        // 261113 Red 现场形态（ngram.repeat 37,187 字符后流继续到 79,903）：命中后没有掐流。
        // 这里用真 NgramDetector + 一段可控续流：命中点之后服务端挂在永不 resolve 的 gate 上，
        // 只有 process 真的取消流才会返回——不靠 sleep/超时掩盖。
        const gate = defer<void>()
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

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "repeat")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })

        const result = yield* handle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "repeat" }], tools: {},
        })

        expect(result).toBe("stop")
        expect(handle.stoppedByRepeatLoop).toBe(true)
        const text = MessageV2.parts(msg.id).filter((part) => part.type === "text").map((part) => part.text).join("")
        expect(text).toContain(unit)
        // 单次流检测的准确文案，而不是 Loop Recovery 那个「多次恢复尝试后」的模型指令
        expect(text).toContain("[RedCode] 检测到模型输出在反复重复同一段内容")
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor stops a reasoning-channel n-gram repetition without capping long unique reasoning", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
        const bus = yield* Bus.Service
        const unit = "abcdefghij".repeat(8) // 80 字符 = NGRAM_WINDOW
        const repeated = unit.repeat(12)
        const afterTrip = "AFTER_REASONING_NGRAM_TRIP"
        // 261113 Red 真实现象：内联 <think> 被 ThinkTagScanner 拆进 reasoning 后，整段循环只出现在
        // reasoning-delta 里（text-delta 为空），只修正文路径会漏。这里的续流同样挂在永不 resolve
        // 的 gate 上——只有真取消才会返回。
        const gate = defer<void>()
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
        expect(reasoning[0]?.text).toContain("[RedCode] 检测到模型输出在反复重复同一段内容")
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests discard an echoed summary body across chunks without dropping later text parts", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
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
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "继续当前任务")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        const request = {
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user" as const, content: "继续当前任务" }],
          tools: {},
        }
        yield* handle.process(request)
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
        yield* handle.process(request)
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
        yield* handle.process(request)
        expect(deltas.slice(start).join("")).toBe("[blooper] 正常正文 ")
        expect(texts().map((part) => part.text).join("")).toBe("正文。[blooper] 正常正文 ")

        yield* llm.text("继续执行，正常正文。")
        yield* handle.process(request)
        expect(texts().map((part) => part.text).join("")).toBe("正文。[blooper] 正常正文 继续执行，正常正文。")
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor preserves quoted summary markers and subsequent text across streaming chunks", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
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
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "说明摘要格式")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        yield* handle.process({
          user: parent,
          sessionID: chat.id,
          model,
          agent: agent(),
          system: [],
          messages: [{ role: "user" as const, content: "说明摘要格式" }],
          tools: {},
        })
        const text = MessageV2.parts(msg.id).find((part): part is MessageV2.TextPart => part.type === "text")
        expect(text?.text).toBe(chunks.join(""))
        expect(deltas.join("")).toBe(chunks.join(""))
      }),
    { config: (url) => providerCfg(url) },
  ),
)

// 261123 Red RS-0204-05：首字时间必须落在真正下发的正文上。模型先吐一个会被过滤的
// [History reference: …] 标记时，旧实现到这一刻就记了 llm.firstText，用户其实还没看到字。
it.live("session.processor records firstTextAt only when real body is delivered", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = defer<void>()
        const { processors, session, provider } = yield* boot()
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "test")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        yield* llm.push(raw({
          head: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { role: "assistant" } }] },
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "[History reference: msg_test]" } }] },
          ],
          wait: gate.promise,
          tail: [
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: { content: "正文" } }] },
            { id: "chatcmpl-test", object: "chat.completion.chunk", choices: [{ delta: {}, finish_reason: "stop" }] },
          ],
        }))
        const run = yield* handle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "test" }], tools: {},
        }).pipe(Effect.forkChild)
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
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor releases false prefixes and withholds history reference echoes", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor releases an incomplete summary prefix on interrupted cleanup", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const gate = defer<void>()
        const { processors, session, provider } = yield* boot()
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
        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "test")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const model = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({ assistantMessage: msg, sessionID: chat.id, model })
        const run = yield* handle.process({
          user: parent, sessionID: chat.id, model, agent: agent(), system: [],
          messages: [{ role: "user" as const, content: "test" }], tools: {},
        }).pipe(Effect.forkChild)
        yield* waitFor(Effect.sync(() => deltas.join("").includes("普通正文 ") ? true : undefined), "waiting for text")
        yield* Fiber.interrupt(run)
        gate.resolve()
        yield* waitFor(Effect.sync(() => deltas.join("") === "普通正文 [blo" ? true : undefined), "waiting for cleanup delta")
        expect(deltas.join("")).toBe("普通正文 [blo")
        expect(MessageV2.parts(msg.id).find((part) => part.type === "text")?.text).toBe("普通正文 [blo")
        off()
      }),
    { config: (url) => providerCfg(url) },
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
    { config: (url) => providerCfg(url) },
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
        const { processors, session, provider } = yield* boot()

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
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests capture reasoning from http mock", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.push(reply().reason("think").text("done").stop())

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "reason")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "reason" }],
          tools: {},
        })

        const parts = MessageV2.parts(msg.id)
        const reasoning = parts.find((part): part is MessageV2.ReasoningPart => part.type === "reasoning")
        const text = parts.find((part): part is MessageV2.TextPart => part.type === "text")

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(1)
        expect(reasoning?.text).toBe("think")
        expect(text?.text).toBe("done")
      }),
    { config: (url) => providerCfg(url) },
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

it.live("session.processor effect tests reset reasoning state across retries", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.push(reply().reason("one").reset(), reply().reason("two").stop())

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "reason")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "reason" }],
          tools: {},
        }).pipe(skipFirstRetryDelay)

        const parts = MessageV2.parts(msg.id)
        const reasoning = parts.filter((part): part is MessageV2.ReasoningPart => part.type === "reasoning")

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        expect(reasoning.some((part) => part.text === "two")).toBe(true)
        expect(reasoning.some((part) => part.text === "onetwo")).toBe(false)
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests do not retry unknown json errors", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.error(400, { error: { message: "no_kv_space" } })

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "json")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "json" }],
          tools: {},
        })

        expect(value).toBe("stop")
        expect(yield* llm.calls).toBe(1)
        expect(handle.message.error?.name).toBe("APIError")
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests retry recognized structured json errors", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.error(429, { type: "error", error: { type: "too_many_requests" } })
        yield* llm.text("after")

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "retry json")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "retry json" }],
          tools: {},
        }).pipe(skipFirstRetryDelay)

        const parts = MessageV2.parts(msg.id)

        expect(value).toBe("continue")
        expect(yield* llm.calls).toBe(2)
        expect(parts.some((part) => part.type === "text" && part.text === "after")).toBe(true)
        expect(handle.message.error).toBeUndefined()
      }),
    { config: (url) => providerCfg(url) },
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
          const { processors, session, provider } = yield* boot()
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
        const { processors, session, provider } = yield* boot()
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
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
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
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests compact on structured context overflow", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.error(400, { type: "error", error: { code: "context_length_exceeded" } })

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "compact json")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "compact json" }],
          tools: {},
        })

        expect(value).toBe("compact")
        expect(yield* llm.calls).toBe(1)
        expect(handle.message.error).toBeUndefined()
      }),
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests complete AI SDK tool calls when native flag is off", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

        yield* llm.tool("lookup", { query: "weather" })

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "tool")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "tool" }],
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests mark pending tools as aborted on cleanup", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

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
            user: {
              id: parent.id,
              sessionID: chat.id,
              role: "user",
              time: parent.time,
              agent: parent.agent,
              model: { providerID: ref.providerID, modelID: ref.modelID },
            } satisfies MessageV2.User,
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests record aborted errors and idle state", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const seen = defer<void>()
        const { processors, session, provider } = yield* boot()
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
            user: {
              id: parent.id,
              sessionID: chat.id,
              role: "user",
              time: parent.time,
              agent: parent.agent,
              model: { providerID: ref.providerID, modelID: ref.modelID },
            } satisfies MessageV2.User,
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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests mark interruptions aborted without manual abort", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()
        const sts = yield* SessionStatus.Service

        yield* llm.hang

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "interrupt")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const run = yield* handle
          .process({
            user: {
              id: parent.id,
              sessionID: chat.id,
              role: "user",
              time: parent.time,
              agent: parent.agent,
              model: { providerID: ref.providerID, modelID: ref.modelID },
            } satisfies MessageV2.User,
            sessionID: chat.id,
            model: mdl,
            agent: agent(),
            system: [],
            messages: [{ role: "user", content: "interrupt" }],
            tools: {},
          })
          .pipe(Effect.forkChild)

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
    { config: (url) => providerCfg(url) },
  ),
)

it.live("session.processor effect tests stall-cuts a reasoning-only stream", () =>
  provideTmpdirServer(
    ({ dir, llm }) =>
      Effect.gen(function* () {
        const { processors, session, provider } = yield* boot()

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

        const chat = yield* session.create({})
        const parent = yield* user(chat.id, "stall")
        const msg = yield* assistant(chat.id, parent.id, path.resolve(dir))
        const mdl = yield* provider.getModel(ref.providerID, ref.modelID)
        const handle = yield* processors.create({
          assistantMessage: msg,
          sessionID: chat.id,
          model: mdl,
        })

        const value = yield* handle.process({
          user: {
            id: parent.id,
            sessionID: chat.id,
            role: "user",
            time: parent.time,
            agent: parent.agent,
            model: { providerID: ref.providerID, modelID: ref.modelID },
          } satisfies MessageV2.User,
          sessionID: chat.id,
          model: mdl,
          agent: agent(),
          system: [],
          messages: [{ role: "user", content: "stall" }],
          tools: {},
        })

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
    { config: (url) => providerCfg(url, { reasoningStall: { maxChars: 30_001 } }) },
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
