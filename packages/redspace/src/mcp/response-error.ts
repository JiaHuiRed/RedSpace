// 261217 Red MCP 畸形响应边界（上游 codex 2c983c83b0）：响应不符合声明的 schema 或
// 不是合法 JSON 时，SDK 抛出的 ZodError / SyntaxError 消息可能夹带服务端返回的原值
// 或片段。日志、状态和工具结果只用通用说明；体积上限由 StdioBuffer（沿用 SDK 的 10 MiB）与
// stdio transport 负责，超限即报错并关闭连接，在途调用随之失败。
export function malformedMcpResponse(server: string, error: unknown, tool?: string): Error | undefined {
  if (!isMalformedMcpResponse(error)) return
  return new Error(`MCP server "${server}" returned an invalid response${tool ? ` for tool "${tool}"` : ""}.`)
}

// 没有服务器名上下文（如 Effect 组合器外层 catch）时的通用文案。
export function redactedMcpErrorMessage(error: unknown): string | undefined {
  if (!isMalformedMcpResponse(error)) return
  return "MCP server returned an invalid response."
}

export function isMalformedMcpResponse(error: unknown): boolean {
  if (error instanceof SyntaxError) return true
  if (!(error instanceof Error)) return false
  return error.name === "ZodError" || Array.isArray((error as { issues?: unknown }).issues)
}
