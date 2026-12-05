import type { ToolPart } from "@redcode-ai/sdk/v2/client"

// 261205 Red 子代理会话身份只认任务工具的 metadata，与 V1 run/subagent-data.ts 的
// taskSessionID 保持同一读取顺序：先 state.metadata，再 part.metadata；键名兼容
// sessionId/sessionID。输出正文、worktree 路径或任意字符串都不参与身份判定。
function metadata(part: ToolPart, key: string) {
  const value = "metadata" in part.state ? part.state.metadata?.[key] : undefined
  return value ?? part.metadata?.[key]
}

function text(value: unknown) {
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

/**
 * 从真实 task ToolPart 恢复子会话 ID。不是 task 工具、没有 metadata 或值不是字符串时
 * 返回 undefined；调用方不能用 output 文本反推身份。
 */
export function childSessionID(part: ToolPart): string | undefined {
  if (part.tool !== "task") return undefined
  return text(metadata(part, "sessionId")) ?? text(metadata(part, "sessionID"))
}
