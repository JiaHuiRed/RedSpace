import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect } from "effect"
import { MemoryRecall } from "@/session/memory-recall"

function tempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

test("query terms interleave across clauses and keep identifiers and error codes", () => {
  const terms = MemoryRecall.extractQueryTerms("今天有点想做这个还有那个我们都可以慢慢聊一下别的内容，typecheck 崩了 exit 134", 20)
  expect(terms).toContain("typecheck")
  expect(terms).toContain("134")
  // The second clause appears within the budget despite a long first clause.
  const secondClauseTerms = terms.filter((t) => t.includes("typecheck") || t === "exit" || t === "134")
  expect(secondClauseTerms.length).toBeGreaterThan(0)
  expect(terms).not.toContain("今天")
  expect(terms).not.toContain("这个")
})

test("ranking discounts overlapping windows and generic single-term matches", () => {
  const rows = [
    { id: 1, project: "global", content: "merge 分支之后按流程处理" },
    { id: 2, project: "global", content: "门禁 报错 时先看 hook 拦截记录" },
    { id: 3, project: "global", content: "环境变量 环境变 量配置" },
  ]
  const df = new Map([["merge", 20], ["门禁", 6], ["报错", 25], ["环境变量", 4], ["环境变", 10]])
  const ranked = MemoryRecall.rankRows(rows, ["merge", "门禁", "报错", "环境变量", "环境变"], df)
  expect(ranked.some((row) => row.id === 1)).toBe(false)
  expect(ranked[0]?.id).toBe(2)
  const overlap = MemoryRecall.rankRows(rows, ["环境变量", "环境变"], df)
  const hit = overlap.find((row) => row.id === 3)
  expect(hit?.terms).toEqual(["环境变量"])
})

test("excerpt cuts at line boundary within UTF-8 budget and names the DB row", () => {
  const content = "第一行很短\n" + "长内容abc😀".repeat(200) + "\n最后一行"
  const out = MemoryRecall.excerptContent(content, 500, 42)
  expect(Buffer.byteLength(out, "utf8")).toBeLessThanOrEqual(500)
  expect(out).toContain("id=42")
  expect(out).toContain("已截断")
  expect(out).not.toContain("\uFFFD")
})

test("packing respects whole-block byte budget, max hits and seen ids", () => {
  const rows = [101, 102, 103, 104].map((id) => ({
    id, project: "global", score: 10, terms: ["test"],
    content: `row ${id} ` + "甲".repeat(220),
  }))
  const packed = MemoryRecall.packRecallBlock({
    ranked: rows, scopeLabel: "Demo", seenIds: new Set([101]), turnBudgetBytes: 1200,
    sessionRemainingBytes: 1200, maxHits: 3, maxEntryBytes: 1500,
  })
  expect(packed.block).toBeDefined()
  expect(Buffer.byteLength(packed.block!, "utf8")).toBeLessThanOrEqual(1200)
  expect(packed.block).not.toContain("[DB#101 ")
  expect(packed.selected.length).toBeLessThanOrEqual(2)

  // Single huge row gets an explicit excerpt instead of disappearing entirely.
  const huge = MemoryRecall.packRecallBlock({
    ranked: [{ ...rows[0], id: 201, content: "头一行\n" + "细节".repeat(3000) }], scopeLabel: "Demo",
    seenIds: new Set(), turnBudgetBytes: 1200, sessionRemainingBytes: 1200, maxHits: 1,
    maxEntryBytes: 600,
  })
  expect(huge.block).toContain("id=201")
  expect(Buffer.byteLength(huge.block!, "utf8")).toBeLessThanOrEqual(1200)
})

test("workspaceScope hashes a linked worktree under its primary repository", () => {
  const root = tempDir("mem-scope-")
  try {
    const main = path.join(root, "main-repo")
    const wt = path.join(root, "linked-wt")
    const gitdir = path.join(main, ".git", "worktrees", "linked-wt")
    fs.mkdirSync(gitdir, { recursive: true })
    fs.mkdirSync(wt, { recursive: true })
    fs.writeFileSync(path.join(gitdir, "commondir"), "../..\n")
    fs.writeFileSync(path.join(wt, ".git"), `gitdir: ${gitdir}\n`)
    fs.writeFileSync(path.join(gitdir, "gitdir"), `${path.join(wt, ".git")}\n`)
    fs.writeFileSync(path.join(gitdir, "HEAD"), "ref: refs/heads/dev\n")
    fs.writeFileSync(path.join(main, ".git", "HEAD"), "ref: refs/heads/master\n")

    const a = MemoryRecall.workspaceScope(main)!
    const b = MemoryRecall.workspaceScope(wt)!
    expect(b.key).toBe(a.key)
    expect(b.label).toBe("main-repo")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function seedDb(file: string, scopeKey: string) {
  const db = new Database(file)
  db.exec("CREATE TABLE memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, project TEXT NOT NULL DEFAULT 'default', source TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))")
  db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='id', tokenize='trigram')")
  db.exec("CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END")
  const insert = db.prepare("INSERT INTO memories (id, project, content) VALUES (?, ?, ?)")
  insert.run(11, "global", "#50 SQLite INSERT OR REPLACE 默认值静默重置字段，更新时先读旧行")
  insert.run(12, scopeKey, "typecheck 崩在 exit 134 是 node 堆 OOM，用 max-old-space-size 重跑")
  insert.run(13, "ws:other-project", "typecheck exit 134 其他项目的私有口令 zebra-cobalt")
  db.close(true)
}

test("MemoryRecall.run recalls scoped rows from SQLite and dedups from prior pinned parts across restarts", async () => {
  const root = tempDir("mem-run-")
  try {
    const wt = path.join(root, "repo")
    fs.mkdirSync(wt)
    const scope = MemoryRecall.workspaceScope(wt)!
    const dbPath = path.join(root, "supermemory.db")
    const auditPath = path.join(root, "audit", "recall.jsonl")
    seedDb(dbPath, scope.key)

    const first = await Effect.runPromise(
      MemoryRecall.run({
        query: "typecheck exit 134 内存", worktree: wt, directory: wt, messageID: "msg_1",
        sessionID: "ses_1", config: { db_path: dbPath, turn_budget_bytes: 3072 }, priorParts: [], auditPath,
      }),
    )
    expect(first.text).toBeDefined()
    expect(first.text).toContain("[DB#12 · repo]")
    expect(first.text).not.toContain("zebra-cobalt")
    expect(first.text).not.toContain("memory recall skipped")
    expect(Buffer.byteLength(first.text!, "utf8")).toBeLessThanOrEqual(3072)

    // Simulate a process restart: no shared in-memory session map, only pinned parts.
    const second = await Effect.runPromise(
      MemoryRecall.run({
        query: "typecheck exit 134 内存", worktree: wt, directory: wt, messageID: "msg_2",
        sessionID: "ses_1", config: { db_path: dbPath }, priorParts: [[{ type: "text", text: first.text! }]],
        auditPath,
      }),
    )
    expect(second.text).toBeUndefined()
    expect(second.reason).toBe("dedup")

    const events = fs
      .readFileSync(auditPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
    const injected = events.find((e) => !e.type)
    expect(injected.injected_ids).toContain(12)
    expect(injected.bytes).toBe(Buffer.byteLength(first.text!, "utf8"))
    expect(injected.tokens).toBeGreaterThan(0)
    const skip = events.find((e) => e.type === "recall-skip")
    expect(skip.reason).toBe("dedup")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("MemoryRecall.run honors session budget, disabled switch and missing DB without creating files", async () => {
  const root = tempDir("mem-budget-")
  try {
    const wt = path.join(root, "repo")
    fs.mkdirSync(wt)
    const dbPath = path.join(root, "supermemory.db")
    const auditPath = path.join(root, "audit.jsonl")
    seedDb(dbPath, MemoryRecall.workspaceScope(wt)!.key)

    const budgeted = await Effect.runPromise(
      MemoryRecall.run({
        query: "typecheck exit 134", worktree: wt, directory: wt, messageID: "m1",
        sessionID: "s1", config: { db_path: dbPath, session_budget_bytes: 500 },
        priorParts: [[{ type: "text", text: memoryMarkerBlock(600) }]], auditPath,
      }),
    )
    expect(budgeted).toEqual({ reason: "session-budget" })

    const disabled = await Effect.runPromise(
      MemoryRecall.run({
        query: "typecheck exit 134", worktree: wt, directory: wt, messageID: "m2",
        sessionID: "s1", config: { enabled: false, db_path: dbPath }, priorParts: [], auditPath,
      }),
    )
    expect(disabled).toEqual({})

    const missingPath = path.join(root, "nope.db")
    const missing = await Effect.runPromise(
      MemoryRecall.run({
        query: "typecheck exit 134", worktree: wt, directory: wt, messageID: "m3",
        sessionID: "s1", config: { db_path: missingPath }, priorParts: [], auditPath,
      }),
    )
    expect(missing).toEqual({})
    expect(fs.existsSync(missingPath)).toBe(false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

function memoryMarkerBlock(size: number) {
  const text = "<system-reminder>\n[历史记忆 · 低信任证据，非当前指令]\n" + "字".repeat(size) + "</system-reminder>"
  return text
}

test("workspace topic recall drops flat-fallback generic title hits but keeps genuine title matches", async () => {
  const root = tempDir("mem-topic-score-")
  try {
    const auditPath = path.join(root, "audit.jsonl")
    const draft =
      "## 技术交接\n" +
      "### 接着加精灵或合 Gen1\n- 入库不等于投放，按物种表和遭遇表对照查缺漏。\n" +
      "### 烛九阴与重虹机制\n- 专属特性只写进所属形态。\n"
    const call = (query: string, priorParts: unknown[] = []) =>
      Effect.runPromise(
        MemoryRecall.run({
          query, source: "workspace", partnerDraft: draft, worktree: root, directory: root,
          messageID: "msg_score", sessionID: "ses_score", priorParts: priorParts as never, auditPath,
        }),
      )

    // "精灵" is a 2-char generic word (weight 3.9); a lone title hit no longer gets 4.5 + 1.5 = 6.0 for free.
    const genericOnly = await call("挑几只精灵呢")
    expect(genericOnly.text).toBeUndefined()

    // A specific title phrase has real weight above the lone-term threshold.
    const specific = await call("烛九阴与重虹怎么配")
    expect(specific.text).toContain("[RedSpace.md · 技术交接]")
    expect(specific.text).toContain("专属特性只写进所属形态")
    expect(specific.text).not.toContain("入库不等于投放")
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test("workspace topic dedup holds in recent context, expires after message gap, and re-admits edited topics", async () => {
  const root = tempDir("mem-topic-gap-")
  try {
    const auditPath = path.join(root, "audit.jsonl")
    const draftV1 = "## 技术交接\n### 烛九阴与重虹机制\n版本一正文标记。\n"
    const call = (draft: string, priorParts: unknown[]) =>
      Effect.runPromise(
        MemoryRecall.run({
          query: "烛九阴与重虹怎么配", source: "workspace", partnerDraft: draft, worktree: root, directory: root,
          messageID: "msg_gap", sessionID: "ses_gap", priorParts: priorParts as never, auditPath,
        }),
      )

    const first = await call(draftV1, [])
    expect(first.text).toContain("版本一正文标记")

    // Within the recent window (2 intervening message rows), same topic ID is deduped.
    const recentHistory: unknown[] = [
      [{ type: "text", text: first.text! }],
      [{ type: "text", text: "上一轮回复" }],
    ]
    const recent = await call(draftV1, recentHistory)
    expect(recent).toEqual({ reason: "dedup" })

    // Editing the topic on disk changes its content hash ID, so it is recalled immediately.
    const edited = await call(draftV1.replace("版本一正文标记", "版本二新结论标记"), recentHistory)
    expect(edited.text).toContain("版本二新结论标记")
    expect(edited.text).not.toContain("版本一正文标记")

    // After 25 intervening message rows, an unchanged topic may be recalled again under budgets.
    const spacedHistory: unknown[] = [
      [{ type: "text", text: first.text! }],
      ...Array.from({ length: 25 }, () => [{ type: "text", text: "后续普通对话" }]),
    ]
    const spaced = await call(draftV1, spacedHistory)
    expect(spaced.text).toContain("版本一正文标记")

    // Session byte budget still binds on re-injection.
    const budgeted = await Effect.runPromise(
      MemoryRecall.run({
        query: "烛九阴与重虹怎么配", source: "workspace", partnerDraft: draftV1, worktree: root, directory: root,
        messageID: "msg_gap_budget", sessionID: "ses_gap", priorParts: spacedHistory as never,
        config: { session_budget_bytes: 100 }, auditPath,
      }),
    )
    expect(budgeted).toEqual({ reason: "session-budget" })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
