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
    const wide = yield* context.execute({ query: "chineseText", maxBytes: 4096 }, ctx)
    expect(wide.output).toContain("…")
    expect((wide.output.match(/汉/g) ?? []).length).toBeLessThan(220)
  }),
)

it.instance("keeps source definitions and calls when docs and tests also match", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const context = yield* (yield* CodeContextTool).init()
    const write = (name: string, text: string) =>
      Effect.promise(async () => {
        await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true })
        await fs.writeFile(path.join(directory, name), text)
      })
    yield* write("docs/guide.md", `guide ${"说明".repeat(40)} recordMcpCall()\n`.repeat(20))
    yield* write("test/use.test.ts", "recordMcpCall()\n".repeat(10))
    yield* write("src/flight.ts", "export function recordMcpCall() { return 1 }\n")
    yield* write("src/tools.ts", "recordMcpCall()\n")
    const result = yield* context.execute({ query: "recordMcpCall", maxBytes: 1024 }, ctx)
    const flight = `${path.join("src", "flight.ts")}:1`
    const tools = `${path.join("src", "tools.ts")}:1`
    expect(result.output).toContain(flight)
    expect(result.output).toContain(tools)
    expect(result.output.indexOf(flight)).toBeLessThan(result.output.indexOf(tools))
    expect(result.metadata.truncated).toBe(true)
  }),
)

it.instance("merges overlapping windows from the same file", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const context = yield* (yield* CodeContextTool).init()
    const lines = Array.from({ length: 25 }, (_, i) =>
      i === 9 || i === 16 ? "recordMcpCall()" : `const line${i + 1} = 1`,
    )
    yield* Effect.promise(() =>
      fs
        .mkdir(path.join(directory, "src"), { recursive: true })
        .then(() => fs.writeFile(path.join(directory, "src", "long.ts"), lines.join("\n") + "\n")),
    )
    const result = yield* context.execute({ query: "recordMcpCall" }, ctx)
    const label = path.join("src", "long.ts")
    expect(result.output.split(label).length - 1).toBe(1)
    expect(result.output.split("\n").filter((line) => line.startsWith("14: "))).toHaveLength(1)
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
