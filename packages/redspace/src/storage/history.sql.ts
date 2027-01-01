import { integer, sqliteTable } from "drizzle-orm/sqlite-core"

export const HistoryConfigTable = sqliteTable("history_config", {
  id: integer().primaryKey(),
  enabled: integer({ mode: "boolean" }).notNull().default(false),
})
