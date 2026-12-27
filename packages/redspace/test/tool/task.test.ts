import { afterEach, describe, expect } from "bun:test"
import path from "node:path"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import * as Stream from "effect/Stream"
import { Agent } from "../../src/agent/agent"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { BackgroundCancel } from "@/background/cancel"
import { BackgroundJob } from "@/background/job"
import { Bus } from "@/bus"
import { Config } from "@/config/config"
import { Companion } from "@/companion/companion"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { FetchHttpClient } from "effect/http"
import { Format } from "@/format"
import { Git } from "@/git"
import { Instruction } from "@/session/instruction"
import { LSP } from "@/lsp/lsp"
import { Plugin } from "@/plugin"
import { Question } from "@/question"
import { Reference } from "@/reference/reference"
import { RepositoryCache } from "@/reference/repository-cache"
import { Ripgrep } from "@/file/ripgrep"
import { Session } from "@/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { SessionTools } from "@/session/tools"
import * as TaskOrigin from "@/session/task-origin"
import { Goal } from "@/session/goal"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { SessionPrompt } from "../../src/session/prompt"
import { MessageID, PartID, SessionID } from "../../src/session/schema"
import { SessionRunState } from "@/session/run-state"
import { ShellJobs } from "@/shell/jobs"
import { SessionStatus } from "@/session/status"
import { Skill } from "@/skill"
import { Snippet } from "@/session/snippet"
import { Todo } from "@/session/todo"
import { ModelID, ProviderID } from "../../src/provider/schema"
import { Provider } from "@/provider/provider"
import { TaskTool, waitingForBackground, type TaskPromptOps } from "../../src/tool/task"
import { TaskDependencies } from "@/tool/task-dependencies"
import { ToolJsonSchema } from "@/tool/json-schema"
import { TaskStatusTool } from "../../src/tool/task_status"
import { TuiEvent } from "@/cli/cmd/tui/event"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { Storage } from "@/storage/storage"
import type { ChildTaskRecord } from "@/tool/task-runtime"
import { disposeAllInstances, provideTmpdirServer } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { TestLLMServer } from "../lib/llm-server"

afterEach(async () => {
  await disposeAllInstances()
})

const ref = {
  providerID: ProviderID.make("test"),
  modelID: ModelID.make("test-model"),
}

// Plugin.defaultLayer does real work these tests don't need: it dynamically
// imports the whole server module, invokes every built-in auth plugin, and -
// critically - calls `config.waitForDependencies()` for any `plugin_origins`
// found in config (real npm dependency resolution/verification against
// whatever redcode.json the machine running the test happens to have,
// including a real global ~/.redcode config). That call has only a 15s
// internal timeout, and was a dominant source of this file's flakiness: on a
// machine with real plugins configured globally, building ToolRegistry's
// layer could silently stall for several seconds per test, right at the edge
// of bun:test's default 5000ms timeout. None of the built-in auth plugins
// register `tool` hooks, so a no-op Plugin.Service costs these tests nothing.
const noopPluginLayer = Layer.succeed(
  Plugin.Service,
  Plugin.Service.of({
    init: () => Effect.void,
    trigger: ((_name: unknown, _input: unknown, output: unknown) =>
      Effect.succeed(output)) as Plugin.Interface["trigger"],
    list: () => Effect.succeed([]),
  }),
)

// Mirrors ToolRegistry.defaultLayer's composition (see src/tool/registry.ts)
// with the real Plugin.defaultLayer swapped for the no-op above.
const toolRegistryLayer = ToolRegistry.layer.pipe(
  Layer.provide(Config.defaultLayer),
  Layer.provide(noopPluginLayer),
  Layer.provide(Question.defaultLayer),
  Layer.provide(Todo.defaultLayer),
  Layer.provide(Skill.defaultLayer),
  Layer.provide(Agent.defaultLayer),
  Layer.provide(Layer.mergeAll(Session.defaultLayer, Companion.defaultLayer)),
  Layer.provide(Layer.mergeAll(SessionStatus.defaultLayer, BackgroundJob.defaultLayer, BackgroundCancel.defaultLayer)),
  Layer.provide(Provider.defaultLayer),
  Layer.provide(Layer.mergeAll(Git.defaultLayer, RepositoryCache.defaultLayer)),
  Layer.provide(Reference.defaultLayer),
  Layer.provide(LSP.defaultLayer),
  Layer.provide(Instruction.defaultLayer),
  Layer.provide(AppFileSystem.defaultLayer),
  Layer.provide(Bus.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(Format.defaultLayer),
  Layer.provide(CrossSpawnSpawner.defaultLayer),
  Layer.provide(Layer.mergeAll(Ripgrep.defaultLayer, Truncate.defaultLayer, Snippet.defaultLayer)),
  Layer.provide(RuntimeFlags.defaultLayer),
)

const layer = (flags: Partial<RuntimeFlags.Info> = {}) =>
  Layer.mergeAll(
    noopPluginLayer,
    Agent.defaultLayer,
    BackgroundCancel.defaultLayer,
    BackgroundJob.defaultLayer,
    Bus.defaultLayer,
    Config.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Session.defaultLayer,
    SessionRunState.defaultLayer,
    SessionStatus.defaultLayer,
    Truncate.defaultLayer,
    toolRegistryLayer,
    RuntimeFlags.layer(flags),
  )

const it = testEffect(layer())
const explore = testEffect(Layer.mergeAll(layer(), Storage.defaultLayer))
const background = testEffect(Layer.mergeAll(layer({ experimentalBackgroundSubagents: true }), Storage.defaultLayer))
// Description-content tests below assert on the task tool's subagent listing, not on
// background mode — pin the flag off so they don't pay task_status's extra registry
// init cost (was pushing them past the default per-test timeout once background mode
// became the default, see effect/runtime-flags.ts).
const noBackground = testEffect(layer({ experimentalBackgroundSubagents: false }))

function defer<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const seed = Effect.fn("TaskToolTest.seed")(function* (title = "Pinned") {
  const session = yield* Session.Service
  const chat = yield* session.create({ title })
  const user = yield* session.updateMessage({
    id: MessageID.ascending(),
    role: "user",
    sessionID: chat.id,
    agent: "build",
    model: ref,
    time: { created: Date.now() },
  })
  const assistant: MessageV2.Assistant = {
    id: MessageID.ascending(),
    role: "assistant",
    parentID: user.id,
    sessionID: chat.id,
    mode: "build",
    agent: "build",
    cost: 0,
    path: { cwd: "/tmp", root: "/tmp" },
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
    modelID: ref.modelID,
    providerID: ref.providerID,
    time: { created: Date.now() },
  }
  yield* session.updateMessage(assistant)
  return { chat, assistant }
})

it.instance("nested tasks keep the original goal and cannot debit a replacement goal", () =>
  Effect.gen(function* () {
    const { chat, assistant } = yield* seed()
    const service = yield* Effect.provide(Goal.Service, Goal.defaultLayer)
    yield* service.set({ sessionID: chat.id, text: "first" })
    const first = TaskOrigin.capture(chat.id, assistant.parentID, 10)
    const child = SessionID.make("ses_nested")
    const nested = TaskOrigin.capture(child, MessageID.ascending(), 999, { ...first, child })
    expect(nested).toEqual(first)
    TaskOrigin.charge(nested, 6)
    expect(TaskOrigin.blocked(first)).toBeUndefined()
    TaskOrigin.charge(first, 4)
    expect(TaskOrigin.blocked(nested)).toContain("exhausted")
    yield* service.set({ sessionID: chat.id, text: "replacement" })
    TaskOrigin.charge(nested, 4)
    expect(TaskOrigin.blocked(nested)).toContain("no longer active")
    expect((yield* service.get(chat.id))?.tokens_used).toBe(0)
  }),
)

function stubOps(opts?: { onPrompt?: (input: SessionPrompt.PromptInput) => void; text?: string }): TaskPromptOps {
  return {
    cancel: () => Effect.void,
    resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
    prompt: (input) =>
      Effect.sync(() => {
        opts?.onPrompt?.(input)
        return reply(input, opts?.text ?? "done")
      }),
    loop: (input) => Effect.succeed(reply({ sessionID: input.sessionID, parts: [] }, opts?.text ?? "done")),
    runIsolated: (input, run) =>
      Effect.map(run, (result) => ({ worktree: { name: input.name, directory: input.name }, result })),
  }
}

function reply(input: SessionPrompt.PromptInput, text: string): MessageV2.WithParts {
  const id = MessageID.ascending()
  return {
    info: {
      id,
      role: "assistant",
      parentID: input.messageID ?? MessageID.ascending(),
      sessionID: input.sessionID,
      mode: input.agent ?? "general",
      agent: input.agent ?? "general",
      cost: 0,
      path: { cwd: "/tmp", root: "/tmp" },
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
      modelID: input.model?.modelID ?? ref.modelID,
      providerID: input.model?.providerID ?? ref.providerID,
      time: { created: Date.now() },
      finish: "stop",
    },
    parts: [
      {
        id: PartID.ascending(),
        messageID: id,
        sessionID: input.sessionID,
        type: "text",
        text,
      },
    ],
  }
}

const subagentMd = (name: string) => `---\ndescription: ${name} agent\nmode: subagent\n---\n\n${name} agent prompt\n`
// 260828 cc 收口第 6 步：新角色只能由 agent/*.md 定义，jsonc 的 agent.<name> 只能覆写已有的。
const SUBAGENT_FILES = {
  ".redcode/agent/zebra.md": subagentMd("Zebra"),
  ".redcode/agent/alpha.md": subagentMd("Alpha"),
}

// 260909 Red 旧配置字段仍能被读取但不再控制子代理生命周期；这条用 1ms 旧超时跑一个
// 20ms prompt，专门锁住“正常完成，不 cancel、不换模型”的行为。
const RETIRED_TIMEOUT_AGENT_FILES = {
  ".redcode/agent/slow.md": `---
description: Slow agent
mode: subagent
model: test/test
timeout_ms: 1
fallback_model: test/backup
---

Slow agent prompt
`,
}

describe("tool.task", () => {
  noBackground.instance(
    "description sorts subagents by name and is stable across calls",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("redmind")
        if (!build) throw new Error("redmind not found")
        const registry = yield* ToolRegistry.Service
        const get = Effect.fnUntraced(function* () {
          const tools = yield* registry.tools({ ...ref, agent: build })
          return tools.find((tool) => tool.id === TaskTool.id)?.description ?? ""
        })
        const first = yield* get()
        const second = yield* get()

        expect(first).toBe(second)

        // 260828 cc 工种只剩 explore / execute；按名字排序后是 alpha < execute < explore < zebra
        const alpha = first.indexOf("- alpha: Alpha agent")
        const execute = first.indexOf("- execute:")
        const explore = first.indexOf("- explore:")
        const zebra = first.indexOf("- zebra: Zebra agent")

        expect(alpha).toBeGreaterThan(-1)
        expect(execute).toBeGreaterThan(alpha)
        expect(explore).toBeGreaterThan(execute)
        expect(zebra).toBeGreaterThan(explore)
        // 阴性对照：合并掉的老名字不进 describeTask 清单
        for (const gone of ["- general:", "- advise:", "- architect:", "- reviewer:"]) {
          expect(first.indexOf(gone)).toBe(-1)
        }
      }),
    {
      files: SUBAGENT_FILES,
    },
  )

  noBackground.instance(
    "description hides denied subagents for the caller",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const build = yield* agent.get("redmind")
        if (!build) throw new Error("redmind not found")
        const registry = yield* ToolRegistry.Service
        const description =
          (yield* registry.tools({ ...ref, agent: build })).find((tool) => tool.id === TaskTool.id)?.description ?? ""

        expect(description).toContain("- alpha: Alpha agent")
        expect(description).not.toContain("- zebra: Zebra agent")
      }),
    {
      config: {
        permission: {
          task: {
            "*": "allow",
            zebra: "deny",
          },
        },
      },
      files: SUBAGENT_FILES,
    },
  )

  noBackground.instance(
    "only advertises configured tiers for allowed roles and accepts model_tier without background mode",
    () =>
      Effect.gen(function* () {
        const agent = yield* Agent.Service
        const caller = (yield* agent.get("redmind"))!
        const registry = yield* ToolRegistry.Service
        const task = (yield* registry.tools({ ...ref, agent: caller })).find((tool) => tool.id === TaskTool.id)!
        expect(task.description).toContain("light=fast/luna (default), strong=deep/terra")
        expect(task.description).toMatch(/Prefer light .*even across modules\. Consider strong .*hard problem/)
        expect(task.description).not.toContain("architecture analysis")
        expect(task.description).not.toContain("private/hidden")
        expect(JSON.stringify(task.jsonSchema ?? ToolJsonSchema.fromSchema(task.parameters))).toContain("model_tier")
      }),
    {
      config: {
        subagent_models: {
          execute: { light: "fast/luna", strong: "deep/terra" },
          explore: { light: "private/hidden", strong: "private/other" },
        },
        permission: { task: { "*": "allow", explore: "deny" } },
      },
    },
  )

  for (const scenario of ["light", "strong", "quota", "after-output", "ordinary-429", "shared-provider"] as const) {
    it.instance(`chooses subagent models safely: ${scenario}`, () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const def = yield* (yield* TaskTool).init()
        const calls: Array<[string, string | undefined]> = []
        const ops = stubOps()
        ops.prompt = (input) => Effect.gen(function* () {
          const dispatch = yield* TaskOrigin.Active
          expect(dispatch).toMatchObject({ rootSessionID: chat.id, child: input.sessionID, rootTurnID: assistant.parentID })
          calls.push([`${input.model?.providerID}/${input.model?.modelID}`, input.variant])
          const response = reply(input, "done")
          if (calls.length > 1 || scenario === "light" || scenario === "strong") return response
          if (response.info.role !== "assistant") throw new Error("expected assistant")
          return {
            info: {
              ...response.info,
              error: new MessageV2.APIError({
                message: "request failed",
                statusCode: 429,
                isRetryable: scenario === "ordinary-429",
                responseBody: JSON.stringify({ error: { code: scenario === "ordinary-429" ? "rate_limit_exceeded" : "insufficient_quota" } }),
              }).toObject(),
            },
            parts: scenario === "after-output" ? response.parts : scenario === "quota" ? [{
              id: PartID.ascending(), sessionID: input.sessionID, messageID: response.info.id, type: "step-start",
            }] : [],
          }
        })
        const exit = yield* Effect.exit(def.execute(
          {
            description: "dispatch tier test",
            prompt: "check how this model is selected",
            subagent_type: "execute",
            ...(scenario === "strong" ? { model_tier: "strong" as const } : {}),
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps: ops },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        ))
        expect(calls).toEqual(
          scenario === "strong" ? [["deep/terra", "default"]] :
          scenario === "quota" ? [["fast/luna", "low"], ["deep/terra", "default"]] :
          [["fast/luna", scenario === "light" ? undefined : "low"]],
        )
        if (scenario === "quota" && Exit.isSuccess(exit)) {
          expect(exit.value.output).toContain("initial model quota exhausted")
          expect(exit.value.metadata.model.modelID).toBe(ModelID.make("terra"))
          expect(exit.value.metadata.dispatch).toMatchObject({ rootSessionID: chat.id, rootTurnID: assistant.parentID })
        }
        expect(Exit.isSuccess(exit)).toBe(scenario === "light" || scenario === "strong" || scenario === "quota")
      }),
      {
        config: {
          subagent_models: {
            execute: {
              light: "fast/luna",
              strong: scenario === "shared-provider" ? "fast/terra" : "deep/terra",
              ...(scenario === "light" ? {} : { light_variant: "low", strong_variant: "default" }),
            },
          },
        },
      },
    )
  }

  it.live("sends tier variants to the provider and persists them for task continuation", () =>
    provideTmpdirServer(
      ({ llm }) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const prompt = yield* SessionPrompt.Service
          const { chat, assistant } = yield* seed()
          const def = yield* (yield* TaskTool).init()
          const dispatch = (params: { model_tier?: "light" | "strong"; task_id?: SessionID }) =>
            def.execute(
              { description: "Check model effort", prompt: "Report the result.", subagent_type: "execute", ...params },
              {
                sessionID: chat.id,
                messageID: assistant.id,
                agent: "build",
                abort: new AbortController().signal,
                extra: {
                  promptOps: {
                    ...stubOps(),
                    prompt: (input) => prompt.prompt(input).pipe(Effect.orDie),
                  } satisfies TaskPromptOps,
                },
                messages: [],
                metadata: () => Effect.void,
                ask: () => Effect.void,
              },
            )

          const ids = []
          for (const model_tier of ["light", "strong"] as const) {
            yield* llm.text("Done.")
            const task = yield* dispatch({ model_tier })
            const id = task.metadata.sessionId
            ids.push(id)
            const variant = model_tier === "light" ? "low" : "default"
            expect((yield* sessions.get(id)).model?.variant).toBe(variant)
            const user = (yield* sessions.messages({ sessionID: id })).find((item) => item.info.role === "user")
            expect(user?.info.role === "user" && user.info.model.variant).toBe(variant)
          }
          for (const task_id of ids) {
            yield* llm.text("Continued.")
            yield* dispatch({ task_id })
          }
          const requests = yield* llm.inputs
          expect(requests.map((input) => input.reasoning_effort ?? input.reasoningEffort)).toEqual([
            "low", undefined, "low", undefined,
          ])
        }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
      {
        config: (url) => ({
          compaction: { auto: false },
          agent: { execute: { model: "test/test-model", variant: "high" } },
          subagent_models: {
            execute: { light: "test/test-model", strong: "test/test-model", light_variant: "low", strong_variant: "default" },
          },
          provider: {
            test: {
              npm: "@ai-sdk/openai-compatible",
              options: { apiKey: "test-key", baseURL: url },
              models: {
                "test-model": {
                  name: "Test model",
                  reasoning: true,
                  limit: { context: 100_000, output: 10_000 },
                  variants: { low: { reasoningEffort: "low" }, high: { reasoningEffort: "high" } },
                },
              },
            },
          },
        }),
      },
    ).pipe(Effect.provide(TestLLMServer.layer)),
  )

  it.instance("execute resumes an existing task session from task_id", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      let seen: SessionPrompt.PromptInput | undefined
      const promptOps = stubOps({ text: "resumed", onPrompt: (input) => (seen = input) })
      const context = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const initial = yield* def.execute(
        { description: "inspect bug", prompt: "start the investigation", subagent_type: "general" },
        context,
      )
      const child = yield* sessions.get(SessionID.make(initial.metadata.sessionId))
      expect(child.agent).toBe("execute")
      const assignment = yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: child.id,
        agent: "general",
        model: { ...ref, variant: "low" },
        time: { created: Date.now() },
      })
      // Older child sessions can have a model in history only, with no tier configuration left.
      const used = { providerID: ProviderID.make("backup"), modelID: ModelID.make("previous") }
      yield* sessions.updateMessage({
        ...assistant,
        ...used,
        id: MessageID.ascending(),
        sessionID: child.id,
        parentID: assignment.id,
      })

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "execute",
          task_id: child.id,
        },
        context,
      )

      const kids = yield* sessions.children(chat.id)
      expect(kids).toHaveLength(1)
      expect(kids[0]?.id).toBe(child.id)
      expect(result.metadata.sessionId).toBe(child.id)
      expect(result.output).toContain(`task_id: ${child.id}`)
      expect(seen?.sessionID).toBe(child.id)
      expect(seen?.model).toEqual(used)
      expect(seen?.variant).toBeUndefined()

      yield* sessions.updateMessage({
        ...assistant,
        ...used,
        id: MessageID.ascending(),
        sessionID: child.id,
        parentID: assignment.id,
        variant: "high",
      })
      yield* def.execute(
        { description: "continue", prompt: "use the previous model", subagent_type: "execute", task_id: child.id },
        context,
      )
      expect(seen?.model).toEqual(used)
      expect(seen?.variant).toBe("high")

      for (const variant of ["high", "default", undefined]) {
        const saved = yield* sessions.create({
          parentID: chat.id,
          agent: "execute",
          permission: child.permission,
          model: { id: used.modelID, providerID: used.providerID, variant: variant ?? "default" },
        })
        yield* sessions.updateMessage({
          ...assignment,
          id: MessageID.ascending(),
          sessionID: saved.id,
          model: { ...used, variant },
        })
        yield* def.execute(
          { description: "continue", prompt: "use the saved model", subagent_type: "execute", task_id: saved.id },
          context,
        )
        expect(seen?.sessionID).toBe(saved.id)
        expect(seen?.model).toEqual(used)
        expect(seen?.variant).toBe(variant)
      }
    }),
    { config: { subagent_models: { execute: { light: "fast/luna", strong: "deep/terra", light_variant: "low" } } } },
  )

  explore.instance("keeps the whole Explore result and projects the start and verdict through a legacy alias", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const storage = yield* Storage.Service
      const { chat, assistant } = yield* seed()
      const report = "source evidence\n" + "中".repeat(12_000) + "\nverification failed"
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const result = yield* def.execute(
        {
          description: "inspect provider",
          prompt: "inspect the provider resolution path",
          subagent_type: "scout",
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps: stubOps({ text: report }), bypassAgentCheck: true },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const child = (yield* sessions.children(chat.id))[0]
      if (!child) throw new Error("Explore child was not created")
      const record = yield* storage.read<{ result?: { status: string; summary: string; toolCalls?: number } }>([
        "task-runtime",
        String(child.id),
      ])
      expect(record.result?.status).toBe("ready_for_review")
      expect(record.result?.summary).toBe(report)
      expect(record.result?.toolCalls).toBeUndefined()
      // 261108 Red 输出契约跟 66a45fc2 后的形状：status 字样不再进 output，
      // 改为 task_id 续接提示 + <task_result> 摘要块；语义由上面 record 三断言钉住
      expect(result.output).toContain("task_id:")
      expect(result.output).toContain("<task_result>")
      expect(result.output).toContain("source evidence")
      expect(result.output).toContain("verification failed")
      expect(result.output).toContain(`open child session ${child.id}`)
    }),
  )

  for (const parentDenied of [false, true]) {
    explore.instance(
      `Explore canonical capabilities reach session tools${parentDenied ? " without overriding parent denial" : ""}`,
      () =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const storage = yield* Storage.Service
          const agents = yield* Agent.Service
          const { chat, assistant } = yield* seed()
          if (parentDenied) {
            yield* sessions.setPermission({
              sessionID: chat.id,
              permission: [{ permission: "bash", pattern: "*", action: "deny" }],
            })
          }
          const def = yield* (yield* TaskTool).init()
          const promptOps = stubOps()
          yield* def.execute(
            { description: "inspect git", prompt: "inspect repository identity", subagent_type: "explore" },
            {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { promptOps, bypassAgentCheck: true },
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            },
          )
          const child = (yield* sessions.children(chat.id))[0]
          const agent = yield* agents.get("explore")
          if (!child || !agent) throw new Error("Explore child was not created")
          const key = ["task-runtime", String(child.id)]
          const record = yield* storage.read<ChildTaskRecord>(key)
          expect(record.capabilities).toEqual(["read", "search", "shell"])

          const model: Provider.Model = {
            id: ref.modelID,
            providerID: ref.providerID,
            name: "Test",
            api: { id: ref.modelID, url: "", npm: "@ai-sdk/anthropic" },
            capabilities: {
              temperature: true,
              reasoning: false,
              attachment: false,
              toolcall: true,
              interleaved: false,
              input: { text: true, audio: false, image: false, video: false, pdf: false },
              output: { text: true, audio: false, image: false, video: false, pdf: false },
            },
            cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
            limit: { context: 100_000, output: 32_000 },
            status: "active",
            options: {},
            headers: {},
            release_date: "",
          }
          const runBash = Effect.fnUntraced(
            function* () {
              const tools = yield* SessionTools.resolve({
                agent,
                model,
                session: child,
                processor: {
                  message: assistant,
                  updateToolCall: () => Effect.succeed(undefined),
                  completeToolCall: () => Effect.void,
                  guardToolCall: () => Effect.void,
                },
                bypassAgentCheck: false,
                messages: [],
                promptOps,
                goal: {} as Goal.Interface,
              })
              const execute = tools.bash?.execute
              if (!execute) throw new Error("Bash tool was not resolved")
              return yield* Effect.promise(async () =>
                execute(
                  { command: "git rev-parse --show-toplevel", description: "Inspect repository identity" },
                  { toolCallId: "git-query", abortSignal: new AbortController().signal, messages: [], context: {} },
                ),
              )
            },
            Effect.provide(
              Layer.mergeAll(
                Permission.defaultLayer,
                Layer.mock(MCP.Service)({
                  clients: () => Effect.succeed({}),
                  tools: () => Effect.succeed({}),
                }),
              ),
            ),
          )
          if (parentDenied) {
            const exit = yield* runBash().pipe(Effect.exit)
            expect(Exit.isFailure(exit)).toBe(true)
            if (Exit.isFailure(exit)) expect(Cause.squash(exit.cause)).toBeInstanceOf(Permission.DeniedError)
            return
          }
          expect(yield* runBash()).toMatchObject({ metadata: { exit: 0 } })
          // 261017 Red 旧记录仍收紧权限；记录缺失才回落 profile，不迁移旧任务。
          yield* storage.update<ChildTaskRecord>(key, (record) => {
            record.capabilities = ["read", "search"]
          })
          expect(yield* runBash()).toMatchObject({ metadata: { blocked: true, capability: "child-record" } })
          yield* storage.remove(key)
          expect(yield* runBash()).toMatchObject({ metadata: { exit: 0 } })
        }),
      { git: true },
    )
  }

  it.instance("execute asks by default and skips checks when bypassed", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const calls: unknown[] = []
      const promptOps = stubOps()

      const exec = (extra?: Record<string, any>) =>
        def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps, ...extra },
            messages: [],
            metadata: () => Effect.void,
            ask: (input) =>
              Effect.sync(() => {
                calls.push(input)
              }),
          },
        )

      yield* exec()
      yield* exec({ bypassAgentCheck: true })

      expect(calls).toHaveLength(1)
      expect(calls[0]).toEqual({
        permission: "task",
        patterns: ["execute"],
        always: ["*"],
        metadata: {
          description: "inspect bug",
          subagent_type: "execute",
        },
      })
    }),
  )

  it.instance("execute cancels child session when abort signal fires", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const ready = defer<SessionPrompt.PromptInput>()
      const cancelled = defer<SessionID>()
      const abort = new AbortController()
      const promptOps: TaskPromptOps = {
        cancel: (sessionID) =>
          Effect.sync(() => {
            cancelled.resolve(sessionID)
          }),
        resolvePromptParts: (template) => Effect.succeed([{ type: "text" as const, text: template }]),
        prompt: (input) =>
          Effect.promise(() => {
            ready.resolve(input)
            return cancelled.promise
          }).pipe(Effect.as(reply(input, "cancelled"))),
        loop: (input) => Effect.succeed(reply({ sessionID: input.sessionID, parts: [] }, "done")),
        runIsolated: (input, run) =>
          Effect.map(run, (result) => ({ worktree: { name: input.name, directory: input.name }, result })),
      }

      const fiber = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: abort.signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.forkChild)

      const input = yield* Effect.promise(() => ready.promise)
      abort.abort()
      expect(yield* Effect.promise(() => cancelled.promise)).toBe(input.sessionID)

      const exit = yield* Fiber.await(fiber)
      expect(Exit.isSuccess(exit)).toBe(true)
    }),
  )

  explore.instance("foreground cancel persists partial subagent findings", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const storage = yield* Storage.Service
      const { chat, assistant } = yield* seed()
      const def = yield* (yield* TaskTool).init()
      const started = defer<SessionID>()
      const promptOps: TaskPromptOps = {
        ...stubOps(),
        prompt: (input) =>
          Effect.gen(function* () {
            const message = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              role: "assistant",
              parentID: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              mode: "build",
              agent: input.agent ?? "explore",
              cost: 0,
              path: { cwd: "/tmp", root: "/tmp" },
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
              modelID: ref.modelID,
              providerID: ref.providerID,
              time: { created: Date.now() },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              sessionID: input.sessionID,
              messageID: message.id,
              type: "text",
              text: "Foreground partial finding before cancellation.",
            })
            started.resolve(input.sessionID)
            return yield* Effect.never
          }),
        loop: () => Effect.never,
      }
      const fiber = yield* def
        .execute(
          { description: "explore cancel", prompt: "look into usage", subagent_type: "explore" },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.forkChild)
      const childID = yield* Effect.promise(() => started.promise)
      yield* Fiber.interrupt(fiber)
      const record = yield* storage.read<ChildTaskRecord>(["task-runtime", String(childID)])
      expect(record.result?.status).toBe("cancelled")
      expect(record.result?.summary).toContain("Partial findings from the cancelled subagent")
      expect(record.result?.summary).toContain("Foreground partial finding before cancellation.")
    }),
  )

  it.instance("execute rejects unavailable tasks, different workers and changed permissions", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const context = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps: stubOps() },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const task = { description: "inspect bug", prompt: "look into the cache key path", subagent_type: "general" }
      const root = yield* sessions.create()
      const child = yield* def.execute(task, context)
      const childID = SessionID.make(child.metadata.sessionId)
      yield* sessions.updateMessage({
        id: MessageID.ascending(),
        role: "user",
        sessionID: childID,
        agent: "reviewer",
        model: ref,
        time: { created: Date.now() },
      })
      for (const task_id of ["", "ses_missing", root.id, childID]) {
        const exit = yield* def.execute({ ...task, task_id }, context).pipe(Effect.exit)
        expect(Exit.isFailure(exit)).toBe(true)
      }
      const current = yield* def.execute(task, context)
      yield* sessions.setPermission({
        sessionID: chat.id,
        permission: [{ permission: "edit", pattern: "*", action: "deny" }],
      })
      const changed = yield* def.execute({ ...task, task_id: current.metadata.sessionId }, context).pipe(Effect.exit)
      expect(Exit.isFailure(changed) && Cause.pretty(changed.cause)).toContain("Task permissions have changed")
      expect((yield* sessions.children(chat.id)).map((item) => item.id).sort()).toEqual(
        [childID, current.metadata.sessionId].sort(),
      )
    }),
  )

  it.instance(
    "does not impose a lifetime timeout on a subagent",
    () =>
      Effect.gen(function* () {
        const { chat, assistant } = yield* seed()
        const tool = yield* TaskTool
        const def = yield* tool.init()
        let cancelCount = 0
        const promptOps: TaskPromptOps = {
          ...stubOps(),
          cancel: () =>
            Effect.sync(() => {
              cancelCount++
            }),
          prompt: (input) =>
            Effect.gen(function* () {
              yield* Effect.sleep("20 millis")
              return reply(input, "finished")
            }),
        }

        const result = yield* def.execute(
          {
            description: "slow task",
            prompt: "finish the slow task",
            subagent_type: "slow",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        expect(result.output).toContain("finished")
        expect(cancelCount).toBe(0)
      }),
    { files: RETIRED_TIMEOUT_AGENT_FILES },
  )

  it.instance(
    "execute shapes child permissions for task, todowrite, and primary tools",
    () =>
      Effect.gen(function* () {
        const sessions = yield* Session.Service
        const { chat, assistant } = yield* seed()
        const tool = yield* TaskTool
        const def = yield* tool.init()
        let seen: SessionPrompt.PromptInput | undefined
        const promptOps = stubOps({ onPrompt: (input) => (seen = input) })

        const result = yield* def.execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "permission-worker",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )

        const child = yield* sessions.get(result.metadata.sessionId)
        expect(child.parentID).toBe(chat.id)
        expect(child.permission).toEqual([
          {
            permission: "todowrite",
            pattern: "*",
            action: "deny",
          },
          {
            permission: "bash",
            pattern: "*",
            action: "allow",
          },
          {
            permission: "read",
            pattern: "*",
            action: "allow",
          },
        ])
        expect(seen?.tools).toEqual({
          todowrite: false,
          bash: false,
          read: false,
        })
      }),
    {
      files: { ".redcode/agent/permission-worker.md": subagentMd("Permission Worker") },
      config: {
        agent: {
          "permission-worker": {
            mode: "subagent",
            permission: {
              task: "allow",
            },
          },
        },
        experimental: {
          primary_tools: ["bash", "read"],
        },
      },
    },
  )

  noBackground.instance("rejects background execution when the experiment is disabled", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const exit = yield* def
        .execute(
          {
            description: "inspect bug",
            prompt: "look into the cache key path",
            subagent_type: "general",
            background: true,
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps: stubOps() },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
    }),
  )

  // 261113 Red 父子结果：子代理流内 n-gram 命中后 prompt 把停止原因落成 TextLoopStoppedError
  // （而不是停在 completed），task 必须把它当失败传播给父代理。
  noBackground.instance("reports a subagent text-loop stop as a failure", () =>
    Effect.gen(function* () {
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()
      const promptOps: TaskPromptOps = {
        ...stubOps(),
        prompt: (input) => {
          const child = reply(input, "重复片段")
          return Effect.succeed({
            ...child,
            info: {
              ...(child.info as MessageV2.Assistant),
              error: new MessageV2.TextLoopStoppedError({ message: "模型输出陷入重复循环，已停止本轮生成" }).toObject(),
            },
          })
        },
      }
      const exit = yield* def
        .execute(
          {
            description: "repeat loop",
            prompt: "repeat the same text",
            subagent_type: "general",
          },
          {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          },
        )
        .pipe(Effect.exit)

      expect(Exit.isFailure(exit)).toBe(true)
      if (Exit.isFailure(exit)) {
        const error = Cause.squash(exit.cause)
        expect(error).toBeInstanceOf(Error)
        expect(String(error)).toContain("执行失败")
        expect(String(error)).toContain("模型输出陷入重复循环")
      }
    }),
  )

  background.instance("execute launches background tasks without waiting for completion", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const job = yield* jobs.get(result.metadata.sessionId)
      expect(result.metadata.background).toBe(true)
      expect(result.output).toContain("state: running")
      expect(job?.status).toBe("running")
    }),
  )

  background.instance(
    "a quota fallback updates the running background job to the actual model",
    () =>
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const { chat, assistant } = yield* seed()
        const def = yield* (yield* TaskTool).init()
         const entered = yield* Deferred.make<void>()
         const proceed = yield* Deferred.make<void>()
         const variants: Array<string | undefined> = []
        const ops = stubOps()
        ops.prompt = (input) => Effect.gen(function* () {
           const response = reply(input, "done")
           if (input.noReply) return response
           variants.push(input.variant)
          if (input.model?.providerID === "fast") {
            if (response.info.role !== "assistant") throw new Error("expected assistant")
            return {
              info: {
                ...response.info,
                error: new MessageV2.APIError({
                  message: "exhausted",
                  statusCode: 429,
                  isRetryable: false,
                  responseBody: '{"error":{"type":"usage_limit_reached"}}',
                }).toObject(),
              },
              parts: [],
            }
          }
          yield* Deferred.succeed(entered, undefined)
          yield* Deferred.await(proceed)
          return response
        })
        const dispatch = yield* def.execute(
          { subagent_type: "execute", description: "verify fallback", prompt: "brief check", background: true },
          {
            sessionID: chat.id, messageID: assistant.id, agent: "build",
            abort: new AbortController().signal, extra: { promptOps: ops }, messages: [],
            metadata: () => Effect.void, ask: () => Effect.void,
          },
        )
         yield* Deferred.await(entered)
         expect(variants).toEqual(["low", "high"])
        const job = yield* jobs.get(dispatch.metadata.sessionId)
        expect(job?.status).toBe("running")
        expect(job?.metadata?.model).toEqual({ providerID: "deep", modelID: "terra" })
        expect(job?.metadata?.modelFallback).toBe("quota_exhausted")
        yield* Deferred.succeed(proceed, undefined)
        const done = yield* jobs.wait({ id: dispatch.metadata.sessionId, timeout: 1000 })
        expect(done.info?.output).toContain("initial model quota exhausted")
      }),
    {
      config: {
        subagent_models: { execute: { light: "fast/luna", strong: "deep/terra", light_variant: "low", strong_variant: "high" } },
      },
    },
  )

  background.effect("background wake-ups bound each batch and require an independently confirmed poll result", () =>
    Effect.gen(function* () {
      const task = new TaskDependencies(SessionID.make("ses_receipt_budget"))
      task.pending.set("polled", Effect.succeed("exit 0"))
      task.polled.set("polled", "exit 0")
      task.pending.set("unconfirmed", Effect.succeed("exit unknown"))
      task.polled.set("unconfirmed", "exit 0")
      for (let i = 0; i < 16; i++) task.pending.set(String(i), Effect.succeed("x".repeat(1000)))
      const first = yield* task.collect
      expect(first).toContain("exit unknown")
      expect(first).not.toContain("exit 0")
      expect(Buffer.byteLength(first ?? "")).toBeLessThan(1800)
      expect(task.pending.size).toBe(1)
      expect(yield* task.collect).toContain("x".repeat(96))
      expect(yield* task.collect).toBeUndefined()
    }),
  )

  background.instance(
    "a nested job wakes its parked parent once, after delivering the nested result",
    () =>
      Effect.gen(function* () {
        const jobs = yield* BackgroundJob.Service
        const sessions = yield* Session.Service
        const { chat, assistant } = yield* seed()
        const def = yield* (yield* TaskTool).init()
        const release = yield* Deferred.make<void>()
        const delivered: string[] = []
        const params = { description: "check", prompt: "report results", subagent_type: "execute", background: true }
        const context = {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        }
        const ops: TaskPromptOps = {
          ...stubOps(),
          prompt: (input) =>
            Effect.gen(function* () {
              if (input.noReply) {
                delivered.push(JSON.stringify(input.parts))
                return reply(input, "received")
              }
              if (input.parts.some((p) => p.type === "text" && p.metadata?.task_background)) {
                expect(delivered).toHaveLength(1)
                expect(delivered[0]).toContain("nested result")
                return reply(input, "reviewed")
              }
              const child = { ...assistant, sessionID: input.sessionID, id: MessageID.ascending() }
              yield* sessions.updateMessage(child)
              const nested: TaskPromptOps = {
                ...ops,
                prompt: (prompt) =>
                  prompt.noReply
                    ? ops.prompt(prompt)
                    : Deferred.await(release).pipe(Effect.as(reply(prompt, "nested result"))),
              }
              yield* def
                .execute(params, {
                  ...context,
                  sessionID: input.sessionID,
                  messageID: child.id,
                  extra: { promptOps: nested },
                })
                .pipe(Effect.orDie)
              return reply(input, "not done")
            }).pipe(Effect.orDie),
        }
        const task = yield* def.execute(params, { ...context, extra: { promptOps: ops } })
        const id = task.metadata.sessionId
        yield* pollWithTimeout(
          Effect.sync(() => (waitingForBackground(id) ? true : undefined)),
          "parent never parked",
        )
        expect(delivered).toEqual([])
        yield* Deferred.succeed(release, undefined)
        expect((yield* jobs.wait({ id, timeout: 3000 })).info?.output).toBe("reviewed")
        expect(delivered).toHaveLength(2)
        expect(delivered[1]).toContain("reviewed")
      }),
    { config: { subagent_depth: 2 } },
  )

  for (const scenario of ["steer and resume", "cancel", "persistent service"] as const) {
    background.live(`background task with real bash: ${scenario}`, () =>
      provideTmpdirServer(
        ({ dir, llm }) =>
          Effect.gen(function* () {
            const jobs = yield* BackgroundJob.Service
            const prompt = yield* SessionPrompt.Service
            const { chat, assistant } = yield* seed()
            const def = yield* (yield* TaskTool).init()
            const replies: string[] = []
            if (scenario === "steer and resume") {
              const goals = yield* Effect.provide(Goal.Service, Goal.defaultLayer)
              yield* goals.set({ sessionID: chat.id, text: "Check the build" })
            }
            const origin = TaskOrigin.capture(chat.id, assistant.parentID, Goal.DEFAULT_TOKEN_BUDGET)
            const ops: TaskPromptOps = {
              ...stubOps(),
              prompt: (input) =>
                input.noReply
                  ? Effect.sync(() => {
                      replies.push(JSON.stringify(input.parts))
                      return reply(input, "received")
                    })
                  : Effect.gen(function* () {
                      expect(yield* TaskOrigin.Active).toEqual({ ...origin, child: input.sessionID })
                      return yield* prompt.prompt(input).pipe(Effect.orDie)
                    }),
            }
            const context = {
              sessionID: chat.id,
              messageID: assistant.id,
              agent: "build",
              abort: new AbortController().signal,
              extra: { promptOps: ops },
              messages: [],
              metadata: () => Effect.void,
              ask: () => Effect.void,
            }
            yield* Effect.promise(() =>
              Bun.write(
                path.join(dir, "wait.mjs"),
                `
          const deadline = Date.now() + 15000
          while (!await Bun.file("release").exists() && Date.now() < deadline) await Bun.sleep(25)
          process.exit(await Bun.file("release").exists() ? 7 : 1)
        `,
              ),
            )
            yield* llm.tool("bash", {
              command: process.platform === "win32" ? "bun wait.mjs; exit $LASTEXITCODE" : "bun wait.mjs",
              shell: process.platform === "win32" ? "powershell" : "bash",
              background: true,
              description: "Launch background check",
              ...(scenario === "persistent service" ? { keep_alive_on_exit: true } : {}),
            })
            yield* llm.text("Started.")
            yield* llm.text("Still waiting.")
            yield* llm.text("The build failed with exit 7.")
            const result = yield* def.execute(
              { description: "Run build", prompt: "Report build results", subagent_type: "execute", background: true },
              context,
            )
            const task_id = result.metadata.sessionId
            const sessions = yield* Session.Service
            const waitFor = (text: string) =>
              pollWithTimeout(
                sessions
                  .messages({ sessionID: task_id })
                  .pipe(
                    Effect.map((history) =>
                      history.some(
                        (m) =>
                          m.info.role === "assistant" &&
                          m.info.finish &&
                          m.parts.some((p) => p.type === "text" && p.text === text),
                      )
                        ? true
                        : undefined,
                    ),
                  ),
                `Missing child reply: ${text}`,
                "10 seconds",
              )
            yield* waitFor("Started.")
            const owner = { sessionID: task_id, directory: dir }
            if (scenario === "persistent service") {
              const done = yield* jobs.wait({ id: task_id, timeout: 3000 })
              const active = ShellJobs.list(owner)
              yield* Effect.promise(() => Bun.write(path.join(dir, "release"), ""))
              yield* pollWithTimeout(
                Effect.sync(() => (ShellJobs.list(owner).includes("No active") ? true : undefined)),
                "service did not see its release file",
                "10 seconds",
              )
              expect(active).toContain("keep_alive_on_exit=true")
              expect(done.info?.output).toBe("Started.")
              expect(replies).toHaveLength(1)
              return
            }
            yield* pollWithTimeout(
              Effect.sync(() => (waitingForBackground(task_id) ? true : undefined)),
              "child did not park",
            )
            expect((yield* jobs.get(task_id))?.status).toBe("running")
            const status = yield* (yield* TaskStatusTool).init()
            expect((yield* status.execute({ task_id }, context)).output).toContain("Waiting for background work")
            if (scenario === "cancel") {
              expect(ShellJobs.list(owner)).toContain("keep_alive_on_exit=false")
              const cancelled = yield* status.execute({ task_id, cancel: true }, context)
              expect(cancelled.output).toContain("state: cancelled")
              expect(ShellJobs.list(owner)).toContain("No active")
              expect(replies).toEqual([])
              expect(yield* llm.inputs).toHaveLength(2)
              return
            }
            yield* status.execute({ task_id, message: "Include exit code" }, context)
            yield* waitFor("Still waiting.")
            expect(replies).toEqual([])
            yield* Effect.promise(() => Bun.write(path.join(dir, "release"), ""))
            const waited = yield* jobs.wait({ id: task_id, timeout: 10_000 })
            expect(waited.info?.output).toBe("The build failed with exit 7.")
            expect(replies).toHaveLength(1)
            const requests = yield* llm.inputs
            expect(requests).toHaveLength(4)
            expect(JSON.stringify(requests.at(-1)?.messages)).toContain("exit 7")
            const receipt = (yield* sessions.messages({ sessionID: task_id }))
              .flatMap((m) => m.parts)
              .find((p) => p.type === "text" && p.metadata?.task_background)
            if (receipt?.type !== "text") return yield* Effect.die("Missing wake-up")
            expect(receipt.metadata?.task_background).toEqual({
              version: 1,
              source: "background-exit",
              bytes: Buffer.byteLength(receipt.text),
            })
            expect(receipt.text).not.toContain("wait.mjs")
            expect(receipt.text).toContain("exit 7")
          }).pipe(Effect.provide(SessionPrompt.defaultLayer)),
        {
          config: (url) => ({
            permission: { bash: "allow" },
            compaction: { auto: false },
            agent: { execute: { model: "test/test-model" } },
            provider: {
              test: {
                npm: "@ai-sdk/openai-compatible",
                options: { apiKey: "test-key", baseURL: url },
                models: { "test-model": { name: "Test", limit: { context: 100_000, output: 10_000 } } },
              },
            },
          }),
        },
      ).pipe(Effect.provide(TestLLMServer.layer)),
    )
  }

  background.instance("background tasks complete through the background job service", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps: stubOps({ text: "background done" }) },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
      expect(waited.info?.output).toBe("background done")
    }),
  )

  for (const [subagent, outcome] of (["general", "explore"] as const).flatMap((subagent) =>
    (["success", "failure", "cancelled-delivery"] as const).map((outcome) => [subagent, outcome] as const),
  )) {
    const childFails = outcome === "failure"
    const cancelled = outcome === "cancelled-delivery"
    background.instance(
      cancelled
        ? `background result delivery cancellation stays cancelled without a failure warning (${subagent})`
        : `background result delivery failure is visible after child ${outcome} (${subagent})`,
      () =>
        Effect.gen(function* () {
          const jobs = yield* BackgroundJob.Service
          const bus = yield* Bus.Service
          const toasts = yield* bus.subscribe(TuiEvent.ToastShow)
          const { chat, assistant } = yield* seed()
          const def = yield* (yield* TaskTool).init()
          let writes = 0
          let childRuns = 0
          let resumes = 0
          const promptOps: TaskPromptOps = {
            ...stubOps(),
            prompt: (input) => {
              if (input.noReply)
                return Effect.gen(function* () {
                  writes++
                  if (cancelled) return yield* Effect.interrupt
                  return yield* Effect.die(new Error("injected parent write failure"))
                })
              childRuns++
              return childFails
                ? Effect.die(new Error("child execution failed"))
                : Effect.succeed(reply(input, "recoverable child result"))
            },
            loop: () =>
              Effect.sync(() => {
                resumes++
                return reply({ sessionID: chat.id, parts: [] }, "unexpected continuation")
              }),
          }
          const context = {
            sessionID: chat.id,
            messageID: assistant.id,
            agent: "build",
            abort: new AbortController().signal,
            extra: { promptOps },
            messages: [],
            metadata: () => Effect.void,
            ask: () => Effect.void,
          }
          const result = yield* def.execute(
            {
              description: "inspect delivery",
              prompt: "return evidence",
              subagent_type: subagent,
              background: true,
            },
            context,
          )
          const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
          expect(waited.timedOut).toBe(false)
          if (!cancelled) expect(waited.info?.error).toBe(childFails ? "child execution failed" : undefined)
          expect(waited.info?.status).toBe(cancelled ? "cancelled" : childFails ? "error" : "completed")
          const status = yield* (yield* TaskStatusTool).init()
          const inspected = yield* status.execute({ task_id: result.metadata.sessionId, wait: false }, context)
          if (!cancelled)
            expect(inspected.output).toContain(childFails ? "child execution failed" : "recoverable child result")
          expect(writes).toBe(1)
          expect(childRuns).toBe(1)
          expect(resumes).toBe(0)
          if (subagent === "explore") {
            const record = yield* (yield* Storage.Service).read<ChildTaskRecord>([
              "task-runtime",
              String(result.metadata.sessionId),
            ])
            expect(record.result?.status).toBe(cancelled ? "cancelled" : childFails ? "failed" : "ready_for_review")
            if (!cancelled)
              expect(record.result?.summary).toBe(childFails ? "child execution failed" : "recoverable child result")
          }

          // 261017 Red barrier 在 job 收尾后发布，按总线顺序收齐通知，不用 sleep 猜测回调时机。
          yield* bus.publish(TuiEvent.ToastShow, {
            title: "delivery-test-barrier",
            message: "",
            variant: "info",
            duration: 1,
          })
          const notices = yield* Stream.runCollect(
            toasts.pipe(Stream.takeUntil((event) => event.properties.title === "delivery-test-barrier")),
          )
          const warnings = notices.filter((event) => event.properties.variant === "warning")
          expect(warnings).toHaveLength(cancelled ? 0 : 1)
          if (!cancelled) {
            expect(warnings[0].properties.message).toContain("could not be confirmed")
            expect(warnings[0].properties.message).toContain(result.metadata.sessionId)
          }
        }),
    )
  }

  background.instance("background worktree tasks keep isolation inside the job", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
          isolation: "worktree",
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: { promptOps: stubOps({ text: "background worktree done" }) },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
      expect(waited.info?.output).toContain("worktree:")
      expect(waited.info?.output).toContain("background worktree done")
    }),
  )

  background.instance("background task completion does not wait for the parent resume loop", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps({ text: "background done" }),
              prompt: (input) =>
                input.noReply
                  ? Effect.gen(function* () {
                      const user = yield* sessions.updateMessage({
                        id: input.messageID ?? MessageID.ascending(),
                        role: "user",
                        sessionID: input.sessionID,
                        agent: input.agent ?? "build",
                        model: input.model ?? ref,
                        time: { created: Date.now() },
                      })
                      const parts = input.parts.map((part) => ({
                        ...part,
                        id: part.id ?? PartID.ascending(),
                        messageID: user.id,
                        sessionID: input.sessionID,
                      }))
                      yield* Effect.forEach(parts, (part) => sessions.updatePart(part), { discard: true })
                      return { info: user, parts }
                    })
                  : Effect.succeed(reply(input, "background done")),
              loop: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("completed")
    }),
  )

  background.instance("background cancel hands back partial subagent findings", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const canceller = yield* BackgroundCancel.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const def = yield* (yield* TaskTool).init()
      const started = defer<void>()
      const promptOps: TaskPromptOps = {
        ...stubOps(),
        prompt: (input) =>
          Effect.gen(function* () {
            const message = yield* sessions.updateMessage({
              id: MessageID.ascending(),
              role: "assistant",
              parentID: input.messageID ?? MessageID.ascending(),
              sessionID: input.sessionID,
              mode: "build",
              agent: input.agent ?? "explore",
              cost: 0,
              path: { cwd: "/tmp", root: "/tmp" },
              tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0, miss: 0 } },
              modelID: ref.modelID,
              providerID: ref.providerID,
              time: { created: Date.now() },
            })
            yield* sessions.updatePart({
              id: PartID.ascending(),
              sessionID: input.sessionID,
              messageID: message.id,
              type: "text",
              text: "Partial finding: cache write lands in prompt_tokens_details.",
            })
            started.resolve()
            return yield* Effect.never
          }),
        loop: () => Effect.never,
      }
      const context = {
        sessionID: chat.id,
        messageID: assistant.id,
        agent: "build",
        abort: new AbortController().signal,
        extra: { promptOps },
        messages: [],
        metadata: () => Effect.void,
        ask: () => Effect.void,
      }
      const result = yield* def.execute(
        { description: "explore cancel", prompt: "look into usage", subagent_type: "explore", background: true },
        context,
      )
      yield* Effect.promise(() => started.promise)
      yield* canceller.cancelTree(result.metadata.sessionId)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.info?.status).toBe("cancelled")
      const record = yield* (yield* Storage.Service).read<ChildTaskRecord>([
        "task-runtime",
        String(result.metadata.sessionId),
      ])
      expect(record.result?.status).toBe("cancelled")
      expect(record.result?.summary).toContain("Partial findings from the cancelled subagent")
      expect(record.result?.summary).toContain("cache write lands in prompt_tokens_details")
      const status = yield* (yield* TaskStatusTool).init()
      const inspected = yield* status.execute({ task_id: result.metadata.sessionId, wait: false }, context)
      expect(inspected.output).toContain("state: cancelled")
      expect(inspected.output).toContain("cache write lands in prompt_tokens_details")
    }),
  )

  background.instance("removing the parent session cancels running background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* sessions.remove(chat.id)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  background.instance("removing the child task session cancels its running background task", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const sessions = yield* Session.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* sessions.remove(result.metadata.sessionId)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  background.instance("cancelling the parent run cancels running background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const { chat, assistant } = yield* seed()
      const tool = yield* TaskTool
      const def = yield* tool.init()

      const result = yield* def.execute(
        {
          description: "inspect bug",
          prompt: "look into the cache key path",
          subagent_type: "general",
          background: true,
        },
        {
          sessionID: chat.id,
          messageID: assistant.id,
          agent: "build",
          abort: new AbortController().signal,
          extra: {
            promptOps: {
              ...stubOps(),
              prompt: () => Effect.never,
            } satisfies TaskPromptOps,
          },
          messages: [],
          metadata: () => Effect.void,
          ask: () => Effect.void,
        },
      )

      yield* runState.cancel(chat.id)
      const waited = yield* jobs.wait({ id: result.metadata.sessionId, timeout: 1_000 })
      expect(waited.timedOut).toBe(false)
      expect(waited.info?.status).toBe("cancelled")
    }),
  )

  it.instance("cancelling a parent run recursively cancels descendant background tasks", () =>
    Effect.gen(function* () {
      const jobs = yield* BackgroundJob.Service
      const runState = yield* SessionRunState.Service
      const sessions = yield* Session.Service
      const { chat } = yield* seed()
      const child = yield* sessions.create({ parentID: chat.id, title: "child" })
      const grandchild = yield* sessions.create({ parentID: child.id, title: "grandchild" })

      yield* jobs.start({
        id: child.id,
        type: "task",
        metadata: { parentSessionId: chat.id, sessionId: child.id },
        run: Effect.never,
      })
      yield* jobs.start({
        id: grandchild.id,
        type: "task",
        metadata: { parentSessionId: child.id, sessionId: grandchild.id },
        run: Effect.never,
      })

      yield* runState.cancel(chat.id)

      expect((yield* jobs.get(child.id))?.status).toBe("cancelled")
      expect((yield* jobs.get(grandchild.id))?.status).toBe("cancelled")
    }),
  )
})
