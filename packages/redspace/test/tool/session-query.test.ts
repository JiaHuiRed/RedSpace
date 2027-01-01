import { describe, expect, test } from "bun:test"
import { Effect, Layer, Schema } from "effect"
import { eq, sql } from "drizzle-orm"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Config } from "@/config/config"
import { NativeCompaction } from "@/config/native-compaction"
import { WorkspaceID } from "@/control-plane/schema"
import { ProjectID } from "@/project/schema"
import { Agent } from "@/agent/agent"
import { Session } from "@/session/session"
import type { MessageV2 } from "@/session/message-v2"
import { MessageID, PartID, SessionID } from "@/session/schema"
import { MessageTable, PartTable, SessionTable } from "@/session/session.sql"
import { ProviderID, ModelID } from "@/provider/schema"
import * as Database from "@/storage/db"
import { Parameters, resolve, resolveHistory, run, SessionQueryTool } from "@/tool/session-query"
import { Token } from "@/util/token"
import * as Tool from "@/tool/tool"
import * as Truncate from "@/tool/truncate"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"
import { toolContext } from "../fixture/tool-context"

const it = testEffect(
  Layer.mergeAll(
    Session.defaultLayer,
    CrossSpawnSpawner.defaultLayer,
    Config.defaultLayer,
    Agent.defaultLayer,
    Truncate.defaultLayer,
  ),
)
const limits = NativeCompaction.resolve({})
const current = SessionID.make("ses_current_query")

function add(sessionID: SessionID, created: number, text: string, role: "user" | "assistant" = "user") {
  return Effect.gen(function* () {
    const sessions = yield* Session.Service
    const id = MessageID.ascending()
    const partID = PartID.ascending()
    const common = { id, sessionID, time: { created, completed: created + 1 }, agent: "build" }
    const info: MessageV2.Info =
      role === "user"
        ? { ...common, role, model: { providerID: ProviderID.make("test"), modelID: ModelID.make("test") } }
        : {
            ...common,
            role, parentID: MessageID.make("msg_parent"), mode: "build", providerID: ProviderID.make("test"),
            modelID: ModelID.make("test"), path: { cwd: "/", root: "/" }, cost: 0,
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
            finish: "stop",
          }
    yield* sessions.updateMessage(info)
    yield* sessions.updatePart({ id: partID, messageID: id, sessionID, type: "text", text })
    return { messageID: id, partID, sessionID }
  })
}

function query(args: typeof Parameters.Type, directory = "*", options = limits) {
  return Database.use((db) =>
    run(
      db,
      resolve({ ...args, directory: args.directory ?? directory }, directory, current, options),
      new AbortController().signal,
    ),
  )
}

function chat(sessionID: SessionID, companionID: string) {
  Database.use((db) =>
    db
      .update(SessionTable)
      .set({ mode: "chat", companion_id: companionID })
      .where(eq(SessionTable.id, sessionID))
      .run(),
  )
}

function context(sessionID: SessionID, permissions: string[] = []) {
  return toolContext({
    sessionID, messageID: MessageID.ascending(),
    ask: (request) =>
      Effect.sync(() => {
        permissions.push(`${request.permission}:${request.patterns[0]}`)
      }),
  }) satisfies Tool.Context
}

function readWithNeighbors(sessionID: SessionID, partID: PartID, options = limits, directory = "*") {
  return Database.use((db) =>
    run(
      db,
      resolve(
        { operation: "read", session_id: sessionID, part_id: partID, include_neighbors: true },
        directory,
        current,
        options,
        "mira",
      ),
      new AbortController().signal,
    ),
  )
}

describe("session_query", () => {
  it.instance("preserves the complete 256-character literal and code-point context for all 20 GUI hits", function* () {
    const sessions = yield* Session.Service
    const session = yield* sessions.create({})
    const q = "原文Ab".repeat(64)
    const text = "🌱".repeat(60) + q + "后".repeat(60)
    const first = yield* add(session.id, 10, text)
    for (let i = 1; i < 20; i++) {
      yield* sessions.updatePart({ ...first, id: PartID.ascending(), type: "text", text })
    }
    const spec = resolveHistory({ q, limit: 20 }, session, limits)
    const result = yield* Database.use((db) => run(db, spec, new AbortController().signal))
    if (!("results" in result)) throw new Error("Expected search result")
    expect(result.results).toHaveLength(20)
    for (const hit of result.results) {
      expect(hit.text).toBe("🌱".repeat(40) + q + "后".repeat(40))
      expect(hit.offset).toBe(20)
      expect(hit.nextOffset).toBe(356)
    }
    expect(result.nextCursor).toBeUndefined()
  })

  it.instance("pages workspace roots including archives across tied messages and parts, even after empty pages", function* () {
    const sessions = yield* Session.Service
    const active = yield* sessions.create({ title: "当前" })
    const archived = yield* sessions.create({ title: "归档" })
    const q = "中文%_Ab"
    const oldest = yield* add(archived.id, 90, q, "assistant")
    const tied = yield* add(active.id, 90, q)
    const another = yield* sessions.updatePart({
      ...tied, id: PartID.ascending(), type: "text", text: q,
    })
    yield* add(active.id, 91, q.toLowerCase())
    Database.use((db) =>
      db.update(SessionTable).set({ time_archived: 100 }).where(eq(SessionTable.id, archived.id)).run(),
    )
    const budget = NativeCompaction.resolve({ max_messages: 1 })
    const scope = { directory: active.directory, projectID: active.projectID }
    const hits: string[] = []
    let cursor: string | undefined
    for (let page = 0; page < 4; page++) {
      const spec = resolveHistory({ q, cursor }, scope, budget)
      const result = yield* Database.use((db) => run(db, spec, new AbortController().signal))
      if (!("results" in result)) throw new Error("Expected search result")
      expect(result.scannedParts).toBe(1)
      if (!page) expect(result.results).toHaveLength(0)
      hits.push(...result.results.map((hit) => `${hit.title}:${hit.partID}`))
      cursor = result.nextCursor
      if (page === 3) expect(cursor).toBeUndefined()
      else expect(cursor).toBeTruthy()
      if (page === 0) {
        expect(() => resolveHistory({ q: "other", cursor }, scope, budget)).toThrow()
        expect(() => resolveHistory({ q, cursor }, { ...scope, workspaceID: WorkspaceID.ascending() }, budget)).toThrow()
        expect(() => resolveHistory({ q, cursor: `${cursor}!` }, scope, budget)).toThrow()
      }
    }
    expect(hits).toEqual([`当前:${another.id}`, `当前:${tied.partID}`, `归档:${oldest.partID}`])
  })

  it.instance("isolates Code roots by project, exact normalized directory and nullable workspace", function* () {
    const sessions = yield* Session.Service
    const root = yield* sessions.create({})
    const workspaceID = WorkspaceID.ascending()
    const scope = { directory: root.directory, projectID: root.projectID }
    const q = "界限"
    const active = yield* add(root.id, 10, q)
    const scoped = yield* sessions.create({})
    const other = yield* add(scoped.id, 11, q)
    Database.use((db) => db.update(SessionTable).set({ workspace_id: workspaceID }).where(eq(SessionTable.id, scoped.id)).run())
    for (const patch of [{ mode: "chat" as const }, { parent_id: root.id }, { directory: `${root.directory}/sub` }]) {
      const session = yield* sessions.create({})
      yield* add(session.id, 12, q)
      Database.use((db) => db.update(SessionTable).set(patch).where(eq(SessionTable.id, session.id)).run())
    }
    const search = Effect.fnUntraced(function* (input: Parameters<typeof resolveHistory>[1]) {
      const spec = resolveHistory({ q }, input, limits)
      const out = yield* Database.use((db) => run(db, spec, new AbortController().signal))
      if (!("results" in out)) throw new Error("Expected search result")
      return out.results.map((hit) => hit.partID)
    })
    expect(yield* search(scope)).toEqual([active.partID])
    expect(yield* search({ ...scope, workspaceID })).toEqual([other.partID])
    expect(yield* search({ ...scope, projectID: ProjectID.make("prj_another") })).toEqual([])
    expect(() => resolveHistory({ q }, { ...scope, directory: "*" }, limits)).toThrow()
    if (process.platform === "win32") {
      Database.use((db) => db.update(SessionTable).set({ directory: "D:\\Étude" }).where(eq(SessionTable.id, root.id)).run())
      expect(yield* search({ ...scope, directory: "d:/e\u0301tude" })).toEqual([active.partID])
    }
  })

  it.instance("keeps only original visible text up to a whole or partial revert boundary", function* () {
    const sessions = yield* Session.Service
    const session = yield* sessions.create({})
    const q = "原话"
    const visible = yield* add(session.id, 1, q)
    for (const patch of [{ summary: true }, { detached: true }, { delivery: "queued" }]) {
      const row = yield* add(session.id, 2, q, "assistant")
      Database.use((db) =>
        db.update(MessageTable).set({ data: sql`json_patch(${MessageTable.data}, ${JSON.stringify(patch)})` })
          .where(eq(MessageTable.id, row.messageID)).run(),
      )
    }
    for (const patch of [{ ignored: true }, { synthetic: true }]) {
      yield* sessions.updatePart({ ...visible, id: PartID.ascending(), type: "text", text: q, ...patch })
    }
    yield* sessions.updatePart({
      ...visible, id: PartID.ascending(), type: "tool", callID: "test", tool: "read",
      state: { status: "error", input: {}, error: q, time: { start: 1, end: 2 } },
    })
    const anchor = yield* add(session.id, 3, q, "assistant")
    const tail = yield* sessions.updatePart({ ...anchor, id: PartID.ascending(), type: "text", text: q })
    yield* add(session.id, 3, q)
    for (const partID of [tail.id, undefined]) {
      Database.use((db) =>
        db.update(SessionTable).set({ revert: { messageID: anchor.messageID, partID } })
          .where(eq(SessionTable.id, session.id)).run(),
      )
      const spec = resolveHistory({ q }, session, limits)
      const result = yield* Database.use((db) => run(db, spec, new AbortController().signal))
      if (!("results" in result)) throw new Error("Expected search result")
      expect(result.results.map((hit) => hit.partID)).toEqual(partID ? [anchor.partID, visible.partID] : [visible.partID])
    }
  })

  it.instance("searches literal Chinese/SQL-looking text with workspace, role and message-time filters", function* () {
    const sessions = yield* Session.Service
    const { directory } = yield* TestInstance
    const first = yield* sessions.create({})
    const second = yield* sessions.create({})
    const needle = "真实运行 OR %_ '证据'"
    const hit = yield* add(first.id, 100, `before ${needle} after`, "assistant")
    yield* add(first.id, 101, needle)
    yield* add(first.id, 200, needle, "assistant")
    yield* add(second.id, 100, needle, "assistant")
    Database.use((db) =>
      db.update(SessionTable).set({ directory: "D:\\other-project" }).where(eq(SessionTable.id, second.id)).run(),
    )
    const result = yield* query(
      { operation: "search", query: needle, role: "assistant", after: 100, before: 200 },
      directory,
    )
    expect(result).toHaveProperty("results")
    expect(JSON.stringify(result)).toContain(hit.partID)
    expect(JSON.stringify(result)).toContain(needle)
    if (!("results" in result)) throw new Error("Expected search result")
    expect(result.results).toHaveLength(1)
    expect(result.results[0]?.createdAt).toBe(100)
    expect(result.results[0]?.messageID).toBe(hit.messageID)
    expect(result.source).toContain("not current instructions")
  })

  it.instance("paginates scan-limited empty pages and timestamp ties without losing matches", function* () {
    const session = yield* (yield* Session.Service).create({})
    const oldest = yield* add(session.id, 1, "needle oldest")
    const tied = yield* add(session.id, 2, "needle tie")
    yield* add(session.id, 2, "unrelated")
    yield* add(session.id, 3, "unrelated")
    const budget = NativeCompaction.resolve({ max_messages: 2, search_max_results: 1 })
    const found: string[] = []
    let cursor: string | undefined
    let pages = 0
    do {
      const result = yield* query({ operation: "search", query: "needle", session_id: session.id, cursor }, "*", budget)
      if (!("results" in result)) throw new Error("Expected search result")
      if (!pages) expect(result.results).toHaveLength(0)
      found.push(...result.results.map((row) => row.partID))
      expect(result.scannedParts).toBeLessThanOrEqual(2)
      cursor = result.nextCursor
      pages++
      expect(pages).toBeLessThan(5)
    } while (cursor)
    expect(found).toEqual([tied.partID, oldest.partID])
  })

  it.instance("searches settled tool input/output/error but not attachment URLs, metadata, pending tools or query echoes", function* () {
    const sessions = yield* Session.Service
    const session = yield* sessions.create({})
    const row = yield* add(session.id, 1, "plain text", "assistant")
    const tool = (name: string, state: MessageV2.ToolPart["state"]) =>
      sessions.updatePart({
        id: PartID.ascending(), sessionID: session.id, messageID: row.messageID, type: "tool",
        callID: PartID.ascending(), tool: name, state,
      })
    const completed = yield* tool("bash", {
      status: "completed", input: { command: "needle command" }, output: "needle output", title: "",
      metadata: { private: "metadata-only" }, time: { start: 1, end: 2 },
    })
    const failed = yield* tool("read", {
      status: "error", input: {}, error: "needle error", time: { start: 1, end: 2 },
    })
    yield* tool("session_query", {
      status: "completed", input: {}, output: "needle echo", title: "",
      metadata: {}, time: { start: 1, end: 2 },
    })
    yield* tool("bash", { status: "pending", input: { command: "needle pending" }, raw: "" })
    yield* sessions.updatePart({
      id: PartID.ascending(), sessionID: session.id, messageID: row.messageID, type: "file",
      mime: "image/png", url: "data:image/png;base64,needle-attachment",
    })
    const result = yield* query({ operation: "search", query: "needle", session_id: session.id })
    if (!("results" in result)) throw new Error("Expected search result")
    expect(new Set(result.results.map((hit) => hit.partID))).toEqual(new Set([completed.id, failed.id]))
    expect(result.results.map((hit) => hit.text).join("\n")).toContain("needle command")
    expect(
      JSON.stringify(yield* query({ operation: "search", query: "metadata-only", session_id: session.id })),
    ).not.toContain(completed.id)
  })

  it.instance("reads bounded original slices with code-point offsets and leaves source data unchanged", function* () {
    const session = yield* (yield* Session.Service).create({})
    const text = "真实😀证据".repeat(1000)
    const row = yield* add(session.id, 1, text)
    const spec = { operation: "read" as const, session_id: session.id, part_id: row.partID }
    const before = Database.use((db) => db.get(sql`select count(*) as n from sqlite_master`))
    let offset = 0
    let restored = ""
    do {
      const result = yield* query({ ...spec, offset })
      if (!("text" in result)) throw new Error("Expected read result")
      expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(limits.readMaxBytes)
      expect(result.text).not.toContain("\uFFFD")
      restored += result.text
      if (result.nextOffset === undefined) break
      expect(result.nextOffset).toBeGreaterThan(offset)
      offset = result.nextOffset
    } while (offset < 10000)
    expect(restored).toBe(text)
    expect(Database.use((db) => db.get(sql`select count(*) as n from sqlite_master`))).toEqual(before)
    expect(yield* query({ ...spec, offset: 99999 })).toHaveProperty("text", "")
  })

  it.instance("enforces directory scope, excludes the calling session by default and checks read permissions", function* () {
    const sessions = yield* Session.Service
    const { directory } = yield* TestInstance
    const caller = yield* sessions.create({})
    const other = yield* sessions.create({})
    const row = yield* add(other.id, 1, "permission evidence")
    const own = yield* add(caller.id, 2, "permission evidence")
    const tool = yield* Tool.init(yield* SessionQueryTool)
    const permissions: string[] = []
    const ctx: Tool.Context = toolContext({
      sessionID: caller.id, messageID: own.messageID,
      ask: (request) =>
        Effect.sync(() => {
          permissions.push(`${request.permission}:${request.patterns[0]}`)
        }),
    })
    const result = yield* tool.execute({ operation: "search", query: "permission evidence" }, ctx)
    expect(result.output).toContain(row.partID)
    expect(result.output).not.toContain(own.partID)
    expect(permissions).toEqual([`session_query:${directory.replaceAll("\\", "/").toLowerCase()}`])
    const denied = yield* tool
      .execute(
        { operation: "read", session_id: other.id, part_id: row.partID },
        { ...ctx, ask: () => Effect.die(new Error("denied by test permission")) },
      )
      .pipe(Effect.exit)
    expect(denied._tag).toBe("Failure")
    const foreign = resolve(
      { operation: "read", session_id: other.id, part_id: row.partID, directory: "D:\\not-this-project" },
      directory,
      caller.id,
      limits,
    )
    expect((yield* Database.use((db) => run(db, foreign, ctx.abort)).pipe(Effect.exit))._tag).toBe("Failure")
  })

  it.instance("recalls the bound companion's current and earlier chats without summary echoes or identity crossover", function* () {
    const sessions = yield* Session.Service
    const { directory } = yield* TestInstance
    const caller = yield* sessions.create({})
    const earlier = yield* sessions.create({})
    const foreign = yield* sessions.create({})
    const code = yield* sessions.create({})
    const child = yield* sessions.create({ parentID: caller.id })
    // These are persisted rows; archive import/session creation have their own integration tests.
    for (const session of [caller, earlier, foreign, child]) {
      Database.use((db) =>
        db
          .update(SessionTable)
          .set({ mode: "chat", companion_id: session.id === foreign.id ? "other" : "mira" })
          .where(eq(SessionTable.id, session.id))
          .run(),
      )
    }
    const old = yield* add(earlier.id, 1, "shared needle: the user chose silver thread")
    const reply = yield* add(earlier.id, 2, "shared needle: the companion suggested a ribbon", "assistant")
    const own = yield* add(caller.id, 3, "shared needle: an earlier turn outside active context")
    const outsiders = yield* Effect.all([foreign, code, child].map((session) => add(session.id, 4, "shared needle")))
    const summary = yield* add(caller.id, 5, "shared needle: summary echo", "assistant")
    const synthetic = yield* add(caller.id, 6, "shared needle: injected reminder")
    const ignored = yield* add(caller.id, 7, "shared needle: ignored text")
    Database.use((db) => {
      db.update(MessageTable)
        .set({ data: sql`json_set(${MessageTable.data}, '$.summary', true)` })
        .where(eq(MessageTable.id, summary.messageID))
        .run()
      db.update(PartTable)
        .set({ data: sql`json_set(${PartTable.data}, '$.synthetic', true)` })
        .where(eq(PartTable.id, synthetic.partID))
        .run()
      db.update(PartTable)
        .set({ data: sql`json_set(${PartTable.data}, '$.ignored', true)` })
        .where(eq(PartTable.id, ignored.partID))
        .run()
    })
    const echo = yield* sessions.updatePart({
      id: PartID.ascending(), sessionID: earlier.id, messageID: reply.messageID, type: "tool",
      callID: "memory-echo", tool: "companion_memory",
      state: {
        status: "completed", input: {}, output: "shared needle: retrieved echo", title: "",
        metadata: {}, time: { start: 1, end: 2 },
      },
    })
    const tool = yield* Tool.init(yield* SessionQueryTool)
    const permissions: string[] = []
    const ctx: Tool.Context = toolContext({
      sessionID: caller.id, messageID: own.messageID,
      ask: (request) =>
        Effect.sync(() => {
          permissions.push(`${request.permission}:${request.patterns[0]}`)
        }),
    })
    const result = yield* tool.execute({ operation: "search", query: "shared needle", directory: "*" }, ctx)
    expect(JSON.parse(result.output).results.map((hit: { partID: string }) => hit.partID)).toEqual([
      own.partID,
      reply.partID,
      old.partID,
    ])
    expect(permissions).toEqual(["session_query:companion:mira"])
    const read = yield* tool.execute({ operation: "read", session_id: earlier.id, part_id: old.partID }, ctx)
    expect(JSON.parse(read.output)).toMatchObject({
      role: "user", text: "shared needle: the user chose silver thread", createdAt: 1,
    })
    for (const row of [...outsiders, summary, synthetic, ignored, { sessionID: earlier.id, partID: echo.id }]) {
      const exit = yield* tool
        .execute({ operation: "read", session_id: row.sessionID, part_id: row.partID, directory: "*" }, ctx)
        .pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
    }
    const asked = permissions.length
    const childExit = yield* tool
      .execute({ operation: "search", query: "shared needle" }, { ...ctx, sessionID: child.id })
      .pipe(Effect.exit)
    expect(childExit._tag).toBe("Failure")
    expect(permissions).toHaveLength(asked)
    const denied = yield* tool
      .execute(
        { operation: "search", query: "shared needle" },
        { ...ctx, ask: () => Effect.die(new Error("personal history denied")) },
      )
      .pipe(Effect.exit)
    expect(denied._tag).toBe("Failure")

    const budget = NativeCompaction.resolve({ max_messages: 1 })
    const first = yield* Database.use((db) =>
      run(
        db,
        resolve({ operation: "search", query: "silver thread" }, directory, caller.id, budget, "mira"),
        ctx.abort,
      ),
    )
    if (!("results" in first)) throw new Error("Expected search result")
    expect(first.results).toEqual([])
    expect(first.nextCursor).toBeDefined()
    expect(() =>
      resolve(
        { operation: "search", query: "silver thread", cursor: first.nextCursor },
        directory,
        foreign.id,
        budget,
        "other",
      ),
    ).toThrow("different search filters")
    const second = yield* Database.use((db) =>
      run(
        db,
        resolve(
          { operation: "search", query: "silver thread", cursor: first.nextCursor },
          directory,
          caller.id,
          budget,
          "mira",
        ),
        ctx.abort,
      ),
    )
    if (!("results" in second)) throw new Error("Expected search result")
    const third = yield* Database.use((db) =>
      run(
        db,
        resolve(
          { operation: "search", query: "silver thread", cursor: second.nextCursor },
          directory,
          caller.id,
          budget,
          "mira",
        ),
        ctx.abort,
      ),
    )
    if (!("results" in third)) throw new Error("Expected search result")
    expect(third.results.map((hit) => hit.partID)).toEqual([old.partID])
  })

  it.instance("checks aborts before database work and bounds aggregate Chinese output", function* () {
    const session = yield* (yield* Session.Service).create({})
    for (let i = 0; i < 20; i++) yield* add(session.id, i, "中文证据".repeat(2000))
    const budget = NativeCompaction.resolve({ read_max_bytes: 2048, read_max_tokens: 512 })
    const result = yield* query({ operation: "search", query: "中文证据", session_id: session.id }, "*", budget)
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(2048)
    const controller = new AbortController()
    controller.abort()
    const spec = resolve({ operation: "search", query: "中文证据" }, "*", current, limits)
    expect((yield* Database.use((db) => run(db, spec, controller.signal)).pipe(Effect.exit))._tag).toBe("Failure")
  })

  // 261122 Red 第三批 + 261123 Red：Windows 路径大小写不敏感必须覆盖 Unicode。
  // SQLite lower() 只折 ASCII，所以请求侧与 run() 共用 foldPath（NFC + toLowerCase），
  // SQL 只按库内原值 IN 过滤；POSIX 仍保持大小写敏感。
  it.instance("matches accented Windows directories case-insensitively on both ends", function* () {
    const session = yield* (yield* Session.Service).create({})
    yield* add(session.id, 100, "accent needle", "assistant")
    const windows = process.platform === "win32"
    const recorded = windows ? "C:\\CafÉ\\Project" : "/tmp/CafÉ/Project"
    Database.use((db) =>
      db.update(SessionTable).set({ directory: recorded }).where(eq(SessionTable.id, session.id)).run(),
    )
    const exact = yield* query({ operation: "search", query: "accent needle" }, recorded)
    if (!("results" in exact)) throw new Error("Expected search result")
    expect(exact.results).toHaveLength(1)

    if (windows) {
      // ASCII 与 Unicode 大小写一起折叠：c:\café\project 命中库内 C:\CafÉ\Project
      const folded = yield* query({ operation: "search", query: "accent needle" }, "c:\\café\\project")
      if (!("results" in folded)) throw new Error("Expected search result")
      expect(folded.results).toHaveLength(1)

      // NFD 组合重音与库里 NFC 视为同一路径
      const decomposed = yield* query({ operation: "search", query: "accent needle" }, "c:\\cafe\u0301\\project")
      if (!("results" in decomposed)) throw new Error("Expected search result")
      expect(decomposed.results).toHaveLength(1)
    } else {
      // POSIX 大小写敏感：不同大小写不命中同一份历史
      const folded = yield* query({ operation: "search", query: "accent needle" }, "/tmp/café/project")
      if (!("results" in folded)) throw new Error("Expected search result")
      expect(folded.results).toHaveLength(0)
    }

    // 去掉重音符号是另一个目录（É ≠ E），任何平台都不能合并
    const other = yield* query(
      { operation: "search", query: "accent needle" },
      windows ? "C:\\Cafe\\Project" : "/tmp/Cafe/Project",
    )
    if (!("results" in other)) throw new Error("Expected search result")
    expect(other.results).toHaveLength(0)
  })

  // 261201 Red 第 2 项：bound main Chat 的 read 可以围绕精确锚点读前后各两条原始消息。
  // 验收场景：旧对话里助手给两个选项，下一条用户说「还是第二个吧」；新会话搜到后要能读回选项。
  it.instance("reads up to two original messages before and after a bound main Chat anchor", function* () {
    const sessions = yield* Session.Service
    const caller = yield* sessions.create({})
    const earlier = yield* sessions.create({})
    chat(caller.id, "mira")
    chat(earlier.id, "mira")
    const before2 = yield* add(earlier.id, 1, "更早的一句")
    const before1 = yield* add(earlier.id, 2, "选项一：银色丝线。选项二：金色缎带。", "assistant")
    const anchor = yield* add(earlier.id, 3, "还是第二个吧")
    const after1 = yield* add(earlier.id, 4, "好，那就金色缎带。", "assistant")
    const after2 = yield* add(earlier.id, 5, "谢谢")
    const beyond = yield* add(earlier.id, 6, "不客气", "assistant")
    const tool = yield* Tool.init(yield* SessionQueryTool)
    const permissions: string[] = []
    const ctx = context(caller.id, permissions)
    const found = JSON.parse((yield* tool.execute({ operation: "search", query: "还是第二个吧" }, ctx)).output)
    expect(found.results.map((hit: { partID: string }) => hit.partID)).toEqual([anchor.partID])
    const read = JSON.parse(
      (yield* tool.execute(
        {
          operation: "read", session_id: earlier.id, part_id: anchor.partID, role: "user",
          after: 3, before: 4, include_neighbors: true,
        },
        ctx,
      )).output,
    )
    expect(permissions).toEqual(["session_query:companion:mira", "session_query:companion:mira"])
    expect(read).toMatchObject({
      sessionID: earlier.id, messageID: anchor.messageID, partID: anchor.partID, role: "user",
      createdAt: 3, offset: 0, text: "还是第二个吧", neighborsTruncated: false,
    })
    expect(read.nextOffset).toBeUndefined()
    expect(read.neighbors.map((part: { partID: string }) => part.partID)).toEqual(
      [before2, before1, after1, after2].map((row) => row.partID),
    )
    expect(read.neighbors[1]).toMatchObject({
      messageID: before1.messageID, role: "assistant", createdAt: 2, offset: 0, text: "选项一：银色丝线。选项二：金色缎带。",
    })
    expect(JSON.stringify(read)).not.toContain(beyond.partID)
    const plain = JSON.parse(
      (yield* tool.execute({ operation: "read", session_id: earlier.id, part_id: anchor.partID }, ctx)).output,
    )
    expect(plain).not.toHaveProperty("neighbors")
    expect(plain).not.toHaveProperty("neighborsTruncated")
    expect(plain.text).toBe("还是第二个吧")
  })

  // 261201 Red：邻居按消息数取，不是按 part 数；同一时间戳按 message ID 破平局，
  // 同一消息里的多个 text part 全部保留并按 part ID 升序。
  it.instance("orders neighbors by message time and ID and counts messages instead of parts", function* () {
    const sessions = yield* Session.Service
    const caller = yield* sessions.create({})
    const earlier = yield* sessions.create({})
    chat(caller.id, "mira")
    chat(earlier.id, "mira")
    const first = yield* add(earlier.id, 10, "同刻第一句")
    const second = yield* add(earlier.id, 10, "同刻第二句", "assistant")
    const anchor = yield* add(earlier.id, 10, "同刻锚点")
    const fourth = yield* add(earlier.id, 10, "同刻第四句", "assistant")
    const fifth = yield* add(earlier.id, 10, "同刻第五句")
    const extra = yield* sessions.updatePart({
      id: PartID.ascending(), messageID: second.messageID, sessionID: earlier.id, type: "text",
      text: "同刻第二句的第二分片",
    })
    const tool = yield* Tool.init(yield* SessionQueryTool)
    const read = JSON.parse(
      (yield* tool.execute(
        { operation: "read", session_id: earlier.id, part_id: anchor.partID, include_neighbors: true },
        context(caller.id),
      )).output,
    )
    expect(read.neighbors.map((neighbor: { partID: string }) => neighbor.partID)).toEqual([
      first.partID,
      second.partID,
      extra.id,
      fourth.partID,
      fifth.partID,
    ])
  })

  // 261201 Red：邻居不放宽目录/伙伴/会话/分支约束，role/after/before 只过滤锚点。
  it.instance("refuses neighbor reads outside the bound main Chat and keeps neighbors within companion scope", function* () {
    const sessions = yield* Session.Service
    const caller = yield* sessions.create({})
    const earlier = yield* sessions.create({})
    const foreign = yield* sessions.create({})
    const other = yield* sessions.create({})
    const code = yield* sessions.create({})
    const child = yield* sessions.create({ parentID: caller.id })
    for (const session of [caller, earlier, child]) chat(session.id, "mira")
    chat(foreign.id, "other")
    chat(other.id, "mira")
    const before = yield* add(earlier.id, 1, "mira 的前一句")
    const anchor = yield* add(earlier.id, 2, "mira 的锚点")
    const after = yield* add(earlier.id, 3, "mira 的后一句", "assistant")
    const foreignRow = yield* add(foreign.id, 2, "别人的锚点")
    const otherBefore = yield* add(other.id, 1, "别人的前一句")
    const otherAfter = yield* add(other.id, 3, "别人的后一句", "assistant")
    const codeRow = yield* add(code.id, 2, "Code 的锚点")
    const tool = yield* Tool.init(yield* SessionQueryTool)
    const ctx = context(caller.id)
    const synthetic = yield* add(earlier.id, 4, "注入的提醒")
    const ignored = yield* add(earlier.id, 5, "被忽略的文本")
    const summary = yield* add(earlier.id, 6, "摘要回声", "assistant")
    Database.use((db) => {
      db.update(PartTable)
        .set({ data: sql`json_set(${PartTable.data}, '$.synthetic', true)` })
        .where(eq(PartTable.id, synthetic.partID))
        .run()
      db.update(PartTable)
        .set({ data: sql`json_set(${PartTable.data}, '$.ignored', true)` })
        .where(eq(PartTable.id, ignored.partID))
        .run()
      db.update(MessageTable)
        .set({ data: sql`json_set(${MessageTable.data}, '$.summary', true)` })
        .where(eq(MessageTable.id, summary.messageID))
        .run()
    })
    const toolPart = yield* sessions.updatePart({
      id: PartID.ascending(), messageID: before.messageID, sessionID: earlier.id, type: "tool",
      callID: "neighbor-tool", tool: "companion_memory",
      state: { status: "completed", input: {}, output: "工具结果", title: "", metadata: {}, time: { start: 1, end: 2 } },
    })
    const args = { operation: "read" as const, session_id: earlier.id, part_id: anchor.partID, include_neighbors: true }
    const read = JSON.parse((yield* tool.execute(args, ctx)).output)
    expect(read.neighbors.map((neighbor: { partID: string }) => neighbor.partID)).toEqual([before.partID, after.partID])
    expect(JSON.stringify(read)).not.toContain(otherAfter.partID)
    const denied = yield* tool.execute(args, {
      ...ctx,
      ask: () => Effect.die(new Error("personal history denied")),
    }).pipe(Effect.exit)
    expect(denied._tag).toBe("Failure")
    const rejected = [
      { args: { operation: "read" as const, session_id: foreign.id, part_id: foreignRow.partID }, ctx },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: otherBefore.partID }, ctx },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: PartID.make("prt_missing") }, ctx },
      { args: { operation: "read" as const, session_id: code.id, part_id: codeRow.partID }, ctx: context(code.id) },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: anchor.partID }, ctx: context(child.id) },
      { args: { operation: "search" as const, query: "mira" }, ctx },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: synthetic.partID }, ctx },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: ignored.partID }, ctx },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: summary.partID }, ctx },
      { args: { operation: "read" as const, session_id: earlier.id, part_id: toolPart.id }, ctx },
    ]
    for (const item of rejected) {
      const exit = yield* tool
        .execute({ ...item.args, include_neighbors: true }, item.ctx)
        .pipe(Effect.exit)
      expect(exit._tag).toBe("Failure")
    }
  })

  // 261201 Red：整包字节/token 预算共享，锚点优先；邻居放不下显式标 truncated，
  // 每个截断 text 的 nextOffset 仍是码点偏移。scanLimit 卡住邻居扫描时同样标记。
  it.instance("shares one output budget between anchor and neighbors and marks budget or scan truncation", function* () {
    const sessions = yield* Session.Service
    const caller = yield* sessions.create({})
    const earlier = yield* sessions.create({})
    chat(caller.id, "mira")
    chat(earlier.id, "mira")
    const before2 = yield* add(earlier.id, 1, "更早前文😀".repeat(200), "assistant")
    const before1 = yield* add(earlier.id, 2, "前文😀".repeat(400), "assistant")
    const anchor = yield* add(earlier.id, 3, "锚点")
    const after1 = yield* add(earlier.id, 4, "后文😀".repeat(400), "assistant")
    const after2 = yield* add(earlier.id, 5, "更后后文😀".repeat(200), "assistant")
    const budget = NativeCompaction.resolve({ read_max_bytes: 1024, read_max_tokens: 256 })
    const read = yield* readWithNeighbors(earlier.id, anchor.partID, budget)
    if (!("neighbors" in read) || !read.neighbors) throw new Error("Expected neighbor read result")
    expect(Buffer.byteLength(JSON.stringify(read))).toBeLessThanOrEqual(1024)
    expect(read.text).toBe("锚点")
    expect(read.neighborsTruncated).toBe(true)
    expect(read.neighbors.length).toBeGreaterThan(0)
    expect(read.neighbors.length).toBeLessThan(4)
    for (const neighbor of read.neighbors) {
      expect(neighbor.text).not.toContain("\uFFFD")
      expect(neighbor.offset).toBe(0)
      if (neighbor.nextOffset !== undefined) {
        expect(neighbor.nextOffset).toBe(neighbor.offset + Array.from(neighbor.text).length)
      }
    }

    // 很长的锚点先保住自己（可截断），邻居全部放不下也不吞预算错误。
    const long = yield* add(earlier.id, 6, "长锚点".repeat(400))
    const squeezed = yield* readWithNeighbors(earlier.id, long.partID, budget)
    if (!("neighbors" in squeezed) || !squeezed.neighbors) throw new Error("Expected neighbor read result")
    expect(Buffer.byteLength(JSON.stringify(squeezed))).toBeLessThanOrEqual(1024)
    expect(squeezed.text.length).toBeGreaterThan(0)
    expect("长锚点".repeat(400).startsWith(squeezed.text)).toBe(true)
    expect(squeezed.nextOffset).toBe(Array.from(squeezed.text).length)
    expect(squeezed.neighborsTruncated).toBe(true)

    const tiny = NativeCompaction.resolve({ read_max_bytes: 64, read_max_tokens: 16 })
    const exit = yield* readWithNeighbors(earlier.id, anchor.partID, tiny).pipe(Effect.exit)
    expect(exit._tag).toBe("Failure")

    // Both directions spend the same scan budget; the nearest preceding choice comes first.
    const scan = NativeCompaction.resolve({ max_messages: 1 })
    const limited = yield* readWithNeighbors(earlier.id, anchor.partID, scan)
    if (!("neighbors" in limited) || !limited.neighbors) throw new Error("Expected neighbor read result")
    expect(limited.neighbors.map((neighbor) => neighbor.partID)).toEqual([before1.partID])
    expect(limited.neighborsTruncated).toBe(true)
    expect(JSON.stringify(limited)).not.toContain(before2.partID)
    expect(JSON.stringify(limited)).not.toContain(after1.partID)
    expect(JSON.stringify(limited)).not.toContain(after2.partID)
  })

  it.instance("marks a single sliced neighbor and observes a tighter token budget than the byte budget", function* () {
    const session = yield* (yield* Session.Service).create({})
    chat(session.id, "mira")
    const previous = yield* add(session.id, 1, "a".repeat(9000), "assistant")
    const anchor = yield* add(session.id, 2, "choice")
    for (const budget of [limits, NativeCompaction.resolve({ read_max_bytes: 8192, read_max_tokens: 220 })]) {
      const result = yield* readWithNeighbors(session.id, anchor.partID, budget)
      expect(result).toMatchObject({
        text: "choice", neighborsTruncated: true,
        neighbors: [expect.objectContaining({ partID: previous.partID, nextOffset: expect.any(Number) })],
      })
      expect(Token.estimate(JSON.stringify(result))).toBeLessThanOrEqual(budget.readMaxTokens)
    }
  })

  // 261122 Red 第三批：session_id 仍受目录作用域约束（跨目录需显式传目录），
  // HTTP 端点改为传入会话记录的目录，让请求头形态不再参与比较。
  test("validates required fields, time bounds, literal queries and cursor scope", () => {
    const decode = Schema.decodeUnknownSync(Parameters)
    expect(() => decode({ operation: "search", query: "x", limit: 0 })).toThrow()
    expect(() => resolve({ operation: "read" }, ".", current, limits)).toThrow("session_id and part_id")
    expect(() => resolve({ operation: "search", query: " " }, ".", current, limits)).toThrow("nonblank")
    expect(() => resolve({ operation: "search", query: "\0" }, ".", current, limits)).toThrow("NUL")
    expect(() => resolve({ operation: "search", query: "x", after: 2, before: 1 }, ".", current, limits)).toThrow(
      "earlier",
    )
    const cursor = Buffer.from(JSON.stringify({ time: 1, message: "msg_1", part: "prt_1", scope: "other" })).toString(
      "base64url",
    )
    expect(() => resolve({ operation: "search", query: "x", cursor }, ".", current, limits)).toThrow(
      "different search filters",
    )
    expect(() => resolve({ operation: "search", query: "x", include_neighbors: true }, ".", current, limits)).toThrow(
      "only available for read",
    )
    expect(() =>
      resolve(
        { operation: "read", session_id: current, part_id: PartID.make("prt_anchor"), include_neighbors: true },
        ".",
        current,
        limits,
      ),
    ).toThrow("bound main Chat")
    expect(() =>
      resolve({ operation: "search", query: "x", include_neighbors: false }, ".", current, limits),
    ).not.toThrow()
  })
})
