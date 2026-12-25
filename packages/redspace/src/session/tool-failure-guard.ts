// 261015 Red 重复失败预算跨 step 持久化；见 docs/notes/implemented/bug-fix/2026-10-15-tool-failure-budget.md。
import { createHash } from "node:crypto"
import { and, desc, eq, sql } from "drizzle-orm"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Database } from "@/storage/db"
import type { MessageID, SessionID } from "./schema"
import { MessageTable, PartTable } from "./session.sql"
import { attachedMessage } from "./message-v2"
import { inputKey } from "./repeat-tool-reminder"
import { ComputerPrivacy } from "./computer-privacy"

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

// 以可独立取得进展的目标区分相同错误。无关参数抖动仍归同一条链。
export function target(tool: string, input: unknown, cwd: string) {
  if (ComputerPrivacy.isTyping(tool)) return "computer_type"
  const args = input as Record<string, unknown> | null
  let file = args?.filePath
  // edit 的 hashline 模式允许仅传 [path#TAG]。与 edit.parseHashline 的首行语法一致。
  if (tool === "edit" && typeof args?.input === "string" && args.input) {
    file = /^\[(.+)#([0-9A-F]{4})\](?:\r?\n|$)/.exec(args.input.slice(0, 4096))?.[1]
  }
  if (["edit", "write", "read"].includes(tool) && typeof file === "string" && file) {
    return JSON.stringify([tool, AppFileSystem.resolveFrom(cwd, file)])
  }
  if (tool === "task_status" && typeof args?.task_id === "string" && args.task_id) {
    return JSON.stringify([tool, args.task_id])
  }
  return tool
}

type Chain = {
  last: number
  count: number
  inputs: Map<string, string | null>
}

// 一次模型决策只看之前已落库的步骤。执行前检查和错误回写共享同一视图，
// 不受并行调用的返回顺序影响。只投影目标签名和恢复凭据，不加载正文或附件。
export function history(scope: { sessionID: SessionID; parentID: MessageID; messageID: MessageID }) {
  const data = PartTable.data
  const rows = Database.use((db) =>
    db
      .select({
        step: MessageTable.id,
        cwd: sql<string>`json_extract(${MessageTable.data}, '$.path.cwd')`,
        header: sql<string | null>`case when json_extract(${data}, '$.tool') = 'edit'
          then substr(json_extract(${data}, '$.state.input.input'), 1, 4096) end`,
        tool: sql<string>`json_extract(${data}, '$.tool')`,
        filePath: sql<string | null>`json_extract(${data}, '$.state.input.filePath')`,
        task_id: sql<string | null>`json_extract(${data}, '$.state.input.task_id')`,
        status: sql<string>`json_extract(${data}, '$.state.status')`,
        core: sql<string | null>`json_extract(${data}, '$.state.metadata.failureGuard.coreSignature')`,
        input: sql<string | null>`json_extract(${data}, '$.state.metadata.failureGuard.inputSignature')`,
        blocked: sql<number | null>`json_extract(${data}, '$.state.metadata.failureGuard.blocked')`,
        required: sql<string | null>`json_extract(${data}, '$.state.metadata.failureGuard.readRequiredPath')`,
        read: sql<string | null>`json_extract(${data}, '$.state.metadata.readPath')`,
        typingFailure: sql<string | null>`json_extract(${data}, '$.state.metadata.typingFailure')`,
        computerDispatch: sql<string | null>`json_extract(${data}, '$.state.metadata.computer.dispatch')`,
        computerOutcome: sql<string | null>`json_extract(${data}, '$.state.metadata.computer.outcome')`,
        computerReason: sql<string | null>`json_extract(${data}, '$.state.metadata.computer.reason')`,
      })
      .from(MessageTable)
      .innerJoin(PartTable, eq(PartTable.message_id, MessageTable.id))
      .where(
        and(
          eq(MessageTable.session_id, scope.sessionID),
          attachedMessage,
          sql`json_extract(${MessageTable.data}, '$.parentID') = ${scope.parentID}`,
          sql`json_extract(${data}, '$.type') = 'tool'`,
          sql`json_extract(${data}, '$.state.status') in ('error', 'completed')`,
          // A hook can return a normal tool envelope without executing the requested operation.
          sql`json_extract(${data}, '$.state.metadata.blocked') is not 1`,
          sql`json_extract(${data}, '$.state.metadata.isError') is not 1`,
          sql`(${MessageTable.time_created}, ${MessageTable.id}) < (select time_created, id from message where id = ${scope.messageID})`,
        ),
      )
      .orderBy(MessageTable.time_created, MessageTable.id, desc(sql`json_extract(${data}, '$.state.status') = 'error'`))
      .all(),
  )

  const chains = new Map<string, Map<string, Chain>>()
  const reads = new Map<string, number>()
  // 同一步混合成败时不能用并行成功掩盖失败，也不能以同批补读解锁已失败的编辑。
  const failed = new Set<string>()
  let current: MessageID | undefined
  let step = 0
  let typingRetryBlocked = false
  let rejectedEdits = 0
  for (const row of rows) {
    if (row.step !== current) {
      current = row.step
      step++
      failed.clear()
    }
    const key = target(row.tool, { filePath: row.filePath, task_id: row.task_id, input: row.header }, row.cwd)
    // Observing again supplies a new frame, not evidence of a previous edit. Only
    // a confirmed edit or a proven validation failure is safe to follow with typing.
    if (ComputerPrivacy.isTyping(row.tool)) {
      if (ComputerPrivacy.recoverableTyping(row.computerOutcome, row.computerReason, row.computerDispatch)) {
        // One fresh observation or corrected line may recover a proven non-dispatch.
        if (++rejectedEdits > 1) typingRetryBlocked = true
      } else if (row.status === "completed" && row.computerOutcome === "verified") {
        rejectedEdits = 0
      } else if (row.typingFailure !== "arguments") typingRetryBlocked = true
    }
    if (row.status === "completed") {
      if (row.tool === "read" && row.read) reads.set(row.read, step)
      // 无法识别目标的工具不靠另一个同名调用的成功清空预算。
      if (!ComputerPrivacy.isTyping(row.tool) && key !== row.tool && !failed.has(key)) chains.delete(key)
      continue
    }
    if (!row.core || !row.input || row.blocked) continue
    failed.add(key)
    const group = chains.get(key) ?? new Map<string, Chain>()
    chains.set(key, group)
    let chain = group.get(row.core)
    if (!chain) {
      chain = { last: step, count: 1, inputs: new Map() }
      group.set(row.core, chain)
    } else if (chain.last !== step) {
      chain.last = step
      chain.count++
    }
    chain.inputs.set(row.input, row.required)
  }

  return {
    typingRetryBlocked,
    count: (key: string, core: string) => chains.get(key)?.get(core)?.count ?? 0,
    exhausted(key: string, signature: string, limit: number) {
      const paths: (string | null)[] = []
      for (const chain of chains.get(key)?.values() ?? []) {
        if (chain.count < limit || !chain.inputs.has(signature)) continue
        const path = chain.inputs.get(signature)
        const read = path && reads.get(path)
        paths.push(path && read && read > chain.last ? path : null)
      }
      return paths
    },
  }
}

export function interruptCount(input: {
  sessionID: SessionID
  parentID: MessageID
  messageID: MessageID
  coreSignature: string
}): number {
  const row = Database.use((db) =>
    db
      .select({
        count: sql<number>`coalesce(max(case when json_extract(${PartTable.data}, '$.state.metadata.failureGuard.coreSignature') = ${input.coreSignature} then json_extract(${PartTable.data}, '$.state.metadata.failureGuard.count') end), 0)`,
      })
      .from(MessageTable)
      .innerJoin(PartTable, eq(PartTable.message_id, MessageTable.id))
      .where(
        and(
          eq(MessageTable.session_id, input.sessionID),
          attachedMessage,
          sql`json_extract(${MessageTable.data}, '$.parentID') = ${input.parentID}`,
          sql`json_extract(${PartTable.data}, '$.type') = 'tool'`,
          sql`(${MessageTable.time_created}, ${MessageTable.id}) < (select time_created, id from message where id = ${input.messageID})`,
        ),
      )
      .groupBy(MessageTable.id)
      .orderBy(desc(MessageTable.time_created), desc(MessageTable.id))
      .limit(1)
      .get(),
  )
  return row?.count ?? 0
}

export function reminder(limit: number): string {
  return (
    `[System notice] Repeated tool failure: this tool returned the same error in ${limit} model step${limit === 1 ? "" : "s"}. ` +
    "Inspect the results and fix the cause or change approach. Repeating the failed input without progress will be blocked and stop this turn."
  )
}

export const BLOCKED =
  "Repeated tool failure budget exhausted. The tool was not executed; automatic continuation has stopped."
