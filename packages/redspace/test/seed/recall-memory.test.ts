import { afterAll, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { fileURLToPath } from "node:url"
import os from "node:os"
import path from "node:path"
import { createHash } from "node:crypto"

// 260913 Red 隔离库核对召回脚本自身的查询路径，不碰 live 记忆库。
const SCRIPT = fileURLToPath(new URL("../../../../seed/scripts/recall-memory.mjs", import.meta.url))
const ADD = fileURLToPath(new URL("../../../../seed/scripts/add-memory.mjs", import.meta.url))
const NEWLINE = String.fromCharCode(10)
const dirs: string[] = []
afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })))

function fixture(entries: Array<{ id: number; project: string; content: string }>) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "recall-memory-"))
  dirs.push(dir)
  const db = path.join(dir, "supermemory.db")
  const sqlite = new Database(db)
  sqlite.exec("CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT, content TEXT, source TEXT)")
  sqlite.exec(
    "CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='id', tokenize='trigram')",
  )
  for (const entry of entries) {
    sqlite.run("INSERT INTO memories (id, project, content) VALUES (?, ?, ?)", [entry.id, entry.project, entry.content])
  }
  sqlite.run("INSERT INTO memories_fts (rowid, content) SELECT id, content FROM memories")
  sqlite.close()
  return { dir, db }
}

function recall(db: string, args: string[], env: Record<string, string> = {}) {
  const proc = Bun.spawnSync(["bun", SCRIPT, ...args], {
    env: { ...process.env, REDCODE_MEMORY_DB: db, ...env },
    stdout: "pipe",
    stderr: "pipe",
  })
  return {
    exitCode: proc.exitCode ?? 1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  }
}

test("two-character LIKE recall orders by recency before limiting candidates", () => {
  const { db } = fixture(
    Array.from({ length: 12 }, (_, i) => ({ id: i + 1, project: "global", content: `#${i + 1} 代理配置` })),
  )
  for (const args of [["代理"], ["--all", "代理"]]) {
    const result = recall(db, args, { RECALL_LIMIT: "5" })
    expect(result.exitCode).toBe(0)
    expect(Array.from(result.stdout.match(/#\d+/g) ?? [])).toEqual(["#12", "#11", "#10", "#9", "#8"])
  }
})

test("known roots are isolated even with the same name; an unknown root is never --all", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "scope-memory-"))
  dirs.push(root)
  const a = path.join(root, "a", "ProjectX")
  const b = path.join(root, "b", "ProjectX")
  mkdirSync(a, { recursive: true })
  mkdirSync(b, { recursive: true })
  const key = (dir: string) => "ws:" + createHash("sha256").update(realpathSync.native(dir)).digest("hex")
  const { db } = fixture([
    { id: 20, project: "global", content: "#20 COMMONXYZ 代理" },
    { id: 21, project: key(a), content: "LOCALAXYZ 代理" },
    { id: 22, project: key(b), content: "LOCALBXYZ 代理" },
    { id: 23, project: "ProjectX", content: "LEGACYXYZ 代理" },
  ])
  const first = recall(db, ["代理"], { REDCODE_PROJECT_ROOT: a })
  expect(first.stdout).toContain("LOCALAXYZ")
  expect(first.stdout).not.toMatch(/LOCALBXYZ|LEGACYXYZ/)
  const second = recall(db, ["代理"], { REDCODE_PROJECT_ROOT: b })
  expect(second.stdout).toContain("LOCALBXYZ")
  expect(second.stdout).not.toMatch(/LOCALAXYZ|LEGACYXYZ/)
  const unknown = recall(db, ["代理"], { REDCODE_PROJECT_ROOT: path.parse(root).root })
  expect(unknown.stdout).toContain("COMMONXYZ")
  expect(unknown.stdout).toContain("仅 global")
  expect(unknown.stdout).not.toMatch(/LOCAL|LEGACY/)
  expect(recall(db, ["--all", "代理"]).stdout).toContain("LEGACYXYZ")
})

test("actual registered linked worktree reads the row written by add-memory for the main checkout", () => {
  const { dir, db } = fixture([])
  const main = path.join(dir, "my-project")
  const linked = path.join(dir, "linked")
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" })
    expect(result.stderr.toString()).not.toContain("fatal:")
    expect(result.exitCode).toBe(0)
  }
  git("init", "--quiet", main)
  git("-C", main, "-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false",
      "commit", "--allow-empty", "--quiet", "-m", "fixture")
  git("-C", main, "worktree", "add", "--detach", "--quiet", linked)
  const write = Bun.spawnSync(["bun", ADD, "--workspace", main, "worktreetoken proof"], {
    env: { ...process.env, REDCODE_MEMORY_DB: db }, stdout: "pipe", stderr: "pipe",
  })
  expect(write.stderr.toString()).toBe("")
  expect(write.exitCode).toBe(0)
  expect(recall(db, ["worktreetoken"], { REDCODE_PROJECT_ROOT: main }).stdout).toContain("worktreetoken proof")
  expect(recall(db, ["worktreetoken"], { REDCODE_PROJECT_ROOT: linked }).stdout).toContain("worktreetoken proof")
})

test("token budget skips an oversized hit and keeps a later complete memory", () => {
  const { db } = fixture([
    { id: 30, project: "global", content: `#30 超大记忆${NEWLINE}alpha ${"x".repeat(2000)}` },
    { id: 20, project: "global", content: `#20 完整短记忆${NEWLINE}alpha 的可执行教训` },
  ])

  const result = recall(db, ["alpha"], { RECALL_MAX_TOKENS: "100" })

  expect(result.stdout).toContain("#20 完整短记忆")
  expect(result.stdout).not.toContain("#30 超大记忆")
  expect(result.stdout).not.toContain("…(已截断)")
})
