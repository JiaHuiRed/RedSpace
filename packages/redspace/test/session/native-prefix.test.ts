import { test, expect } from "bun:test"
import { check } from "../../src/session/native-preflight"
import { MessageID } from "../../src/session/schema"
import { Token } from "../../src/util/token"
import type { Provider } from "../../src/provider/provider"

const anchor = { id: MessageID.ascending(), step: 395000, completed: true, context: 395000, prefixTokens: 200, legacy: false }
const input = {
  model: {} as Provider.Model, messages: [{ role: "assistant" as const, content: "ok" }, { role: "user" as const, content: "继续" }],
  covered: 1, system: [], tools: {}, limit: 400000, anchor,
}
test("budget changes by the prefix delta once, including after cold resume", () => {
  const normal = check({ ...input, prefixTokens: 200 })
  const delta = Token.estimate("x".repeat(24576))
  const expanded = check({ ...input, anchor: JSON.parse(JSON.stringify(anchor)), prefixTokens: 200 + delta })
  expect(normal.count).toBeLessThan(input.limit)
  expect(expanded.count).toBeGreaterThan(input.limit)
  expect(expanded.count - normal.count).toBe(delta)
  expect(check({ ...input, prefixTokens: 100 }).count).toBe(normal.count - 100)
  expect(check({ ...input, anchor: { ...anchor, prefixTokens: 200 + delta }, prefixTokens: 200 + delta }).count).toBe(normal.count)
})
test("invalid projection or missing measurement never subtracts an unrelated prefix", () => {
  const full = check({ ...input, anchor: undefined, prefixTokens: 100 })
  expect(check({ ...input, covered: 20, prefixTokens: 100 })).toEqual(full)
  expect(check({ ...input, anchor: { ...anchor, prefixTokens: undefined }, prefixTokens: 400001 }).count).toBeGreaterThan(400000)
})
