import { expect, test } from "bun:test"
import { indexReviewLines } from "./review-lines"
import { PREVIEW_LIMIT } from "./review-comments"

test("uses file coordinates across hunks and pages, including deletions and no-newline markers", () => {
  const patch = [
    "--- a/x",
    "+++ b/x",
    "@@ -10,400 +43,400 @@",
    ...Array.from({ length: 399 }, (_, i) => ` context ${i}`),
    "-gone",
    "+now",
    "\\ No newline at end of file",
    "@@ -900 +990 @@",
    "-old",
    "+new",
    "",
  ].join("\n")
  const doc = indexReviewLines(patch, true)
  expect(doc.rows(0)[0]?.deletions).toBeUndefined()
  expect(doc.find(409, "deletions")).toBe(1)
  expect(doc.find(442, "additions")).toBe(1)
  expect(doc.find(800, "deletions")).toBe(-1)
  const tail = doc.rows(1)
  expect(tail.find((row) => row.text === "-old")).toMatchObject({ deletions: 900 })
  expect(tail.find((row) => row.text.startsWith("\\"))?.additions).toBeUndefined()
  expect(
    doc.preview(
      tail.find((row) => row.text === "-gone")!,
      doc.rows(0).at(-1)!,
      "deletions",
    ),
  ).toBe("context 396\ncontext 397\ncontext 398\ngone")
  expect(tail.at(-1)?.deletions).toBeUndefined()
})

test("source selection preserves blank lines and bounds long excerpts", () => {
  expect(indexReviewLines("first\n", false).find(2, "additions")).toBe(-1)
  const source = indexReviewLines("first\n\nlast\n" + "x".repeat(PREVIEW_LIMIT + 20), false)
  const rows = source.rows(0)
  expect(source.preview(rows[2]!, rows[0]!, "additions")).toBe("first\n\nlast")
  const excerpt = source.preview(rows[3]!, rows[3]!, "additions")
  expect(excerpt).toHaveLength(PREVIEW_LIMIT)
  expect(excerpt.endsWith("…")).toBe(true)
})

test("a saved comment does not attach to different code at the same line", () => {
  const note = { source: "session", path: "a.ts", side: "deletions", start: 12, end: 12, preview: "previous value" } as const
  const snapshot = indexReviewLines("@@ -12 +29 @@\n-previous value\n+replacement", true)
  const changed = indexReviewLines("@@ -12 +29 @@\n-unrelated value\n+replacement", true)
  expect(snapshot.locateRow(note)).toBe(1)
  expect(changed.locateRow(note)).toBe(-1)
})

test("successive edits of the same line locate the intended hunk, even across pages", () => {
  const doc = indexReviewLines([
    "@@ -1 +1 @@", "-old", "+first",
    "@@ -20,395 +20,395 @@", ...Array(395).fill(" unchanged"),
    "@@ -1 +1,2 @@", "-first", "+second", "+third",
  ].join("\n"), true)
  const note = { path: "a.ts", source: "latest", side: "additions", start: 1, end: 2, preview: "second\nthird" } as const
  expect(doc.locateRow(note)).toBe(401)
  expect(doc.locateRow({ ...note, patchRow: 401 })).toBe(401)
  expect(doc.locateRow({ ...note, patchRow: 2 })).toBe(-1)
  expect(doc.locateRow({ ...note, end: 1, preview: "first" })).toBe(2)
})
