import { expect, test } from "bun:test"
import { ToolInputLoop } from "@/session/tool-input-loop"

function trips(text: string, size: number) {
  const detector = new ToolInputLoop()
  for (let i = 0; i < text.length; i += size) {
    if (detector.feed(text.slice(i, i + size))) return true
  }
  return false
}

test("an exact short cycle trips inside a single large delta or across token boundaries", () => {
  const input = JSON.stringify({ content: "开头" + "再试一次 abc ".repeat(1500) + "结束" })
  for (const size of [1, 13, 4096, input.length]) expect(trips(input, size)).toBe(true)
})

test("parallel calls never contribute to each other's window", () => {
  const a = new ToolInputLoop()
  const b = new ToolInputLoop()
  const chunk = "xyz".repeat(2000)
  expect(a.feed(chunk)).toBe(false)
  expect(b.feed(chunk)).toBe(false)
  expect(a.feed(chunk)).toBe(true)
  expect(b.feed("a different argument")).toBe(false)
})

test("long patches, tables, templates and changing rows are not loops", () => {
  const rows = Array.from({ length: 800 }, (_, i) => `+export const id${i} = ${i}`)
  const fixtures = [
    `*** Begin Patch\n*** Add File: data.ts\n${rows.join("\n")}\n*** End Patch`,
    "+    expect(value).toBe(true)\n".repeat(800),
    "| value | 0.00 | value | 0.00 |\n".repeat(800),
    "<li>{{label}}</li>".repeat(1000),
    Array.from({ length: 400 }, (_, i) => `${"placeholder ".repeat(16)}${i}`).join(""),
  ]
  for (const text of fixtures) {
    for (const args of [text, JSON.stringify({ content: text })]) {
      expect(trips(args, 19)).toBe(false)
      expect(trips(args, args.length)).toBe(false)
    }
  }
})
