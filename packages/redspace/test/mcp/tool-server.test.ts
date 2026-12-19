import { describe, expect, test } from "bun:test"
import { dynamicTool, jsonSchema, type Tool } from "ai"
import { MCP } from "@/mcp"

function tool() {
  return dynamicTool({ inputSchema: jsonSchema({ type: "object" }), execute: async () => ({}) })
}

describe("MCP.toolServerName", () => {
  test("tracks actual registration with overlapping server prefixes and sanitized names", () => {
    const tools: Record<string, Tool> = {}
    MCP.registerTool(tools, "foo", "bar_read", tool())
    MCP.registerTool(tools, "foo_bar", "other", tool())
    MCP.registerTool(tools, "my.server", "read.file", tool())
    expect(MCP.toolServerName(tools.foo_bar_read)).toBe("foo")
    expect(MCP.toolServerName(tools.foo_bar_other)).toBe("foo_bar")
    expect(MCP.toolServerName(tools.my_server_read_file)).toBe("my.server")
    expect(MCP.toolServerName(tool())).toBeUndefined()
  })

  test("a key collision follows the selected tool without changing a previous registration", () => {
    const tools: Record<string, Tool> = {}
    const original = tool()
    MCP.registerTool(tools, "foo", "bar_read", original)
    MCP.registerTool(tools, "foo_bar", "read", tool())
    expect(MCP.toolServerName(tools.foo_bar_read)).toBe("foo_bar")
    expect(MCP.toolServerName(original)).toBe("foo")
  })
})
