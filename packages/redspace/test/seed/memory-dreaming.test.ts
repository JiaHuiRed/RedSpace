import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const SCRIPT = fileURLToPath(new URL("../../../../seed/scripts/memory-dreaming.mjs", import.meta.url))

type Arm = { project: string; home: string; config: string; db: string; audit: string }

test("Dreaming rehearses correction and legacy claim on WAL snapshots without changing the source", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dreaming-test-")))
  const caseDir = join(dir, "case")
  const root = join(dir, "units", "widget")
  const global = join(dir, "MEMORY.md")
  const projectMemory = join(root, ".redcode", "MEMORY.md")
  const draft = join(dir, "draft.json")
  const database = join(dir, "source.db")
  const db = new Database(database)
  function run(command: string, ...args: string[]) {
    const proc = Bun.spawnSync([process.execPath, SCRIPT, command, caseDir, ...args], { stdout: "pipe", stderr: "pipe" })
    return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() }
  }
  function arm<T>(command: string, ...args: string[]): T {
    const result = run(command, ...args)
    expect(result.err).toBe("")
    expect(result.code).toBe(0)
    return JSON.parse(result.out)
  }
  const read = (from: Arm) => {
    const copy = new Database(from.db, { readonly: true })
    try {
      return {
        rows: copy.query("SELECT id, project, content FROM memories ORDER BY id").all(),
        hits: copy.query("SELECT rowid FROM memories_fts WHERE memories_fts MATCH ?").all('"fixture-new"'),
      }
    } finally {
      copy.close()
    }
  }
  try {
    mkdirSync(join(root, ".redcode"), { recursive: true })
    writeFileSync(projectMemory, "- lookup from the current workspace\n")
    writeFileSync(global, "# Global\n\n- #18 fixture state written a while ago\n")
    db.exec(`
      PRAGMA journal_mode=WAL;
      PRAGMA wal_autocheckpoint=0;
      CREATE TABLE memories (id INTEGER PRIMARY KEY, project TEXT, content TEXT, updated_at TEXT);
      CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='id', tokenize='trigram');
      CREATE TRIGGER insert_memory AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
      END;
      CREATE TRIGGER update_memory AFTER UPDATE ON memories BEGIN
        INSERT INTO memories_fts(memories_fts, rowid, content) VALUES ('delete', old.id, old.content);
        INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
      END;
      INSERT INTO memories VALUES (18, 'global', '#18 fixture-old', null);
      INSERT INTO memories VALUES (22, 'widget', 'claim-fixture', null);
    `)
    arm("snapshot", database, global, root)
    const found = arm<{ files: Record<string, string>; rows: { id: number; sha256: string }[] }>("inspect", "18", "22")
    const updatedIndex = "# Global\n\n- #18 fixture\n"
    const proposal = {
      topic: "fixture",
      sessions: ["case-1"],
      edits: [
        { id: 18, before: found.rows[0].sha256, text: "#18 fixture-new", evidence: "commit under test" },
        { id: 22, before: found.rows[1].sha256, claim: "widget", evidence: "record belongs to this clone" },
        { file: "home/.redcode/MEMORY.md", before: found.files["home/.redcode/MEMORY.md"], text: updatedIndex, evidence: "indexed by existing ID" },
      ],
    }
    writeFileSync(draft, JSON.stringify(proposal))
    const reviewed = arm<{ digest: string; changes: number }>("review", draft)
    expect(reviewed.changes).toBe(3)
    expect(arm<{ digest: string }>("review", draft).digest).toBe(reviewed.digest)
    expect(run("apply", draft, "wrong").code).toBe(1)

    const { A, B } = arm<{ A: Arm; B: Arm }>("replay", draft)
    expect(read(A).rows).toEqual([
      { id: 18, project: "global", content: "#18 fixture-old" },
      { id: 22, project: "widget", content: "claim-fixture" },
    ])
    expect(read(A).hits).toEqual([])
    const corrected = read(B)
    expect(corrected.rows).toEqual([
      { id: 18, project: "global", content: "#18 fixture-new" },
      { id: 22, project: expect.stringMatching(/^ws:/), content: "claim-fixture" },
    ])
    expect(corrected.hits).toEqual([{ rowid: 18 }])
    expect(readFileSync(join(B.config, "MEMORY.md"), "utf8")).toBe(updatedIndex)
    expect(readFileSync(projectMemory, "utf8")).toBe("- lookup from the current workspace\n")
    const applied = arm<Arm>("apply", draft, reviewed.digest)
    expect(read(applied).hits).toEqual([{ rowid: 18 }])
    expect(run("apply", draft, reviewed.digest).code).toBe(1)
    const stagedIndex = join(applied.config, "MEMORY.md")
    const saved = readFileSync(stagedIndex, "utf8")
    writeFileSync(stagedIndex, "external edit\n")
    expect(run("rollback", draft, reviewed.digest).err).toContain("不能覆盖")
    expect(readFileSync(stagedIndex, "utf8")).toBe("external edit\n")
    writeFileSync(stagedIndex, saved)
    const rolledBack = arm<Arm>("rollback", draft, reviewed.digest)
    expect(read(rolledBack)).toEqual(read(A))
    expect(readFileSync(global, "utf8")).toContain("written a while ago")
    expect(db.query("SELECT project, content FROM memories WHERE id = 22").get()).toEqual({ project: "widget", content: "claim-fixture" })


    writeFileSync(draft, JSON.stringify({ ...proposal, edits: [{ ...proposal.edits[0], text: "#99 Wrong ID" }] }))
    expect(run("review", draft).err).toContain("全局编号不能变化")
    writeFileSync(draft, JSON.stringify({ topic: "unchanged", sessions: [], edits: [] }))
    expect(arm<{ changes: number }>("review", draft).changes).toBe(0)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
