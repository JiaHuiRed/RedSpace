import { expect, test } from "bun:test"
import { dataUrlFromMediaValue } from "./media"

test("a truncated SVG is not a displayable image, including base64 from older servers", () => {
  const svg = { type: "text", mimeType: "image/svg+xml", content: "<svg/>" }
  expect(dataUrlFromMediaValue(svg, "svg")).toStartWith("data:image/svg+xml;")
  expect(dataUrlFromMediaValue({ ...svg, truncated: true }, "svg")).toBeUndefined()
  const encoded = { ...svg, encoding: "base64", content: "PHN2Zy8+" }
  expect(dataUrlFromMediaValue(encoded, "svg")).toBe("data:image/svg+xml;base64,PHN2Zy8+")
  expect(dataUrlFromMediaValue({ ...encoded, truncated: true }, "image")).toBeUndefined()
})
