import { describe, expect, test } from "bun:test"
import { estimateModelMessages, estimateToolResult, fitToolResult, imageRequestTokens } from "@/session/image-tokens"
import { Token } from "@/util/token"

const model = { providerID: "deepseek" }

// 拼一个跟 toModelMessages 同形的 file part：图片是内联 data URL。
const inlineImage = (bytes: number) => ({
  type: "file",
  mediaType: "image/jpeg",
  url: `data:image/jpeg;base64,${"A".repeat(bytes)}`,
})

describe("imageRequestTokens", () => {
  test("uses the Flash 4.1 ceiling when dimensions are unknown", () => {
    expect(imageRequestTokens(model)).toBe(1024)
  })

  test("keeps the existing estimate for unrelated providers", () => {
    expect(imageRequestTokens({ providerID: "some-gateway" })).toBe(384)
    expect(imageRequestTokens({ providerID: "" })).toBe(384)
  })
})

// 只需 IHDR，尺寸预算不解码像素。
function png(width: number, height: number) {
  const bytes = Buffer.from("89504e470d0a1a0a0000000d494844520000000000000000", "hex")
  bytes.writeUInt32BE(width, 16)
  bytes.writeUInt32BE(height, 20)
  return { mime: "image/png", url: "data:image/png;base64," + bytes.toString("base64") }
}

describe("DeepSeek Flash sent dimensions", () => {
  test("matches the official calculator at the scale floor, grid boundaries, and cap", () => {
    for (const [width, height, expected] of [
      [76, 169, 202],
      [100, 100, 184],
      [640, 480, 206],
      [1024, 768, 496],
      [1920, 1080, 968],
      [2000, 2000, 994],
      [12, 1123, 380],
      [8192, 100, 593],
      [16, 8192, 590],
    ] as const) {
      const image = png(width, height)
      expect(estimateToolResult({ text: "", attachments: [image] }, model)).toBe(expected + 32)
      const data = image.url.split(",")[1]!
      const message = [{ type: "file-data", mediaType: image.mime, data }]
      const other = estimateModelMessages(message, { providerID: "other" })
      expect(estimateModelMessages(message, model) - other).toBe(expected - 384)
    }
  })

  test("reads bounded JPEG, WebP and GIF headers in SDK image parts without fetching remote images", () => {
    for (const [mime, hex] of [
      ["jpeg", "ffd8ffc0000b0801e0028001011100"],
      ["webp", "52494646001000005745425056503820001000000000009d012a8002e001"],
      ["gif", "4749463839618002e001"],
    ] as const) {
      const image = `data:image/${mime};base64,${Buffer.from(hex, "hex").toString("base64")}`
      const part = { type: "image", image }
      expect(estimateModelMessages(part, model) - estimateModelMessages(part, { providerID: "other" })).toBe(206 - 384)
    }
    const remote = { type: "image", image: "https://example.invalid/screen.png" }
    expect(estimateModelMessages(remote, model)).toBe(Token.estimate(JSON.stringify(remote)) + 1024)
  })

  test("reprices the same bytes by API model and keeps other gateway routes unchanged", () => {
    const input = { text: "", attachments: [png(1920, 1080)] }
    const gateway = { providerID: "opencode-go", id: "deepseek-v4.1-flash" }
    expect(estimateToolResult(input, gateway)).toBe(1000)
    expect(estimateToolResult(input, { ...gateway, api: { id: "hy4Flash" } })).toBe(416)
    expect(estimateToolResult(input, { ...gateway, api: { id: "deepseek/deepseek-flash" } })).toBe(1000)
  })

  test("bounds a 16-view render but keeps an equivalent set of smaller previews", () => {
    const large = { text: "", attachments: Array.from({ length: 16 }, () => png(1920, 1080)) }
    expect(estimateToolResult(large, model)).toBe(16000)
    const fit = fitToolResult(large, model)
    expect(fit.attachments).toHaveLength(13)
    expect(fit.dropped).toEqual(large.attachments.slice(13))
    expect(estimateToolResult(fit, model)).toBe(13000)
    expect(fitToolResult(large, { providerID: "other" }).truncated).toBe(false)
    expect(fitToolResult({ text: "", attachments: Array(32).fill(png(640, 480)) }, model).truncated).toBe(false)
  })
})

describe("estimateModelMessages", () => {
  test("matches the plain estimator when there are no images", () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "hello world" }] },
      { role: "assistant", content: [{ type: "text", text: "hi back" }] },
    ]
    expect(estimateModelMessages(messages, model)).toBe(Token.estimate(JSON.stringify(messages)))
  })

  // 这条是本次修复的核心：一张 400KB 的 JPEG 曾被算成十万量级。
  test("does not price an inline image by its base64 length", () => {
    const messages = [{ role: "user", content: [inlineImage(200 * 1024)] }]
    const naive = Token.estimate(JSON.stringify(messages))
    const priced = estimateModelMessages(messages, model)

    expect(naive).toBeGreaterThan(40_000)
    expect(priced).toBeLessThan(1100)
    expect(priced).toBeGreaterThanOrEqual(1024)
  })

  test("the estimate no longer grows with the image payload", () => {
    const small = [{ role: "user", content: [inlineImage(10 * 1024)] }]
    const large = [{ role: "user", content: [inlineImage(256 * 1024)] }]
    expect(estimateModelMessages(large, model)).toBe(estimateModelMessages(small, model))
  })

  test("charges each image once and keeps the surrounding text", () => {
    const one = [{ role: "user", content: [{ type: "text", text: "look" }, inlineImage(1024)] }]
    const three = [
      {
        role: "user",
        content: [{ type: "text", text: "look" }, inlineImage(1024), inlineImage(1024), inlineImage(1024)],
      },
    ]
    expect(estimateModelMessages(three, model) - estimateModelMessages(one, model)).toBeGreaterThanOrEqual(2048)
    expect(estimateModelMessages(three, model) - estimateModelMessages(one, model)).toBeLessThan(2048 + 100)
  })

  // 反方向的失真：远程图片 URL 只占它自己那点长度，不计价就成了上游那个
  // "按结构 JSON 算成约 40 token、压缩迟到溢出" 的病。
  test("prices a remote image URL too, not just inline payloads", () => {
    const messages = [
      { role: "user", content: [{ type: "file", mediaType: "image/png", url: "https://example.com/a.png" }] },
    ]
    const naive = Token.estimate(JSON.stringify(messages))
    expect(naive).toBeLessThan(50)
    expect(estimateModelMessages(messages, model)).toBeGreaterThanOrEqual(1024)
  })

  test("charges inline PDFs once, independently of encoding length, without discounting text or links", () => {
    const mime = "application/pdf"
    const data = "A".repeat(2_040_868)
    const url = `data:${mime};base64,${data}`
    const parts = [
      { type: "file-data", mediaType: mime, data },
      { type: "file", mediaType: mime, url },
      { type: "file", mediaType: mime, data: { type: "url", url: new URL(url) } },
    ]
    for (const part of parts) {
      const cost = estimateModelMessages([part], model)
      expect(cost).toBeGreaterThan(1_000)
      expect(cost).toBeLessThan(50_000)
      expect(Math.abs(estimateModelMessages([part, part], model) - 2 * cost)).toBeLessThan(3)
    }
    const one = estimateModelMessages([parts[0]], model)
    expect(estimateModelMessages([{ ...parts[0], data: "AAAA" }], model)).toBe(one)
    expect(estimateModelMessages([parts[0], { type: "text", text: "x".repeat(4000) }], model)).toBeGreaterThan(one + 999)
    const other = [{ type: "text", text: url }, { type: "file", mediaType: mime, url: "https://example.org/a.pdf" }]
    expect(estimateModelMessages(other, model)).toBe(Token.estimate(JSON.stringify(other)))
  })

  test("leaves other non-image files priced by their serialized length", () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "file", mediaType: "application/zip", url: `data:application/zip;base64,${"A".repeat(4000)}` },
        ],
      },
    ]
    expect(estimateModelMessages(messages, model)).toBe(Token.estimate(JSON.stringify(messages)))
  })

  test("counts SDK v7 nested remote URLs once and leaves PDF links unchanged", () => {
    const data = { type: "url", url: new URL("https://example.invalid/file") }
    const part = { type: "file", mediaType: "image/png", data }
    const pdf = { ...part, mediaType: "application/pdf" }
    expect(estimateModelMessages(part, model)).toBe(Token.estimate(JSON.stringify(part)) + 1024)
    expect(estimateModelMessages(pdf, model)).toBe(Token.estimate(JSON.stringify(pdf)))
    const inline = { ...part, data: { ...data, url: new URL(png(640, 480).url) } }
    expect(estimateModelMessages(inline, model) - estimateModelMessages(inline, { providerID: "other" })).toBe(
      206 - 384,
    )
  })

  test("recognises the { mediaType, data } shape as well as { url }", () => {
    const messages = [{ role: "user", content: [{ type: "file", mediaType: "image/webp", data: "A".repeat(60_000) }] }]
    const priced = estimateModelMessages(messages, model)
    expect(priced).toBeLessThan(1100)
    expect(priced).toBeGreaterThanOrEqual(1024)
  })

  test("survives messages that are not objects", () => {
    expect(estimateModelMessages([], model)).toBe(Token.estimate("[]"))
    expect(estimateModelMessages(undefined, model)).toBe(0)
  })
})

describe("fitToolResult", () => {
  const pdf = (base64Bytes: number) => ({
    mime: "application/pdf",
    url: `data:application/pdf;base64,${"A".repeat(base64Bytes)}`,
  })

  test("bounds the number of non-image attachments without estimating PDF tokens", () => {
    const fitted = fitToolResult({ text: "report", attachments: Array.from({ length: 33 }, () => pdf(4)) }, model)

    expect(fitted.truncated).toBe(true)
    expect(fitted.attachments).toHaveLength(32)
    expect(fitted.dropped).toHaveLength(1)
    expect(estimateToolResult({ text: fitted.text, attachments: fitted.attachments }, model)).toBeLessThanOrEqual(
      14_000,
    )
    expect(estimateToolResult({ text: "", attachments: [pdf(4)] }, model)).toBe(0)
  })

  test("bounds an individual non-image data payload", () => {
    const fitted = fitToolResult({ text: "report", attachments: [pdf(5 * 1024 * 1024 + 1)] }, model)

    expect(fitted.truncated).toBe(true)
    expect(fitted.attachments).toHaveLength(0)
    expect(fitted.dropped).toHaveLength(1)
  })

  test("drops remote attachments whose payload size cannot be bounded", () => {
    const fitted = fitToolResult(
      { text: "report", attachments: [{ mime: "application/pdf", url: "https://example.com/report.pdf" }] },
      model,
    )

    expect(fitted.truncated).toBe(true)
    expect(fitted.attachments).toHaveLength(0)
    expect(fitted.dropped).toHaveLength(1)
  })
})
