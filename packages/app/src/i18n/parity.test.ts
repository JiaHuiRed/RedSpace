import { describe, expect, test } from "bun:test"
import { dict as en } from "./en"
import { dict as zh } from "./zh"
import { dict as uiEn } from "@redcode-ai/ui/i18n/en"
import { dict as uiZh } from "@redcode-ai/ui/i18n/zh"

type Dict = Record<string, unknown>

function flatten(obj: Dict, prefix = ""): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [key, value] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${key}` : key
    if (value && typeof value === "object") Object.assign(out, flatten(value as Dict, next))
    else out[next] = String(value)
  }
  return out
}

function diff(base: Dict, target: Dict) {
  const baseKeys = new Set(Object.keys(flatten(base)))
  const targetKeys = new Set(Object.keys(flatten(target)))
  return {
    missing: [...baseKeys].filter((key) => !targetKeys.has(key)),
    extra: [...targetKeys].filter((key) => !baseKeys.has(key)),
  }
}

describe("i18n parity", () => {
  test("app/zh has full key parity with en", () => {
    expect(diff(en, zh)).toEqual({ missing: [], extra: [] })
  })

  test("ui/zh has full key parity with en", () => {
    expect(diff(uiEn, uiZh)).toEqual({ missing: [], extra: [] })
  })
})
