import { expect, test } from "bun:test"
import { actionDigest, verification, visualChange } from "../../src/computer-use/verification"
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

test("selection verification needs the matched range and the same unprotected focused Edit", () => {
  const field = { ...item, role: "Edit" }
  for (const key of ["Ctrl+A", "Shift+ArrowLeft", "Shift+ArrowRight"]) {
    const action = { kind: "key", key } as const
    expect(verification(action, field, field, "matched", true, false).outcome).toBe("verified")
    for (const sent of [true, "unchanged"] as const)
      expect(verification(action, field, field, sent, true, true).outcome).toBe("uncertain")
    for (const changed of [
      { id: "2" },
      { name: "Other" },
      { password: true },
      { enabled: false },
      { focused: false },
    ]) {
      const other = { ...field, ...changed }
      expect(verification(action, field, other, "matched", true, true).outcome).toBe("uncertain")
    }
    for (const bad of [
      item,
      undefined,
      { ...field, password: true },
      { ...field, enabled: false },
      { ...field, focused: false },
    ])
      expect(verification(action, bad, bad, "matched", true, true).outcome).toBe("uncertain")
  }
})

test("scroll retries follow the container rather than the child under the cursor", () => {
  const scroll = { kind: "scroll", ...point, delta: 1 } as const
  const a = { ...item, scrollID: "1/8" }
  const b = { ...a, id: "1/5", name: "Another row" }
  const key = actionDigest(scroll, a)
  expect(actionDigest({ ...scroll, x: scroll.x + 1 }, b)).toBe(key)
  expect(actionDigest({ ...scroll, delta: -1 }, b)).not.toBe(key)
  expect(actionDigest(scroll, { ...b, scrollID: "2/3" })).not.toBe(key)
})

test("a toggle alone cannot verify an alternate click and an explicit single cannot bypass the retry guard", () => {
  const click = { kind: "click", ...point } as const
  const before = { ...item, selected: false, checked: false }
  const after = { ...item, selected: true, checked: true }
  expect(actionDigest(click, before)).toBe(actionDigest({ ...click, variant: "single" }, before))
  for (const variant of ["double", "right"] as const) {
    const action = { ...click, variant }
    expect(actionDigest(action, before)).not.toBe(actionDigest(click, before))
    expect(verification(action, before, after, true, true, false).outcome).toBe("uncertain")
    expect(verification(action, before, after, true, false, true).outcome).toBe("uncertain")
    expect(verification(action, before, after, true, true, true).outcome).toBe("changed")
  }
})
