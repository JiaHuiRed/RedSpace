import { expect, test } from "bun:test"
import { McpCatalog, pagePreview } from "@/tool/mcp-catalog"
import type { MessageV2 } from "@/session/message-v2"

function large(allowed = (id: string) => id !== "fake_disabled") {
  const index = new McpCatalog(allowed)
  for (let i = 0; i < 30; i++)
    index.add("fake_tool_" + String(i).padStart(2, "0"), "locate document " + i + " x".repeat(650), {
      type: "object",
      properties: { ["needle" + i]: { type: "string" } },
    })
  index.add("fake_disabled", "locate document hidden", { type: "object" })
  index.modelTools = { fixed: true }
  index.add("fixed", "always visible", { type: "object" })
  return index
}

test("schema savings include only actually hidden definitions and preserve stable IDs", () => {
  const m = large()
  expect(m.select("a", [], false).hidden.size).toBe(0)
  const selection = m.select("a", [], true)
  expect(selection.hidden.size).toBe(22)
  expect(selection.omitted).toBeGreaterThan(8192)
  expect(selection.hidden.has("fixed")).toBe(false)
  expect(m.search("needle24")[0]).toContain("fake_tool_24 [enable by exact id]")
  expect(m.search("fake_tool_24")[0]).toContain("needle24")
  expect(m.search("locate document")).toHaveLength(12)
  expect(Buffer.byteLength(m.search("fake").join("\n"))).toBeLessThanOrEqual(4096)
  expect(m.search("disabled")).toHaveLength(0)
  expect(m.activation("fake_disabled")).toBeUndefined()
  const activated = m.activation("fake_tool_24")!
  const messages = [
    {
      parts: [
        {
          type: "tool",
          sessionID: "a",
          tool: "search_tools",
          state: { status: "completed", metadata: activated.metadata },
        },
        { type: "tool", sessionID: "a", tool: "fake_tool_23", state: { status: "completed", metadata: {} } },
        {
          type: "tool",
          sessionID: "a",
          tool: "search_tools",
          state: { status: "error", metadata: { ...activated.metadata, enable: "fake_tool_25" } },
        },
      ],
    },
  ] as unknown as MessageV2.WithParts[]
  const same = large()
  expect(same.select("a", messages, true).hidden.size).toBe(22)
  expect([...same.activated].sort()).toEqual(["fake_tool_23", "fake_tool_24"])
  expect(large().select("b", messages, true).hidden.size).toBe(22)
  const next = large((id) => id !== "fake_tool_24")
  next.select("a", messages, true)
  expect(next.search("needle24")).toHaveLength(0)
  expect(next.activation("fake_tool_24")).toBeUndefined()
  const small = new McpCatalog(() => true)
  small.add("fake", "", {})
  expect(small.select("a", [], true).hidden.size).toBe(0)
})

test("projected JSON keeps pagination and full report, leaves errors and unknown formats alone", () => {
  const rows = Array.from({ length: 1000 }, (_, id) => ({ id, body: "中".repeat(300) }))
  const shown = pagePreview(JSON.stringify({ rows, nextCursor: "page2", total: 4000 }), "/result.json")!
  expect(Buffer.byteLength(shown)).toBeLessThanOrEqual(4096)
  expect(shown).toContain('"nextCursor":"page2"')
  expect(shown).toContain('"total":4000')
  expect(shown).toContain("/result.json")
  expect(shown).toContain("/1000")
  expect(shown).not.toContain("\uFFFD")
  expect(pagePreview(JSON.stringify(rows), "/a")).toContain('"collection":"$"')
  for (const payload of [
    { rows, error: "bad" },
    { rows, warnings: ["important"] },
    { rows, next: { server: true } },
    { rows: rows.slice(0, 3) },
    ["x".repeat(2 ** 22)],
  ]) {
    expect(pagePreview(JSON.stringify(payload), "/a")).toBeUndefined()
  }
  expect(pagePreview("not JSON", "/a")).toBeUndefined()
  expect(pagePreview(JSON.stringify({ rows, nextCursor: 9e17 }), "/a")).toBeUndefined()
})

test("oversized top matches cannot hide the next usable result", () => {
  const m = new McpCatalog(() => true)
  for (let i = 0; i < 15; i++) m.add("needle_" + i + "_".repeat(4100), "", {})
  m.add("usable", "needle", {})
  expect(m.search("needle")).toEqual(["MCP usable (): needle"])
})
