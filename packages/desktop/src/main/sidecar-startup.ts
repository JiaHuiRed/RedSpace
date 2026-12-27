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
} as const
export type Stage = keyof typeof stages
export type StageEvent = { type: "startup-stage"; stage: Stage }
export function startupFailure(error: unknown) {
  const code = error && typeof error === "object" && "code" in error ? error.code : undefined
  switch (code) {
    case "EACCES": case "EPERM": return "permission"
    case "EADDRINUSE": return "port-in-use"
    case "ENOSPC": return "storage-full"
    case "ENOENT": case "ERR_MODULE_NOT_FOUND": case "MODULE_NOT_FOUND": return "missing-file"
    case "SQLITE_BUSY": case "SQLITE_LOCKED": return "database-busy"
    default: return "startup-error"
  }
}

export function trackStartup() {
  let current: Stage = "spawn"
  let completed: Stage | undefined
  return {
    enter(stage: Stage) {
      if (!Object.hasOwn(stages, stage) || current === stage) return
      completed = current
      current = stage
    },
    failure(reason: string) {
      const previous = completed ? "，上一步完成了“" + stages[completed] + "”" : ""
      return new Error("“" + stages[current] + "”失败（" + reason + "）" + previous)
    },
  }
}
