import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Effect, Exit, Layer } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Ripgrep } from "@/file/ripgrep"
import { MessageID, SessionID } from "@/session/schema"
import { CodeContextTool, CodeSymbolTool } from "@/tool/rci"
import { Truncate } from "@/tool/truncate"
import type * as Tool from "@/tool/tool"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    AppFileSystem.defaultLayer,
    Ripgrep.defaultLayer,
    Truncate.defaultLayer,
    Agent.defaultLayer,
  ),
)

const ctx = {
  sessionID: SessionID.make("ses_rci"),
  messageID: MessageID.make("msg_rci"),
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
} satisfies Tool.Context

it.instance("ranks live source across files and replaces same-size declarations without reindexing", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const context = yield* (yield* CodeContextTool).init()
    const symbol = yield* (yield* CodeSymbolTool).init()
    const file = path.join(directory, "flight.ts")
    yield* Effect.promise(() => fs.writeFile(file, "export function recordMcpCall() { return 1 }"))
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "invoke.ts"), "recordMcpCall()"))
    const result = yield* context.execute({ query: "recordMcpCall" }, ctx)
    expect(result.output).toContain("flight.ts:1")
    expect(result.output).toContain("invoke.ts:1")
    expect((yield* symbol.execute({ name: "recordMcpCall" }, ctx)).output).toContain("return 1")
    yield* Effect.promise(() => fs.writeFile(file, "export function removeMcpCall() { return 2 }"))
    expect((yield* symbol.execute({ name: "recordMcpCall" }, ctx)).output).not.toContain("flight.ts:")
    expect((yield* symbol.execute({ file: "flight.ts" }, ctx)).output).toContain("removeMcpCall")
    expect((yield* context.execute({ query: "removeMcpCall" }, ctx)).output).toContain("return 2")
  }),
)

it.instance("asks for source reads, handles duplicate names, and bounds UTF-8 output", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const symbol = yield* (yield* CodeSymbolTool).init()
    const context = yield* (yield* CodeContextTool).init()
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "a.py"), "def greet():\n    return '你好'"))
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "b.html"), "<script>function greet(){}</script>"))
    const asks: string[] = []
    const found = yield* symbol.execute(
      { name: "greet" },
      {
        ...ctx,
        ask: (req) =>
          Effect.sync(() => {
            asks.push(req.permission)
          }),
      },
    )
    expect(asks).toEqual(["grep", "read", "read"])
    expect(found.output).toContain("a.py:1")
    expect(found.output).toContain("b.html:1")
    yield* Effect.promise(() =>
      fs.writeFile(path.join(directory, "long.ts"), `const chineseText = "${"汉".repeat(500)}"`),
    )
    const short = yield* context.execute({ query: "chineseText", maxBytes: 512 }, ctx)
    expect(Buffer.byteLength(short.output)).toBeLessThanOrEqual(512)
    expect(short.output).toContain("Partial")
    expect(short.output).not.toContain("�")
  }),
)

it.instance("rejects direct and linked workspace escapes", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const outside = yield* tmpdirScoped()
    const symbol = yield* (yield* CodeSymbolTool).init()
    const file = path.join(outside, "outside.ts")
    yield* Effect.promise(() => fs.writeFile(file, "export const outside = 42"))
    yield* Effect.promise(() => fs.symlink(outside, path.join(directory, "link"), "junction"))
    for (const target of [file, "link/outside.ts"]) {
      expect(Exit.isFailure(yield* Effect.exit(symbol.execute({ file: target }, ctx)))).toBe(true)
    }
  }),
)
