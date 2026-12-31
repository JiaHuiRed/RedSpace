import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import { testEffect } from "../lib/effect"
import { Session } from "../../src/session/session"
import type { MessageV2 } from "../../src/session/message-v2"
import { MessageID, PartID } from "../../src/session/schema"
import { Config } from "../../src/config/config"
import { NativeCompaction } from "../../src/config/native-compaction"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "../../src/agent/agent"
import { Truncate } from "../../src/tool/truncate"
import { Tool } from "../../src/tool/tool"
import { ContextReadTool, ContextSearchTool, ContextRestoreTool } from "../../src/tool/context"
import * as Ledger from "../../src/session/context-compaction"
import { testModel } from "../fixture/model"
import { assistant, textPart, user } from "../fixture/session"

const it = testEffect(Layer.mergeAll(
  Session.defaultLayer, CrossSpawnSpawner.defaultLayer, Agent.defaultLayer, Truncate.defaultLayer, Config.defaultLayer,
))

it.instance("context_read requires a unique protected image source in the current session", () => Effect.gen(function* () {
  const session = yield* Session.Service
  const { id: sessionID } = yield* session.create({})
  const picture = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAFElEQVR4AQEJAPb/AAwZKP8MGSgAB84BmnnKnxUAAAAASUVORK5CYII="
  const source = yield* user(sessionID, "纠正：手动压缩并不表示接管。")
  const add = (messageID: MessageID, url: string) => session.updatePart({
    id: PartID.ascending(), sessionID, messageID, type: "file", mime: "image/png", url,
  })
  yield* add(source.id, picture)
  yield* add(source.id, picture)
  const other = yield* user(sessionID, "纠正：另一个页面。")
  yield* add(other.id, "https://example.invalid/unrelated.png")
  const broken = yield* user(sessionID, "损坏的附件")
  yield* add(broken.id, "data:image/png;base64,AAAA")
  const reply = yield* assistant(sessionID, broken.id, "/")
  yield* session.updatePart(textPart(sessionID, reply.id, "Review evidence. ".repeat(300)))
  yield* user(sessionID, "继续检查")
  const messages = yield* session.messages({ sessionID })
  const [block] = Ledger.commit({
    sessionID, messages, limits: NativeCompaction.resolve({ enabled: true }), mode: "auto", requestID: "pictures",
    ranges: [{ startId: source.id, endId: reply.id, summary: "Review the correction." }],
  })
  if (!block) throw new Error("Missing block")
  const ctx: Tool.Context = {
    sessionID, agent: "build", messageID: reply.id, messages: Ledger.project(messages, [block]),
    abort: new AbortController().signal, extra: { model: testModel() }, metadata: () => Effect.void,
    ask: req => Effect.sync(() => { expect(req.permission).toBe("context_read"); expect(req.patterns).toEqual([sessionID]) }),
  }
  const read = yield* Tool.init(yield* ContextReadTool)
  const config = yield* Config.Service
  const ref = `block:${block.id}`
  const query = { ref, imageQuote: "手动压缩" }
  yield* Effect.gen(function* () {
    const textOnly = yield* read.execute({ ref: source.id }, ctx)
    expect(textOnly.attachments?.length ?? 0).toBe(0)
    const denied = yield* read.execute(query, { ...ctx, ask: () => Effect.die("denied") }).pipe(Effect.exit)
    expect(denied._tag).toBe("Failure")
    const result = yield* read.execute(query, ctx)
    expect(result.attachments?.map(a => a.url)).toEqual([picture, picture])
    expect(result.output).toContain(source.id)
    expect(result.output).not.toContain("base64")
    const foreign = (yield* session.create({})).id
    const overWindow = yield* read.execute(query, ctx).pipe(Effect.provideService(Config.Service, {
      ...config, get: () => Effect.succeed({
        compaction: { native: { enabled: true } }, experimental: { mediaEviction: { keepRecent: 1 } },
      }),
    }))
    expect(overWindow.output).toContain("image window")
    const missing = [
      yield* read.execute({ ref, imageQuote: "纠正" }, ctx),
      overWindow,
      yield* read.execute({ ref: other.id, imageQuote: "手动压缩" }, ctx),
      yield* read.execute({ ref, imageQuote: "另一个页面" }, ctx),
      yield* read.execute({ ref, imageQuote: "损坏" }, ctx),
      yield* read.execute(query, { ...ctx, extra: { model: testModel({ capabilities: {
        input: { ...testModel().capabilities.input, image: false },
      } }) } }),
      yield* read.execute(query, { ...ctx, sessionID: foreign, ask: () => Effect.void }),
    ]
    expect(missing[0]?.output).toContain("ambiguous")
    for (const item of missing) {
      expect(item.attachments?.length ?? 0).toBe(0)
      expect(item.output).toContain("missing")
      expect(item.output).not.toContain("example.invalid")
    }
    Ledger.deactivate(sessionID, block.id)
    expect((yield* read.execute(query, ctx)).output).toContain("missing")
  }).pipe(Effect.provideService(Config.Service, {
    ...config, get: () => Effect.succeed({ compaction: { native: { enabled: true } } }),
  }))
}))

it.instance("native tools retrieve, search and restore engine compaction with scoped permissions", () => Effect.gen(function* () {
  const session = yield* Session.Service
  const info = yield* session.create({})
  const user = yield* session.updateMessage({
    id: MessageID.ascending(), sessionID: info.id, role: "user", time: { created: 1 },
    agent: "build", model: { providerID: "openai", modelID: "gpt-6.1-sol" } as MessageV2.User["model"],
  } as MessageV2.User)
  yield* session.updatePart({
    id: PartID.ascending(), sessionID: info.id, messageID: user.id, type: "text", text: "Never push.",
  })
  const assistant = yield* session.updateMessage({
    id: MessageID.ascending(), sessionID: info.id, role: "assistant" as const,
    parentID: user.id, time: { created: 2, completed: 3 }, agent: "build", mode: "build",
    modelID: "gpt-6.1-sol", providerID: "openai", path: { cwd: "/", root: "/" }, cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, finish: "stop",
  } as MessageV2.Assistant)
  yield* session.updatePart({
    id: PartID.ascending(), sessionID: info.id, messageID: assistant.id, type: "text",
    text: "Verified implementation evidence. ".repeat(500),
  })
  const current = { ...user, id: MessageID.ascending(), time: { created: 4 } }
  yield* session.updateMessage(current)
  yield* session.updatePart({
    id: PartID.ascending(), sessionID: info.id, messageID: current.id, type: "text", text: "Continue.",
  })
  const messages = yield* session.messages({ sessionID: info.id })
  const permissions: string[] = []
  const ctx: Tool.Context = {
    sessionID: info.id, messageID: assistant.id, agent: "build", callID: "history-read",
    abort: new AbortController().signal, messages,
    metadata: () => Effect.void,
    ask: (request) => Effect.sync(() => { permissions.push(request.permission) }),
  }
  const config = yield* Config.Service
  const read = yield* Tool.init(yield* ContextReadTool)
  const search = yield* Tool.init(yield* ContextSearchTool)
  const restore = yield* Tool.init(yield* ContextRestoreTool)
  yield* Effect.gen(function* () {
    const [block] = yield* Effect.sync(() => Ledger.commit({
      sessionID: info.id, messages, limits: NativeCompaction.resolve({ enabled: true }), mode: "auto",
      requestID: "engine-compaction-test",
      ranges: [{ startId: user.id, endId: assistant.id, summary: "Implementation verified." }],
    }))
    if (!block) throw new Error("engine compaction did not create a block")
    expect(block.mode).toBe("auto")
    const original = yield* read.execute({ ref: assistant.id }, ctx)
    expect(original.output).toContain("Verified implementation evidence")
    expect((yield* search.execute({ query: "Verified implementation evidence" }, ctx)).output).toContain(assistant.id)
    yield* restore.execute({ ref: `block:${block.id}` }, ctx)
    expect(Ledger.list(info.id)).toHaveLength(0)
    expect(permissions).toEqual(["context_read", "context_search", "context_restore"])
  }).pipe(Effect.provideService(Config.Service, {
    ...config, get: () => Effect.succeed({ compaction: { native: { enabled: true } } }),
  }))
}))
