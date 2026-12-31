import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { migrations } from "../fixture/migrations"

test("sets time_used to zero for existing workspaces", () => {
  const index = migrations.findIndex((entry) => entry.name === "20260507164347_add_workspace_time")
  expect(index).toBeGreaterThan(0)
  using sqlite = new Database(":memory:")
  const db = drizzle({ client: sqlite })
  migrate(db, migrations.slice(0, index))
  sqlite.run(
    "INSERT INTO project (id, worktree, vcs, name, time_created, time_updated, sandboxes) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["project_1", "/tmp/project", "git", "project", 1, 1, "[]"],
  )
  sqlite.run(
    "INSERT INTO workspace (id, type, name, branch, directory, extra, project_id) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ["workspace_1", "local", "main", "main", "/tmp/project", null, "project_1"],
  )

  migrate(db, migrations.slice(index))
  expect(sqlite.query("SELECT time_used FROM workspace WHERE id = ?").get("workspace_1")).toEqual({ time_used: 0 })
})
