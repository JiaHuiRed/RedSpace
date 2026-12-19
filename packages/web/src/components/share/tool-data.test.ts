import { expect, test } from "bun:test"
import { toolCount, toolErrors, toolText, toolTodos } from "./tool-data"

test("tool fields preserve strings and reject malformed counts", () => {
  expect(toolText("")).toBe("")
  expect(toolText({ value: "text" })).toBeUndefined()
  expect(toolCount(12)).toBe(12)
  for (const count of ["12", null, -1, 2.5, Infinity]) expect(toolCount(count)).toBe(0)
})

test("todo rendering sorts valid entries without changing the shared input", () => {
  const pending = { status: "pending", content: "later" } as const
  const active = { status: "in_progress", content: "now" } as const
  const completed = { status: "completed", content: "done" } as const
  const cancelled = { status: "cancelled", content: "skipped" } as const
  const items = [
    pending,
    null,
    { status: "constructor", content: "bad" },
    cancelled,
    active,
    { status: "completed" },
    completed,
  ]
  expect(toolTodos(items)).toEqual([active, pending, completed, cancelled])
  expect(items[0]).toBe(pending)
  expect(toolTodos({})).toEqual([])
})

test("diagnostics show only valid errors in the selected file with one-based positions", () => {
  const error = { severity: 1, message: "bad input", range: { start: { line: 0, character: 3 } } }
  const diagnostics = {
    a: [
      null,
      { ...error, range: null },
      { ...error, range: { start: { line: -1, character: "3" } } },
      { ...error, severity: 2 },
      { ...error, message: 3 },
      error,
    ],
    b: [error],
  }
  expect(toolErrors(diagnostics, "a")).toEqual([{ line: 1, column: 4, message: "bad input" }])
  expect(toolErrors(diagnostics, undefined)).toEqual([])
  expect(toolErrors({ a: error }, "a")).toEqual([])
})
