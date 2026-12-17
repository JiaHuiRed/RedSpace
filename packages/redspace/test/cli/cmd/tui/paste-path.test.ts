import { describe, expect, test } from "bun:test"
import { normalizePastedPath } from "../../../../src/cli/cmd/tui/component/prompt/paste-path"

// 261217 Red 粘贴路径解析（上游 codex 6056f59804）
describe("normalizePastedPath", () => {
  test("keeps Windows paths verbatim and strips only matching outer quotes", () => {
    const cases: Array<[string, string]> = [
      ["C:\\Users\\Alice\\My File.png", "C:\\Users\\Alice\\My File.png"],
      ['"C:\\Users\\Alice\\My File.png"', "C:\\Users\\Alice\\My File.png"],
      ["'C:\\Users\\Alice\\My File.png'", "C:\\Users\\Alice\\My File.png"],
      ["C:\\Users\\O'Brien\\My File.png", "C:\\Users\\O'Brien\\My File.png"],
      ["C:\\Users\\Alice\\'plain'.png", "C:\\Users\\Alice\\'plain'.png"],
    ]
    for (const [input, expected] of cases) expect(normalizePastedPath(input, "win32"), input).toBe(expected)
  })

  test("handles POSIX shell quoting and escapes", () => {
    const cases: Array<[string, string | undefined]> = [
      ["/tmp/plain.png", "/tmp/plain.png"],
      ["/tmp/O'Brien.png", "/tmp/O'Brien.png"],
      ["/tmp/O'Brien image.png", "/tmp/O'Brien image.png"],
      ['"/tmp/O\'Brien image.png"', "/tmp/O'Brien image.png"],
      ["'/tmp/O'\\''Brien image.png'", "/tmp/O'Brien image.png"],
      ["/tmp/O\\'Brien.png", "/tmp/O'Brien.png"],
      ["/tmp/'plain'.png", "/tmp/plain.png"],
      ["/tmp/Photo\\ of\\ O\\'Brien.png", "/tmp/Photo of O'Brien.png"],
      ['/tmp/Photo of 12".png', '/tmp/Photo of 12".png'],
      ["'/tmp/Photo of 12\".png'", '/tmp/Photo of 12".png'],
      ['/tmp/Photo\\ of\\ 12\\".png', '/tmp/Photo of 12".png'],
      ["/tmp/a.png /tmp/b.png", undefined],
      ["/tmp/a.png /tmp/missing.png '/tmp/broken.png", "/tmp/a.png /tmp/missing.png '/tmp/broken.png"],
    ]
    for (const [input, expected] of cases) expect(normalizePastedPath(input, "linux"), input).toBe(expected)
  })

  test("converts file URLs after unquoting", () => {
    expect(normalizePastedPath("file:///tmp/example.png", "linux")).toBe("/tmp/example.png")
    expect(normalizePastedPath('"file:///tmp/my%20file.png"', "linux")).toBe("/tmp/my file.png")
  })

  test("empty input is not a path", () => {
    expect(normalizePastedPath("   ", "win32")).toBeUndefined()
  })
})
