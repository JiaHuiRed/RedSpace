import { expect, test } from "bun:test"
import { batchReader, MAX_DIFF_CHARS } from "../../src/snapshot/batch"

function blob(value: string) {
  return `abc blob ${Buffer.byteLength(value)}\n${value}\n`
}

test("batch reader handles split headers, multibyte contents, empty blobs and missing sides", () => {
  const refs = [
    { file: "a", side: "before" }, { file: "a", side: "after" },
    { file: "b", side: "before" }, { file: "c", side: "after" },
  ] as const
  const bytes = Buffer.from(blob("a\n🚀") + blob("中文\r\n") + blob("") + "tree:c missing\n")
  for (let i = 0; i <= bytes.length; i++) {
    const reader = batchReader(refs)
    reader.write(bytes.subarray(0, i))
    reader.write(bytes.subarray(i))
    expect([...reader.result()!]).toEqual([["a", ["a\n🚀", "中文\r\n"]], ["b", ["", ""]], ["c", ["", ""]]])
  }
})

test("batch reader drops only oversized pairs and keeps the next entry aligned", () => {
  const half = "界".repeat(MAX_DIFF_CHARS / 2)
  const refs = ["ascii", "chinese", "tooLarge", "emoji"].flatMap((file) => [
    { file, side: "before" as const }, { file, side: "after" as const },
  ])
  const text = blob("x".repeat(MAX_DIFF_CHARS)) + blob("x") +
    blob("\uFEFF" + half) + blob("\uFEFF" + half) +
    blob(half.repeat(2)) + blob("中中中") +
    blob("🙂") + blob("new")
  const reader = batchReader(refs)
  const bytes = Buffer.from(text)
  for (let i = 0; i < bytes.length; i += 65536) reader.write(bytes.subarray(i, i + 65536))
  const files = reader.result()!
  expect([...files.keys()]).toEqual(["chinese", "emoji"])
  expect(files.get("chinese")).toEqual([half, half])
  expect(files.get("emoji")).toEqual(["🙂", "new"])
})

test("batch reader rejects a malformed or incomplete batch instead of returning partial patches", () => {
  for (const tail of ["", "abc blob", "abc tree 2\nxx\n", "abc blob 7\nx\n", "abc blob 1\nxy", blob("ok") + "x"]) {
    const reader = batchReader([{ file: "a", side: "before" }, { file: "b", side: "after" }])
    reader.write(Buffer.from(blob("valid") + tail))
    expect(reader.result()).toBeUndefined()
  }
})
