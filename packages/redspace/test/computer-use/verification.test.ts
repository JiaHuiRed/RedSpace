import { expect, test } from "bun:test"
import { verification, visualChange } from "../../src/computer-use/verification"
import type { ControlEvidence } from "../../src/computer-use/window-watch"

const item: ControlEvidence = { id: "1", role: "Button", name: "Next", focused: true, enabled: true, password: false }
const point = { x: 0, y: 0, width: 3, height: 3 }

test("visual assessment ignores small noise and treats missing or malformed data as unknown", () => {
  const original = Buffer.alloc(3072).toString("base64")
  expect(visualChange(undefined, original)).toBeUndefined()
  expect(visualChange(original, "!".repeat(4096))).toBeUndefined()
  expect(visualChange(original, Buffer.alloc(3072, 10).toString("base64"))).toBe(false)
  const pixels = Buffer.alloc(3072)
  pixels.fill(255, 0, 9)
  expect(visualChange(original, pixels.toString("base64"))).toBe(false)
  pixels.fill(255, 9, 12)
  expect(visualChange(original, pixels.toString("base64"))).toBe(true)
})

test("postconditions require corresponding control identity, scroll direction or focus", () => {
  const scroll = { kind: "scroll" as const, ...point, delta: 1 }
  const before = { ...item, scrollID: "10", scrollPercent: 50 }
  for (const after of [
    { ...before, scrollID: "20", scrollPercent: 100 },
    { ...before, scrollPercent: 30 },
    before,
    undefined,
  ])
    expect(verification(scroll, before, after, true, true, true).outcome).toBe("changed")
  const click = { kind: "click" as const, ...point }
  const prior = { ...item, selected: false }
  const selected = { ...prior, selected: true }
  expect(verification(click, prior, selected, true, true, false).outcome).toBe("verified")
  expect(verification(click, prior, { ...selected, id: "2" }, true, true, true).outcome).toBe("changed")
  const next = { ...item, id: "3" }
  expect(verification({ kind: "key", key: "Tab" }, item, next, true, true, false).outcome).toBe("verified")
  expect(verification({ kind: "key", key: "Enter" }, item, next, true, true, true).outcome).toBe("changed")
})
