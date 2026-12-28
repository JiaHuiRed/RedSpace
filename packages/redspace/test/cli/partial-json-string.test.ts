import { expect, test } from "bun:test"
import { PartialJsonStringReader } from "@/cli/cmd/tui/util/partial-json-string"

const json = (value: string) => `{"filePath":"a.md","content":${JSON.stringify(value)}}`

test("reader decodes quoted JSON and escaped text in a tool argument", () => {
  const text = 'line one\nline two\ttabbed {"content":"中文"} \\ backslash'
  expect(new PartialJsonStringReader("content").read(json(text))).toEqual({ value: text, complete: true })
})

test("reader resumes from a split escape and reports each partial value", () => {
  const reader = new PartialJsonStringReader("content")
  let raw = '{"content":"first\\'
  expect(reader.read(raw)).toEqual({ value: "first", complete: false })
  raw += "n\\u4f60\\u59"
  expect(reader.read(raw)).toEqual({ value: "first\n你", complete: false })
  raw += '7d\\/" }'
  expect(reader.read(raw)).toEqual({ value: "first\n你好/", complete: true })
})

test("reader is stable across arbitrary chunk boundaries", () => {
  const text = "第一行\n第二行\u00e9\ttab \"quote\"\n第三行"
  const raw = json(text)
  for (const size of [1, 2, 3, 7, 16, 64]) {
    const reader = new PartialJsonStringReader("content")
    for (let end = size; end < raw.length; end += size) reader.read(raw.slice(0, end))
    expect(reader.read(raw)).toEqual({ value: text, complete: true })
  }
})

test("reader keeps the preview window bounded on long documents", () => {
  const reader = new PartialJsonStringReader("content", 128)
  const line = "x".repeat(200) + "\n"
  let raw = '{"content":"'
  for (let i = 0; i < 200; i++) {
    raw += line
    reader.read(raw)
  }
  expect(reader.read(raw)?.value.length).toBeLessThanOrEqual(256)
  // 行数统计不受裁剪影响：200 行 + 结尾换行
  expect(reader.lines).toBe(201)
})

test("reader restarts when raw is replaced by a shorter string", () => {
  const reader = new PartialJsonStringReader("content")
  reader.read(json("a much longer first attempt"))
  const second = json("ok")
  expect(reader.read(second)).toEqual({ value: "ok", complete: true })
})

test("reader returns undefined until the value actually starts", () => {
  const reader = new PartialJsonStringReader("content")
  expect(reader.read("")).toBeUndefined()
  expect(reader.read('{"content"')).toBeUndefined()
  expect(reader.read('{"content":')).toBeUndefined()
  expect(reader.read('{"content": ')).toBeUndefined()
  expect(new PartialJsonStringReader("content").read('{"content":123}')).toBeUndefined()
  expect(reader.read('{"content": "')).toEqual({ value: "", complete: false })
})

test("reader finds a later key split across chunks and resets its search", () => {
  const reader = new PartialJsonStringReader("filePath")
  const prefix = `{"content":"${"x".repeat(10000)}",`
  for (let end = 1; end < prefix.length; end += 137) expect(reader.read(prefix.slice(0, end))).toBeUndefined()
  expect(reader.read(prefix + '"file')).toBeUndefined()
  expect(reader.read(prefix + '"filePath"')).toBeUndefined()
  expect(reader.read(prefix + '"filePath":')).toBeUndefined()
  expect(reader.read(prefix + '"filePath":"a.md"}')).toEqual({ value: "a.md", complete: true })
  expect(reader.read('{"filePath":"b"}')).toEqual({ value: "b", complete: true })
})
