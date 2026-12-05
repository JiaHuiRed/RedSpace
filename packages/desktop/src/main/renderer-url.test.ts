import { describe, expect, test } from "bun:test"
import { isTrustedRendererUrl, rendererEntry, rendererPage } from "./renderer-url"

describe("renderer entry selection", () => {
  test("defaults to V1", () => {
    expect(rendererEntry([])).toBe("index.html")
    expect(rendererEntry(["electron", "."])).toBe("index.html")
  })

  test("selects V2 only for the explicit --gui-v2 flag", () => {
    expect(rendererEntry(["electron", ".", "--gui-v2"])).toBe("v2.html")
    expect(rendererEntry(["--gui-v2=false"])).toBe("index.html")
  })

  test("resolves the selected entry under the renderer protocol", () => {
    expect(rendererPage(rendererEntry([]), "")).toBe("oc://renderer/index.html")
    expect(rendererPage(rendererEntry(["--gui-v2"]), "")).toBe("oc://renderer/v2.html")
  })
})

describe("trusted renderer URLs", () => {
  test("accepts only the packaged renderer protocol and host", () => {
    expect(isTrustedRendererUrl("oc://renderer/index.html")).toBe(true)
    expect(isTrustedRendererUrl("oc://other/index.html")).toBe(false)
    expect(isTrustedRendererUrl("oc://renderer/index.html", true)).toBe(true)
    expect(isTrustedRendererUrl("oc://renderer/assets/app.js", true)).toBe(false)
  })

  test("accepts only the configured development origin", () => {
    const devUrl = "http://127.0.0.1:5173"

    expect(isTrustedRendererUrl("http://127.0.0.1:5173/index.html", false, devUrl)).toBe(true)
    expect(isTrustedRendererUrl("http://127.0.0.1:5174/index.html", false, devUrl)).toBe(false)
    expect(isTrustedRendererUrl("https://127.0.0.1:5173/index.html", false, devUrl)).toBe(false)
  })

  test("rejects invalid URLs", () => {
    expect(isTrustedRendererUrl("not a url")).toBe(false)
    expect(isTrustedRendererUrl()).toBe(false)
  })
})
