import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { drizzle } from "drizzle-orm/bun-sqlite"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
import { migrations } from "../fixture/migrations"

test("upgrades existing sessions to Code without altering their Soul, permissions or messages", () => {
  const index = migrations.findIndex((entry) => entry.name.endsWith("_session_companion_mode"))
  expect(index).toBeGreaterThan(0)
  using sqlite = new Database(":memory:")
  const db = drizzle({ client: sqlite })
  migrate(db, migrations.slice(0, index))
  sqlite.run(
    "INSERT INTO project (id, worktree, time_created, time_updated, sandboxes) VALUES ('legacy-project', '/legacy', 1, 1, '[]')",
  )
  sqlite.run(
    "INSERT INTO session (id, project_id, slug, directory, title, version, time_created, time_updated, soul, permission) VALUES ('legacy-session', 'legacy-project', 'legacy', '/legacy', 'Existing work', '0.18.6', 1, 2, 'coder', '[]')",
  )
  sqlite.run(
    "INSERT INTO message (id, session_id, time_created, time_updated, data) VALUES ('legacy-message', 'legacy-session', 1, 2, '{\"role\":\"user\"}')",
  )
  const previous = sqlite.query("SELECT id, soul, permission, title, time_created, time_updated FROM session").all()
  const messages = sqlite.query("SELECT *, NULL AS storage FROM message").all()
  migrate(db, migrations.slice(index))
  expect(sqlite.query("SELECT id, soul, permission, title, time_created, time_updated FROM session").all()).toEqual(
    previous,
  )
  expect(sqlite.query("SELECT mode, companion_id FROM session WHERE id = 'legacy-session'").get()).toEqual({
    mode: "code",
    companion_id: null,
  })
  expect(sqlite.query("SELECT * FROM message").all()).toEqual(messages)
  expect(sqlite.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" })
  expect(sqlite.query("PRAGMA foreign_key_check").all()).toEqual([])
})
