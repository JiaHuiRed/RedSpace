import { expect, test } from "bun:test"
import { Global } from "@redcode-ai/core/global"
import { babyStore } from "@redcode-ai/ui/token-baby-store"
import { beginBabyTurn, noteBabyInput } from "@/session/token-baby"
import { tmpdir } from "../fixture/fixture"

test("Token Baby weights measured cache, deduplicates past the cap and omits unknown metrics", async () => {
  await using dir = await tmpdir()
  const old = Global.Path.state
  Global.Path.state = dir.path
  try {
    const store = babyStore(dir.path)
    store.change({ command: "adopt", revision: 0 }, Date.now() - 100)
    const begin = (id: string) => {
      noteBabyInput("main", id)
      const turn = beginBabyTurn("main", id, Date.now())
      if (!turn) throw new Error("Missing observer")
      return turn
    }
    const first = { input: 5, output: 4100, reasoning: 10, context: 30, cache: { read: 20, write: 5, covered: 30 } }
    const last = { input: 60, output: 101, reasoning: 9, context: 60, cache: { read: 0, write: 0, covered: 60 } }
    const turn = begin("one")
    turn.step(first, 100, "a")
    turn.step(last, 200, "b")
    turn.step(first, 100, "a")
    turn.step(last, 200, "b")
    turn.tool("bash", "completed", 1)
    turn.tool("edit", "error", 2)
    turn.finish({
      time: { created: 1, firstChunk: 1000, firstOutput: 1200, generationMs: 1500, toolMs: 3000, completed: 5001 },
      tokens: last,
    }, first)
    expect(store.read()).toMatchObject({
      warmth: 4000,
      last: { output: 4201, tools: 1, hit: 22.22, context: 60, limit: 200, total: 4140, tps: 73.3 },
    })

    const zero = begin("two")
    zero.step(last, 200)
    zero.finish({ time: { created: 1 }, tokens: last }, undefined)
    expect(store.read()?.last).toMatchObject({ output: 101, tools: 0, hit: 0, context: 60, limit: 200 })
    expect(store.read()?.last?.tps).toBeUndefined()

    const missing = begin("three")
    missing.step(last, 200)
    missing.step({ ...last, output: 0, context: undefined, cache: { read: 0, write: 0, covered: 0 } }, 0)
    missing.finish({ time: { created: 1, firstChunk: 2, completed: 2500 }, tokens: last }, undefined)
    expect(store.read()?.last).toStrictEqual({ activity: "chat", recovered: false, output: 101, tools: 0 })
  } finally {
    Global.Path.state = old
  }
})
