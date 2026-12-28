// This diagnostic crosses IPC, the crash report and the startup dialog.
// Keep labels finite. Paths, raw exception text and stacks stay out of it.
export const stages = {
  spawn: "启动服务进程",
  environment: "准备运行环境",
  core: "加载核心",
  storage: "初始化存储",
  migration: "迁移数据库",
  services: "启动后台服务",
  listen: "监听端口",
  health: "检查服务健康状态",
} as const
export type Stage = keyof typeof stages
export type StageEvent = { type: "startup-stage"; stage: Stage }
export function startupFailure(error: unknown) {
  // Drizzle wraps the driver error. Node SQLite puts the primary result
  // code in the low byte of errcode, not in the string code.
  for (let depth = 0; depth < 4 && error && typeof error === "object"; depth++) {
    const code = "code" in error ? error.code : undefined
    switch (code) {
      case "EACCES": case "EPERM": return "permission"
      case "EADDRINUSE": return "port-in-use"
      case "ENOSPC": return "storage-full"
      case "ENOENT": case "ERR_MODULE_NOT_FOUND": case "MODULE_NOT_FOUND": return "missing-file"
      case "SQLITE_BUSY": case "SQLITE_LOCKED": return "database-busy"
      case "SQLITE_CORRUPT": case "SQLITE_NOTADB": return "database-invalid"
      case "ERR_SQLITE_ERROR":
        if ("errcode" in error && typeof error.errcode === "number") {
          switch (error.errcode & 0xff) {
            case 5: case 6: return "database-busy"
            case 11: case 26: return "database-invalid"
          }
        }
    }
    error = "cause" in error ? error.cause : undefined
  }
  return "startup-error"
}

const order = Object.keys(stages)
const steps: Record<Stage, string> = {
  spawn: "starting the service process",
  environment: "preparing the environment",
  core: "loading the core",
  storage: "opening storage",
  migration: "migrating the database",
  services: "starting background services",
  listen: "opening the server port",
  health: "checking service health",
}
const reasons = {
  permission: ["权限不足", "Permission denied"],
  "port-in-use": ["端口被占用", "Port already in use"],
  "storage-full": ["存储空间不足", "Storage full"],
  "missing-file": ["缺少所需文件", "Required file missing"],
  "database-busy": ["数据库正忙", "Database busy"],
  "database-invalid": ["数据库格式异常或数据损坏", "Invalid or damaged database"],
  "startup-error": ["启动出错", "Startup failed"],
  timeout: ["等待超时", "Timed out"],
  exit: ["进程提前退出", "Process exited"],
} as const
type FailureCode = keyof typeof reasons
const codes = Object.keys(reasons) as FailureCode[]
export type StartupDetails = { stage: Stage; completed?: Stage; reason: FailureCode }

export function describeStartup(details: StartupDetails, locale?: "zh" | "en") {
  const { stage, completed, reason } = details
  if (!order.includes(stage) || !codes.includes(reason)) return
  if (completed !== undefined && !order.includes(completed)) return
  if (locale === "en") {
    const previous = completed ? " The last completed step was " + steps[completed] + "." : ""
    return reasons[reason][1] + " while " + steps[stage] + "." + previous
  }
  if (locale === "zh") {
    const previous = completed ? "上一步已完成“" + stages[completed] + "”。" : ""
    return "“" + stages[stage] + "”失败，" + reasons[reason][0] + "。" + previous
  }
  const previous = completed ? "，上一步完成了“" + stages[completed] + "”" : ""
  return "“" + stages[stage] + "”失败（" + reason + "）" + previous
}

export class SidecarStartupError extends Error {
  constructor(readonly details: StartupDetails) {
    super(describeStartup(details))
  }
}

export function trackStartup() {
  let current: Stage = "spawn"
  let completed: Stage | undefined
  let percent = -1
  return {
    enter(stage: Stage) {
      if (order.indexOf(stage) <= order.indexOf(current)) return false
      completed = current
      current = stage
      return true
    },
    migration(progress: { type: "InProgress"; value: number } | { type: "Done" }) {
      if (current !== "migration") return false
      if (progress.type === "Done") {
        if (percent > 100) return false
        percent = 101
        return true
      }
      if (!Number.isInteger(progress.value) || progress.value <= percent || progress.value > 100) return false
      percent = progress.value
      return true
    },
    failure(reason: string) {
      const code = codes.find((item) => item === reason) ?? "startup-error"
      return new SidecarStartupError({ stage: current, completed, reason: code })
    },
  }
}
