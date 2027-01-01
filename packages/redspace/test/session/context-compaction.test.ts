import { describe, expect } from "bun:test"
import { groupMessageExchanges, validateModelMessages } from "ai"
import { Effect, Layer } from "effect"
import { Session } from "../../src/session/session"
import { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import * as ContextCompaction from "../../src/session/context-compaction"
import * as CodexCompaction from "../../src/session/llm/codex-compaction"
import { codeLocations } from "../../src/session/compaction-locations"
import * as NativeContext from "../../src/session/native-context"
import * as NativeRuntime from "../../src/session/native-context-runtime"
import { NativeCompaction } from "@/config/native-compaction"
import { expectSameHistoryWire } from "../lib/history-wire"
import { Token } from "../../src/util/token"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { TestInstance } from "../fixture/fixture"
import { testModel } from "../fixture/model"
import { testEffect } from "../lib/effect"
import { Database } from "../../src/storage/db"
import { Process } from "../../src/util/process"
import path from "node:path"

const it = testEffect(Layer.mergeAll(Session.defaultLayer, CrossSpawnSpawner.defaultLayer))
const limits: ContextCompaction.Limits = {
  summaryMaxTokens: 16000, summaryMaxBytes: 98304, retainedMaxTokens: 20000, activeMaxTokens: 80000, activeMaxBytes: 524288,
  maxRanges: 8, maxBlocks: 128, maxMessages: 4096, readMaxTokens: 2048, readMaxBytes: 8192,
  searchScanBytes: 4194304, searchMaxResults: 10, protectUserMessages: true,
  protectedTools: ["skill", "task", "todowrite"],
}

function fixture() {
  return Effect.gen(function* () {
    const session = yield* Session.Service
    const dir = yield* TestInstance
    const chat = yield* session.create({})
    const user = yield* session.updateMessage({
      id: MessageID.ascending(), sessionID: chat.id, role: "user", agent: "build",
      model: { providerID: "test", modelID: "test" } as MessageV2.User["model"], time: { created: 1 },
    })
    yield* session.updatePart({ id: PartID.ascending(), messageID: user.id, sessionID: chat.id, type: "text", text: "Never push." })
    const assistant = yield* session.updateMessage({
      id: MessageID.ascending(), sessionID: chat.id, parentID: user.id, role: "assistant",
      agent: "build", mode: "build", modelID: "test", providerID: "test",
      path: { cwd: dir.directory, root: dir.directory }, time: { created: 2 }, finish: "end_turn", cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } as MessageV2.Assistant)
    yield* session.updatePart({ id: PartID.ascending(), messageID: assistant.id, sessionID: chat.id, type: "text", text: "Investigation evidence. ".repeat(500) })
    const last = yield* session.updateMessage({ ...user, id: MessageID.ascending(), time: { created: 3 } })
    yield* session.updatePart({ id: PartID.ascending(), messageID: last.id, sessionID: chat.id, type: "text", text: "Continue implementation." })
    const messages = yield* session.messages({ sessionID: chat.id })
    return { session, chat, user, assistant, last, messages }
  })
}

it.instance("post-compaction source previews stay fixed until the next commit and keep the original page readable", () =>
  Effect.gen(function* () {
    const f = yield* fixture()
    const sessionID = f.chat.id
    const page = (i: number, name = "module.ts") => {
      const filePath = `/src/${name}`
      const output = `<path>${filePath}</path>\n<type>file</type>\n[${filePath}#A123]\n<content>\n` +
        Array.from({ length: 150 }, (_, n) => `${n + 1}: const row_${i}_${n} = 'source line for review'`).join("\n") +
        "\n\n(End of file - total 150 lines)\n</content>"
      return {
        id: PartID.ascending(), sessionID, messageID: MessageID.ascending(), type: "tool", tool: "read", callID: `page_${i}`,
        state: { status: "completed", title: name, input: { filePath }, output, time: { start: 4, end: 5 },
          metadata: { readPath: filePath, loaded: [] as string[] } },
      } satisfies MessageV2.ToolPart
    }
    const first = page(0)
    first.state.output += `\n<snippets>\n${"  row_0_L1 L1-150 row\n".repeat(32)}</snippets>`
    const keep = page(1)
    const other = page(18, "report.log")
    const command = { ...page(19), tool: "bash" }
    const failed = page(22)
    Object.assign(failed.state.metadata, { isError: true })
    const instructions = page(20)
    instructions.state.metadata.loaded.push("AGENTS.md")
    const add = (part: MessageV2.ToolPart, created: number) => Effect.gen(function* () {
      yield* f.session.updateMessage({ ...f.assistant, id: part.messageID, parentID: f.last.id, time: { created } })
      yield* f.session.updatePart(part)
    })
    const pages = [first, other, command, failed, instructions, keep, ...Array.from({ length: 15 }, (_, i) => page(i + 2))]
    for (const [i, part] of pages.entries()) yield* add(part, 10 + i)
    const spec = NativeCompaction.resolve({ enabled: true })
    const view = () => NativeRuntime.project(sessionID, NativeRuntime.history(sessionID, spec), spec)
    const output = (rows: MessageV2.WithParts[], id: MessageID) => {
      const p = rows.find(m => m.info.id === id)?.parts[0]
      if (p?.type !== "tool" || p.state.status !== "completed") throw new Error("Missing source page")
      return p.state.output
    }
    const all = view()
    expect(output(all, first.messageID)).toBe(first.state.output)
    const [block] = ContextCompaction.commit({
      sessionID, messages: all, limits, mode: "auto", requestID: "first",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Investigation complete." }],
    })
    const projected = view()
    const preview = output(projected, first.messageID)
    expect(preview).toContain("context_read")
    expect(preview).toContain("row_0_0")
    expect(preview).toContain("row_0_149")
    expect(preview).not.toContain("row_0_70")
    for (const part of pages.slice(1)) expect(output(projected, part.messageID)).toBe(part.state.output)
    expect(ContextCompaction.read(sessionID, first.messageID, 0, limits).text).toContain("row_0_70")
    expect(output(all, first.messageID)).toBe(first.state.output)
    const wire = yield* MessageV2.toModelMessagesEffect(projected, testModel())
    expect(MessageV2.toolOutputMatcher(wire)(first)).toBe(false)
    expect(MessageV2.toolOutputMatcher(wire)(keep)).toBe(true)
    yield* add(page(21), 40)
    expect(output(view(), keep.messageID)).toBe(keep.state.output)
    expect(output(NativeRuntime.project(sessionID, all, { ...spec, protectedTools: ["read"] }), first.messageID)).toBe(first.state.output)
    const again = NativeRuntime.projection(NativeRuntime.history(sessionID, spec), spec, ContextCompaction.list(sessionID))
    expect(output(again.view, first.messageID)).toBe(preview)
    const [second] = ContextCompaction.commit({
      sessionID, messages: again.sources, limits, mode: "auto", requestID: "next",
      ranges: [{ startId: first.messageID, endId: first.messageID, summary: "Reviewed the source." }],
    })
    expect(output(view(), keep.messageID)).toContain("context_read")
    if (!block || !second) throw new Error("Missing committed blocks")
    ContextCompaction.deactivate(sessionID, second.id)
    expect(output(view(), keep.messageID)).toBe(keep.state.output)
    ContextCompaction.deactivate(sessionID, block.id)
    expect(output(view(), first.messageID)).toBe(first.state.output)
  }))

function backgroundSnapshot() {
  return Effect.gen(function* () {
    const f = yield* fixture()
    const sessionID = f.chat.id
    const part = {
      id: PartID.ascending(), sessionID, messageID: f.assistant.id, type: "tool", tool: "bash", callID: "check",
      state: {
        status: "completed", input: { command: "bun test", background: true, description: "Run tests" },
        title: "Run tests", output: "Started in background (pid=123). Log: jobs/check/output.log", time: { start: 2, end: 3 },
        metadata: { exit: null, backgroundJob: { dir: "jobs/check", pid: 123, keep_alive_on_exit: true } },
      },
    } satisfies MessageV2.ToolPart
    yield* f.session.updatePart(part)
    const spec = NativeCompaction.resolve({ enabled: true })
    const view = () => NativeRuntime.project(sessionID, NativeRuntime.history(sessionID, spec), spec)
    const input = {
      sessionID, messages: view(), limits, mode: "auto" as const, requestID: "background",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Started tests." }],
    }
    const receipt = {
      ...part, state: { ...part.state, metadata: { ...part.state.metadata, exit: 1, backgroundExit: "exit 1" } },
    }
    return { session: f.session, input, receipt, view }
  })
}

describe("native compression ledger", () => {
  it.instance("removes a covered exchange without splitting parallel calls in the next turn", function* () {
    const { session, chat, user, assistant, last } = yield* fixture()
    const recent = yield* session.updateMessage({
      ...assistant, id: MessageID.ascending(), parentID: last.id, time: { created: 4 },
    })
    for (const [messageID, callID] of [[assistant.id, "covered"], [recent.id, "a"], [recent.id, "b"]] as const) {
      yield* session.updatePart({
        id: PartID.ascending(), sessionID: chat.id, messageID, type: "tool", tool: "read", callID,
        state: { status: "completed", input: { filePath: callID }, output: callID, title: "read", metadata: {},
          time: { start: 4, end: 5 } },
      })
    }
    const spec = NativeCompaction.resolve({ enabled: true })
    const view = () => NativeRuntime.project(chat.id, NativeRuntime.history(chat.id, spec), spec)
    const original = view()
    const model = testModel()
    const previousMessages = yield* MessageV2.toModelMessagesEffect(original, model)
    const exchanges = groupMessageExchanges(previousMessages).filter((group) => group.kind === "tool-exchange")
    expect(exchanges).toHaveLength(2)
    ContextCompaction.commit({
      sessionID: chat.id, messages: original, limits, mode: "auto", requestID: "parallel-tools",
      ranges: [{ startId: user.id, endId: assistant.id, summary: "Finished the first read." }],
    })
    const messages = yield* MessageV2.toModelMessagesEffect(view(), model)
    expect(validateModelMessages({ messages, previousMessages, allowTrailingPendingToolCalls: false }).issues).toEqual([])
    const retained = groupMessageExchanges(messages).filter((group) => group.kind === "tool-exchange")
    expect(retained.map((group) => group.messages)).toEqual([exchanges[1]?.messages])
    const parts = retained[0]?.messages[0]?.content
    expect(Array.isArray(parts) && parts.flatMap((part) => part.type === "tool-call" ? [part.toolCallId] : [])).toEqual(["a", "b"])
  })

  it.instance("keeps an active summary when a background bash exit arrives", () => Effect.gen(function* () {
    const f = yield* backgroundSnapshot()
    const blocks = ContextCompaction.commit(f.input)
    expect(blocks).toHaveLength(1)
    yield* f.session.updatePart(f.receipt)
    expect(ContextCompaction.getRaw(f.input.sessionID, f.receipt.messageID).parts).toContainEqual(f.receipt)
    expect(ContextCompaction.listIDs(f.input.sessionID)).toEqual(blocks.map((b) => b.id))
    const projected = JSON.stringify(f.view())
    expect(projected).toContain("Started tests.")
    expect(projected).not.toContain("Investigation evidence.")
  }))

  it.instance("invalidates an active summary if a background bash exit also changes output", () => Effect.gen(function* () {
    const f = yield* backgroundSnapshot()
    expect(ContextCompaction.commit(f.input)).toHaveLength(1)
    yield* f.session.updatePart({ ...f.receipt, state: { ...f.receipt.state, output: "Tests failed." } })
    expect(ContextCompaction.listIDs(f.input.sessionID)).toEqual([])
    expect(JSON.stringify(f.view())).toContain("Tests failed.")
  }))

  it.instance("accepts a background bash exit between snapshot and commit", () => Effect.gen(function* () {
    const f = yield* backgroundSnapshot()
    const state = f.receipt.state
    yield* f.session.updatePart({
      ...f.receipt,
      state: { ...state, metadata: { ...state.metadata, backgroundStopped: true } },
    })
    expect(ContextCompaction.commit(f.input)).toHaveLength(1)
  }))

  it.instance("commits projected edit results against raw evidence but rejects changed tool output", function* () {
    const f = yield* fixture()
    const sessionID = f.chat.id
    const part = {
      id: PartID.ascending(), sessionID, messageID: f.assistant.id, type: "tool", tool: "apply_patch", callID: "edit",
      state: {
        status: "completed", input: { filePath: "test.ts" }, output: "Edited.", title: "Edit", time: { start: 1, end: 2 },
        metadata: { diff: "+".repeat(9000), filediff: { additions: 1 }, diagnostics: {}, retained: true },
      },
    } satisfies MessageV2.ToolPart
    yield* f.session.updatePart(part)
    const spec = NativeCompaction.resolve({ enabled: true })
    const messages = NativeRuntime.project(sessionID, NativeRuntime.history(sessionID, spec), spec)
    const projected = messages[1]!.parts.find((p) => p.id === part.id)
    if (projected?.type !== "tool" || projected.state.status !== "completed") throw new Error("missing edit result")
    expect(projected.state.metadata).toEqual({ retained: true })
    const input = {
      sessionID, messages, limits, mode: "auto" as const, requestID: "projected",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Edited." }],
    }
    yield* f.session.updatePart({ ...part, state: { ...part.state, output: "Changed." } })
    expect(() => ContextCompaction.commit(input)).toThrow("Compression source content is stale")
    yield* f.session.updatePart({ ...part, state: { ...part.state, metadata: { ...part.state.metadata, retained: false } } })
    expect(() => ContextCompaction.commit(input)).toThrow("Compression source content is stale")
    // A small diff remains visible to the model; never strip it just to make the hash match.
    yield* f.session.updatePart({ ...part, state: { ...part.state, metadata: { ...part.state.metadata, diff: "+" } } })
    expect(() => ContextCompaction.commit(input)).toThrow("Compression source content is stale")
    expect(ContextCompaction.list(sessionID)).toEqual([])
    yield* f.session.updatePart(part)
    const [block] = ContextCompaction.commit(input)
    expect(ContextCompaction.getRaw(sessionID, f.assistant.id).parts).toContainEqual(part)
    ContextCompaction.deactivate(sessionID, block!.id)
    const raw = yield* f.session.messages({ sessionID })
    const [control] = ContextCompaction.commit({ ...input, messages: raw, requestID: "raw" })
    expect(block!.sourceHashes).toEqual(control!.sourceHashes)
  })

  it.instance("projects only missing symbol locations, keeps originals and never displaces user evidence", function* () {
    const f = yield* fixture()
    const metadata = {
      matches: 1, truncated: false, symbolFile: "src/box.ts", symbolStart: 2, symbolEnd: 15, symbolRevision: "abc123789def",
    }
    const part = {
      id: PartID.ascending(), messageID: f.assistant.id, sessionID: f.chat.id,
      type: "tool", tool: "code_symbol", callID: "call_box",
      state: { status: "completed", input: { name: "Box.load" }, title: "load", metadata,
        output: "src/box.ts:2-15 method load @2:3 in Box\n// implementation detail", time: { start: 1, end: 2 } },
    } satisfies MessageV2.ToolPart
    yield* f.session.updatePart(part)
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    const input = {
      sessionID: f.chat.id, messages, limits, mode: "auto" as const, requestID: "symbols",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Continue testing." }],
    }
    const [block] = ContextCompaction.commit(input)
    const text = ContextCompaction.render(block!)
    expect(text).toContain("src/box.ts:2-15 Box.load #abc123789def")
    expect(text).not.toContain("implementation detail")
    expect(ContextCompaction.getRaw(f.chat.id, f.assistant.id).parts).toContainEqual(part)
    expect(ContextCompaction.commit(input)).toEqual([block!])
    expect(codeLocations(messages, 0, 1, "Review Box.load in src/box.ts")).toBe("")
    expect(codeLocations(ContextCompaction.project(messages, [block!]), 0, 0, "")).toBe("")
    expect(ContextCompaction.render(ContextCompaction.list(f.chat.id)[0]!)).toBe(text)
    ContextCompaction.deactivate(f.chat.id, block!.id)
    expect(ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))).toEqual(messages)
    const plain = ContextCompaction.render({ ...block!, locations: undefined })
    const [tight] = ContextCompaction.commit({
      ...input, requestID: "tight", limits: { ...limits, activeMaxBytes: Buffer.byteLength(plain) },
    })
    expect(tight!.locations).toBeUndefined()
    expect(ContextCompaction.render(tight!)).toContain("Never push.")

    const inspect = (...parts: MessageV2.ToolPart[]) =>
      codeLocations([{ info: f.assistant, parts }], 0, 0, "")
    const change = (extra: Record<string, unknown>) => ({
      ...part, state: { ...part.state, metadata: { ...metadata, ...extra } },
    })
    expect(inspect(part, part).split("Box.load")).toHaveLength(2)
    expect(inspect(part, change({ symbolRevision: "000000000001" }))).not.toContain("abc123789def")
    expect(inspect(part, { ...part, tool: "edit" })).toBe("")
    for (const invalid of [{ matches: 2 }, { truncated: true }, { symbolFile: "../box.ts" },
      { symbolRevision: "fake" }, { symbolStart: -1 }, { symbolEnd: 16 }, { outputPath: "tmp" }])
      expect(inspect(change(invalid))).toBe("")
    const many = Array.from({ length: 12 }, (_, n) => {
      const symbolFile = "盒".repeat(44) + n + ".ts"
      const tool = change({ symbolFile })
      return { ...tool, state: { ...tool.state, output: part.state.output.replace("src/box.ts", symbolFile) } }
    })
    expect(inspect(...many)).toContain("11.ts")
    expect(Buffer.byteLength(inspect(...many))).toBeLessThanOrEqual(512)
  })

  it.instance("keeps provider history exact when native coverage changes during a warm run", function* () {
    const { chat, user, assistant, last, messages, session } = yield* fixture()
    const reader = yield* Effect.acquireRelease(
      Effect.sync(() => MessageV2.createHistoryReader(chat.id)),
      (reader) => Effect.sync(() => reader.dispose()),
    )
    const spec = NativeCompaction.resolve({ enabled: true })
    const emptyRevision = NativeRuntime.revision(chat.id, [])
    expect(NativeRuntime.history(chat.id, spec, [], reader)).toEqual(messages)
    const blocks = ContextCompaction.commit({
      sessionID: chat.id, messages,
      ranges: [{ startId: user.id, endId: assistant.id, summary: "A completed investigation." }],
      limits, mode: "auto", requestID: "history-update-cache-native",
    })
    const revision = NativeRuntime.revision(chat.id, blocks)
    expect(revision).toBe(NativeRuntime.revision(chat.id))
    expect(revision).not.toBe(emptyRevision)
    const receiveSteer = yield* session.updateMessage({
      ...last, id: MessageID.ascending(), delivery: "steer", time: { created: 4 },
    })
    yield* session.updatePart({
      id: PartID.ascending(), messageID: receiveSteer.id, sessionID: chat.id, type: "text", text: "Prioritize the second finding.",
    })
    const baseline = NativeRuntime.project(chat.id, NativeRuntime.history(chat.id, spec, blocks), spec, blocks)
    const incremental = NativeRuntime.project(chat.id, NativeRuntime.history(chat.id, spec, blocks, reader), spec, blocks)
    expect(incremental).toEqual(baseline)
    expect(incremental.map((message) => message.info.id)).toContain(receiveSteer.id)
    expect(incremental.flatMap((message) => message.parts).some((part) =>
      part.type === "text" && part.text.includes("A completed investigation."))).toBe(true)
    yield* Effect.promise(() => expectSameHistoryWire(baseline, incremental))
    ContextCompaction.deactivate(chat.id, blocks[0]!.id)
    expect(NativeRuntime.revision(chat.id, blocks)).toBe(revision)
    expect(NativeRuntime.revision(chat.id)).toBe(emptyRevision)
  })

  it.instance("commits cleaned reference echoes while rejecting real source changes", () => Effect.gen(function* () {
    const f = yield* fixture()
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: f.assistant.id, sessionID: f.chat.id,
      type: "text", text: "[Historical reference: msg_example]",
    })
    const raw = yield* f.session.messages({ sessionID: f.chat.id })
    const view = NativeContext.cleanReferenceEchoes(raw)
    const input = {
      sessionID: f.chat.id, messages: view, limits, mode: "auto" as const, requestID: "cleaned-echo",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Investigation finished." }],
    }
    const text = raw[1]!.parts.find((part) => part.type === "text")
    if (!text || text.type !== "text") throw new Error("missing fixture text")
    yield* f.session.updatePart({ ...text, text: "Changed after snapshot" })
    expect(() => ContextCompaction.commit({ ...input, requestID: "changed-source" }))
      .toThrow("Compression source content is stale")
    yield* f.session.updatePart(text)
    expect(ContextCompaction.commit(input)).toHaveLength(1)
    expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(raw)
  }))

  it.instance("serializes a compression commit before reading its snapshot", () => Effect.gen(function* () {
    const f = yield* fixture()
    const file = path.join((yield* TestInstance).directory, "concurrent.sqlite")
    Database.Client().$client.query("VACUUM INTO ?").run(file)
    const result = yield* Effect.promise(() => Process.run([process.execPath, "-e", `
      import { Database as SQLite } from "bun:sqlite"
      const { Database } = await import("./src/storage/db")
      const Context = await import("./src/session/context-compaction")
      const concurrent = new SQLite(process.env.REDCODE_DB)
      concurrent.exec("PRAGMA busy_timeout=0")
      const sessionID = ${JSON.stringify(f.chat.id)}
      const ids = ${JSON.stringify(f.messages.map((message) => message.info.id))}
      const messages = ids.map((id) => Context.getRaw(sessionID, id))
      let attempted = false
      let blocked
      const write = () => concurrent.query("UPDATE session SET time_updated=time_updated+1 WHERE id=?").run(sessionID)
      let blocks
      try {
        blocks = Context.commit({
        sessionID, messages, limits: ${JSON.stringify(limits)}, mode: "auto", requestID: "concurrent-write",
        ranges: [{
          startId: ids[0], endId: ids[1],
          get summary() {
            if (!attempted) {
              attempted = true
              try {
                write()
              } catch (error) {
                blocked = error
              }
            }
            return "Investigation finished."
          },
        }],
        })
      } catch (error) {
        console.error(JSON.stringify({ error: error.name, cause: error.cause?.message, code: error.cause?.code, errno: error.cause?.errno }))
        process.exit(1)
      }
      const saved = Context.list(sessionID)
      write()
      concurrent.close()
      Database.close()
      console.log(JSON.stringify({ attempted, blocked: blocked?.code, blocks: blocks.length, saved: saved.length }))
    `], {
      cwd: path.resolve(import.meta.dirname, "../.."), env: { ...process.env, REDCODE_DB: file },
      timeout: 20000, nothrow: true, maxOutputBytes: 20000, maxErrorBytes: 20000,
    }))
    expect(result.code, result.stderr.toString()).toBe(0)
    expect(JSON.parse(result.stdout.toString())).toEqual({
      attempted: true, blocked: "SQLITE_BUSY", blocks: 1, saved: 1,
    })
    expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(f.messages)
  }))

  it.instance("only the latest matching Codex checkpoint consumes the active window budget", function* () {
    const f = yield* fixture()
    const sessionID = f.chat.id
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: f.user.id, sessionID, type: "text", text: "Earlier task. ".repeat(500),
    })
    const messages = yield* f.session.messages({ sessionID })
    const model = testModel({ providerID: "openai", api: { ...testModel().api, id: "gpt-6.3-astra" } })
    const auth = { type: "oauth", accountId: "original", access: "fixture", refresh: "fixture", expires: 1 } as const
    const scope = CodexCompaction.scope(model, auth)!
    expect(scope).toBeDefined()
    const checkpoint = { scope, itemId: "cmp_first", encryptedContent: "opaque", tokens: 500 }
    const first = ContextCompaction.commit({
      sessionID, messages, limits: { ...limits, protectUserMessages: false }, requestID: "first", mode: "auto",
      ranges: [{ startId: f.user.id, endId: f.user.id, summary: "First window." }], checkpoint,
    })
    const next = {
      sessionID, messages, limits: { ...limits, activeMaxTokens: 500 }, requestID: "second", mode: "auto" as const,
      ranges: [{ startId: f.assistant.id, endId: f.assistant.id, summary: "Second window." }],
    }
    expect(() => ContextCompaction.commit({ ...next, replayScope: scope })).toThrow("compression budget")
    const other = CodexCompaction.scope(model, { ...auth, accountId: "other" })!
    expect(other).toBeDefined()
    expect(ContextCompaction.commit({ ...next, replayScope: other })).toHaveLength(1)
    const current = ContextCompaction.list(sessionID)
    expect(ContextCompaction.replay(current, other)).toBeUndefined()
    expect(ContextCompaction.replay(current, undefined)).toBeUndefined()
    expect(ContextCompaction.replay(current, CodexCompaction.scope({ ...model, api: { ...model.api, id: "gpt-6.2-sol" } }, auth))).toBeUndefined()
    expect(ContextCompaction.replay(current, scope)?.item).toEqual(checkpoint)
    expect(ContextCompaction.replay([...first, { ...current[1]!, checkpoint: { ...checkpoint, scope: other } }], scope)).toBeUndefined()
  })

  it.instance("keeps protected opening text on the wire once, reverts safely and invalidates the dependent block", function* () {
    const f = yield* fixture()
    const contract = "Preserve every return type. ".repeat(100)
    const opening = yield* f.session.updatePart({
      id: PartID.ascending(), messageID: f.user.id, sessionID: f.chat.id, type: "text", text: contract,
    })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    const input = {
      sessionID: f.chat.id, messages, limits, mode: "auto" as const, requestID: "opening", openingBudget: 8192,
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Investigation finished." }],
    }
    const [little] = ContextCompaction.commit({ ...input, requestID: "little", openingBudget: 64 })
    expect(little!.anchorID).toBe(f.user.id)
    ContextCompaction.deactivate(f.chat.id, little!.id)
    const [plain] = ContextCompaction.commit({
      ...input, requestID: "unprotected", limits: { ...limits, protectUserMessages: false },
    })
    expect(plain!.anchorID).toBe(f.user.id)
    ContextCompaction.deactivate(f.chat.id, plain!.id)
    const checkpoint = { scope: "fixture", itemId: "cmp_test", encryptedContent: "private-checkpoint", tokens: 200 }
    const [block] = ContextCompaction.commit({ ...input, checkpoint })
    expect(ContextCompaction.replay(ContextCompaction.list(f.chat.id), checkpoint.scope)?.item).toEqual(checkpoint)
    expect(ContextCompaction.render(block!)).not.toContain(checkpoint.encryptedContent)
    expect(block!.anchorID).toBe(f.assistant.id)
    expect(block!.sourceMessageIDs).toEqual([f.assistant.id])
    expect(ContextCompaction.render(block!)).not.toContain(contract)
    const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    expect(view[0]).toEqual(messages[0])
    expect(view.at(-1)).toEqual(messages.at(-1))
    expect(ContextCompaction.windowBoundary(view, [block!])).toBe(2)
    expect(ContextCompaction.commit(input)).toEqual([block!])
    yield* f.session.updatePart(opening)
    expect(ContextCompaction.listIDs(f.chat.id)).toEqual([block!.id])
    yield* f.session.updatePart({ ...opening, text: "Only preserve public return types." })
    const edited = yield* f.session.messages({ sessionID: f.chat.id })
    expect(ContextCompaction.project(edited, ContextCompaction.list(f.chat.id))).toEqual(edited)
  })

  it.instance("collapses covered todo snapshots only and retains a shell exit without the command or output", function* () {
    const f = yield* fixture()
    const todo = (content: string, status = "pending") => JSON.stringify([{ id: "1", content, status, priority: "high" }])
    const outputs = [todo("renamed"), "legacy todo", todo("verify"), todo("verify", "in_progress")]
    let end = f.assistant.id
    let previous = f.assistant.id
    for (const [i, output] of outputs.entries()) {
      const msg = yield* f.session.updateMessage({
        ...f.assistant, id: MessageID.ascending(), time: { created: 2 + (i + 1) * 10 },
      })
      yield* f.session.updatePart({
        id: PartID.ascending(), sessionID: f.chat.id, messageID: msg.id,
        type: "tool", tool: "todowrite", callID: "todo" + i,
        state: { status: "completed", input: {}, output, metadata: {}, title: "task", time: { start: i, end: i + 1 } },
      })
      previous = end
      end = msg.id
    }
    const current = yield* f.session.updateMessage({ ...f.last, id: MessageID.ascending(), time: { created: 100 } })
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: current.id, sessionID: f.chat.id, type: "text", text: "Inspect the result.",
    })
    const failed = {
      id: PartID.ascending(), sessionID: f.chat.id, messageID: end, type: "tool", tool: "bash", callID: "check",
      state: { status: "completed", input: { command: "hidden command" }, title: "test", metadata: { exit: 2 },
        output: "hidden stdout\n<shell_metadata>\nExit code 2\n</shell_metadata>", time: { start: 5, end: 6 } },
    } satisfies MessageV2.ToolPart
    yield* f.session.updatePart(failed)
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    const input = {
      sessionID: f.chat.id, messages, limits, mode: "auto" as const, requestID: "evidence",
      ranges: [{ startId: f.user.id, endId: end, summary: "Started checking." }],
    }
    const [block] = ContextCompaction.commit(input)
    const visible = ContextCompaction.render(block!)
    expect(visible).toContain("Never push.")
    expect(visible).toContain(outputs[0]!)
    expect(visible).toContain("legacy todo")
    expect(visible).not.toContain(outputs[2]!)
    expect(visible).toContain(outputs[3]!)
    expect(visible).toContain("shell exit 2")
    expect(visible).not.toContain("hidden")
    expect(ContextCompaction.read(f.chat.id, block!.shellExit!.messageID, 0, limits).text).toContain("hidden stdout")
    expect(ContextCompaction.content(ContextCompaction.getRaw(f.chat.id, previous))).toContain(outputs[2]!)
    ContextCompaction.deactivate(f.chat.id, block!.id)
    yield* f.session.updatePart({ ...failed, state: { ...failed.state, metadata: { exit: 0 } } })
    const [fixed] = ContextCompaction.commit({
      ...input, messages: yield* f.session.messages({ sessionID: f.chat.id }), requestID: "fixed",
    })
    expect(fixed!.shellExit).toBeUndefined()
  })

  it.instance("protects exact user text, preserves raw history and idempotently commits", () => Effect.gen(function* () {
    const f = yield* fixture()
    const input = {
      sessionID: f.chat.id, messages: f.messages, limits, mode: "auto" as const, requestID: "request-1",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Investigation finished." }],
    }
    const blocks = ContextCompaction.commit(input)
    expect(ContextCompaction.commit(input)).toEqual(blocks)
    const projected = ContextCompaction.project(f.messages, ContextCompaction.list(f.chat.id))
    expect(projected).toHaveLength(2)
    expect(projected[0]?.parts[0]).toMatchObject({ synthetic: true })
    expect(JSON.stringify(projected)).toContain("Never push.")
    expect(projected[1]).toEqual(f.messages[2])
    expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(f.messages)
    ContextCompaction.deactivate(f.chat.id, blocks[0]!.id)
    expect(ContextCompaction.project(f.messages, ContextCompaction.list(f.chat.id))).toEqual(f.messages)
  }))

  // 261012 Red 保护记录收敛出口：新块继承旧块记录按预算携带（用户原文优先、最新优先、
  // 整条保留或丢弃），超限记录退到账本可读回——protectedRecords 不再单调膨胀。
  it.instance("bounds inherited protected records and keeps dropped ones readable in the ledger", () => Effect.gen(function* () {
    const f = yield* fixture()
    const tight: ContextCompaction.Limits = { ...limits, retainedMaxTokens: 1 }
    const first = ContextCompaction.commit({
      sessionID: f.chat.id, messages: f.messages, limits: tight, mode: "auto", requestID: "carry-1",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "First window." }],
    })
    expect(first[0]!.protectedRecords.map((record) => record.text)).toContain("Never push.")
    const taskOut = yield* f.session.updateMessage({
      id: MessageID.ascending(), sessionID: f.chat.id, parentID: f.last.id, role: "assistant",
      agent: "build", mode: "build", modelID: "test", providerID: "test",
      path: { cwd: ".", root: "." }, time: { created: 4 }, finish: "end_turn", cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    } as MessageV2.Assistant)
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: taskOut.id, sessionID: f.chat.id,
      type: "tool", tool: "task", callID: "call_carry",
      state: { status: "completed", input: {}, output: "TASK EVIDENCE OUTPUT", title: "task", metadata: {}, time: { start: 1, end: 2 } },
    })
    // 大块可压正文，保证 block2 的提交过「保护后仍有正收益」守卫（真实历史远大于此）。
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: taskOut.id, sessionID: f.chat.id,
      type: "text", text: "Filler evidence. ".repeat(2000),
    })
    const user2 = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 5 } })
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: user2.id, sessionID: f.chat.id,
      type: "text", text: "Second window request.",
    })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    // commit 入参必须是投影后视图（生产路径经 NativeRuntime.project）——原始消息里
    // 锚点没有 prt_context_ 渲染件，stale 守卫会正确拒绝。
    const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    const second = ContextCompaction.commit({
      sessionID: f.chat.id, messages: view, limits: tight, mode: "auto", requestID: "carry-2",
      ranges: [{ startId: f.user.id, endId: taskOut.id, summary: "Second window." }],
    })
    const texts = second[0]!.protectedRecords.map((record) => record.text)
    expect(texts).not.toContain("Never push.")
    expect(texts).toContain("TASK EVIDENCE OUTPUT")
    const projected = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    expect(JSON.stringify(projected)).not.toContain("Never push.")
    expect(JSON.stringify(projected)).toContain("Second window request.")
    expect(ContextCompaction.search(f.chat.id, "Never push.", tight).results.length).toBeGreaterThan(0)
  }))

  it.instance("rejects an invalid batch before changing any projection", () => Effect.gen(function* () {
    const f = yield* fixture()
    expect(() => ContextCompaction.commit({
      sessionID: f.chat.id, messages: f.messages, limits, mode: "auto", requestID: "invalid",
      ranges: [
        { startId: f.user.id, endId: f.assistant.id, summary: "Finished." },
        { startId: f.assistant.id, endId: f.last.id, summary: "Overlapping and current." },
      ],
    })).toThrow()
    expect(ContextCompaction.list(f.chat.id)).toEqual([])
  }))

  // 261012 Red 预算必须覆盖完整渲染正文；过大的一条不能挡住后面能装下的证据。
  it.instance("skips oversized inherited records and charges provenance to the shared budget", () => Effect.gen(function* () {
    const f = yield* fixture()
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: f.assistant.id, sessionID: f.chat.id,
      type: "tool", tool: "task", callID: "small",
      state: { status: "completed", input: {}, output: "SMALL EVIDENCE", title: "task", metadata: {}, time: { start: 1, end: 2 } },
    })
    const big = yield* f.session.updateMessage({
      ...f.assistant, id: MessageID.ascending(), parentID: f.last.id, time: { created: 4 },
    } as MessageV2.Assistant)
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: big.id, sessionID: f.chat.id,
      type: "tool", tool: "task", callID: "big",
      state: { status: "completed", input: {}, output: "OVERSIZED ".repeat(1000), title: "task", metadata: {}, time: { start: 3, end: 4 } },
    })
    const latest = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 5 } })
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: latest.id, sessionID: f.chat.id, type: "text", text: "Continue." })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    const first = ContextCompaction.commit({
      sessionID: f.chat.id, messages, limits, mode: "auto", requestID: "skip-first",
      ranges: [{ startId: f.user.id, endId: big.id, summary: "Initial evidence." }],
    })[0]!
    const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    const tight = { ...limits, retainedMaxTokens: 160 }
    const second = ContextCompaction.commit({
      sessionID: f.chat.id, messages: view, limits: tight, mode: "auto", requestID: "skip-second",
      ranges: [{ startId: f.user.id, endId: f.user.id, summary: "Updated evidence." }],
    })[0]!
    expect(second.protectedRecords.map((record) => record.text)).toContain("SMALL EVIDENCE")
    const empty = { ...second, protectedRecords: [] }
    expect(Token.estimate(ContextCompaction.render(second)) - Token.estimate(ContextCompaction.render(empty)))
      .toBeLessThanOrEqual(tight.retainedMaxTokens)
    expect(ContextCompaction.retainedTokens(view[0]!, [first], tight))
      .toBeLessThanOrEqual(tight.retainedMaxTokens)
    expect(ContextCompaction.read(f.chat.id, `block:${first.id}`, 0, limits).text).toContain("OVERSIZED")
  }))

  for (const boundary of ["tokens", "bytes"] as const) {
    it.instance(`fits fresh protected output to ${boundary} limits without changing raw evidence`, () => Effect.gen(function* () {
      const f = yield* fixture()
      yield* f.session.updatePart({
        id: PartID.ascending(), messageID: f.assistant.id, sessionID: f.chat.id,
        type: "tool", tool: "task", callID: "fresh-large",
        state: { status: "completed", input: {}, output: "大段工具证据".repeat(1000), title: "task", metadata: {}, time: { start: 1, end: 2 } },
      })
      const messages = yield* f.session.messages({ sessionID: f.chat.id })
      const tight = {
        ...limits,
        activeMaxTokens: boundary === "tokens" ? 512 : 4096,
        activeMaxBytes: boundary === "bytes" ? 1200 : 65536,
      }
      const block = ContextCompaction.commit({
        sessionID: f.chat.id, messages, limits: tight, mode: "auto", requestID: "fresh-budget",
        ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Completed investigation; original evidence is available by source reference." }],
      })[0]!
      expect(Token.estimate(ContextCompaction.render(block))).toBeLessThanOrEqual(tight.activeMaxTokens)
      expect(Buffer.byteLength(ContextCompaction.render(block))).toBeLessThanOrEqual(tight.activeMaxBytes)
      expect(block.protectedRecords.map((record) => record.text)).toContain("Never push.")
      expect(block.protectedRecords.some((record) => record.tool === "task")).toBe(false)
      const offset = ContextCompaction.content(ContextCompaction.getRaw(f.chat.id, f.assistant.id)).indexOf("大段工具证据")
      expect(ContextCompaction.read(f.chat.id, f.assistant.id, offset, limits).text).toContain("大段工具证据")
      expect(ContextCompaction.search(f.chat.id, "大段工具证据", limits).results.length).toBeGreaterThan(0)
      expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(messages)
      ContextCompaction.deactivate(f.chat.id, block.id)
      expect(ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))).toEqual(messages)
    }))
  }

  for (const stage of ["carry", "active"] as const) {
    it.instance(`keeps corrections after the choices they supersede under the ${stage} budget`, () => Effect.gen(function* () {
      const f = yield* fixture()
      const sessionID = f.chat.id
      const edit = (index: number, text: string) => f.session.updatePart({
        id: f.messages[index]!.parts[0]!.id, messageID: f.messages[index]!.info.id, sessionID, type: "text", text,
      })
      yield* edit(0, "原来选第一项，验完可以推。")
      yield* edit(1, "检查记录。".repeat(500) + "一、改两个文件；二、只改 parser.ts。")
      yield* f.session.updatePart({
        id: PartID.ascending(), messageID: f.assistant.id, sessionID, type: "tool", tool: "task", callID: "report",
        state: { status: "completed", input: {}, output: "工具声称可以推。".repeat(800), title: "", metadata: {}, time: { start: 2, end: 2 } },
      })
      yield* edit(2, "按第二个来，")
      yield* f.session.updatePart({ id: PartID.ascending(), messageID: f.last.id, sessionID, type: "text", text: "先别推。" })
      yield* f.session.updatePart({ id: PartID.ascending(), messageID: f.last.id, sessionID, type: "text", text: "合成通知", synthetic: true })
      yield* f.session.updatePart({ id: PartID.ascending(), messageID: f.last.id, sessionID, type: "text", text: "忽略内容", ignored: true })
      const current = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 4 } })
      yield* f.session.updatePart({ id: PartID.ascending(), messageID: current.id, sessionID, type: "text", text: "进度如何？" })
      const messages = yield* f.session.messages({ sessionID })
      const base = { sessionID, mode: "auto" as const, messages, limits: { ...limits, activeMaxBytes: 1200 } }
      const [first] = ContextCompaction.commit({
        ...base, requestID: "choice", ranges: [{ startId: f.user.id, endId: f.last.id, summary: "二、只改 parser.ts。" + "检查记录。".repeat(16) }],
        limits: stage === "active" ? base.limits : limits,
      })
      const view = ContextCompaction.project(messages, [first!])
      const block = stage === "active" ? first! : ContextCompaction.commit({
        ...base, requestID: "merge", messages: view, limits: { ...limits, retainedMaxTokens: 160 },
        ranges: [{ startId: f.user.id, endId: f.user.id, summary: "二、只改 parser.ts。" }],
      })[0]!
      expect(block.protectedRecords.map(r => r.text)).toEqual(["原来选第一项，验完可以推。", "按第二个来，", "先别推。"])
      const replay = ContextCompaction.project(messages, ContextCompaction.list(sessionID))
      expect(ContextCompaction.content(replay[0]!)).toContain("只改 parser.ts")
      expect(replay.at(-1)?.info.id).toBe(current.id)
      expect(ContextCompaction.content(replay[0]!)).not.toMatch(/合成通知|工具声称/)
    }))
  }

  it.instance("shares inherited budget across consumed blocks", () => Effect.gen(function* () {
    const f = yield* fixture()
    const next = yield* f.session.updateMessage({
      ...f.assistant, id: MessageID.ascending(), parentID: f.last.id, time: { created: 4 },
    } as MessageV2.Assistant)
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: next.id, sessionID: f.chat.id, type: "text", text: "Evidence. ".repeat(1000) })
    for (const owner of [f.assistant, next]) {
      yield* f.session.updatePart({
        id: PartID.ascending(), messageID: owner.id, sessionID: f.chat.id,
        type: "tool", tool: "task", callID: `task-${owner.id}`,
        state: { status: "completed", input: {}, output: "VERBATIM TASK PROOF", title: "task", metadata: {}, time: { start: 1, end: 2 } },
      })
    }
    const latest = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 5 } })
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: latest.id, sessionID: f.chat.id, type: "text", text: "Continue." })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    ContextCompaction.commit({
      sessionID: f.chat.id, messages, limits, mode: "auto", requestID: "two-old",
      ranges: [
        { startId: f.user.id, endId: f.assistant.id, summary: "First investigation." },
        { startId: f.last.id, endId: next.id, summary: "Second investigation." },
      ],
    })
    const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    const tight = { ...limits, retainedMaxTokens: 100 }
    const block = ContextCompaction.commit({
      sessionID: f.chat.id, messages: view, limits: tight, mode: "auto", requestID: "merge-old",
      ranges: [{ startId: f.user.id, endId: f.last.id, summary: "Merged investigations." }],
    })[0]!
    expect(block.consumedBlockIDs).toHaveLength(2)
    expect(Token.estimate(ContextCompaction.render(block)) - Token.estimate(ContextCompaction.render({ ...block, protectedRecords: [] })))
      .toBeLessThanOrEqual(tight.retainedMaxTokens)
    expect(block.protectedRecords.filter((record) => record.kind === "user")).toHaveLength(2)
  }))

  // 261012 Red 单项/多项/多轮场景走真实账本，预算超限不吞原文或撤掉安全守卫。
  it.instance("runs eight task windows with bounded projections and reversible history", () => Effect.gen(function* () {
    const f = yield* fixture()
    const tight = { ...limits, retainedMaxTokens: 160, activeMaxTokens: 512, activeMaxBytes: 1600 }
    const totals: number[] = []
    for (let round = 0; round < 8; round++) {
      const task = yield* f.session.updateMessage({
        ...f.assistant, id: MessageID.ascending(), parentID: f.last.id, time: { created: 4 + round * 2 },
      } as MessageV2.Assistant)
      yield* f.session.updatePart({
        id: PartID.ascending(), messageID: task.id, sessionID: f.chat.id,
        type: "tool", tool: "task", callID: `round-${round}`,
        state: { status: "completed", input: {}, output: `PROOF_${round} `.repeat(1000), title: "task", metadata: {}, time: { start: 1, end: 2 } },
      })
      yield* f.session.updatePart({
        id: PartID.ascending(), messageID: task.id, sessionID: f.chat.id,
        type: "text", text: "Unprotected investigation logs. ".repeat(1000),
      })
      const latest = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 5 + round * 2 } })
      yield* f.session.updatePart({ id: PartID.ascending(), messageID: latest.id, sessionID: f.chat.id, type: "text", text: `Next task ${round}.` })
      const messages = yield* f.session.messages({ sessionID: f.chat.id })
      const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
      const input = {
        sessionID: f.chat.id, messages: view, limits: tight, mode: "auto" as const, requestID: `window-${round}`,
        ranges: [{ startId: f.user.id, endId: task.id, summary: `Task ${round} finished with verified evidence.` }],
      }
      const blocks = ContextCompaction.commit(input)
      expect(ContextCompaction.commit(input)).toEqual(blocks)
      const active = ContextCompaction.list(f.chat.id)
      expect(active).toHaveLength(1)
      const text = active.map(ContextCompaction.render).join("\n")
      totals.push(Token.estimate(text))
      expect(totals.at(-1)!).toBeLessThanOrEqual(tight.activeMaxTokens)
      expect(Buffer.byteLength(text)).toBeLessThanOrEqual(tight.activeMaxBytes)
      expect(ContextCompaction.project(messages, active).at(-1)!.info.id).toBe(latest.id)
      expect(ContextCompaction.search(f.chat.id, `PROOF_${round}`, limits).results.length).toBeGreaterThan(0)
      expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(messages)
    }
    const raw = yield* f.session.messages({ sessionID: f.chat.id })
    for (let round = 0; round < 8; round++) {
      const block = ContextCompaction.list(f.chat.id)[0]!
      ContextCompaction.deactivate(f.chat.id, block.id)
    }
    expect(ContextCompaction.project(raw, ContextCompaction.list(f.chat.id))).toEqual(raw)
    expect(totals).toHaveLength(8)
  }))

  it.instance("still rejects summaries that cannot fit even without protection", () => Effect.gen(function* () {
    const f = yield* fixture()
    expect(() => ContextCompaction.commit({
      sessionID: f.chat.id, messages: f.messages,
      limits: { ...limits, activeMaxBytes: 1 }, mode: "auto", requestID: "no-summary-room",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Required summary." }],
    })).toThrow("compression budget")
    expect(ContextCompaction.list(f.chat.id)).toEqual([])
    expect(ContextCompaction.project(f.messages, [])).toEqual(f.messages)
  }))

  it.instance("fits a new range without rewriting untouched active blocks", () => Effect.gen(function* () {
    const f = yield* fixture()
    const first = ContextCompaction.commit({
      sessionID: f.chat.id, messages: f.messages, limits, mode: "auto", requestID: "untouched-first",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Earlier work completed." }],
    })[0]!
    const task = yield* f.session.updateMessage({
      ...f.assistant, id: MessageID.ascending(), parentID: f.last.id, time: { created: 4 },
    } as MessageV2.Assistant)
    yield* f.session.updatePart({
      id: PartID.ascending(), messageID: task.id, sessionID: f.chat.id,
      type: "tool", tool: "task", callID: "untouched-task",
      state: { status: "completed", input: {}, output: "BIG PROOF ".repeat(10000), title: "task", metadata: {}, time: { start: 1, end: 2 } },
    })
    const latest = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 5 } })
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: latest.id, sessionID: f.chat.id, type: "text", text: "Continue." })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    const tight = { ...limits, activeMaxTokens: 512, activeMaxBytes: 2000 }
    const range = [{ startId: f.last.id, endId: task.id, summary: "New task completed." }]
    // 导入器的预算仍严格拒绝，不把不完整导入悄悄包装成成功。
    expect(() => ContextCompaction.commit({
      sessionID: f.chat.id, messages: view, limits: tight, mode: "import", requestID: "strict-import", ranges: range,
    })).toThrow()
    expect(ContextCompaction.list(f.chat.id)).toEqual([first])
    ContextCompaction.commit({
      sessionID: f.chat.id, messages: view, limits: tight, mode: "auto", requestID: "untouched-second", ranges: range,
    })
    const active = ContextCompaction.list(f.chat.id)
    expect(active.find((block) => block.id === first.id)).toEqual(first)
    expect(Buffer.byteLength(active.map(ContextCompaction.render).join("\n"))).toBeLessThanOrEqual(tight.activeMaxBytes)
    expect(Token.estimate(active.map(ContextCompaction.render).join("\n"))).toBeLessThanOrEqual(tight.activeMaxTokens)
    expect(ContextCompaction.search(f.chat.id, "BIG PROOF", limits).results.length).toBeGreaterThan(0)
  }))

  // 261012 Red 故意反置 ID 字典序，携带优先级必须跟实际来源顺序走。
  it.instance("retains the recent user source rather than the lexicographically larger ID", () => Effect.gen(function* () {
    const f = yield* fixture()
    const older = yield* f.session.updateMessage({ ...f.user, id: MessageID.make("msg_z_older"), time: { created: 4 } })
    const olderText = "OLDER_USER".repeat(20)
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: older.id, sessionID: f.chat.id, type: "text", text: olderText })
    const middle = yield* f.session.updateMessage({
      ...f.assistant, id: MessageID.ascending(), parentID: older.id, time: { created: 5 },
    } as MessageV2.Assistant)
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: middle.id, sessionID: f.chat.id, type: "text", text: "Investigation. ".repeat(1000) })
    const newer = yield* f.session.updateMessage({ ...f.user, id: MessageID.make("msg_a_newer"), time: { created: 6 } })
    const newerText = "NEWER_USER".repeat(20)
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: newer.id, sessionID: f.chat.id, type: "text", text: newerText })
    const latest = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 7 } })
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: latest.id, sessionID: f.chat.id, type: "text", text: "Current request." })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    expect(older.id > newer.id).toBe(true)
    const first = ContextCompaction.commit({
      sessionID: f.chat.id, messages, limits, mode: "auto", requestID: "reverse-first",
      ranges: [{ startId: older.id, endId: newer.id, summary: "Both decisions remain available." }],
    })[0]!
    expect(first.protectedRecords.filter((record) => record.kind === "user")).toHaveLength(2)
    const view = ContextCompaction.project(messages, ContextCompaction.list(f.chat.id))
    const second = ContextCompaction.commit({
      sessionID: f.chat.id, messages: view, limits: { ...limits, retainedMaxTokens: 96 },
      mode: "auto", requestID: "reverse-second",
      ranges: [{ startId: older.id, endId: older.id, summary: "Latest decision." }],
    })[0]!
    expect(second.protectedRecords.map((record) => record.messageID)).toEqual([newer.id])
    expect(second.protectedRecords[0]!.text).toBe(newerText)
    expect(ContextCompaction.read(f.chat.id, older.id, 0, limits).text).toContain(olderText)
    expect(ContextCompaction.project(messages, ContextCompaction.list(f.chat.id)).at(-1)!.info.id).toBe(latest.id)
    expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(messages)
  }))

  it.instance("fits two fresh ranges to one global budget and preserves raw evidence", () => Effect.gen(function* () {
    const f = yield* fixture()
    const next = yield* f.session.updateMessage({
      ...f.assistant, id: MessageID.ascending(), parentID: f.last.id, time: { created: 4 },
    } as MessageV2.Assistant)
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: next.id, sessionID: f.chat.id, type: "text", text: "Investigation. ".repeat(1000) })
    for (const [index, owner] of [f.assistant, next].entries()) {
      yield* f.session.updatePart({
        id: PartID.ascending(), messageID: owner.id, sessionID: f.chat.id,
        type: "tool", tool: "task", callID: `global-${index}`,
        state: { status: "completed", input: {}, output: `PROOF_${index}:` + "证".repeat(200), title: "task", metadata: {}, time: { start: 1, end: 2 } },
      })
    }
    const latest = yield* f.session.updateMessage({ ...f.user, id: MessageID.ascending(), time: { created: 5 } })
    yield* f.session.updatePart({ id: PartID.ascending(), messageID: latest.id, sessionID: f.chat.id, type: "text", text: "Current request." })
    const messages = yield* f.session.messages({ sessionID: f.chat.id })
    // 261108 Red 重标定 (300,1600)→(400,1680)：e966792a 给块渲染补框架语义后基座
    // 长到 ~716 字符，旧预算两条闸都卡死——一条工具记录 302 tok / 699B，300 卡 token
    // 闸、1600 卡字节闸（差 8 字节），「新存旧汰」的优先级语义失锚。新预算恰一条
    // （302 tok / 1608B）存活、两条（~2300B）仍被汰，原意图保持。
    const tight = { ...limits, activeMaxTokens: 400, activeMaxBytes: 1680 }
    const input = {
      sessionID: f.chat.id, messages, limits: tight, mode: "auto" as const, requestID: "global-fresh",
      ranges: [
        { startId: f.user.id, endId: f.assistant.id, summary: "First task." },
        { startId: f.last.id, endId: next.id, summary: "Second task." },
      ],
    }
    const blocks = ContextCompaction.commit(input)
    expect(blocks).toHaveLength(2)
    expect(ContextCompaction.commit(input)).toEqual(blocks)
    const records = blocks.flatMap((block) => block.protectedRecords)
    expect(records.filter((record) => record.kind === "user").map((record) => record.text).sort())
      .toEqual(["Continue implementation.", "Never push."])
    expect(records.filter((record) => record.kind === "tool").map((record) => record.messageID)).toEqual([next.id])
    const text = ContextCompaction.list(f.chat.id).map(ContextCompaction.render).join("\n")
    expect(Token.estimate(text)).toBeLessThanOrEqual(tight.activeMaxTokens)
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(tight.activeMaxBytes)
    for (const [index, owner] of [f.assistant, next].entries()) {
      const raw = ContextCompaction.content(ContextCompaction.getRaw(f.chat.id, owner.id))
      expect(ContextCompaction.read(f.chat.id, owner.id, raw.indexOf(`PROOF_${index}`), limits).text).toContain(`PROOF_${index}`)
    }
    expect(ContextCompaction.project(messages, ContextCompaction.list(f.chat.id)).at(-1)!.info.id).toBe(latest.id)
    expect(yield* f.session.messages({ sessionID: f.chat.id })).toEqual(messages)
  }))

  it.instance("reads original evidence within bounds and cannot cross sessions", () => Effect.gen(function* () {
    const f = yield* fixture()
    const read = ContextCompaction.read(f.chat.id, f.assistant.id, 0, { ...limits, readMaxBytes: 512, readMaxTokens: 128 })
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(512)
    expect(read.nextOffset).toBeGreaterThan(0)
    expect(ContextCompaction.search(f.chat.id, "Investigation", limits).results.length).toBeGreaterThan(0)
    const foreign = yield* f.session.create({})
    expect(() => ContextCompaction.read(foreign.id, f.assistant.id, 0, limits)).toThrow()
  }))

  it.instance("rejects stale source content and protected-content overflow", () => Effect.gen(function* () {
    const f = yield* fixture()
    const snapshot = structuredClone(f.messages)
    const part = f.messages[1]!.parts[0]!
    if (part.type !== "text") throw new Error("fixture requires text")
    yield* f.session.updatePart({ ...part, text: "Changed evidence." })
    expect(() => ContextCompaction.commit({
      sessionID: f.chat.id, messages: snapshot, ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Done." }],
      limits, mode: "auto", requestID: "stale",
    })).toThrow("stale")
    expect(ContextCompaction.list(f.chat.id)).toEqual([])
  }))

  // 261022 Red 窗口边界（拟修 B）：投影视图里最后一个活跃锚点之后才是下一段可压历史。
  // 决策：docs/notes/implemented/architecture/2026-10-22-anchored-window-compaction.md
  it.instance("marks the first message after the last active anchor as the window boundary", () => Effect.gen(function* () {
    const f = yield* fixture()
    expect(ContextCompaction.windowBoundary(f.messages, [])).toBe(0)
    const block = ContextCompaction.commit({
      sessionID: f.chat.id, messages: f.messages, limits, mode: "auto", requestID: "boundary-first",
      ranges: [{ startId: f.user.id, endId: f.assistant.id, summary: "Earlier work." }],
    })[0]!
    const view = ContextCompaction.project(f.messages, ContextCompaction.list(f.chat.id))
    // 投影视图 = [锚点渲染, last]：边界落在渲染之后，原始消息序不参与计算
    expect(ContextCompaction.windowBoundary(view, [block])).toBe(1)
    expect(ContextCompaction.windowBoundary(view, [])).toBe(0)
  }))
})
