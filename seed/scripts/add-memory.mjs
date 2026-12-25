// 记忆写入 helper：把「db 正文写入/修订 + MEMORY.md 索引落点」做成原子事务。
// 用法：
//   bun add-memory.mjs "<全文>"                                   # 全局记忆，自动分配正文编号 #N，仅入库
//   bun add-memory.mjs --index "触发词：动作" "<全文>"              # 入库 + 写索引到「新增暂存」（无此节则自动建节）
//   bun add-memory.mjs --section "协作与取证" --index "触发词：动作" "<全文>" # 指定已有二级标题节；节不存在则整批失败、不写库
//   bun add-memory.mjs --workspace "<项目根>" --index "触发词：动作" "<全文>" # 项目记忆（不编号），index 落点规则同上
//   bun add-memory.mjs --id <dbRowId> "<修订后全文>"                # 按 db 行 id 原位修订（保留原 #N、刷新 updated_at，不新增行）
//   bun add-memory.mjs --id <dbRowId> --index "触发词：动作" "<全文>"        # 原位修订同时更新/补写索引行
//   bun add-memory.mjs --dry-run --index "测试" "测试全文"          # 预检落点与编号，不写文件也不写库
// 注意：--id 是 supermemory.db 的整数行 id（SELECT id），不是正文开头的 #N 编号。
// 任一环节失败（含 MEMORY 写盘异常）会回滚 DB 写入并以退出码 1 报错，绝不留下半双写还报成功。
import { Database } from "bun:sqlite"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs"
import { maxMemoryId } from "./next-memory-id.mjs"
import { workspaceScope } from "./memory-scope.mjs"
import { parseArgs } from "node:util"

const CREATE_TABLE_SQL =
  "CREATE TABLE IF NOT EXISTS memories (id INTEGER PRIMARY KEY AUTOINCREMENT, content TEXT NOT NULL, project TEXT NOT NULL DEFAULT 'default', source TEXT NOT NULL DEFAULT 'manual', created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')), updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))"

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    workspace: { type: "string" },
    project: { type: "string" },
    index: { type: "string" },
    section: { type: "string" },
    id: { type: "string" },
    "dry-run": { type: "boolean" },
    db: { type: "string" },
    memory: { type: "string" },
  },
})

function findGitRoot(start) {
  let dir = resolve(start)
  for (;;) {
    if (existsSync(join(dir, ".git"))) return dir
    const parent = dirname(dir)
    if (parent === dir) return resolve(start)
    dir = parent
  }
}

// 把整行替换/插入限制在目标二级节内，避免碰到别的节或合并标签行（- **标签**：#1 … #2）。
function locateSection(lines, sectionOpt) {
  const isH2 = (l) => /^##\s/.test(l)
  const available = lines.filter(isH2).map((l) => l.replace(/^##\s+/, "").trim())
  if (sectionOpt) {
    const wanted = sectionOpt.trim()
    const head = lines.findIndex((l) => isH2(l) && l.replace(/^##\s+/, "").trim() === wanted)
    if (head === -1) {
      throw new Error(`未找到指定的「## ${wanted}」节；现有二级节：${available.slice(0, 20).join("、") || "（无）"}`)
    }
    return { head, create: false }
  }
  const head = lines.findIndex((l) => isH2(l) && l.replace(/^##\s+/, "").trim().includes("新增暂存"))
  return head === -1 ? { head: -1, create: true } : { head, create: false }
}

function appendLineInRange(lines, head, lineText) {
  let tail = head + 1
  while (tail < lines.length && !/^##\s/.test(lines[tail])) tail++
  if (lines.slice(head + 1, tail).some((l) => l.trim() === lineText)) {
    return { lines, inserted: false }
  }
  let insertAt = tail
  while (insertAt > head + 1 && lines[insertAt - 1].trim() === "") insertAt--
  lines.splice(insertAt, 0, lineText)
  return { lines, inserted: true }
}

function planIndex(memoryText, { indexLine, sectionOpt, globalNum, updating }) {
  if (!indexLine) return { text: memoryText, changed: false, note: null }
  const eol = memoryText.includes("\r\n") ? "\r\n" : "\n"
  const lines = memoryText ? memoryText.split(/\r?\n/) : ["# 项目记忆"]
  const rendered = `- ${indexLine}`
  const target = locateSection(lines, sectionOpt)
  const finish = (nextLines, note) => {
    let text = nextLines.join(eol)
    if (!text.endsWith(eol)) text += eol
    return { text, changed: text !== memoryText, note }
  }

  if (updating && globalNum !== null && !target.create) {
    let tail = target.head + 1
    while (tail < lines.length && !/^##\s/.test(lines[tail])) tail++
    const matches = []
    for (let i = target.head + 1; i < tail; i++) {
      // 只认以「- #N 」开头的独立索引行，不动 - **标签**：#1 … #2 合并行。
      if (lines[i].trimStart().startsWith(`- #${globalNum} `)) matches.push(i)
    }
    if (matches.length > 1) throw new Error(`节内有多行（${matches.length} 行）以「- #${globalNum} 」开头，无法确定替换哪一行`)
    if (matches.length === 1) {
      const next = [...lines]
      next[matches[0]] = rendered
      return finish(next, "原位替换索引行")
    }
  }

  if (target.create) {
    const trimmed = [...lines]
    while (trimmed.length && trimmed[trimmed.length - 1].trim() === "") trimmed.pop()
    return finish([...trimmed, "", "## 新增暂存", "", rendered], "新建「## 新增暂存」节")
  }
  return finish(appendLineInRange(lines, target.head, rendered).lines, "追加到指定/暂存节")
}

function parseId(raw) {
  if (raw === undefined) return null
  if (!/^\d+$/.test(raw) || Number(raw) <= 0) throw new Error(`--id 必须是正整数 db 行 id，收到：${raw}`)
  return Number(raw)
}

function run() {
  const scoped = values.project && values.project.toLowerCase() !== "global"
  const explicitScope = values.workspace !== undefined || Boolean(scoped)
  const baseRoot = values.workspace ?? (scoped ? process.env.REDCODE_PROJECT_ROOT ?? process.cwd() : undefined)
  // 从子目录调用时向上找仓库根，避免把子目录路径哈希成独立作用域导致主目录召不回。
  let root = baseRoot !== undefined ? findGitRoot(baseRoot) : undefined
  let scope = root !== undefined ? workspaceScope(root) : null
  const updateId = parseId(values.id)
  const dryRun = values["dry-run"]
  const dbPath = values.db ?? process.env.REDCODE_MEMORY_DB ?? join(homedir(), ".redcode", "supermemory.db")

  // 预读修订目标（只读）：未显式指定作用域时从该行继承归属；显式指定时校验一致，防跨项目误改。
  let existingRow = null
  if (updateId !== null) {
    if (!existsSync(dbPath)) throw new Error(`db 不存在，无法按 --id 修订：${dbPath}`)
    const db = new Database(dbPath, { readonly: true })
    try {
      existingRow = db.query("SELECT id, project, content FROM memories WHERE id = ?").get(updateId)
    } finally {
      db.close(true)
    }
    if (!existingRow) throw new Error(`db 中不存在行 id=${updateId}`)
  }

  let project = scope?.key ?? "global"
  if (existingRow && !explicitScope) {
    project = String(existingRow.project)
    if (project !== "global") {
      const cwdScope = workspaceScope(process.cwd())
      root = cwdScope?.key.toLowerCase() === project.toLowerCase() ? findGitRoot(process.cwd()) : undefined
      scope = root ? workspaceScope(root) : null
    }
  } else {
    if ((root !== undefined && !scope) || (scoped && values.project.toLowerCase() !== scope?.label.toLowerCase())) {
      throw new Error("无法确认项目归属；请用 --workspace <项目根>。旧项目名仅可匹配当前工作区。")
    }
    if (existingRow && String(existingRow.project).toLowerCase() !== project.toLowerCase()) {
      throw new Error(`行 id=${updateId} 属于 project=${existingRow.project}，当前目标 project=${project}；请传匹配的 --workspace`)
    }
  }
  const projectLabel = scope?.label ?? (project === "global" ? "global" : project.slice(0, 12))
  const indexLine = values.index?.trim()
  const sectionOpt = values.section?.trim()
  if (values.section !== undefined && !sectionOpt) throw new Error("--section 不能为空字符串")
  if (indexLine && project !== "global" && !values.memory && !root) {
    throw new Error(`按 --id 更新项目索引需要知道项目根目录，请加 --workspace <项目根>（或 --memory <MEMORY.md 路径>）`)
  }
  const memoryPath =
    values.memory ??
    (root
      ? join(root, ".redcode", "MEMORY.md")
      : process.env.REDCODE_MEMORY ?? join(homedir(), ".redcode", "MEMORY.md"))

  const content = positionals.join(" ").trim()
  if (!content) {
    throw new Error(
      '用法: bun add-memory.mjs [--workspace <项目根>] [--section <节名>] [--index "触发词：动作"] [--id <dbRowId>] "<全文>"',
    )
  }

  const memoryExists = existsSync(memoryPath)
  const memoryText = memoryExists ? readFileSync(memoryPath, "utf8") : ""
  // 只有需要写索引时才要求 MEMORY.md 已存在（全局），纯入库不强求索引文件。
  if (indexLine && !memoryExists && project === "global") {
    throw new Error(`要写入全局索引但 MEMORY.md 不存在: ${memoryPath}`)
  }

  let nextNum = null
  let fullText = content
  let effectiveIndex = indexLine
  if (project === "global") {
    const nums = [...memoryText.matchAll(/#(\d+(?:\/\d+)*)(?=\s|$)/g)].flatMap((m) => m[1].split("/").map(Number))
    const mdMax = nums.length ? Math.max(...nums) : 0
    if (existingRow) {
      const m = /^#(\d+)\s/.exec(String(existingRow.content))
      nextNum = m ? Number(m[1]) : null
      fullText = /^#\d+\s/.test(content) ? content : (m ? `#${m[1]} ` : nextNum !== null ? `#${nextNum} ` : "") + content
      const cleanIndex = indexLine?.replace(/^#\d+\s+/, "")
      effectiveIndex = cleanIndex && nextNum !== null ? `#${nextNum} ${cleanIndex}` : cleanIndex
    } else {
      nextNum = Math.max(maxMemoryId(dbPath), mdMax) + 1
      fullText = `#${nextNum} ${content.replace(/^#\d+\s+/, "")}`
      const cleanIndex = indexLine?.replace(/^#\d+\s+/, "")
      effectiveIndex = cleanIndex ? `#${nextNum} ${cleanIndex}` : indexLine
    }
  }

  const indexedMemory = planIndex(memoryText, {
    indexLine: effectiveIndex,
    sectionOpt,
    globalNum: nextNum,
    updating: Boolean(existingRow),
  })

  if (dryRun) {
    console.log(`[dry-run] 模式=${existingRow ? `UPDATE row id=${existingRow.id}` : "INSERT"} project=${project} (${projectLabel})`)
    console.log(`[dry-run] 正文预览: ${fullText.slice(0, 120)}${fullText.length > 120 ? "…" : ""}`)
    if (effectiveIndex) {
      console.log(`[dry-run] 索引动作=${indexedMemory.changed ? "变更" : "无变化（幂等跳过）"}（${indexedMemory.note}）: - ${effectiveIndex}`)
    }
    console.log("[dry-run] 未写入任何文件或数据库")
    return
  }

  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new Database(dbPath)
  let rowId = null
  try {
    const tx = db.transaction(() => {
      db.exec(CREATE_TABLE_SQL)
      if (existingRow) {
        db.run("UPDATE memories SET content = ?, updated_at = datetime('now', 'localtime') WHERE id = ?", [
          fullText,
          existingRow.id,
        ])
        rowId = existingRow.id
      } else {
        db.run("INSERT INTO memories (project, content, source) VALUES (?, ?, 'manual')", [project, fullText])
        rowId = db.query("SELECT last_insert_rowid() AS id").get().id
      }
      // 文件写盘放进同一 SQLite 事务：写盘抛错则 DB INSERT/UPDATE 一并回滚，绝不半双写。
      if (effectiveIndex && indexedMemory.changed) {
        writeFileSync(memoryPath, indexedMemory.text, "utf8")
      }
    })
    tx()
  } finally {
    db.close(true)
  }

  console.log(
    existingRow
      ? `已原位更新 db row id=${rowId}（project=${project}，updated_at 已刷新）`
      : `已写入 db row id=${rowId}（project=${project}，行 id 用于 --id 修订；正文编号 ${nextNum !== null ? "#" + nextNum : "无"}）`,
  )
  if (effectiveIndex) {
    console.log(
      indexedMemory.changed
        ? `已同步写入 MEMORY.md 索引：${indexedMemory.note} → - ${effectiveIndex}`
        : `MEMORY.md 目标节已有相同索引行，未重复插入`,
    )
  } else {
    console.log(`未写 MEMORY.md 索引（可用 --index "触发词：动作" 指定）。收工后可跑 export-memory-backup.mjs 做滚动备份。`)
  }
}

try {
  run()
} catch (error) {
  console.error(`写入失败，未保留任何半双写改动：${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
