import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core"

export const ReminderTable = sqliteTable(
  "reminder",
  {
    id: text().primaryKey(),
    text: text().notNull(),
    schedule: text({ mode: "json" })
      .$type<
        { kind: "once"; at: number } | { kind: "weekly"; weekday: number; hour: number; minute: number; zone: string }
      >()
      .notNull(),
    next_at: integer(),
    paused: integer({ mode: "boolean" }).notNull().default(false),
    created_at: integer().notNull(),
  },
  (table) => [index("reminder_due_idx").on(table.paused, table.next_at)],
)

export const ReminderRunTable = sqliteTable(
  "reminder_run",
  {
    id: text().primaryKey(),
    reminder_id: text()
      .notNull()
      .references(() => ReminderTable.id, { onDelete: "cascade" }),
    text: text().notNull(),
    scheduled_at: integer().notNull(),
    delivered_at: integer().notNull(),
    announced_at: integer(),
  },
  (table) => [
    index("reminder_run_announcement_idx").on(table.announced_at, table.delivered_at),
    index("reminder_run_delivered_at_idx").on(table.delivered_at),
  ],
)
