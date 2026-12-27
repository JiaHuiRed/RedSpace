import { and, desc, eq, inArray, sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import { LIST } from "@/shell/jobs"
import { COMMAND } from "@/tool/shell/poll"
import { attachedMessage, toolOutputKeys } from "./message-v2"
import { EXCLUDED_TOOLS, SAME_RESULT } from "./repeat-tool-reminder"
import type { MessageID, PartID, SessionID } from "./schema"
import { MessageTable, PartTable } from "./session.sql"
import { inputSignature, signature } from "./tool-failure-guard"
import { ComputerPrivacy } from "./computer-privacy"

export function polling(tool: string, input: Record<string, unknown>) {
  if (tool === "task_status") return !input.cancel && input.message === undefined
  return (tool === "bash" || tool === "shell") && (input.command === COMMAND || input.command === LIST)
}

// Select batches before filtering by tool/input: a single parallel batch can
// exceed the consecutive guard's entire 24-part sample. Never load attachments.
function history(sessionID: SessionID, parentID: MessageID, before: MessageID) {
  const data = PartTable.data
  const rows = Database.use((db) => {
    const batches = db
      .select({ id: MessageTable.id })
      .from(MessageTable)
      .where(
        and(
          eq(MessageTable.session_id, sessionID),
          attachedMessage,
          sql`json_extract(${MessageTable.data}, '$.parentID') = ${parentID}`,
          sql`(${MessageTable.time_created}, ${MessageTable.id}) < (select time_created, id from message where id = ${before})`,
          sql`(select min(json_extract(${data}, '$.state.status') in ('completed','error'))
            from ${PartTable} where ${PartTable.message_id} = ${MessageTable.id}
            and json_extract(${data}, '$.type') = 'tool') = 1`,
        ),
      )
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(10)
    return db
      .select({
        id: PartTable.id,
        batch: PartTable.message_id,
        tool: sql<string>`json_extract(${data}, '$.tool')`,
        input: sql<string>`${data} -> '$.state.input'`,
        failure: sql<string | null>`case when json_extract(${data}, '$.state.status') = 'error'
          then json_extract(${data}, '$.state.metadata.failureGuard.errorSignature') end`,
        error: sql<string | null>`case when json_extract(${data}, '$.state.metadata.failureGuard.errorSignature') is null
          then ${data} -> '$.state.error' end`,
      })
      .from(PartTable)
      .where(
        and(
          inArray(PartTable.message_id, batches),
          eq(PartTable.session_id, sessionID),
          sql`json_extract(${data}, '$.type') = 'tool'`,
          sql`json_extract(${data}, '$.state.metadata.interrupted') is not 1`,
          sql`json_extract(${data}, '$.state.metadata.blocked') is not 1`,
          sql`coalesce(json_array_length(${data}, '$.state.attachments'), 0) = 0`,
        ),
      )
      .all()
  })
  const byInput = new Map<string, { id: PartID; batch: MessageID; failure?: string }[]>()
  for (const row of rows) {
    if (ComputerPrivacy.isTyping(row.tool) || EXCLUDED_TOOLS.has(row.tool) || !row.input) continue
    const key = inputSignature(row.tool, JSON.parse(row.input))
    const calls = byInput.get(key) ?? []
    const failure = row.failure ?? (row.error ? signature(JSON.parse(row.error)) : undefined)
    calls.push({ id: row.id, batch: row.batch, failure })
    byInput.set(key, calls)
  }
  return byInput
}

export function tracker(sessionID: SessionID, parentID: MessageID, before: MessageID) {
  let prior: ReturnType<typeof history> | undefined
  const seen = new Set<string>()
  return (tool: string, input: Record<string, unknown>, status: "completed" | "error", text: string) => {
    if (EXCLUDED_TOOLS.has(tool) || ComputerPrivacy.isTyping(tool) || polling(tool, input)) return
    const key = inputSignature(tool, input)
    const rows = (prior ??= history(sessionID, parentID, before)).get(key)
    if (!rows) return
    const digest = signature(text)
    const result = `${key}:${status}:${digest}`
    if (seen.has(result)) return
    seen.add(result)
    const outputs = toolOutputKeys(sessionID, status === "completed" ? rows.map((row) => row.id) : [])
    const matches = new Set<MessageID>()
    for (const row of rows) {
      if (status === "completed") {
        if (outputs.get(row.id) !== text) continue
      } else if (row.failure !== digest) continue
      matches.add(row.batch)
      if (matches.size > 1) return
    }
    if (matches.size === 1) return SAME_RESULT
  }
}
