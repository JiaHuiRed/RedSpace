import { describe, expect, test } from "bun:test"
import { MCP } from "@/mcp"

describe("MCP.toolServerName", () => {
  test("matches the sanitized server prefix and prefers the longest server name", () => {
    expect(MCP.toolServerName("webqa_webqa_interact", ["webqa", "fff"])).toBe("webqa")
    expect(MCP.toolServerName("foo_bar_read", ["foo", "foo_bar"])).toBe("foo_bar")
    expect(MCP.toolServerName("foo_read", ["foo", "foo_bar"])).toBe("foo")
  })

  test("uses the same sanitization as the tool key", () => {
    expect(MCP.toolServerName("my_server_list", ["my.server"])).toBe("my.server")
    expect(MCP.toolServerName("mcp-process-mgmt_pty_read", ["mcp-process-mgmt"])).toBe("mcp-process-mgmt")
  })

  test("returns undefined when no configured server owns the tool", () => {
    expect(MCP.toolServerName("bash", ["webqa", "fff"])).toBeUndefined()
    expect(MCP.toolServerName("webqa", ["webqa"])).toBeUndefined()
  })
})
