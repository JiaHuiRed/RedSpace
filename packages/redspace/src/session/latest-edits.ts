import path from "node:path"
import { sql } from "drizzle-orm"
import type { Snapshot } from "@/snapshot"
import { Database } from "@/storage/db"
import type { SessionID } from "./schema"
import { MessageTable, PartTable, SessionTable } from "./session.sql"

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value)
}

// Resolved paths only: a requested path, a rejected edit or a shell command
// cannot establish which files the tool actually wrote.
export function writes(tool: string, metadata: unknown) {
  if (!record(metadata) || metadata.blocked || metadata.changed === false) return []
  const items = tool === "apply_patch" && Array.isArray(metadata.files)
    ? metadata.files.filter(record)
    : tool === "edit" && record(metadata.filediff) ? [metadata.filediff] : tool === "write" ? [metadata] : []
  return items.flatMap((item) => {
    if (item.changed === false) return []
    const name = item.filePath ?? item.file ?? item.filepath
    if (typeof name !== "string" || !path.isAbsolute(name)) return []
    const moved = typeof item.movePath === "string" ? item.movePath : undefined
    const body = item.patch ?? (tool !== "apply_patch" ? metadata.diff : undefined)
    const blobs = tool === "edit" ? metadata.blobs : item.blobs
    return [{ item, name, moved, blobs, patch: typeof body === "string" ? body : "" }]
  })
}

// A snapshot includes every writer in the worktree. Select a turn by its
// successful receipts, then show those receipts, never the current file.
export function latestEdits(sessionID: SessionID) {
  const rows = Database.use((db) =>
    db.all<{ root: string; tool: string; metadata: string }>(sql`
      WITH edits AS MATERIALIZED (
        SELECT p.id, m.id AS assistant, m.time_created AS created, u.id AS turn
        FROM ${PartTable} p
        JOIN ${MessageTable} m ON m.id = p.message_id AND m.session_id = p.session_id
        JOIN ${MessageTable} u ON u.id = json_extract(m.data, '$.parentID') AND u.session_id = m.session_id
        JOIN ${SessionTable} s ON s.id = p.session_id
        LEFT JOIN ${MessageTable} boundary ON boundary.id = json_extract(s.revert, '$.messageID')
        WHERE p.session_id = ${sessionID} AND json_extract(p.data, '$.type') = 'tool'
          AND json_extract(p.data, '$.tool') IN ('edit','write','apply_patch')
          AND json_extract(p.data, '$.state.status') = 'completed'
          AND json_extract(p.data, '$.state.metadata.blocked') IS NOT 1
          AND json_extract(p.data, '$.state.metadata.changed') IS NOT 0
          AND json_extract(m.data, '$.role') = 'assistant' AND json_extract(u.data, '$.role') = 'user'
          AND json_extract(m.data, '$.detached') IS NOT 1 AND json_extract(u.data, '$.detached') IS NOT 1
          AND json_extract(u.data, '$.filesUndone') IS NOT 1
          AND (boundary.id IS NULL OR (m.time_created, m.id) < (boundary.time_created, boundary.id))
      )
      SELECT json_extract(m.data, '$.path.root') AS root, json_extract(p.data, '$.tool') AS tool,
             json_remove(json_extract(CASE WHEN p.storage IS NULL THEN p.data ELSE redspace_history(p.storage) END, '$.state.metadata'), '$.diagnostics',
               CASE WHEN json_extract(p.data, '$.tool') = 'apply_patch' THEN '$.diff' ELSE '$.files' END) AS metadata
      FROM edits e JOIN ${PartTable} p ON p.id = e.id JOIN ${MessageTable} m ON m.id = e.assistant
      WHERE e.turn = (SELECT turn FROM edits ORDER BY created DESC, assistant DESC, id DESC LIMIT 1)
      ORDER BY e.created, e.assistant, e.id
    `),
  )
  const files = new Map<string, Snapshot.FileDiff>()
  for (const row of rows) {
    if (!row.metadata || !row.root) continue
    for (const { item, name, moved, patch } of writes(row.tool, JSON.parse(row.metadata))) {
      const file = path.relative(row.root, moved ?? name).split(path.sep).join("/")
      if (!file || file === ".." || file.startsWith("../") || path.isAbsolute(file)) continue
      const previous = files.get(file)
      const status = item.type === "delete" ? "deleted" : item.type === "add" || item.exists === false ? "added" : "modified"
      // Keep separate hunks in execution order. A later edit of the same file
      // is not evidence that intermediate edits by other windows were ours.
      const start = patch.search(/^@@ /m)
      const hunks = previous && start >= 0 ? patch.slice(start) : patch
      files.set(file, {
        file,
        status: status === "modified" && previous?.status === "added" ? "added" : status,
        patch: previous?.patch ? `${previous.patch.trimEnd()}\n${hunks}` : hunks,
        additions: (previous?.additions ?? 0) + count(item.additions, patch, "+"),
        deletions: (previous?.deletions ?? 0) + count(item.deletions, patch, "-"),
      })
    }
  }
  return [...files.values()]
}

function count(value: unknown, patch: string, sign: string) {
  if (typeof value === "number") return value
  const start = patch.search(/^@@ /m)
  return start < 0 ? 0 : patch.slice(start).split("\n").filter((line) => line.startsWith(sign)).length
}
