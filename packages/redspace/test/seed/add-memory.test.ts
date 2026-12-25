import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { workspaceScope } from "../../../../seed/scripts/memory-scope.mjs"

const ADD = fileURLToPath(new URL("../../../../seed/scripts/add-memory.mjs", import.meta.url))
const dirs: string[] = []

afterEach(() => {
  while (dirs.length) fs.rmSync(dirs.pop()!, { recursive: true, force: true })
})

function tempDir(prefix = "add-memory-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

function makeWorkspace() {
  const dir = tempDir("am-ws-")
  const ws = path.join(dir, "repo")
  fs.mkdirSync(path.join(ws, ".git"), { recursive: true })
  fs.mkdirSync(path.join(ws, ".redcode"), { recursive: true })
  return { base: dir, ws, md: path.join(ws, ".redcode", "MEMORY.md") }
}

function runAdd(args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}) {
  const env: Record<string, string> = { ...process.env } as Record<string, string>
  delete env.REDCODE_PROJECT_ROOT
  Object.assign(env, opts.env ?? {})
  const p = Bun.spawnSync(["bun", ADD, ...args], {
    cwd: opts.cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    code: p.exitCode,
    stdout: p.stdout.toString(),
    stderr: p.stderr.toString(),
  }
}

// Schema matches production triggers so update tests verify FTS consistency too.
function seedDb(dbPath: string, rows: Array<{ id?: number; project: string; content: string; updated_at?: string }> = []) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  db.exec(
    "CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, project TEXT NOT NULL DEFAULT 'manual', source TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))",
  )
  db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(content, content='memories', content_rowid='id', tokenize='trigram')")
  db.exec("CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END")
  db.exec("CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content); INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content); END")
  for (const row of rows) {
    if (row.id !== undefined) {
      db.run("INSERT INTO memories (id, project, content, updated_at) VALUES (?, ?, ?, ?)", [
        row.id,
        row.project,
        row.content,
        row.updated_at ?? "2020-01-01 00:00:00",
      ])
    } else {
      db.run("INSERT INTO memories (project, content) VALUES (?, ?)", [row.project, row.content])
    }
  }
  db.close(true)
}

function readRows(dbPath: string) {
  const db = new Database(dbPath, { readonly: true })
  try {
    return db.query("SELECT id, project, content, updated_at FROM memories ORDER BY id").all() as Array<{
      id: number
      project: string
      content: string
      updated_at: string
    }>
  } finally {
    db.close(true)
  }
}

test("fresh DB initializes cleanly on first real write; dry-run neither creates DB nor touches disk", () => {
  const dir = tempDir()
  const md = path.join(dir, "MEMORY.md")
  const dbPath = path.join(dir, "fresh.db")
  fs.writeFileSync(md, "# 记忆\r\n\r\n## 协作与取证\r\n- **已有**：#1 教训\r\n")

  const dry = runAdd(["--dry-run", "--db", dbPath, "--memory", md, "--index", "测试：动作", "第一条全局正文"])
  expect(dry.code).toBe(0)
  expect(dry.stderr).toBe("")
  expect(fs.existsSync(dbPath)).toBe(false)
  expect(fs.readFileSync(md, "utf8")).not.toContain("测试：动作")

  const real = runAdd(["--db", dbPath, "--memory", md, "第一条全局正文"])
  expect(real.code).toBe(0)
  expect(real.stderr).toBe("")
  const rows = readRows(dbPath)
  expect(rows).toHaveLength(1)
  // MEMORY fixture already has #1, so collision-free numbering starts at #2.
  expect(rows[0].content).toBe("#2 第一条全局正文")

  // Existing index-only global MEMORY has no 新增暂存 -> auto-create section, CRLF preserved.
  const withIndex = runAdd(["--db", dbPath, "--memory", md, "--index", "SQLite：先查触发器", "字段被重置时检查 INSERT OR REPLACE"])
  expect(withIndex.code).toBe(0)
  const mdText = fs.readFileSync(md, "utf8")
  expect(mdText).toContain("## 新增暂存\r\n")
  expect(mdText).toContain("- #3 SQLite：先查触发器")
  expect(mdText.replace(/\r\n/g, "")).not.toContain("\n")
})

test("explicit missing --section fails before DB insert; write failure on MEMORY rolls back DB row", () => {
  const { ws, md } = makeWorkspace()
  const dbPath = path.join(ws, "test.db")
  const originalMd = "# 项目记忆\r\n\r\n## 已有节\r\n- 旧行：不动\r\n"
  fs.writeFileSync(md, originalMd)
  seedDb(dbPath)

  const badSection = runAdd([
    "--workspace",
    ws,
    "--db",
    dbPath,
    "--section",
    "根本不存在的节",
    "--index",
    "触发词：动作",
    "不能入库的正文",
  ])
  expect(badSection.code).toBe(1)
  expect(badSection.stderr).toContain("未找到指定的「## 根本不存在的节」节")
  expect(readRows(dbPath)).toHaveLength(0)
  expect(fs.readFileSync(md, "utf8")).toBe(originalMd)

  // Dry-run must also fail loudly on invalid explicit section.
  const dryBad = runAdd(["--dry-run", "--workspace", ws, "--db", dbPath, "--section", "不存在", "--index", "a", "x"])
  expect(dryBad.code).toBe(1)
  expect(readRows(dbPath)).toHaveLength(0)

  // Valid section succeeds and inserts inside that section only.
  const ok = runAdd(["--workspace", ws, "--db", dbPath, "--section", "已有节", "--index", "测试：定位", "有效项目正文"])
  expect(ok.code).toBe(0)
  expect(ok.stderr).toBe("")
  expect(readRows(dbPath)).toHaveLength(1)
  const mdOk = fs.readFileSync(md, "utf8")
  expect(mdOk).toBe("# 项目记忆\r\n\r\n## 已有节\r\n- 旧行：不动\r\n- 测试：定位\r\n")

  // MEMORY path pointing at a directory forces writeFileSync EISDIR -> SQLite transaction must roll back INSERT.
  const badTargetDir = path.join(ws, "md-dir")
  fs.mkdirSync(badTargetDir)
  const beforeRows = readRows(dbPath).length
  const atomicFail = runAdd([
    "--workspace",
    ws,
    "--db",
    dbPath,
    "--memory",
    badTargetDir,
    "--index",
    "会失败：路径是目录",
    "不该留下库行",
  ])
  expect(atomicFail.code).toBe(1)
  expect(readRows(dbPath)).toHaveLength(beforeRows)
  expect(readRows(dbPath).some((r) => r.content.includes("不该留下库行"))).toBe(false)
})

test("subdirectory invocation resolves repo root scope and repeated identical index line is not duplicated", () => {
  const { ws } = makeWorkspace()
  const sub = path.join(ws, "src", "deep")
  fs.mkdirSync(sub, { recursive: true })
  const mdPath = path.join(ws, ".redcode", "MEMORY.md")
  fs.writeFileSync(mdPath, "# 项目记忆\n\n## 教训索引\n")
  const dbPath = path.join(tempDir(), "proj.db")
  const scope = workspaceScope(ws)!
  const label = path.basename(ws)

  const args = ["--project", label, "--db", dbPath, "--section", "教训索引", "--index", "子目录：归属根", "子目录调用教训"]
  const first = runAdd(args, { cwd: sub })
  expect(first.code).toBe(0)
  expect(readRows(dbPath)[0].project).toBe(scope.key)

  const second = runAdd(args, { cwd: sub })
  expect(second.code).toBe(0)
  expect(second.stdout).toContain("未重复插入")
  const text = fs.readFileSync(mdPath, "utf8")
  expect(text.split("- 子目录：归属根")).toHaveLength(2)
})

test("--id updates content in place, refreshes updated_at, keeps #N and updates FTS without new row", () => {
  const { ws, md } = makeWorkspace()
  fs.writeFileSync(md, "# 项目记忆\n\n## 新增暂存\n\n- #50 旧标题：旧动作\n")
  const dbPath = path.join(ws, "upd.db")
  seedDb(dbPath, [{ id: 7, project: "global", content: "#50 旧标题：旧动作\n旧正文细节", updated_at: "2020-01-01 00:00:00" }])

  const res = runAdd([
    "--db",
    dbPath,
    "--memory",
    md,
    "--id",
    "7",
    "--section",
    "新增暂存",
    "--index",
    "新标题：新动作",
    "全新修订正文（不再带旧编号）",
  ])
  expect(res.code).toBe(0)
  const rows = readRows(dbPath)
  expect(rows).toHaveLength(1)
  expect(rows[0].content).toBe("#50 全新修订正文（不再带旧编号）")
  expect(rows[0].updated_at).not.toBe("2020-01-01 00:00:00")
  expect(fs.readFileSync(md, "utf8")).toContain("- #50 新标题：新动作")
  expect(fs.readFileSync(md, "utf8")).not.toContain("旧标题：旧动作")

  const db = new Database(dbPath, { readonly: true })
  try {
    const hits = db.query("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?").all('"修订正文"')
    expect(hits).toHaveLength(1)
    const oldHits = db.query("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?").all('"旧正文"')
    expect(oldHits).toHaveLength(0)
  } finally {
    db.close(true)
  }
})

test("--id inherits project scope from row without --workspace, and rejects explicit mismatched scope", () => {
  const { base, ws } = makeWorkspace()
  const otherWs = path.join(base, "other-repo")
  fs.mkdirSync(otherWs, { recursive: true })
  const dbPath = path.join(base, "iso.db")
  const keyA = workspaceScope(ws)!.key
  seedDb(dbPath, [{ id: 3, project: keyA, content: "项目A原始正文" }])

  // Explicit mismatched workspace must fail without touching row.
  const mismatch = runAdd(["--workspace", otherWs, "--db", dbPath, "--id", "3", "试图跨项目篡改"])
  expect(mismatch.code).toBe(1)
  expect(mismatch.stderr).toContain("属于 project=")
  expect(readRows(dbPath)[0].content).toBe("项目A原始正文")

  // Without --workspace, row's own project scope is used directly.
  const ok = runAdd(["--db", dbPath, "--id", "3", "项目A修订后正文"])
  expect(ok.code).toBe(0)
  const rows = readRows(dbPath)
  expect(rows[0].project).toBe(keyA)
  expect(rows[0].content).toBe("项目A修订后正文")
})
