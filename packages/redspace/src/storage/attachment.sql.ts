import { blob, index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import { PartTable } from "../session/session.sql"

// Only the binary is shared. An attachment's name, MIME type, source and trust
// metadata always stay with the part which supplied it.
export const AttachmentBlobTable = sqliteTable("attachment_blob", {
  digest: text().primaryKey(),
  data: blob({ mode: "buffer" }).notNull(),
  storage: text(),
})

export const PartAttachmentTable = sqliteTable(
  "part_attachment",
  {
    part_id: text()
      .notNull()
      .references(() => PartTable.id, { onDelete: "cascade" }),
    digest: text()
      .notNull()
      .references(() => AttachmentBlobTable.digest),
    copies: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.part_id, table.digest] }),
    index("part_attachment_digest_idx").on(table.digest),
  ],
)
