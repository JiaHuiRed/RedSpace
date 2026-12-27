import { expect, test } from "bun:test"
import { isFreeModel, recentModelsFirst, recentProviderIDs, recordRecentModel } from "./model-picker"

const pick = (providerID: string, modelID: string) => ({ providerID, modelID })

test("only explicitly free built-in models get a free badge", () => {
  expect(isFreeModel("redcode", { input: 0 })).toBe(true)
  expect(isFreeModel("redcode", undefined)).toBe(false)
  expect(isFreeModel("openai", { input: 0 })).toBe(false)
})

test("selecting a sixth model evicts only that provider's oldest pick", () => {
  const a = pick("a", "shared")
  const history = ["shared", "2", "3", "4", "5", "6", "3"].reduce(
    (items, id) => recordRecentModel(items, pick("b", id)),
    [a],
  )
  expect(history).toEqual([...["3", "6", "5", "4", "2"].map((id) => pick("b", id)), a])
})

test("the current connected provider leads five distinct providers, ignoring disconnected history", () => {
  const connected = new Set(["a", "b", "c", "d", "e", "f"])
  const history = ["gone", "b", "b", "a", "c", "d", "e"].map((id) => pick(id, "shared"))
  expect(recentProviderIDs(history, connected, "f")).toEqual(["f", "b", "a", "c", "d"])
  expect(recentProviderIDs(history, connected, "gone")).toEqual(["b", "a", "c", "d", "e"])
})

test("only visible models from the browsed provider move up, without duplicating the current model", () => {
  const visible = ["original-first", "shared", "current", "recent"].map((id) => ({ id }))
  const history = ["hidden", "recent", "current", "recent"].map((id) => pick("a", id))
  history.unshift(pick("b", "shared"))
  const ordered = (provider: string) =>
    recentModelsFirst(visible, history, provider, pick("a", "current")).map((m) => m.id)
  expect(ordered("a")).toEqual(["current", "recent", "original-first", "shared"])
  expect(ordered("b")).toEqual(["shared", "original-first", "current", "recent"])
  expect(ordered("new")).toEqual(visible.map((m) => m.id))
})
