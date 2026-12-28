import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { generateText, experimental_streamTextLowMemory as streamText, type ModelMessage } from "ai"
import * as CodexCompaction from "@/session/llm/codex-compaction"
import { createOpenAI } from "@ai-sdk/openai"
import type { Auth } from "@/auth"
import type { Agent } from "../../src/agent/agent"
import type { Provider } from "@/provider/provider"
import { ProviderTransform } from "@/provider/transform"
import * as PromptSections from "@/session/prompt-sections"
import { LLMRequestPrep } from "@/session/llm/request"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, SessionID } from "../../src/session/schema"
import { ProviderID, ModelID } from "../../src/provider/schema"
import { RuntimeFlags } from "@/effect/runtime-flags"
import type { Plugin } from "@/plugin"

// GPT-6.2 及以上的固定指令投递形状。
// 决策与 A/B 判据：docs/notes/implemented/feature/2026-11-19-instructions-developer-prefix.md

function testModel(apiId: string): Provider.Model {
  return {
    id: apiId,
    providerID: "openai",
    name: apiId,
    api: { id: apiId, npm: "@ai-sdk/openai", url: "https://chatgpt.com/backend-api/codex" },
    capabilities: {
      temperature: true,
      reasoning: true,
      attachment: true,
      toolcall: true,
      input: { text: true, image: true, audio: false, video: false },
      output: { text: true, image: false, audio: false, video: false },
    },
    cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
    limit: { context: 400_000, output: 128_000 },
    options: {},
    headers: {},
    variants: {},
  } as unknown as Provider.Model
}

const passthroughPlugin = {
  trigger: (_name: string, _input: unknown, output: unknown) => Effect.succeed(output),
} as unknown as Plugin.Interface

// 模拟插件往 system 追加块：返回对象的 system 数组被就地追加
const sessionID = SessionID.make("ses_instructions_developer")

function input(options: {
  apiId?: string
  authType?: "oauth" | "api"
  flag?: boolean
  messages?: ModelMessage[]
  plugin?: Plugin.Interface
}) {
  const model = testModel(options.apiId ?? "gpt-6.2-sol")
  const agent = {
    name: "test",
    mode: "primary",
    options: {},
    permission: [{ permission: "*", pattern: "*", action: "allow" }],
  } satisfies Agent.Info
  return {
    user: {
      id: MessageID.make("msg_instructions_developer"),
      sessionID,
      role: "user",
      time: { created: Date.now() },
      agent: agent.name,
      model: { providerID: ProviderID.make("openai"), modelID: ModelID.make(model.id) },
    } satisfies MessageV2.User,
    sessionID,
    model,
    agent,
    permission: [],
    system: ["BASE INSTRUCTIONS", "EXTRA INSTRUCTIONS"],
    messages: options.messages ?? [{ role: "user", content: "Hello" }],
    tools: {},
    provider: { id: "openai", options: {} } as unknown as Provider.Info,
    auth: { type: options.authType ?? "oauth" } as unknown as Auth.Info,
    plugin: options.plugin ?? passthroughPlugin,
    flags: { experimentalInstructionsDeveloper: options.flag ?? false } as RuntimeFlags.Info,
    isWorkflow: false,
  }
}

const run = (value: ReturnType<typeof input>) => Effect.runPromise(LLMRequestPrep.prepare(value))

describe("session.llm.request developer instructions", () => {
  test("section measurements compare sent requests only and never disclose text", () => {
    const bucket = {}
    const measure = (soul: string, tail: string[], plugin = "plugin", handoff = true) =>
      PromptSections.measure({
        bucket, labels: handoff ? ["handoff", "soul"] : ["soul"], tail,
      }, "base", [...(handoff ? ["稿"] : []), soul], undefined, [plugin])
    const first = measure("甲", ["abc秘密"])
    expect(first.bytes).toMatchObject({ baselineBytes: 4, soulBytes: 3, handoffBytes: 3, instructionBytes: 3, dynamicTailBytes: 9 })
    expect(JSON.stringify(first)).not.toContain("秘密")
    expect(first.sent("gpt")).toBeUndefined()
    measure("乙", ["never sent"])
    expect(measure("甲", ["a"]).sent("gpt")).toBe("dynamicTail")
    expect(measure("乙", ["a"]).sent("gpt")).toBe("soul")
    expect(measure("乙", ["a"], "new").sent("gpt")).toBe("pluginOutput")
    expect(measure("乙", ["a"], "new", false).sent("gpt")).toBe("handoff")
    const duplicate = PromptSections.measure({ bucket, labels: ["environment", "skill"], tail: [] },
      "base", ["same", "same"], undefined, ["same"])
    expect(duplicate.bytes).toMatchObject({ environmentBytes: 4, skillBytes: 4 })
    expect(first.sent("hy")).toBeUndefined()
    expect(first.sent("deepseek")).toBeUndefined()
  })

  test("keeps top-level instructions when the flag is off", async () => {
    const prepared = await run(input({}))

    expect(prepared.baseline.length).toBeGreaterThan(0)
    expect(prepared.beforePluginBytes).toBe(Buffer.byteLength([prepared.baseline, ...input({}).system].join("\n")))
    expect(prepared.params.options.instructions).toContain("BASE INSTRUCTIONS\nEXTRA INSTRUCTIONS")
    expect(prepared.params.options.systemMessageMode).toBeUndefined()
    expect(prepared.messages).toEqual([{ role: "user", content: "Hello" }])
  })

  test("sends the same text as one developer message and omits top-level instructions", async () => {
    const legacy = await run(input({}))
    const prepared = await run(input({ flag: true }))

    expect(prepared.params.options.instructions).toBeUndefined()
    expect(prepared.params.options.systemMessageMode).toBe("developer")
    // 逐字对照：developer 正文必须与旧顶层 instructions 完全相同
    expect(prepared.messages[0]).toEqual({ role: "system", content: legacy.params.options.instructions })
    expect(prepared.messages.slice(1)).toEqual([{ role: "user", content: "Hello" }])
  })

  test("joins plugin-appended system blocks into the single developer message", async () => {
    const prepared = await run(
      input({
        flag: true,
        plugin: {
          trigger: (name: string, _input: unknown, output: { system: string[] }) => {
            if (name === "experimental.chat.system.transform") output.system.push("PLUGIN BLOCK")
            return Effect.succeed(output)
          },
        } as unknown as Plugin.Interface,
      }),
    )

    expect(prepared.messages[0].role).toBe("system")
    expect(prepared.messages[0].content).toContain("EXTRA INSTRUCTIONS\nPLUGIN BLOCK")
    expect(prepared.messages.filter((message) => message.role === "system")).toHaveLength(1)
  })

  test("keeps the existing shape for 6.1 models even with the flag on", async () => {
    const prepared = await run(input({ apiId: "gpt-6.1-sol", flag: true }))

    expect(prepared.params.options.instructions).toContain("BASE INSTRUCTIONS\nEXTRA INSTRUCTIONS")
    expect(prepared.params.options.systemMessageMode).toBeUndefined()
    expect(prepared.messages).toEqual([{ role: "user", content: "Hello" }])
  })

  test("keeps the existing shape for API-key auth", async () => {
    const prepared = await run(input({ authType: "api", flag: true }))

    expect(prepared.params.options.instructions).toBeUndefined()
    expect(prepared.params.options.systemMessageMode).toBeUndefined()
    expect(prepared.messages[0].role).toBe("system")
    expect(prepared.messages.at(-1)).toEqual({ role: "user", content: "Hello" })
  })

  test("replaces inherited instructions only once even when a model sets its own options", async () => {
    const value = input({ flag: true, apiId: "gpt-6.3-astra" })
    const model = { ...value.model, options: { instructions: "stale model option", systemMessageMode: "remove" } }
    const prepared = await run({ ...value, model })
    expect(prepared.params.options.instructions).toBeUndefined()
    expect(prepared.params.options.systemMessageMode).toBe("developer")
    expect(prepared.messages[0].content).toContain("BASE INSTRUCTIONS")
    expect(model.options.instructions).toBe("stale model option")
  })

  test.each([
    ["gpt-6.1-sol", "gpt-6.3-astra", true],
    ["gpt-6.3-astra", "gpt-6.1-sol", false],
    ["alias", "openai/gpt-6.2-astra", true],
    ["alias", "gpt-6.10", true],
    ["alias", "gpt-7-sol", true],
    ["alias", "gpt-6-astra", false],
    ["alias", "gpt-5.99", false],
    ["alias", "not-gpt-6.3", false],
    ["alias", "gpt-6.3x", false],
  ] as const)("display %s, wire %s: developer=%s", async (display, apiId, enabled) => {
    const value = input({ flag: true, apiId: display })
    const prepared = await run({
      ...value,
      model: { ...value.model, api: { ...value.model.api, id: apiId } },
    })

    expect(prepared.params.options.systemMessageMode === "developer").toBe(enabled)
    expect(prepared.params.options.instructions === undefined).toBe(enabled)
  })
})

// 用真实 @ai-sdk/openai 序列化 prepared 的请求形状，钉住最终 wire body：
// developer 模式下 instructions 必须消失且 input[0] 是 developer；旧形状下相反。
async function wireBody(prepared: Awaited<ReturnType<typeof run>>, apiId = "gpt-6.2-sol") {
  const bodies: Record<string, any>[] = []
  const model = createOpenAI({
    apiKey: "test-key",
    baseURL: "https://example.invalid/v1",
    fetch: (async (_input: URL | RequestInfo, init?: RequestInit) => {
      const body = init?.body
      bodies.push(JSON.parse(typeof body === "string" ? body : new TextDecoder().decode(body as Uint8Array)))
      throw new Error("captured")
    }) as unknown as typeof fetch,
  }).responses(apiId)

  await generateText({
    model,
    messages: prepared.messages,
    providerOptions: ProviderTransform.providerOptions(testModel(apiId), prepared.params.options),
    allowSystemInMessages: true,
    maxRetries: 0,
  }).catch(() => undefined)

  expect(bodies).toHaveLength(1)
  return bodies[0]
}

describe("session.llm.request developer instructions wire shape", () => {
  test("Codex V2 requires a completed stream and replays the checkpoint only in its OAuth scope", async () => {
    const apiId = "gpt-6.3-astra"
    const auth = { type: "oauth", accountId: "one", access: "test", refresh: "test", expires: 1 } as const
    const key = CodexCompaction.scope(testModel(apiId), auth)!
    const prepared = await run(input({ apiId, flag: true }))
    const item = { type: "compaction", id: "cmp_fixture", encrypted_content: "opaque-fixture" }
    const response = { id: "resp_test", model: apiId, status: "completed", created_at: 1,
      usage: { input_tokens: 2000, output_tokens: 123, total_tokens: 2123 } }
    const events = [
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response },
    ]
    const bodies: { input: unknown[] }[] = []
    const model = createOpenAI({ apiKey: "fixture", fetch: (async (_, init) => {
      bodies.push(JSON.parse(String(init?.body)))
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } })
    }) as typeof fetch }).responses(apiId)
    const saved: CodexCompaction.Checkpoint[] = []
    const compact = async () => {
      const result = CodexCompaction.run({
        build: (messages, trigger) => streamText({
          model, messages, include: { rawChunks: trigger }, allowSystemInMessages: true, maxRetries: 0,
          providerOptions: { openai: { store: false, compactionTrigger: !!trigger } },
        }),
        scope: key, messages: [...prepared.messages, { role: "user", content: "Text fallback" }],
        trigger: { maxBytes: 1024, maxTokens: 512, accept: value => saved.push(value) },
        signal: new AbortController().signal, fallback: () => { throw new Error("Unexpected fallback") },
      })
      for await (const event of result.stream) if (event.type === "error") throw event.error
    }
    await compact()
    expect(bodies[0]!.input.at(-1)).toEqual({ type: "compaction_trigger" })
    expect(JSON.stringify(bodies)).not.toContain("Text fallback")
    expect(saved).toHaveLength(1)
    const replay = { text: "Hello", item: saved[0]! }
    const restore = (scope: string) => CodexCompaction.restore(prepared.messages, scope, replay)
    expect((await wireBody({ ...prepared, messages: restore(key) }, apiId)).input[1]).toEqual(item)
    expect(restore(CodexCompaction.scope(testModel(apiId), { ...auth, accountId: "two" })!)).toBe(prepared.messages)
    expect(restore(CodexCompaction.scope(testModel("gpt-6.2-sol"), auth)!)).toBe(prepared.messages)
    events.pop()
    await expect(compact()).rejects.toThrow()
    expect(saved).toHaveLength(1)
  })

  test.each(["gpt-6.2-astra", "gpt-6.3-astra"])("%s keeps one byte-identical prefix across turns", async (apiId) => {
    const legacy = await wireBody(await run(input({ apiId, flag: false })), apiId)
    const first = await wireBody(await run(input({ apiId, flag: true })), apiId)
    const next = await wireBody(await run(input({
      apiId,
      flag: true,
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hello again" },
        { role: "user", content: "Continue" },
      ],
    })), apiId)
    expect(legacy.instructions).toContain("BASE INSTRUCTIONS")
    expect(first.instructions).toBeUndefined()
    expect(first.input).toEqual([{ role: "developer", content: legacy.instructions }, ...legacy.input])
    expect(next.instructions).toBeUndefined()
    expect(next.input.slice(0, first.input.length)).toEqual(first.input)
    expect(next.input.map((entry: { role: string }) => entry.role)).toEqual(["developer", "user", "assistant", "user"])
  })

  test("6.1 Sol stays on top-level instructions", async () => {
    const apiId = "gpt-6.1-sol"
    const body = await wireBody(await run(input({ apiId, flag: true })), apiId)
    expect(body.instructions).toContain("BASE INSTRUCTIONS")
    expect(body.input[0].role).toBe("user")
  })

  test("sends the system text as the first input item and omits instructions", async () => {
    const body = await wireBody(await run(input({ flag: true })))

    expect(body.instructions).toBeUndefined()
    expect(body.input[0]).toEqual({
      role: "developer",
      content: expect.stringContaining("BASE INSTRUCTIONS\nEXTRA INSTRUCTIONS"),
    })
    expect(body.input[0].content).toContain("You operate through RedSpace")
    expect(body.input[1]).toEqual({ role: "user", content: [{ type: "input_text", text: "Hello" }] })
  })

  test("keeps the legacy top-level instructions when the flag is off", async () => {
    const body = await wireBody(await run(input({})))

    expect(body.instructions).toContain("BASE INSTRUCTIONS\nEXTRA INSTRUCTIONS")
    expect(body.input[0].role).toBe("user")
  })
})
