import { expect, test } from "bun:test"
import * as ConfigToolFailure from "@/config/tool-failure"
import * as ToolFailureGuard from "@/session/tool-failure-guard"

for (const resolve of [ConfigToolFailure.resolve, ConfigToolFailure.resolveInterrupt]) {
  test(`${resolve.name} defaults to five steps and accepts integer limits from 1 to 20`, () => {
    expect(resolve()).toBe(5)
    for (const limit of [1, 3, 20]) expect(resolve(limit)).toBe(limit)
    for (const invalid of [0, -1, 21, 1.5]) expect(() => resolve(invalid)).toThrow()
  })
}

test("failure fingerprints ignore object key order without merging tools or array order", () => {
  const first = ToolFailureGuard.inputSignature("task_status", { wait: false, nested: { b: 2, a: 1 } })
  expect(first).toBe(ToolFailureGuard.inputSignature("task_status", { nested: { a: 1, b: 2 }, wait: false }))
  expect(first).not.toBe(ToolFailureGuard.inputSignature("another_tool", { wait: false, nested: { a: 1, b: 2 } }))
  expect(ToolFailureGuard.inputSignature("x", [1, 2])).not.toBe(ToolFailureGuard.inputSignature("x", [2, 1]))
  expect(first).toHaveLength(64)
})

test("failure notice has a fixed byte bound independent of tool arguments", () => {
  expect(Buffer.byteLength(ToolFailureGuard.reminder(20), "utf8")).toBeLessThan(1024)
})

test("failures from other tools, changed errors and interruptions have separate budgets", () => {
  const failed = ToolFailureGuard.coreSignature("read", "File not found")
  const interrupted = ToolFailureGuard.coreSignature("read", "Tool execution aborted")
  expect(failed).toHaveLength(64)
  expect(failed).not.toBe(interrupted)
  expect(failed).not.toBe(ToolFailureGuard.coreSignature("read", "Permission denied"))
  expect(failed).not.toBe(ToolFailureGuard.coreSignature("bash", "File not found"))
  expect(interrupted).not.toBe(ToolFailureGuard.coreSignature("bash", "Tool execution aborted"))
})

test("input signature still separates genuinely different arguments", () => {
  const first = ToolFailureGuard.inputSignature("read", { filePath: "a.txt" })
  expect(first).not.toBe(ToolFailureGuard.inputSignature("read", { filePath: "b.txt" }))
})

test("failure targets resolve relative paths and edit hashline headers within the current workspace", () => {
  const cwd = process.cwd()
  const file = ToolFailureGuard.target("edit", { filePath: "./src/a.ts" }, cwd)
  expect(ToolFailureGuard.target("edit", { input: "[src/a.ts#A80B]\r\n+new" }, cwd)).toBe(file)
  expect(ToolFailureGuard.target("edit", { input: "[src/b.ts#A80B]\n+new" }, cwd)).not.toBe(file)
  expect(ToolFailureGuard.target("edit", { filePath: "src/a.ts" }, cwd + "/nested")).not.toBe(file)
  expect(ToolFailureGuard.target("task_status", { task_id: "a" }, cwd)).not.toBe(
    ToolFailureGuard.target("task_status", { task_id: "b" }, cwd),
  )
})
