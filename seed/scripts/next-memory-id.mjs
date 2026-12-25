// 261011 Red 记忆编号防撞的权威判据：编号在 INSERT 时即占用（db），MEMORY.md 索引行
// 滞后于库——同机并行会话实测撞号（261011 #320 被同日另一会话的全文占位，两边 MEMORY.md
// 都只见 #319）。本脚本打印本地 db 当前最大编号；跨机条目 db 看不见（库不随仓同步），
// 需另 fetch 私仓比对 origin 的 memory/lessons-backup.*.md 快照（add-memory.mjs 用
// max(db, MEMORY.md) 双数据源，MEMORY.md 兜跨机、db 兜本机滞后）。
import { Database } from "bun:sqlite"
import { homedir } from "node:os"
import { existsSync } from "node:fs"
import { join } from "node:path"

// content 首行格式「#NN 标题」：substr 取 # 与首个空格之间的数字段，项目条目（[标签] 开头）不匹配。
// 只读且库不存在/尚无 memories 表时返回 0：算编号绝不能顺手创建空库文件，更不能在 fresh DB 上崩掉首次写入。
export function maxMemoryId(dbPath = join(homedir(), ".redcode", "supermemory.db")) {
  if (!existsSync(dbPath)) return 0
  const db = new Database(dbPath, { readonly: true })
  try {
    const row = db
      .query(
        "SELECT MAX(CAST(substr(content, 2, instr(content, ' ') - 2) AS INTEGER)) AS max FROM memories WHERE content GLOB '#[0-9]* *' AND instr(content, ' ') > 2",
      )
      .get()
    return row?.max ?? 0
  } catch {
    return 0
  } finally {
    // close() 默认等语句 GC 才释放句柄；Windows 上立即关闭避免后续写入撞文件锁。
    db.close(true)
  }
}

if (import.meta.main) console.log(maxMemoryId(process.argv[2]))
