import { expect, test } from "bun:test"
import { decodeLyrics, lyricAt, lyricKey, parseLyrics } from "./music-lyrics"

test("timed lyrics follow repeats, seeks, offsets, translations and instrumental breaks", () => {
  const lines = parseLyrics("[ar:Red]\r\n[offset:+100]\n[00:01.20][00:03.210]A\n[00:01.200]译文\n[00:02.0]\n[00:06]B")
  expect(lyricAt(lines, 0)).toBeUndefined()
  expect(lyricAt(lines, 1.1)).toBe("A · 译文")
  expect(lyricAt(lines, 2.7)).toBeUndefined()
  expect(lyricAt(lines, 3.11)).toBe("A")
  expect(lyricAt(lines, 10)).toBe("B")
  expect(lyricAt(lines, 1.2)).toBe("A · 译文")
  expect(decodeLyrics(new Uint8Array([255, 254, 0x64, 0x6b]))).toBe("此")
  expect(lyricKey("Live/01.春.LRC")).toBe(lyricKey("Live/01.春.FlAc"))
  expect(lyricKey("Studio/01.春.lrc")).not.toBe(lyricKey("Live/01.春.MP3"))
})
