import { describe, expect, test } from "bun:test"
import {
  collectNewSessionDeepLinks,
  collectOpenProjectDeepLinks,
} from "./deep-links"
import { errorMessage } from "@/utils/session-helpers"
import { pathKey } from "@/utils/path-key"

describe("layout deep links", () => {
  test("collects only valid open-project directories", () => {
    const result = collectOpenProjectDeepLinks([
      "RedCode://open-project?directory=/a",
      "RedCode://other?directory=/b",
      "RedCode://open-project?directory=/c",
    ])
    expect(result).toEqual(["/a", "/c"])
  })

  test("collects only valid new-session deep links", () => {
    const result = collectNewSessionDeepLinks([
      "RedCode://new-session?directory=/a",
      "RedCode://open-project?directory=/b",
      "RedCode://new-session?directory=/c&prompt=ship%20it",
    ])
    expect(result).toEqual([{ directory: "/a" }, { directory: "/c", prompt: "ship it" }])
  })
})

describe("layout workspace helpers", () => {
  test("normalizes trailing slash in workspace key", () => {
    expect(String(pathKey("/tmp/demo///"))).toBe("/tmp/demo")
    expect(String(pathKey("C:\\tmp\\demo\\\\"))).toBe("C:/tmp/demo")
  })

  test("preserves posix and drive roots in workspace key", () => {
    expect(String(pathKey("/"))).toBe("/")
    expect(String(pathKey("///"))).toBe("/")
    expect(String(pathKey("C:\\"))).toBe("C:/")
    expect(String(pathKey("C://"))).toBe("C:/")
    expect(String(pathKey("C:///"))).toBe("C:/")
  })

  test("extracts api error message and fallback", () => {
    expect(errorMessage({ data: { message: "boom" } }, "fallback")).toBe("boom")
    expect(errorMessage(new Error("broken"), "fallback")).toBe("broken")
    expect(errorMessage("unknown", "fallback")).toBe("fallback")
  })
})
