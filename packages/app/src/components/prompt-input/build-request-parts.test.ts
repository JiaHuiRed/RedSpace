import { expect, test } from "bun:test"
import { buildContextParts } from "./build-request-parts"

test("context files deduplicate mentions without losing the review note", () => {
  const parts = buildContextParts([
    { key: "review", type: "file", path: "src/review.ts", comment: "Compare with @src/shared.ts and @src/review.ts." },
    { key: "shared", type: "file", path: "src/shared.ts" },
  ], "/repo")
  expect(parts.filter((p) => p.type === "file").map((p) => p.url)).toEqual([
    "file:///repo/src/review.ts", "file:///repo/src/shared.ts",
  ])
  expect(parts[0]).toMatchObject({ type: "text", synthetic: true })
})

test("Windows selections retain their range and escape URL delimiters", () => {
  const parts = buildContextParts([
    {
      key: "range",
      type: "file",
      path: "src\\a #1.ts",
      selection: { startLine: 4, startChar: 1, endLine: 6, endChar: 1 },
    },
  ], "D:\\workspace\\app")
  expect(parts[0]).toMatchObject({ type: "file", url: "file:///D:/workspace/app/src/a%20%231.ts?start=4&end=6" })
})
