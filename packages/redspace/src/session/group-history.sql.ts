import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core"
import { AttachmentBlobTable } from "../storage/attachment.sql"

export const GroupHistoryLineTable = sqliteTable(
  "group_history_line",
  {
    seq: integer().primaryKey({ autoIncrement: true }),
    room_id: text().notNull(),
    id: text().notNull(),
    time_created: integer().notNull(),
    sender: integer().$type<-1 | 0 | 1>().notNull(),
    text: text().notNull(),
    storage: text(),
    images: text({ mode: "json" }).$type<readonly string[]>(),
  },
  (table) => [
    uniqueIndex("group_history_line_room_id_id_idx").on(table.room_id, table.id),
    index("group_history_line_room_id_seq_idx").on(table.room_id, table.seq),
  ],
)

export const GroupHistoryImageTable = sqliteTable(
  "group_history_image",
  {
    room_id: text().notNull(),
    image_id: text().notNull(),
    mime: text().notNull(),
    digest: text().notNull().references(() => AttachmentBlobTable.digest),
  },
  (table) => [
    primaryKey({ columns: [table.room_id, table.image_id] }),
    index("group_history_image_digest_idx").on(table.digest),
  ],
)

export const GroupHistorySettingsTable = sqliteTable("group_history_settings", {
  room_id: text().primaryKey(),
  revision: integer().notNull(),
  settings: text().notNull(),
})
