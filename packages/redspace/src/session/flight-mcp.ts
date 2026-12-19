import * as Log from "@redcode-ai/core/util/log"
import { sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import type { MessageID, SessionID } from "./schema"

const log = Log.create({ service: "flight-mcp" })

export type McpCallInput = {
  readonly sessionID: SessionID
  readonly messageID: MessageID
  readonly callID: string
  readonly server: string
}

// 261216 Red 飞行记录仪 MCP 调用次数：执行入口已知工具归属的 server，所以直接往 flight_scope
// 写一行 kind='mcp'。不回填旧 part 的 tool 分片：真实库读 263k 行 data 的 JSON 要 26–43 秒，
// 升级时不能做这种全表 JSON 提取；统计从引入本版本后开始完整。project/workspace/visible 的
// 后续变化由 flight_scope 既有触发器（session 迁移、message detached/删除）维护。
// 提供方可能在下一条消息复用 callID。只去重同消息重放，并兼容升级前已写入的旧键。
export function recordMcpCall(input: McpCallInput, time = Date.now()): boolean {
  if (!Database.Client.loaded()) return false
  try {
    const id = JSON.stringify([input.sessionID, input.messageID, input.callID])
    const legacy = `${input.sessionID}:${input.callID}`
    Database.use((db) =>
      db.run(sql`
        insert or ignore into flight_scope
          (kind, id, message_id, session_id, project_id, workspace_id, time_created, visible, name)
        select 'mcp', ${id}, ${input.messageID}, ${input.sessionID}, s.project_id, s.workspace_id, ${time},
               case when ifnull(json_extract(m.data, '$.detached'), 0) = 0 then 1 else 0 end,
               ${input.server}
        from session s
        left join message m on m.id = ${input.messageID}
        where s.id = ${input.sessionID}
          and not exists (
            select 1 from flight_scope
            where kind = 'mcp' and id = ${legacy} and message_id = ${input.messageID}
          )
      `),
    )
    return true
  } catch (error) {
    log.warn("mcp call record failed", {
      sessionID: input.sessionID,
      callID: input.callID,
      server: input.server,
      error: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

export * as FlightMcp from "./flight-mcp"
