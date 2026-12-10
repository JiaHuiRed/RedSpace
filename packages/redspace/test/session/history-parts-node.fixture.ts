import assert from "node:assert/strict"
import { DatabaseSync } from "node:sqlite"
import { drizzle } from "drizzle-orm/node-sqlite"
import { HistoryParts } from "@/session/history-parts"
import type { Database } from "@/storage/db"
import { MessageID, PartID, SessionID } from "@/session/schema"

const sessionID = SessionID.make("ses_node_history")
const messageID = MessageID.make("msg_node_history")
const parts = [{ id: PartID.make("prt_node_history"), sessionID, messageID, type: "text" as const, text: "cached" }]
const client = new DatabaseSync(process.argv[2])
const writer = new DatabaseSync(process.argv[2])
const db = drizzle({ client })
const reader = new HistoryParts(sessionID)
try {
  client.exec("CREATE TABLE history_test (value TEXT)")
  reader.begin(db as unknown as Database.TxOrDb)
  reader.remember(messageID, parts)
  assert.equal(reader.finish(), true)
  reader.begin(db as unknown as Database.TxOrDb)
  assert.deepEqual(reader.read(messageID), parts)
  assert.equal(reader.finish(), true)
  writer.exec("INSERT INTO history_test VALUES ('external')")
  reader.begin(db as unknown as Database.TxOrDb)
  assert.equal(reader.read(messageID), undefined)
  reader.remember(messageID, parts)
  writer.exec("INSERT INTO history_test VALUES ('during read')")
  assert.equal(reader.finish(), false)
  reader.begin(db as unknown as Database.TxOrDb)
  assert.equal(reader.read(messageID), undefined)
  assert.equal(reader.finish(), true)
} finally {
  reader.dispose()
  client.close()
  writer.close()
}
