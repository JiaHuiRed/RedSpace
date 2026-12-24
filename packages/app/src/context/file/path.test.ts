import { describe, expect, test } from "bun:test"
import { canonicalizeTreePath, isWindowsRoot, encodeFilePath } from "./path"

describe("file path helpers", () => {
  test("canonicalizes separators only for Windows roots", () => {
    expect(canonicalizeTreePath("src\\main.tsx", true)).toBe("src/main.tsx")
    expect(canonicalizeTreePath("src/main.tsx", true)).toBe("src/main.tsx")
    // 自审计 P2-02：POSIX 文件名允许字面反斜杠，非 Windows 根恒等返回
    expect(canonicalizeTreePath("literal\\name.txt", false)).toBe("literal\\name.txt")
    expect(canonicalizeTreePath("src/main.tsx", false)).toBe("src/main.tsx")
  })

  test("detects Windows drive-letter and UNC roots", () => {
    expect(isWindowsRoot("C:\\repo")).toBe(true)
    expect(isWindowsRoot("C:/repo")).toBe(true)
    expect(isWindowsRoot("c:\\repo")).toBe(true)
    expect(isWindowsRoot("\\\\server\\share")).toBe(true)
    expect(isWindowsRoot("/repo")).toBe(false)
    expect(isWindowsRoot("")).toBe(false)
  })

  test("encodes URL delimiters and non-ASCII segments without losing drive letters or separators", () => {
    expect(encodeFilePath("/home/赤/a #?%.ts")).toBe("/home/%E8%B5%A4/a%20%23%3F%25.ts")
    expect(encodeFilePath("D:\\project/src\\a b.ts")).toBe("/D:/project/src/a%20b.ts")
    expect(encodeFilePath("c:/")).toBe("/c:/")
    expect(encodeFilePath("src\\file.ts")).toBe("src/file.ts")
    expect(encodeFilePath("\\\\server\\share\\a.ts")).toBe("//server/share/a.ts")
  })
})
