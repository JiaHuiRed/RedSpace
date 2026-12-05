import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { Timestamps } from "../storage/schema.sql"

// 261203 Red Companion dream clock/claim domain. One clock/config row per companion, the accepted
// real-user sources that may seed a dream, and durable attempt records that fence in-flight work.
// Decisions: docs/notes/proposed/architecture/2026-11-19-companion-heartbeat-dreams.md
export const DreamStateTable = sqliteTable("dream_state", {
  companion_id: text().primaryKey(),
  provider_id: text(),
  model_id: text(),
  // Counters are advanced only by the single owner using measured online deltas.
  online_ms: integer().notNull().default(0),
  idle_ms: integer().notNull().default(0),
  // Wall timestamps below are bookkeeping/freshness anchors, never the idle clock.
  enabled_at: integer(),
  last_source_at: integer(),
  last_attempt_at: integer(),
  last_dream_at: integer(),
  last_result: text(),
  ...Timestamps,
})

export const DreamSourceTable = sqliteTable(
  "dream_source",
  {
    companion_id: text().notNull(),
    session_id: text().notNull(),
    message_id: text().notNull(),
    created_at: integer().notNull(),
    consumed: integer().notNull().default(0),
    ...Timestamps,
  },
  (table) => [
    primaryKey({ columns: [table.companion_id, table.message_id] }),
    index("dream_source_pending_idx").on(table.companion_id, table.consumed, table.created_at),
  ],
)

export const DreamAttemptTable = sqliteTable(
  "dream_attempt",
  {
    run_id: text().primaryKey(),
    companion_id: text().notNull(),
    session_id: text().notNull(),
    message_id: text().notNull(),
    provider_id: text().notNull(),
    model_id: text().notNull(),
    // attempted | written | interrupted | unavailable | empty | failed
    status: text().notNull(),
    claimed_at: integer().notNull(),
    finished_at: integer(),
    input_tokens: integer(),
    output_tokens: integer(),
    ...Timestamps,
  },
  (table) => [
    index("dream_attempt_companion_status_idx").on(table.companion_id, table.status),
    uniqueIndex("dream_attempt_companion_message_idx").on(table.companion_id, table.message_id),
  ],
)
