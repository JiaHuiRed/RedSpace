import { describe, expect } from "bun:test"
import { generateText } from "ai"
import { createOpenAI } from "@ai-sdk/openai"
import { Effect, Layer, Schema } from "effect"
import { Agent } from "@/agent/agent"
import { MCP } from "@/mcp"
import { Permission } from "@/permission"
import { Plugin } from "@/plugin"
import { SessionTools } from "@/session/tools"
import { Tool } from "@/tool/tool"
import { ToolRegistry } from "@/tool/registry"
import { Truncate } from "@/tool/truncate"
import { testEffect } from "../lib/effect"
import { toolInput } from "../fixture/session-tools"

const it = testEffect(Layer.empty)

describe("session.tools unknown arguments", () => {
  it.live("rejects SDK tool-call extras before the real tool executes and returns the error to the model", () =>
    Effect.gen(function* () {
      const beforeArgs: unknown[] = []
      const executions: unknown[] = []
      const definition = yield* Tool.build({
        id: "read_like",
        description: "Read a file",
        parameters: Schema.Struct({ filePath: Schema.String }),
        execute: (args) => {
          executions.push(args)
          return Effect.succeed({ title: "Read", metadata: {}, output: "file contents" })
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(Agent.Service)({ get: () => Effect.succeed({ name: "build" } as Agent.Info) }),
            Layer.mock(Truncate.Service)({
              result: (input: { output: string }) =>
                Effect.succeed({ output: input.output, metadata: { truncated: false } }),
            }),
          ),
        ),
      )
      const item = yield* Tool.init(definition)
      const tools = yield* SessionTools.resolve(toolInput("@ai-sdk/openai")).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(Agent.Service)({ get: () => Effect.succeed({ name: "build" } as Agent.Info) }),
            Layer.mock(Plugin.Service)({
              trigger: (name, _input, output) => {
                if (name === "tool.execute.before") beforeArgs.push((output as { args: unknown }).args)
                return Effect.succeed(output)
              },
              list: () => Effect.succeed([]),
              init: () => Effect.void,
            }),
            Layer.mock(Permission.Service)({ ask: () => Effect.void }),
            Layer.mock(MCP.Service)({
              tools: () => Effect.succeed({}),
              clients: () => Effect.succeed({}),
            }),
            Layer.mock(Truncate.Service)({
              result: (input: { output: string }) =>
                Effect.succeed({ output: input.output, metadata: { truncated: false } }),
            }),
            Layer.mock(ToolRegistry.Service)({ tools: () => Effect.succeed([item]) }),
          ),
        ),
      )

      const provider = createOpenAI({
        apiKey: "offline-fixture",
        fetch: Object.assign(
          async () =>
            new Response(
              JSON.stringify({
                id: "chatcmpl-fixture",
                object: "chat.completion",
                created: 1,
                model: "gpt-4o",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call-unknown",
                          type: "function",
                          function: {
                            name: "read_like",
                            arguments: JSON.stringify({ filePath: "a.txt", content: "body" }),
                          },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              }),
              { headers: { "Content-Type": "application/json" } },
            ),
          { preconnect: () => undefined },
        ),
      })
      const response = yield* Effect.promise(() =>
        generateText({
          model: provider.chat("gpt-4o"),
          prompt: "Read a.txt",
          tools,
          maxRetries: 0,
        }),
      )

      expect(beforeArgs).toEqual([{ filePath: "a.txt", content: "body" }])
      expect(executions).toEqual([])
      const toolMessages = response.response.messages.filter((message) => message.role === "tool")
      expect(toolMessages).toMatchObject([
        {
          role: "tool",
          content: [
            {
              toolName: "read_like",
              toolCallId: "call-unknown",
              output: {
                type: "error-text",
                value: expect.stringContaining(
                  'unknown argument(s): content. Remove the unknown arguments and call the tool again',
                ),
              },
            },
          ],
        },
      ])
    }),
  )

  it.live("executes valid SDK tool-call arguments", () =>
    Effect.gen(function* () {
      const executions: unknown[] = []
      const definition = yield* Tool.build({
        id: "read_like",
        description: "Read a file",
        parameters: Schema.Struct({ filePath: Schema.String }),
        execute: (args) => {
          executions.push(args)
          return Effect.succeed({ title: "Read", metadata: {}, output: "file contents" })
        },
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(Agent.Service)({ get: () => Effect.succeed({ name: "build" } as Agent.Info) }),
            Layer.mock(Truncate.Service)({
              result: (input: { output: string }) =>
                Effect.succeed({ output: input.output, metadata: { truncated: false } }),
            }),
          ),
        ),
      )
      const item = yield* Tool.init(definition)
      const tools = yield* SessionTools.resolve(toolInput("@ai-sdk/openai")).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(Agent.Service)({ get: () => Effect.succeed({ name: "build" } as Agent.Info) }),
            Layer.mock(Plugin.Service)({
              trigger: (_name, _input, output) => Effect.succeed(output),
              list: () => Effect.succeed([]),
              init: () => Effect.void,
            }),
            Layer.mock(Permission.Service)({ ask: () => Effect.void }),
            Layer.mock(MCP.Service)({ tools: () => Effect.succeed({}), clients: () => Effect.succeed({}) }),
            Layer.mock(Truncate.Service)({
              result: (input: { output: string }) =>
                Effect.succeed({ output: input.output, metadata: { truncated: false } }),
            }),
            Layer.mock(ToolRegistry.Service)({ tools: () => Effect.succeed([item]) }),
          ),
        ),
      )
      const provider = createOpenAI({
        apiKey: "offline-fixture",
        fetch: Object.assign(
          async () =>
            new Response(
              JSON.stringify({
                id: "chatcmpl-valid",
                object: "chat.completion",
                created: 1,
                model: "gpt-4o",
                choices: [
                  {
                    index: 0,
                    message: {
                      role: "assistant",
                      content: null,
                      tool_calls: [
                        {
                          id: "call-valid",
                          type: "function",
                          function: { name: "read_like", arguments: JSON.stringify({ filePath: "a.txt" }) },
                        },
                      ],
                    },
                    finish_reason: "tool_calls",
                  },
                ],
              }),
              { headers: { "Content-Type": "application/json" } },
            ),
          { preconnect: () => undefined },
        ),
      })
      yield* Effect.promise(() =>
        generateText({
          model: provider.chat("gpt-4o"),
          prompt: "Read a.txt",
          tools,
          maxRetries: 0,
        }),
      )
      expect(executions).toEqual([{ filePath: "a.txt" }])
    }),
  )
})
