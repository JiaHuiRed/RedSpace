import { describe, expect, test } from "bun:test"
import { isMalformedMcpResponse, malformedMcpResponse, redactedMcpErrorMessage } from "../../src/mcp/response-error"

// 261217 Red MCP 畸形响应边界（上游 codex 2c983c83b0）
describe("malformedMcpResponse", () => {
  test("replaces ZodError and SyntaxError with a generic message without server values", () => {
    const zod = Object.assign(new Error('invalid_union: "secret-server-value"'), { name: "ZodError" })
    expect(isMalformedMcpResponse(zod)).toBe(true)
    expect(malformedMcpResponse("demo", zod, "read")?.message).toBe(
      'MCP server "demo" returned an invalid response for tool "read".',
    )

    const syntax = new SyntaxError('Unexpected token "secret", "secret" is not valid JSON')
    expect(malformedMcpResponse("demo", syntax)?.message).toBe('MCP server "demo" returned an invalid response.')
    expect(redactedMcpErrorMessage(syntax)).toBe("MCP server returned an invalid response.")
    expect(redactedMcpErrorMessage(new Error("secret-server-value"))).toBeUndefined()
  })

  test("leaves ordinary errors untouched", () => {
    for (const error of [new Error("secret-server-value"), new TypeError("bad"), "text", undefined]) {
      expect(isMalformedMcpResponse(error)).toBe(false)
      expect(malformedMcpResponse("demo", error)).toBeUndefined()
    }
  })
})
