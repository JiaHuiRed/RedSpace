import { expect, test } from "bun:test"
import { StdioBuffer } from "../../src/mcp/stdio-buffer"
import { STDIO_DEFAULT_MAX_BUFFER_SIZE } from "@modelcontextprotocol/sdk/shared/stdio.js"

const message = { jsonrpc: "2.0", id: 1, result: { text: "赤红🍁" } }
const frame = Buffer.from(JSON.stringify(message) + "\r\n")

test("decodes across every byte boundary including UTF-8 and CRLF", () => {
  const buffer = new StdioBuffer(frame.length)
  const messages: unknown[] = []
  for (const byte of frame) buffer.push(Buffer.of(byte), (value) => messages.push(value))
  expect(messages).toEqual([message])
})

test("limits each line independently, including a partial line between batches", () => {
  const buffer = new StdioBuffer(frame.length)
  const messages: unknown[] = []
  const bytes = Buffer.concat([frame, frame, frame, frame])
  const emit = (value: unknown) => messages.push(value)
  buffer.push(bytes.subarray(0, 2), emit)
  buffer.push(bytes.subarray(2, -3), emit)
  expect(messages).toEqual([message, message, message])
  buffer.push(bytes.subarray(-3), emit)
  expect(messages).toEqual([message, message, message, message])
})

test("overflow includes the delimiter, discards fragments, and preserves the SDK default", () => {
  const read = new StdioBuffer(frame.length - 1)
  read.push(frame.subarray(0, -1), () => {})
  expect(() => read.push(frame.subarray(-1), () => {})).toThrow("exceeded maximum size")
  let count = 0
  read.push(Buffer.from(JSON.stringify(message) + "\n"), () => count++)
  expect(count).toBe(1)
  const buffer = new StdioBuffer()
  expect(() => buffer.push(Buffer.alloc(STDIO_DEFAULT_MAX_BUFFER_SIZE + 1), () => {})).toThrow("exceeded maximum size")
})

test("bounded fragments preserve the exact response through buffer growth, reuse and clear", () => {
  const read = new StdioBuffer()
  const text = "字".repeat(1_400_000)
  const data = Buffer.from(JSON.stringify({ ...message, result: { text } }) + "\n")
  const messages: unknown[] = []
  read.push(Buffer.from("discard"), () => {})
  read.clear()
  for (let i = 0; i < data.length; i += 16_384) {
    read.push(data.subarray(i, i + 16_384), (value) => messages.push(value))
  }
  expect(messages).toEqual([{ ...message, result: { text } }])
  expect(() => read.push(Buffer.from("{}\n"), () => {})).toThrow()
  expect(() => read.push(Buffer.from("bad\n"), () => {})).toThrow()
})
