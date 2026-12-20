// Run from packages/redspace with bun test ./script/bench-rci-fff.ts --timeout 120000.
import path from "node:path"
import { Effect, Layer } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Agent } from "@/agent/agent"
import { Ripgrep } from "@/file/ripgrep"
import { MessageID, SessionID } from "@/session/schema"
import { CodeContextTool } from "@/tool/rci"
import { Truncate } from "@/tool/truncate"
import { pollWithTimeout, testEffect } from "../test/lib/effect"

const tasks = [
  ["workspace scope read permission", "tool/rci-workspace.ts"],
  ["agent tool registry permission", "tool/registry.ts"],
  ["search regex file pattern", "file/ripgrep.ts"],
  ["message session prompt tool", "session/prompt.ts"],
  ["request model provider options", "provider/provider.ts"],
  ["session history compact summary", "session/compaction.ts"],
  ["permission rules evaluate deny", "permission/index.ts"],
  ["child capability profile search", "tool/capability.ts"],
  ["code symbol outline source", "tool/rci-outline.ts"],
  ["file directory watcher event", "file/watcher.ts"],
  ["retry error delay message", "session/retry.ts"],
  ["mcp client server connection", "mcp/index.ts"],
  ["recordMcpCall resolveTools", "session/tools.ts"],
  ["contextBudget maxBlocks", "tool/rci.ts"],
  ["TreeInput filesArgs", "file/ripgrep.ts"],
  ["scopeFor askRead", "tool/rci-workspace.ts"],
  // Additional tasks after tuning the first twelve broad queries.
  ["tool output truncate bytes", "tool/truncate.ts"],
  ["session message stream processor", "session/processor.ts"],
  ["language server client diagnostic", "lsp/client.ts"],
  ["file search directory status", "file/index.ts"],
  ["provider model pricing cost", "provider/provider.ts"],
  ["workspace instance directory dispose", "project/instance-store.ts"],
  ["external directory permission path", "tool/external-directory.ts"],
  ["resolve tool permission agent", "session/tools.ts"],
] as const

const it = testEffect(
  Layer.mergeAll(AppFileSystem.defaultLayer, Ripgrep.defaultLayer, Truncate.defaultLayer, Agent.defaultLayer),
)
it.live("compare the same code_context queries with and without FFF hints", () =>
  Effect.gen(function* () {
    const rg = yield* Ripgrep.Service
    const disk = yield* (yield* CodeContextTool.pipe(
      Effect.provideService(Ripgrep.Service, { ...rg, sample: () => Effect.succeed(undefined) }),
    )).init()
    const native = yield* (yield* CodeContextTool).init()
    const ctx = {
      sessionID: SessionID.make("ses_bench"),
      messageID: MessageID.make("msg_bench"),
      agent: "build",
      abort: AbortSignal.any([]),
      messages: [],
      metadata: () => Effect.void,
      ask: () => Effect.void,
    }
    const rss = () => Math.round(process.memoryUsage().rss / 1048576)
    yield* disk.execute({ query: "recordMcpCall", scope: "src" }, ctx)
    const before = rss()
    const start = performance.now()
    yield* pollWithTimeout(
      rg.sample({ cwd: path.resolve("src"), words: ["session", "tool"], signal: ctx.abort }),
      "FFF failed to scan src",
    )
    console.log({ readyMs: Math.round(performance.now() - start), rssBeforeMiB: before, rssReadyMiB: rss() })
    for (let round = 0; round < 3; round++) {
      const rows: { ms: number; bytes: number; found: number; hints: number }[][] = []
      for (const [query, file] of tasks) {
        const pair = []
        for (const tool of round % 2 ? [native, disk] : [disk, native]) {
          const begin = performance.now()
          const result = yield* tool.execute({ query, scope: "src" }, ctx)
          pair.push({
            ms: Math.round(performance.now() - begin),
            bytes: Buffer.byteLength(result.output),
            found: Number(result.output.replaceAll("\\", "/").includes(`src/${file}:`)),
            hints: "nativeCandidates" in result.metadata ? Number(result.metadata.nativeCandidates) : 0,
          })
        }
        if (round % 2) pair.reverse()
        rows.push(pair)
      }
      const totals = [0, 1].map((i) =>
        rows.reduce(
          (sum, row) => ({
            ms: sum.ms + row[i].ms,
            found: sum.found + row[i].found,
            bytes: sum.bytes + row[i].bytes,
            hints: sum.hints + row[i].hints,
          }),
          { ms: 0, found: 0, bytes: 0, hints: 0 },
        ),
      )
      console.log(
        JSON.stringify({
          round,
          totals,
          missing: rows.flatMap(([a, b], i) => (a.found && b.found ? [] : [[tasks[i][1], a.found, b.found]])),
          rss: rss(),
        }),
      )
    }
  }),
)
