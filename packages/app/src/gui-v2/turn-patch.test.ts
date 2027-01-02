import { expect, test } from "bun:test"
import { parseTurnPatch, summarizeTurnPatches, turnPatchTotals } from "./turn-patch"

const sample = [
  "Index: F:\\Pokemon\\RedMon\\.redcode\\RedSpace.md",
  "===================================================================",
  "--- F:\\Pokemon\\RedMon\\.redcode\\RedSpace.md",
  "+++ F:\\Pokemon\\RedMon\\.redcode\\RedSpace.md",
  "@@ -41,9 +41,9 @@",
  " 写交接前也问一句",
  "-**开工前先翻 [docs](../docs/00_README.md)**",
  "+**开工前先按需翻 docs 里的文档**",
  " ## 技术交接",
  "\\ No newline at end of file",
  "",
].join("\n")

test("strips diff framing headers while keeping hunks, line numbers and markers", () => {
  const section = parseTurnPatch(sample)
  expect(section.additions).toBe(1)
  expect(section.deletions).toBe(1)
  expect(section.rows.map((row) => row.kind)).toEqual([
    "hunk",
    "context",
    "del",
    "add",
    "context",
    "meta",
  ])
  expect(section.rows[0]?.text).toBe("@@ -41,9 +41,9 @@")
  expect(section.rows[2]).toMatchObject({ text: "-**开工前先翻 [docs](../docs/00_README.md)**", deletions: 42 })
  expect(section.rows[2]?.additions).toBeUndefined()
  expect(section.rows[3]).toMatchObject({ text: "+**开工前先按需翻 docs 里的文档**", additions: 42 })
  expect(section.rows[3]?.deletions).toBeUndefined()
  expect(section.rows[5]?.text).toBe("\\ No newline at end of file")
})

test("does not mistake a deleted SQL comment for a --- file header", () => {
  const patch = [
    "--- a/db.sql",
    "+++ b/db.sql",
    "@@ -3,2 +3,2 @@",
    " select 1;",
    "--- comment: drop old cache",
    "+-- comment: keep new cache",
    "",
  ].join("\n")
  const section = parseTurnPatch(patch)
  expect(section.rows.map((row) => row.text)).toEqual([
    "@@ -3,2 +3,2 @@",
    " select 1;",
    "--- comment: drop old cache",
    "+-- comment: keep new cache",
  ])
  expect(section.deletions).toBe(1)
  expect(section.additions).toBe(1)
})

test("handles multiple hunks across line-index pages and CRLF patches", () => {
  const context = Array.from({ length: 420 }, (_, i) => ` line ${i}`).join("\r\n")
  const patch = `Index: a.ts\r\n--- a/a.ts\r\n+++ b/a.ts\r\n@@ -1,421 +1,421 @@\r\n${context}\r\n-old\r\n+new\r\n@@ -500 +500,2 @@\r\n+z1\r\n+z2\r\n`
  const section = parseTurnPatch(patch)
  expect(section.rows[0]?.kind).toBe("hunk")
  expect(section.additions).toBe(3)
  expect(section.deletions).toBe(1)
  expect(section.rows.some((row) => row.text === "+z2" && row.additions === 501)).toBe(true)
  // 文件尾部换行不产生额外的空 meta 行，CRLF 行尾不带 \r 以免 pre 渲染出双行高。
  expect(section.rows.at(-1)?.text).toBe("+z2")
  expect(section.rows.every((row) => !row.text.includes("\r"))).toBe(true)
})

test("summarizes several patches in execution order and sums totals", () => {
  const sections = summarizeTurnPatches([sample, sample])
  expect(sections.map((s) => s.index)).toEqual([0, 1])
  expect(turnPatchTotals(sections)).toEqual({ additions: 2, deletions: 2 })
})

test("keeps plain non-hunk text visible instead of blanking an unusual patch", () => {
  const section = parseTurnPatch("Index: x\n====\n--- a/x\n+++ b/x\nplain body\n")
  expect(section.rows.map((row) => row.text)).toEqual(["plain body"])
  expect(section.rows[0]?.kind).toBe("context")
})
