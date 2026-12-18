import { describe, expect, test } from "bun:test"
import { isValidClipboardPng } from "../../../../src/cli/cmd/tui/util/clipboard"

function png(width: number, height: number) {
  const buffer = Buffer.alloc(24)
  buffer.set(Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"), 0)
  buffer.writeUInt32BE(width, 16)
  buffer.writeUInt32BE(height, 20)
  return buffer
}

describe("clipboard PNG validation", () => {
  test("accepts an image with a PNG signature and dimensions", () => {
    expect(isValidClipboardPng(png(64, 64))).toBe(true)
  })

  test("rejects truncated, non-PNG and impossible dimensions", () => {
    expect(isValidClipboardPng(Buffer.from("89504e470d0a1a0a", "hex"))).toBe(false)
    expect(isValidClipboardPng(Buffer.from("not a png at all, padding padding"))).toBe(false)
    expect(isValidClipboardPng(png(0, 64))).toBe(false)
    expect(isValidClipboardPng(png(64, 0))).toBe(false)
    expect(isValidClipboardPng(png(1 << 20, 1 << 20))).toBe(false)
  })
})
