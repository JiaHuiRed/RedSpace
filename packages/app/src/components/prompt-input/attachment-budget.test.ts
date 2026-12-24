import { describe, expect, test } from "bun:test"
import {
  MAX_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENTS,
  attachmentBytes,
  attachmentFits,
  type PendingBudget,
} from "./attachment-budget"

const part = (bytes: number) => ({ size: bytes, dataUrl: "" })
const pending = (inlineBytes = 0, archiveBytes = 0, count = 0): PendingBudget => ({
  inlineBytes,
  archiveBytes,
  count,
})
const none = pending()

describe("attachmentBytes", () => {
  test("prefers the recorded size and falls back to the base64 payload", () => {
    expect(attachmentBytes({ size: 1234, dataUrl: "data:image/png;base64,AAAA" })).toBe(1234)
    expect(attachmentBytes({ dataUrl: "data:image/png;base64,AAAA" })).toBe(3)
  })

  test("does not under-count a malformed data url", () => {
    const malformed = "data:image/png;base64"
    const bytes = attachmentBytes({ dataUrl: malformed })
    expect(bytes).toBe(Math.ceil((malformed.length * 3) / 4))
  })
})

describe("attachmentFits", () => {
  test("rejects a file above the per-file ceiling", () => {
    expect(attachmentFits(MAX_ATTACHMENT_BYTES + 1, [], 0, none)).toBeFalse()
  })

  test("counts in-flight files toward the attachment limit", () => {
    const parts = Array.from({ length: MAX_PROMPT_ATTACHMENTS - 1 }, () => part(10))
    expect(attachmentFits(10, parts, parts.length, none)).toBeTrue()
    expect(attachmentFits(10, parts, parts.length, pending(0, 0, 1))).toBeFalse()
    const full = [...parts, part(10)]
    expect(attachmentFits(10, full, full.length, none)).toBeFalse()
  })

  test("rejects a file that would exceed the prompt total", () => {
    const parts = [part(MAX_PROMPT_ATTACHMENT_BYTES - 100)]
    expect(attachmentFits(50, parts, parts.length, none)).toBeTrue()
    expect(attachmentFits(200, parts, parts.length, none)).toBeFalse()
  })

  test("does not release pending budget when a request is rejected", () => {
    const parts = [part(MAX_PROMPT_ATTACHMENT_BYTES)]
    const budget = pending()
    expect(attachmentFits(10, parts, parts.length, budget)).toBeFalse()
    expect(budget).toEqual(pending())
  })
})
