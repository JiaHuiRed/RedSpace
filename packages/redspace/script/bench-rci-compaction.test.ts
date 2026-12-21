// Opt-in offline replay. See docs/plans/2026-12-20-rci-compaction.md for inputs and controls.
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { join } from "node:path"
import { readFile, readdir, writeFile } from "node:fs/promises"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { NativeCompaction } from "@/config/native-compaction"
import { Ripgrep } from "@/file/ripgrep"
import { LSP } from "@/lsp/lsp"
import { Reference } from "@/reference/reference"
import { ContextCompaction } from "@/session/context-compaction"
import { Instruction } from "@/session/instruction"
import { MessageV2 } from "@/session/message-v2"
import { annotate, summaryPrompt, planAutomatic } from "@/session/native-context"
import { MessageID, PartID } from "@/session/schema"
import { Session } from "@/session/session"
import { Snippet } from "@/session/snippet"
import { CodeSymbolTool } from "@/tool/rci"
import { ReadTool } from "@/tool/read"
import { Token } from "@/util/token"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../test/fixture/fixture"
import { ProviderTest } from "../test/fake/provider"
import { testEffect } from "../test/lib/effect"

const source = process.env.RCI_BENCH_SOURCE
const output = process.env.RCI_BENCH_OUTPUT
const java = "gson/src/main/java/com/google/gson/stream/"
const cases: Record<string, [string, string, number][]> = {
  redspace: [
    ["src/session/compaction.ts", "collectFiles", 192],
    ["src/session/overflow.ts", "ceiling", 57],
    ["src/session/native-context.ts", "planAutomatic", 89],
    ["src/session/prompt-caches.ts", "requestSnapshot", 88],
  ],
  requests: [
    ["src/requests/sessions.py", "resolve_redirects", 159],
    ["src/requests/sessions.py", "rebuild_auth", 282],
    ["src/requests/models.py", "prepare_url", 409],
    ["src/requests/models.py", "iter_content", 799],
  ],
  gin: [
    ["gin.go", "handleHTTPRequest", 605],
    ["gin.go", "ServeHTTP", 583],
    ["context.go", "SaveUploadedFile", 610],
    ["context.go", "ClientIP", 802],
  ],
  express: [
    ["lib/express.js", "createApplication", 36],
    ["lib/utils.js", "acceptParams", 87],
    ["lib/utils.js", "parseExtendedQueryString", 265],
    ["lib/response.js", "sendfile", 913],
  ],
  ripgrep: [
    ["crates/core/flags/parse.rs", "parse_low", 64],
    ["crates/core/flags/parse.rs", "set_log_levels", 116],
    ["crates/core/flags/parse.rs", "find_similar_names", 418],
    ["crates/core/flags/parse.rs", "jaccard_index", 454],
  ],
  gson: [
    [java + "JsonReader.java", "skipValue", 1334],
    [java + "JsonReader.java", "nextQuotedValue", 1069],
    [java + "JsonWriter.java", "writeDeferredName", 503],
    [java + "JsonWriter.java", "beforeValue", 799],
  ],
}

const it = testEffect(
  Layer.mergeAll(
    Session.defaultLayer,
    Agent.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    AppFileSystem.defaultLayer,
    Ripgrep.defaultLayer,
    Truncate.defaultLayer,
    Instruction.defaultLayer,
    LSP.defaultLayer,
    Reference.defaultLayer,
    Snippet.defaultLayer,
  ),
)

// Only copy the pinned input files into an isolated workspace. Never execute upstream code.
if (source && output)
  for (const [project, tasks] of Object.entries(cases)) {
    const large = project === "redspace"
    const corpus = large
      ? (await readdir(join(source, "redspace/src/session")))
          .filter((file) => file.endsWith(".ts"))
          .sort()
          .map((file) => "src/session/" + file)
      : [...new Set(tasks.map(([file]) => file))]
    const files = Object.fromEntries(
      await Promise.all(
        corpus.map(async (file) => [file, await readFile(join(source, project, file), "utf8")] as const),
      ),
    )
    const budgets: [number, number, boolean?][] = large
      ? [
          [340000, 110000],
          [400000, 110000],
          [400000, 80000],
          [400000, 60000],
          [400000, 110000, true],
        ]
      : [[0, 110000]]
    for (const [anchor, target, opening] of budgets) {
      const label = anchor
        ? project + "-" + anchor + (opening ? "-opening" : target === 110000 ? "" : "-" + target)
        : project
      it.instance(
        label,
        () =>
          Effect.gen(function* () {
            const dir = (yield* TestInstance).directory
            const session = yield* Session.Service
            const symbol = yield* (yield* CodeSymbolTool).init()
            const read = yield* (yield* ReadTool).init()
            const model = ProviderTest.model()
            const limits = NativeCompaction.resolve({
              enabled: true,
              trigger_tokens: 400000,
              target_tokens: target,
              reminder_tokens: 220000,
            })
            const chat = yield* session.create({})
            const first = yield* session.updateMessage({
              id: MessageID.ascending(),
              sessionID: chat.id,
              role: "user",
              agent: "build",
              model: { providerID: model.providerID, modelID: model.id },
              time: { created: 1 },
            })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: first.id,
              sessionID: chat.id,
              type: "text",
              text:
                "Investigate the implementation. Check the current source before making changes." +
                (opening ? "\nPreserve this reference contract.\n" + files["src/session/context-compaction.ts"] : ""),
            })
            const ctx = {
              sessionID: chat.id,
              messageID: first.id,
              agent: "build",
              messages: [],
              abort: AbortSignal.any([]),
              metadata: () => Effect.void,
              ask: () => Effect.void,
            }
            let tick = 1
            const add = Effect.fnUntraced(function* (
              tool: string,
              input: Record<string, unknown>,
              result: { title: string; output: string; metadata: Record<string, unknown> },
            ) {
              const msg = yield* session.updateMessage({
                id: MessageID.ascending(),
                role: "assistant",
                sessionID: chat.id,
                parentID: first.id,
                time: { created: ++tick },
                agent: "build",
                mode: "build",
                modelID: model.id,
                providerID: model.providerID,
                path: { cwd: dir, root: dir },
                finish: "tool-calls",
                cost: 0,
                tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
              })
              yield* session.updatePart({
                id: PartID.ascending(),
                type: "tool",
                messageID: msg.id,
                sessionID: chat.id,
                tool,
                callID: "call_" + tick,
                state: { ...result, input, status: "completed", time: { start: tick, end: tick } },
              })
              return msg
            })
            const probes = []
            for (const [file, name, line] of tasks) {
              const args = { name, lines: 0 }
              const found = yield* symbol.execute(args, ctx)
              expect(found.output).toContain(file + ":" + line + "-")
              yield* add("code_symbol", args, found)
              probes.push({ name, file, line, args, found: found.output })
            }
            let pages = 0
            corpus: for (const [file, contents] of Object.entries(files)) {
              const length = contents.split("\n").length
              for (let offset = 1; offset < length; offset += 200) {
                if (large && pages++ === (anchor === 340000 ? 128 : 155)) break corpus
                const input = { filePath: file, offset, limit: 200 }
                yield* add("read", input, yield* read.execute(input, ctx))
              }
            }
            const last = yield* session.updateMessage({
              ...first,
              id: MessageID.ascending(),
              time: { created: ++tick },
            })
            yield* session.updatePart({
              id: PartID.ascending(),
              messageID: last.id,
              sessionID: chat.id,
              type: "text",
              text: "Continue the review.",
            })
            const messages = yield* session.messages({ sessionID: chat.id })
            const before = annotate(messages, limits.maxMessages)
            const count = large
              ? planAutomatic(
                  before,
                  limits.targetTokens,
                  limits.summaryMaxTokens,
                  (m) => Token.estimate(ContextCompaction.content(m)),
                  (m) => ContextCompaction.retainedTokens(m, [], limits),
                  anchor,
                ).segment.length
              : messages.length - 2
            const end = messages[count - 1]!.info.id
            expect(messages.at(-1)!.info.id).toBe(last.id)
            const summary =
              "## Work State\nLocated " +
              probes.map((p) => p.name).join(", ") +
              ". No edits made.\n## Next Move\nRead the requested declaration before editing."
            const blocks = ContextCompaction.commit({
              sessionID: chat.id,
              messages,
              limits,
              mode: "auto",
              requestID: "bench",
              ...{ openingBudget: Math.floor(limits.targetTokens / 6) },
              ranges: [{ startId: first.id, endId: end, summary }],
            })
            const projected = ContextCompaction.project(messages, blocks)
            const reads = []
            for (const probe of probes) {
              // Route from the visible history, not the gold coordinates. A function declaration
              // beats a same-named local variable. Ambiguous declarations fail the replay.
              const tail = projected.flatMap((m) =>
                m.parts.flatMap((part) => {
                  if (part.type !== "tool" || part.tool !== "read" || part.state.status !== "completed") return []
                  const file = String(part.state.input.filePath)
                  return part.state.output.split("\n").flatMap((row) => {
                    const match = row.match(/^(\d+): .*\b(?:fn|function|def|func)\s+([\w$]+)\(/)
                    return match?.[2] === probe.name ? [{ file, line: Number(match[1]) }] : []
                  })
                }),
              )
              const hints = ContextCompaction.render(blocks[0]!)
                .split("\n")
                .flatMap((row) => {
                  const match = row.match(/^(.+):(\d+)-\d+ (\w+) #[a-f0-9]+$/)
                  return match?.[3] === probe.name ? [{ file: match[1], line: Number(match[2]) }] : []
                })
              const visible = tail.length === 1
              const via = visible ? "tail" : hints.length === 1 ? "location" : "lookup"
              let matches = visible ? tail : hints
              if (via === "lookup") {
                const again = yield* symbol.execute(probe.args, { ...ctx, messages: projected })
                expect(again.output).toBe(probe.found)
                matches = again.output.split("\n").flatMap((row) => {
                  const match = row.match(/^(.+):(\d+)-\d+ (?:candidate )?(?:method|function) /)
                  return match ? [{ file: match[1], line: Number(match[2]) }] : []
                })
              }
              expect(matches).toEqual([{ file: probe.file, line: probe.line }])
              const { file, line } = matches[0]!
              const params = { filePath: file, offset: line, limit: 24 }
              const exact = yield* read.execute(params, { ...ctx, messages: projected })
              const rows = files[file]!.trimEnd()
                .split(/\r?\n/)
                .slice(line - 1, line + 23)
              expect(rows[0]!.length).toBeGreaterThan(0)
              const prior = projected
                .flatMap((m) =>
                  m.parts.flatMap((part) =>
                    part.type === "tool" &&
                    part.tool === "read" &&
                    part.state.input.filePath === file &&
                    part.state.status === "completed"
                      ? [part.state.output]
                      : [],
                  ),
                )
                .join("\n")
              for (const [index, row] of rows.entries())
                expect([prior, exact.output].join("\n").split("\n")).toContain(line + index + ": " + row)
              reads.push({ ...probe, params, exact: exact.output, rows: rows.length, via })
            }
            // Two pages near the last retained boundary at 110k. Verify the same evidence even
            // when a smaller target evicts both pages and a separate read round is necessary.
            const refill = []
            if (anchor === 400000 && !opening) {
              for (const offset of [2801, 3001]) {
                const filePath = "src/session/prompt.ts"
                const visible = projected.some((m) =>
                  m.parts.some(
                    (part) =>
                      part.type === "tool" &&
                      part.tool === "read" &&
                      part.state.status === "completed" &&
                      part.state.input.filePath === filePath &&
                      part.state.input.offset === offset,
                  ),
                )
                expect(visible).toBe(target === 110000)
                if (visible) continue
                const params = { filePath, offset, limit: 200 }
                const result = yield* read.execute(params, { ...ctx, messages: projected })
                const rows = files[filePath]!.split(/\r?\n/).slice(offset - 1, offset + 199)
                expect(rows.length).toBe(200)
                const actual = result.output.split("\n")
                for (const [index, row] of rows.entries()) expect(actual).toContain(offset + index + ": " + row)
                refill.push({ params, exact: result.output, rows: rows.length })
              }
            }
            const original = yield* MessageV2.toModelMessagesEffect(before, model)
            const head = yield* MessageV2.toModelMessagesEffect(before.slice(0, count), model)
            const after = yield* MessageV2.toModelMessagesEffect(annotate(projected, limits.maxMessages), model)
            const template = (yield* Effect.promise(() => readFile("src/session/compaction.ts", "utf8")))
              .split("const SUMMARY_TEMPLATE = `")[1]!
              .split("`\n")[0]!
            expect(template).toContain("## Progress")
            ContextCompaction.deactivate(chat.id, blocks[0]!.id)
            let unshifted
            if (opening) {
              const same = ContextCompaction.commit({
                sessionID: chat.id,
                messages,
                limits,
                mode: "auto",
                requestID: "unshifted",
                ranges: [{ startId: first.id, endId: end, summary }],
              })
              unshifted = yield* MessageV2.toModelMessagesEffect(
                annotate(ContextCompaction.project(messages, same), limits.maxMessages),
                model,
              )
              const alias = same[0]!.id
              unshifted = JSON.parse(
                JSON.stringify(unshifted).replaceAll(alias, "00000000-0000-0000-0000-000000000000"),
              )
              ContextCompaction.deactivate(chat.id, alias)
            }
            const covered = summary + "\n" + probes.map((p) => p.file + ":" + p.line + " " + p.name).join("\n")
            const control = ContextCompaction.commit({
              sessionID: chat.id,
              messages,
              limits,
              mode: "auto",
              requestID: "covered",
              ranges: [{ startId: first.id, endId: end, summary: covered }],
            })
            const complete = yield* MessageV2.toModelMessagesEffect(
              annotate(ContextCompaction.project(messages, control), limits.maxMessages),
              model,
            )
            const handoff =
              summaryPrompt(limits.summaryMaxTokens) + "\n\n" + template.replace("${profileDirectory()}", "~/.redcode")
            const body = JSON.stringify({
              project: label,
              original,
              head,
              handoff,
              summary,
              after,
              unshifted,
              complete,
              covered,
              probes: reads,
              refill,
            })
              .replaceAll(JSON.stringify(dir).slice(1, -1), "/repo")
              .replace(/msg_[a-zA-Z0-9]+/g, "msg_fixed")
              .replaceAll(blocks[0]!.id, "00000000-0000-0000-0000-000000000000")
              .replaceAll(control[0]!.id, "00000000-0000-0000-0000-000000000000")
            yield* Effect.promise(() => Bun.write(join(output, label + ".json"), body))
            if (anchor === 400000 && target === 110000 && !opening) {
              // Deliberately incomplete summary. Count only literal facts carried by the projection.
              ContextCompaction.deactivate(chat.id, control[0]!.id)
              const restriction = "Correction: read only. Do not publish."
              yield* session.updatePart({
                id: PartID.ascending(),
                sessionID: chat.id,
                messageID: last.id,
                type: "text",
                text: restriction,
              })
              let latest = ""
              for (let step = 0; step < 8; step++) {
                const todos = Array.from({ length: 8 }, (_, n) => ({
                  id: String(n),
                  content: "Verify module " + n,
                  status: n < step ? "completed" : n === step ? "in_progress" : "pending",
                  priority: "medium",
                }))
                latest = JSON.stringify(todos, null, 2)
                yield* add("todowrite", { todos }, { title: "Tasks", output: latest, metadata: { todos } })
              }
              const failed = yield* add(
                "bash",
                { command: "bun test" },
                {
                  title: "Verification",
                  metadata: { exit: 2 },
                  output:
                    "Test log. ".repeat(800) + "specific failure\n<shell_metadata>\nExit code 2\n</shell_metadata>",
                },
              )
              const current = yield* session.updateMessage({
                ...first,
                id: MessageID.ascending(),
                time: { created: ++tick },
              })
              yield* session.updatePart({
                id: PartID.ascending(),
                sessionID: chat.id,
                messageID: current.id,
                type: "text",
                text: "Investigate the result.",
              })
              const transcript = yield* session.messages({ sessionID: chat.id })
              const [state] = ContextCompaction.commit({
                sessionID: chat.id,
                messages: transcript,
                limits,
                mode: "auto",
                requestID: "continuity",
                ranges: [{ startId: last.id, endId: failed.id, summary: "Verification started." }],
              })
              const visible = ContextCompaction.render(state!)
              const result = {
                restriction: visible.includes(restriction),
                currentList: visible.includes(latest),
                todoCopies: state!.protectedRecords.filter((r) => r.tool === "todowrite").length,
                exitVisible: visible.includes("shell exit 2") && visible.includes(failed.id),
                rawAvailable: ContextCompaction.content(ContextCompaction.getRaw(chat.id, failed.id)).includes(
                  "specific failure",
                ),
                text: visible.replace(/msg_[a-zA-Z0-9]+/g, "msg_fixed").replaceAll(state!.id, "block_fixed"),
              }
              expect(result.restriction && result.currentList && result.rawAvailable).toBe(true)
              // Consume that block a second time, after a correction, replacement plan and retry.
              const correction = "Skip module 7. Only inspect module 8. Still no publication."
              const text = Effect.fnUntraced(function* (messageID: MessageID, text: string) {
                yield* session.updatePart({ id: PartID.ascending(), sessionID: chat.id, messageID, type: "text", text })
              })
              yield* text(current.id, correction)
              const todos = Array.from({ length: 9 }, (_, n) => ({
                id: String(n),
                content: "Verify module " + n,
                priority: "medium",
                status: n < 7 ? "completed" : n === 7 ? "cancelled" : "pending",
              }))
              const updated = JSON.stringify(todos, null, 2)
              yield* add("todowrite", { todos }, { title: "Tasks", output: updated, metadata: { todos } })
              const { name, file, line } = probes[0]!
              const args = { file, name, lines: 0 }
              yield* add("code_symbol", args, yield* symbol.execute(args, ctx))
              const retry = yield* add(
                "bash",
                { command: "bun test" },
                {
                  title: "Retry",
                  metadata: { exit: 0 },
                  output: "Retried the failing check.\nExit code 0",
                },
              )
              const follow = yield* session.updateMessage({
                ...first,
                id: MessageID.ascending(),
                time: { created: ++tick },
              })
              yield* text(follow.id, "What remains unverified?")
              const all = yield* session.messages({ sessionID: chat.id })
              const [merged] = ContextCompaction.commit({
                sessionID: chat.id,
                messages: ContextCompaction.project(all, [state!]),
                limits,
                mode: "auto",
                requestID: "continuity-again",
                ranges: [{ startId: last.id, endId: retry.id, summary: "Retry exited 0. Scope still limited." }],
              })
              const next = ContextCompaction.project(all, [merged!])
              const shown = ContextCompaction.render(merged!)
              expect(merged!.consumedBlockIDs).toEqual([state!.id])
              for (const value of [restriction, correction, updated, "Retry exited 0", file])
                expect(shown).toContain(value)
              for (const value of [latest, "shell exit 2"]) expect(shown).not.toContain(value)
              expect(merged!.protectedRecords.filter((r) => r.tool === "todowrite")).toHaveLength(1)
              expect(ContextCompaction.content(ContextCompaction.getRaw(chat.id, retry.id))).toContain("Exit code 0")
              expect(ContextCompaction.content(next.at(-1)!)).toContain("What remains unverified?")
              yield* Effect.promise(() => writeFile(join(dir, file), "// moved\n\n" + files[file]))
              const moved = yield* symbol.execute({ file, name }, { ...ctx, messages: next, messageID: follow.id })
              expect(moved.output).toContain(file + ":" + (line + 2) + "-")
              expect(moved.output).toContain(files[file]!.split("\n")[line - 1]!.trim())
              yield* Effect.promise(() => Bun.write(join(output, "continuity.json"), JSON.stringify(result)))
            }
          }),
        { files },
        30000,
      )
    }
  }
