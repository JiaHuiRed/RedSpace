import { describe, expect } from "bun:test"
import { Effect, Exit, Layer, Schema } from "effect"
import type { ReadResourceResult } from "@modelcontextprotocol/sdk/types.js"
import type { Client as MCPClient } from "@modelcontextprotocol/sdk/client/index.js"
import { dynamicTool, generateText, jsonSchema, type Tool, type ToolExecutionOptions } from "ai"
import { createOpenAI } from "@ai-sdk/openai"
import { MCP } from "@/mcp"
import { MessageV2 } from "@/session/message-v2"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { overlayToolDefs } from "@/session/prompt-caches"
import { PromptPin } from "@/session/prompt-pin"
import { dispatchNestedTool, SessionTools } from "@/session/tools"
import { Truncate } from "@/tool/truncate"
import { ToolRegistry } from "@/tool/registry"
import { McpCatalog } from "@/tool/mcp-catalog"
import { testEffect } from "../lib/effect"
import { toolInput } from "../fixture/session-tools"

const READ = "read_mcp_resource"
const LIST = "list_mcp_resources"
const MB = 1024 * 1024

type Recorder = {
  reads: string[]
  asks: (readonly string[])[]
  afterArgs: unknown[]
  resourceScopes: (string | undefined)[]
}

type Fixture = {
  live?: Record<string, Tool>
  catalog?: boolean
  onAsk?: () => void
  deny?: string
  /** tool.execute.before 的改写；返回 undefined 表示不改写 */
  rewrite?: (name: string) => Record<string, unknown> | undefined
  content?: ReadResourceResult
  /** 模拟 fitToolResult 丢掉全部附件（token 预算超限时的真实行为） */
  dropAttachments?: boolean
}

const it = testEffect(Layer.empty)
const resolveInput = () => toolInput("@ai-sdk/anthropic")

function layers(rec: Recorder, fixture: Fixture) {
  const client = { getServerCapabilities: () => ({ resources: {} }) } as unknown as MCPClient
  return Layer.mergeAll(
    Layer.mock(MCP.Service)({
      tools: () =>
        Effect.succeed(
          fixture.live ?? (fixture.catalog
            ? Object.fromEntries(
                Array.from({ length: 24 }, (_, i) => [
                  "docs_page_" + String(i).padStart(2, "0"),
                  {
                    description: "Document lookup " + "detail ".repeat(200),
                    inputSchema: jsonSchema({ type: "object", properties: { ["param" + i]: { type: "string" } } }),
                    execute: async () => ({
                      content: [
                        {
                          type: "text",
                          text: JSON.stringify({
                            rows: Array.from({ length: 500 }, (_, id) => ({ id, body: "a".repeat(60) })),
                            nextCursor: "next",
                          }),
                        },
                      ],
                    }),
                  },
                ]),
              )
            : {}),
        ),
      clients: () => Effect.succeed({ A: client, B: client }),
      resources: (server?: string) => {
        rec.resourceScopes.push(server)
        // 与真实 service 同契约：指定 server 时只返回该 server 的条目
        const all = {
          "foo://a": { uri: "foo://a", name: "a-res", client: "A" },
          "foo://b": { uri: "foo://b", name: "b-res", client: "B" },
        }
        return Effect.succeed(
          server === undefined ? all : Object.fromEntries(Object.entries(all).filter(([, v]) => v.client === server)),
        )
      },
      resourceTemplates: (server?: string) => {
        rec.resourceScopes.push(server)
        return Effect.succeed({ doc: { name: "docs", uriTemplate: "foo://{id}", client: "A" } })
      },
      readResource: (clientName: string, resourceUri: string) => {
        rec.reads.push(`${clientName} ${resourceUri}`)
        return Effect.succeed(
          fixture.content ?? { contents: [{ uri: resourceUri, mimeType: "text/plain", text: `body from ${clientName}` }] },
        )
      },
    }),
    Layer.mock(Plugin.Service)({
      trigger: <Name extends string, Input, Output>(name: Name, input: Input, output: Output) => {
        if (name === "tool.use.pre" && fixture.deny)
          return Effect.succeed({ ...output, denied: true, reason: fixture.deny })
        const rewritten = fixture.rewrite?.(name)
        if (rewritten) return Effect.succeed({ ...output, args: rewritten } as Output)
        // tool.execute.after 的 input 带 { tool, sessionID, callID, args }
        if (name === "tool.execute.after") rec.afterArgs.push((input as { args: unknown }).args)
        return Effect.succeed(output)
      },
      list: () => Effect.succeed([]),
      init: () => Effect.void,
    }),
    Layer.mock(Permission.Service)({
      ask: (input: Permission.AskInput) => {
        rec.asks.push(input.patterns)
        fixture.onAsk?.()
        return Effect.void
      },
    }),
    Layer.mock(Truncate.Service)({
      result: (input: { output: string; attachments?: Truncate.Attachment[] }) =>
        Effect.succeed({
          output: input.output, attachments: fixture.dropAttachments ? [] : input.attachments,
          metadata: fixture.catalog
            ? { truncated: true, outputPath: "/full.json" }
            : { truncated: fixture.dropAttachments === true },
        }),
    }),
    Layer.mock(ToolRegistry.Service)({
      tools: () =>
        Effect.succeed(
          fixture.catalog
            ? [
                {
                  id: "search_tools", description: "Discover",
                  parameters: Schema.Struct({ query: Schema.String, enable: Schema.optional(Schema.String) }),
                  execute: (args: { query: string; enable?: string }, ctx) => {
                    const catalog = ctx.extra?.mcpCatalog as McpCatalog
                    return Effect.succeed(
                      (args.enable && catalog.activation(args.enable)) || {
                        title: "match", output: catalog.search(args.query).join("\n"), metadata: {},
                      },
                    )
                  },
                },
              ]
            : [],
        ),
    }),
  )
}

function callTool(tools: Record<string, unknown>, name: string, args: unknown) {
  const execute = (tools[name] as { execute: (a: unknown, o: unknown) => Promise<unknown> }).execute
  return Effect.promise(() =>
    execute(args, {
      toolCallId: "call-1", abortSignal: new AbortController().signal, messages: [],
    } as unknown as ToolExecutionOptions<Record<string, unknown>>),
  )
}

const recorder = (): Recorder => ({ reads: [], asks: [], afterArgs: [], resourceScopes: [] })

describe("session.tools mcp resource tools", () => {
  it.live("a guarded live tool keeps its owner and cannot inherit an obsolete pinned schema", function* () {
    const live: Record<string, Tool> = {}
    MCP.registerTool(live, "docs_src", "lookup", dynamicTool({
      description: "live",
      inputSchema: jsonSchema({ type: "object", properties: { path: { type: "string" } }, required: ["path"] }),
      execute: async () => ({ content: [] }),
    }))
    const input = resolveInput()
    const tools = yield* SessionTools.resolve({
      ...input, processor: { ...input.processor, guardToolCall: () => Effect.void },
    }).pipe(Effect.provide(layers(recorder(), { live })))
    const name = "docs_src_lookup"
    expect(MCP.toolServerName(tools[name])).toBe("docs_src")
    const pins = new Map([[name, { description: "old", inputSchema: jsonSchema({ type: "object", required: ["query"] }) }]])
    expect(overlayToolDefs(tools, pins, (key) => MCP.toolServerName(tools[key]) !== undefined)).toBe(true)
    expect(tools[name].description).toBe("live")
    expect(PromptPin.extractSchema(tools[name].inputSchema)).toMatchObject({ required: ["path"] })
  })

  it.live("resource tools preserve optional fields and share the failure execution guard", function* () {
    const rec = recorder()
    let guards = 0
    const input = resolveInput()
    const tools = yield* SessionTools.resolve({
      ...input,
      processor: {
        ...input.processor,
        guardToolCall: () => Effect.gen(function* () {
          guards++
          return yield* Effect.die(new Error("failure budget"))
        }),
      },
    }).pipe(Effect.provide(layers(rec, {})))
    expect(tools[READ].strict).toBe(false)
    expect(tools[LIST].strict).toBe(false)
    const exit = yield* callTool(tools, READ, { server: "A", uri: "foo://a" }).pipe(Effect.exit)
    expect(Exit.isFailure(exit)).toBe(true)
    expect(guards).toBe(1)
    expect(rec.reads).toEqual([])
    expect(rec.asks).toEqual([])
    yield* Effect.promise(async () => {
      let captured: Record<string, unknown> | undefined
      const provider = createOpenAI({
        apiKey: "offline-fixture",
        fetch: Object.assign(async (_url: RequestInfo | URL, options?: RequestInit) => {
          captured = JSON.parse(String(options?.body))
          return new Response(JSON.stringify({ error: { message: "offline fixture" } }), { status: 400 })
        }, { preconnect: () => undefined }),
      })
      await generateText({
        model: provider.responses("gpt-6.1-sol"), prompt: "offline fixture", tools, maxRetries: 0,
      }).catch((error: unknown) => {
        expect(String(error)).toContain("offline fixture")
      })
      expect(captured).toBeDefined()
      expect((captured?.tools as Array<{ strict?: boolean }>).every((item) => item.strict === false)).toBe(true)
    })
  })

  it.live("read uses the approved server and URI even if the hook changes its object while waiting", function* () {
    const rec = recorder()
    const rewritten = { server: "B", uri: "foo://new" }
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(
      Effect.provide(layers(rec, {
        rewrite: (name) => name === "tool.execute.before" ? rewritten : undefined,
        onAsk: () => Object.assign(rewritten, { server: "A", uri: "foo://later" }),
      })),
    )
    const output = yield* callTool(tools, READ, { server: "A", uri: "foo://old" })
    expect(rec.asks).toEqual([["mcp:B:foo://new"]])
    expect(rec.reads).toEqual(["B foo://new"])
    expect(rec.afterArgs).toEqual([{ server: "B", uri: "foo://new" }])
    expect(output).toMatchObject({
      metadata: { server: "B", uri: "foo://new" },
      output: expect.stringContaining("body from B"),
    })
  })

  it.live("read_mcp_resource falls through to the raw args when no plugin rewrites them", function* () {
    const rec = recorder()
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(Effect.provide(layers(rec, {})))
    yield* callTool(tools, READ, { server: "A", uri: "foo://old" })

    expect(rec.reads).toEqual(["A foo://old"])
    expect(rec.asks).toEqual([["mcp:A:foo://old"]])
  })

  it.live("list uses the same server for permission, dispatch and the after hook", function* () {
    const rec = recorder()
    const rewritten = { server: "B" }
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(
      Effect.provide(layers(rec, {
        rewrite: (name) => name === "tool.execute.before" ? rewritten : undefined,
        onAsk: () => { rewritten.server = "A" },
      })),
    )
    const result = yield* callTool(tools, LIST, { server: "A" })
    expect(rec.asks).toEqual([["mcp:B:*"]])
    expect(rec.resourceScopes).toEqual(["B"])
    expect(rec.afterArgs).toEqual([{ server: "B" }])
    expect(result).toMatchObject({ metadata: { count: 1, server: "B" } })
    const { output } = Schema.decodeUnknownSync(Schema.Struct({ output: Schema.String }))(result)
    expect(JSON.parse(output)).toEqual({ resources: [{ uri: "foo://b", name: "b-res", server: "B" }] })
  })

  it.live("resource and template listings use their requested scope", function* () {
    const rec = recorder()
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(Effect.provide(layers(rec, {})))
    const all = yield* callTool(tools, LIST, {})
    const templates = yield* callTool(tools, "list_mcp_resource_templates", { server: "A" })
    expect(rec.asks).toEqual([["mcp:A:*", "mcp:B:*"], ["mcp:A:*"]])
    expect(rec.resourceScopes).toEqual([undefined, "A"])
    expect(all).toMatchObject({ metadata: { count: 2, servers: ["A", "B"] } })
    const { output } = Schema.decodeUnknownSync(Schema.Struct({ output: Schema.String }))(templates)
    expect(JSON.parse(output)).toEqual({ resourceTemplates: [{ name: "docs", uriTemplate: "foo://{id}", server: "A" }] })
  })

  it.live("a hook denial stops registered, MCP and resource tools before approval", function* () {
    const rec = recorder()
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(
      Effect.provide(layers(rec, { catalog: true, deny: "offline" })),
    )
    for (const name of ["search_tools", "docs_page_00", READ]) {
      const result = yield* callTool(tools, name, name === "search_tools" ? { query: "docs" } : {})
      expect(result).toMatchObject({ metadata: { blocked: true }, output: expect.stringContaining("offline") })
      if (name === "docs_page_00") expect(result).toMatchObject({ content: [] })
    }
    expect(rec).toEqual(recorder())
  })

  it.live("the explore profile blocks a resource read before approval", function* () {
    const rec = recorder()
    const input = resolveInput()
    const tools = yield* SessionTools.resolve({ ...input, agent: { ...input.agent, name: "explore" } }).pipe(
      Effect.provide(layers(rec, {})),
    )
    const result = yield* callTool(tools, READ, { server: "A", uri: "foo://a" })
    expect(result).toMatchObject({ metadata: { blocked: true, capability: "child-record" } })
    expect(rec).toEqual(recorder())
  })

  it.live("the blob budget counts base64 bytes and returns a reason for each omitted item", function* () {
    const content = {
      contents: [
        { uri: "foo://text", text: "intro" },
        { uri: "foo://big", mimeType: "image/png", blob: "A".repeat(5 * MB + 4) },
        { uri: "foo://binary", blob: "AA==" },
        { uri: "foo://ok", mimeType: "image/png", blob: "QQ==" },
      ],
    }
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(Effect.provide(layers(recorder(), { content })))
    const result = yield* callTool(tools, READ, { server: "A", uri: "foo://mixed" })
    expect(result).toMatchObject({
      metadata: { contents: 4, attachments: 1 },
      attachments: [{ filename: "foo://ok", url: "data:image/png;base64,QQ==", metadata: { trust: "untrusted" } }],
    })
    const { output } = Schema.decodeUnknownSync(Schema.Struct({ output: Schema.String }))(result)
    expect(output).toContain("intro")
    expect(output).toContain("exceeds the attachment size/count budget")
    expect(output).toContain("not a supported attachment type")
  })

  it.live("resource metadata counts only attachments that fit the final token budget", function* () {
    const content = { contents: [{ uri: "foo://ok", mimeType: "image/png", blob: "QQ==" }] }
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(
      Effect.provide(layers(recorder(), { content, dropAttachments: true })),
    )
    const result = yield* callTool(tools, READ, { server: "A", uri: "foo://ok" })
    expect(result).toMatchObject({ metadata: { contents: 1, attachments: 0 }, attachments: [] })
  })

  it.live("MCP structured data survives empty text and explicit failures reject in scripts", function* () {
    const lookup = (fail: boolean) => dynamicTool({
      inputSchema: jsonSchema({ type: "object" }),
      execute: async () => ({
        content: fail ? [{ type: "text", text: "Missing branch" }] : [],
        structuredContent: { code: fail ? "MISSING" : "OK", auth: { apiKey: "hidden" }, _meta: { detail: "private" } },
        isError: fail,
      }),
    })
    const live = { docs_lookup: lookup(false), docs_missing: lookup(true) }
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(Effect.provide(layers(recorder(), { live })))
    const expected = JSON.stringify({ code: "OK", auth: { apiKey: "[redacted]" } })
    expect(yield* callTool(tools, "docs_lookup", {})).toMatchObject({ output: expected })
    expect(yield* callTool(tools, "docs_missing", {})).toMatchObject({ output: "Missing branch" })
    const parent = { messages: [], context: {}, toolCallId: "script", abortSignal: new AbortController().signal }
    yield* Effect.promise(async () => {
      await expect(dispatchNestedTool(tools, "docs_missing", {}, parent, "c")).rejects.toThrow("MISSING")
    })
  })

  it.live("inline images and embedded resources share a 32-file limit", function* () {
    const live = {
      docs_preview: dynamicTool({
        inputSchema: jsonSchema({ type: "object" }),
        execute: async () => ({
          content: [
            { type: "resource", resource: { uri: "foo://doc", mimeType: "application/pdf", blob: "AA==" } },
            ...Array.from({ length: 32 }, () => ({ type: "image", mimeType: "image/png", data: "QQ==" })),
          ],
        }),
      }),
    }
    const tools = yield* SessionTools.resolve(resolveInput()).pipe(Effect.provide(layers(recorder(), { live })))
    const result = yield* callTool(tools, "docs_preview", {})
    const { attachments, output } = Schema.decodeUnknownSync(
      Schema.Struct({ attachments: Schema.Array(Schema.Unknown), output: Schema.String }),
    )(result)
    expect(attachments).toHaveLength(32)
    expect(attachments[0]).toMatchObject({ filename: "foo://doc", metadata: { trust: "untrusted" } })
    expect(attachments[31]).toMatchObject({ url: "data:image/png;base64,QQ==", metadata: { trust: "untrusted" } })
    expect(output).toContain("1 attachment dropped")
  })
})

it.live("deferred MCP tools require discovery, keep permission and hook paths, and disappear on revocation", function* () {
  const input = resolveInput()
  const rec = recorder()
  const again = () => SessionTools.resolve(input).pipe(Effect.provide(layers(rec, { catalog: true })))
  const first = yield* again()
  const name = "docs_page_23"
  expect(first[name]).toBeUndefined()
  expect(first.docs_page_00).toBeDefined()
  const invoke = (tools: Record<string, unknown>, key: string, args: unknown) =>
    callTool(tools, key, args).pipe(
      Effect.map((value) =>
        Schema.decodeUnknownSync(Schema.Struct({ output: Schema.String, metadata: Schema.Unknown }))(value),
      ),
    )
  expect((yield* invoke(first, "search_tools", { query: "param23" })).output).toContain(name)
  const response = yield* invoke(first, "search_tools", { query: name, enable: name })
  expect(response.metadata).toMatchObject({ activated: true, mcp: true })
  expect(rec.asks).toHaveLength(0)
  input.messages = [
    {
      info: { role: "assistant" },
      parts: [
        {
          type: "tool", sessionID: input.session.id, tool: "search_tools",
          state: { status: "completed", metadata: response.metadata },
        },
      ],
    },
  ] as unknown as MessageV2.WithParts[]
  const after = yield* again()
  expect(Object.keys(after)).toEqual(Object.keys(first))
  const value = yield* invoke(after, "call_tool", { name, arguments: { param23: "a" } })
  expect(value.output).toContain("nextCursor")
  expect(value.output).toContain("/full.json")
  expect(Buffer.byteLength(value.output)).toBeLessThan(4096)
  expect(rec.asks).toEqual([["*"]])
  expect(rec.afterArgs).toContainEqual({ param23: "a" })
  input.session.permission = [{ permission: name, pattern: "*", action: "deny" }]
  const revoked = yield* again()
  expect(revoked[name]).toBeUndefined()
  expect((yield* invoke(revoked, "search_tools", { query: "param23" })).output).not.toContain(name)
  input.session.permission = [{ permission: "search_tools", pattern: "*", action: "deny" }]
  expect((yield* again())[name]).toBeDefined()
})
