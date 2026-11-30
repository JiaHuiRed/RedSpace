// 261015 Red 重复失败预算跨 step 持久化；见 docs/notes/implemented/bug-fix/2026-10-15-tool-failure-budget.md。
import { createHash } from "node:crypto"
import { and, desc, eq, sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import type { MessageID, SessionID } from "./schema"
import { MessageTable, PartTable } from "./session.sql"
import { inputKey } from "./repeat-tool-reminder"

export function inputSignature(tool: string, input: unknown): string {
  return signature(inputKey({ tool, input }))
}

// 261021 Red 核心签名 = 同工具 + 同错误文本。参数里的无关/幻觉字段抖动（redmind 实测：
// Read 连错 10 次，content 参数在 缺省→整段正文→"x" 之间抖）会让精确 inputSignature 每换
// 一次就重开失败预算，防线被绕过、额度白烧。错误文本相同 = 本次调用没有产生新信息，应
// 同链计数；换出不同错误（如换目标文件路径）仍是新链，保留模型合理自救的空间。
export function coreSignature(tool: string, error: string): string {
  return signature(`tool\0${tool}\0error\0${error}`)
}

export function signature(text: string): string {
  return createHash("sha256").update(text).digest("hex")
}

type ToolFailureScope = {
  sessionID: SessionID
  parentID: MessageID
}

const failureCount = sql<number>`json_extract(${PartTable.data}, '$.state.metadata.failureGuard.count')`
const inputFingerprint = sql<string>`json_extract(${PartTable.data}, '$.state.metadata.failureGuard.inputSignature')`
const errorFingerprint = sql<string>`json_extract(${PartTable.data}, '$.state.metadata.failureGuard.coreSignature')`
const readRequiredPath = sql<string | null>`json_extract(${PartTable.data}, '$.state.metadata.failureGuard.readRequiredPath')`

function failuresInTurn(scope: ToolFailureScope) {
  return and(
    eq(PartTable.session_id, scope.sessionID),
    sql`json_extract(${MessageTable.data}, '$.parentID') = ${scope.parentID}`,
    sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
    sql`json_extract(${PartTable.data}, '$.state.status') = 'error'`,
  )
}

export function count(input: ToolFailureScope & { coreSignature: string }): number {
  const row = Database.use((db) =>
    db.select({
      count: sql<number>`coalesce(max(${failureCount}), 0)`,
    })
      .from(PartTable)
      .innerJoin(MessageTable, eq(MessageTable.id, PartTable.message_id))
      .where(and(failuresInTurn(input), eq(errorFingerprint, input.coreSignature)))
      .get(),
  )
  return row?.count ?? 0
}

export function exhausted(input: ToolFailureScope & { inputSignature: string; limit: number }) {
  return Database.use((db) =>
    db.selectDistinct({
      // 只认失败后完成的同文件 Read；写工具也会刷新 FileTime，不能拿它当作补读凭据。
      readRequiredPath: sql<string | null>`case when ${readRequiredPath} is not null and exists (
        select 1 from message m join part r on r.message_id = m.id
        where m.session_id = ${input.sessionID} and m.time_created >= ${MessageTable.time_created}
          and json_extract(r.data, '$.tool') = 'read'
          and json_extract(r.data, '$.state.status') = 'completed'
          and json_extract(r.data, '$.state.metadata.readPath') = ${readRequiredPath}
          and (json_extract(r.data, '$.state.time.end'), r.id)
            > (json_extract(${PartTable.data}, '$.state.time.end'), ${PartTable.id})
      ) then ${readRequiredPath} end`,
    })
      .from(PartTable)
      .innerJoin(MessageTable, eq(MessageTable.id, PartTable.message_id))
      .where(and(
        failuresInTurn(input),
        eq(inputFingerprint, input.inputSignature),
        sql`${failureCount} >= ${input.limit}`,
        sql`coalesce(json_extract(${PartTable.data}, '$.state.metadata.failureGuard.blocked'), 0) = 0`,
      ))
      .all(),
  )
}

export function interruptCount(input: {
  sessionID: SessionID
  parentID: MessageID
  messageID: MessageID
  coreSignature: string
}): number {
  const row = Database.use((db) =>
    db.select({
      count: sql<number>`coalesce(max(case when json_extract(${PartTable.data}, '$.state.metadata.failureGuard.coreSignature') = ${input.coreSignature} then json_extract(${PartTable.data}, '$.state.metadata.failureGuard.count') end), 0)`,
    })
      .from(MessageTable)
      .innerJoin(PartTable, eq(PartTable.message_id, MessageTable.id))
      .where(and(
        eq(MessageTable.session_id, input.sessionID),
        sql`json_extract(${MessageTable.data}, '$.parentID') = ${input.parentID}`,
        sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
        sql`(${MessageTable.time_created}, ${MessageTable.id}) < (select time_created, id from message where id = ${input.messageID})`,
      ))
      .groupBy(MessageTable.id)
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(1)
      .get(),
  )
  return row?.count ?? 0
}

export function reminder(limit: number): string {
  return (
    `[System notice] Repeated tool failure: the same error has occurred ${limit} times in a row for this tool ` +
    "(even with slightly different arguments). " +
    "Inspect the error and correct the arguments or use a different approach. " +
    "Calling this tool again in a way that produces the same error will not execute it and will stop this automatic turn."
  )
}

export const BLOCKED = "Repeated tool failure budget exhausted. The tool was not executed; automatic continuation has stopped."
