import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { adoptBaby, babyDisplay, babyStage, favorite, settleBaby, teachBaby, type BabyTurn } from "./token-baby"
import { babyStore } from "./token-baby-store"

const turn: BabyTurn = { activity: "coding", output: 6000, failed: false, recovered: false }
function temporary() {
  const path = mkdtempSync(join(tmpdir(), "redspace-bean-"))
  return {
    path,
    [Symbol.dispose]() {
      rmSync(path, { recursive: true, force: true })
    },
  }
}
test("eggs hatch on the exact boundary and break vote ties by recency", () => {
  let b = adoptBaby(1)
  for (const [output, stage] of [
    [3999, "暖蛋"],
    [1, "轻响"],
    [3999, "轻响"],
    [1, "裂开"],
    [3999, "裂开"],
    [1, "初相识"],
  ] as const) {
    b = settleBaby(b, { ...turn, output }, 2)
    expect(babyStage(b)).toBe(stage)
  }
  let c = adoptBaby(1)
  for (const activity of ["searching", "coding", "chat"] as const) c = settleBaby(c, { ...turn, activity }, 3)
  expect(c.word).toBe("chat")
  expect(c.born).toBe(3)
  expect(settleBaby(c, { ...turn, output: 0 }, 4)).toBe(c)
  expect(settleBaby(c, turn, 5).word).toBe("chat")
})

test("a calm star and a recovered edit are equivalent, permanent memories", () => {
  let b = adoptBaby(1)
  for (let i = 0; i < 3; i++) b = settleBaby(b, turn, 5)
  const retry = { ...turn, failed: true, recovered: true }
  expect(settleBaby(b, retry, 6).star).toBe("cross")
  for (let i = 0; i < 2; i++) b = settleBaby(b, turn, 7)
  expect(b.star).toBeNull()
  b = settleBaby(b, { ...turn, failed: true }, 8)
  expect(b.streak).toBe(0)
  for (let i = 0; i < 3; i++) b = settleBaby(b, turn, 9)
  expect(settleBaby(b, retry, 10).star).toBe("dot")
  for (const command of ["hug", "look", "hug", "look", "joke", "joke"] as const) {
    b = teachBaby(b, { revision: b.revision, command }, 10)!
    expect(() => teachBaby(b, { revision: b.revision, command }, 11)).toThrow()
    b = settleBaby(b, turn, 12)
    expect(babyDisplay(b)?.reply).toBe(command)
  }
  expect(b.firstLesson).toBe("hug")
  expect(b.recent).toHaveLength(5)
  expect(favorite(b)).toBe("joke")
})

test("two clients share one local receipt, pause and re-adoption reject stale turns", () => {
  using dir = temporary()
  const a = babyStore(dir.path),
    b = babyStore(dir.path)
  expect(a.read()).toBeNull()
  expect(a.exists()).toBeFalse()
  const original = a.change({ command: "adopt", revision: 0 }, 100)!
  a.settle("opaque-turn", 110, turn, 120)
  b.settle("opaque-turn", 110, turn, 125)
  expect(b.read()?.warmth).toBe(4000)
  expect(() => b.change({ command: "pause", revision: original.revision }, 130)).toThrow()
  const paused = a.change({ command: "pause", revision: a.read()!.revision }, 130)!
  expect(babyDisplay(paused)).toBeUndefined()
  b.settle("paused", 131, turn, 140)
  b.change({ command: "resume", revision: paused.revision }, 150)
  b.settle("late", 111, turn, 180)
  expect(a.read()?.warmth).toBe(4000)
  a.change({ command: "release", revision: a.read()!.revision }, 190)
  expect(b.read()).toBeNull()
  b.change({ command: "adopt", revision: 0 }, 200)
  b.settle("old", 180, turn, 210)
  expect(a.read()?.warmth).toBe(0)
  expect(readFileSync(join(dir.path, "token-baby.sqlite")).includes("opaque-turn")).toBeFalse()
})
test("trimming receipts cannot make the oldest turn count again", () => {
  using dir = temporary()
  const a = babyStore(dir.path)
  a.change({ command: "adopt", revision: 0 }, 10)
  for (let i = 0; i < 513; i++) a.settle(String(i), 20 + i, turn, 1000)
  expect(a.read()?.bond).toBe(510)
  a.settle("0", 20, turn, 1001)
  expect(a.read()?.bond).toBe(510)
})
test("a second client receives committed changes without polling", async () => {
  using dir = temporary()
  const a = babyStore(dir.path)
  const change = Promise.withResolvers<number>()
  const off = a.watch(() => change.resolve(a.read()?.warmth ?? -1), change.reject)
  try {
    const b = babyStore(dir.path)
    b.change({ command: "adopt", revision: 0 }, 10)
    b.settle("hello", 11, turn, 12)
    expect(await change.promise).toBe(4000)
  } finally {
    off()
  }
})
