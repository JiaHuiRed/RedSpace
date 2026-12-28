import { expect, test } from "bun:test"
import type { ToolCallSummary } from "@/session/message-v2"
import { chainLength, history, inputKey, loopTools, reminderFor } from "@/session/repeat-tool-reminder"
import { MessageID, PartID } from "@/session/schema"

function call(tool: string, input: unknown = {}, status: ToolCallSummary["state"]["status"] = "completed"): ToolCallSummary {
  return { id: PartID.ascending(), messageID: MessageID.ascending(), type: "tool", tool, state: { input, status } }
}

test("consecutive calls count each step once and skip pending calls and bookkeeping", () => {
  const input = { query: { pattern: "b", options: { case: true, path: "src" } }, limit: 20 }
  const first = call("grep", input)
  const last = call("grep", { limit: 20, query: { options: { path: "src", case: true }, pattern: "b" } }, "error")
  const retry = { ...last, id: PartID.ascending(), messageID: first.messageID }
  const parts = history([
    call("grep", { pattern: "a" }),
    first,
    retry,
    call("todowrite"),
    call("grep", {}, "pending"),
    call("grep", {}, "running"),
    call("todoread"),
    last,
  ])
  expect(parts[1].id).toBe(retry.id)
  expect(chainLength(parts, "grep", inputKey(input))).toBe(2)
  expect(chainLength(parts, "read", inputKey(input))).toBe(0)
  expect(chainLength(history([call("grep", ["a", "b"])]), "grep", inputKey(["b", "a"]))).toBe(0)
})

test("failure budgets handle the same error, while distinct errors can request loop approval", () => {
  const failed = (failure: string) => ({ ...call("read", {}, "error"), failure })
  const check = (failure: string) => loopTools(history([failed("a"), failed(failure)]), "read", "{}", () => new Map())
  expect(check("a")).toBeUndefined()
  expect(check("b")).toEqual(["read"])
})

test("the loop approval covers the tools of a failed cycle across separate steps", () => {
  for (const pattern of [["read", "edit"], ["read", "edit", "check"]]) {
    const steps = Array.from({ length: 5 }, (_, i) => call(pattern[i % pattern.length], {}, i ? "completed" : "error"))
    const check = () => loopTools(history(steps), pattern[5 % pattern.length], "{}", () => new Map())
    expect(check()).toEqual(pattern)
    steps[1].messageID = steps[0].messageID
    expect(check()).toBeUndefined()
  }
})

test("only calls 3, 5 and 8 carry advice, with arguments on the later two", () => {
  const args = inputKey({ pattern: "b" })
  for (let count = 1; count <= 12; count++) {
    const text = reminderFor("grep", args, count)
    if (count === 3) {
      expect(text).toContain('"grep"')
      expect(text).toContain("3 times")
      expect(text).not.toContain(args)
    } else if (count === 5 || count === 8) {
      expect(text).toContain(`consecutive_calls: ${count}`)
      expect(text).toContain(args)
    } else expect(text).toBeNull()
  }
})

test("long names and CJK arguments fit 4 KiB with the omitted count", () => {
  const args = inputKey({ content: "中文".repeat(10_000) })
  for (const count of [3, 5, 8]) {
    const text = reminderFor("工具".repeat(10_000), args, count)!
    expect(Buffer.byteLength(text)).toBeLessThan(4096)
    if (count > 3) expect(text).toContain(`(+${args.length - 500} more chars)`)
  }
})
