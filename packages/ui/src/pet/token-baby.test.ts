import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { adoptBaby, babyDisplay, babyStage, favorite, isBaby, isBabyAction, keepsakes, mailSubjects, settleBaby, teachBaby, type BabyTurn } from "./token-baby"
import { babyStore } from "./token-baby-store"

const turn: BabyTurn = { activity: "coding", output: 6000, failed: false, recovered: false }
const report = { output: 6025, tools: 5, context: 8000, limit: 10000, hit: 0, tps: 21.8, total: 48000 }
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
test("the 513th receipt evicts the oldest turn and replay cannot count it again", () => {
  using dir = temporary()
  const a = babyStore(dir.path)
  a.change({ command: "adopt", revision: 0 }, 10)
  let baby = a.settle("oldest", 20, turn, 1000)!
  const db = new DatabaseSync(join(dir.path, "token-baby.sqlite"))
  try {
    // Batch only the intervening turns. The oldest ID and both boundary
    // writes use the store so a replay has to pass its real deduplication.
    db.exec("BEGIN")
    const insert = db.prepare("INSERT INTO receipts (id, started) VALUES (?, ?)")
    for (let i = 1; i < 511; i++) {
      insert.run(`filler-${i}`, 20 + i)
      baby = settleBaby(baby, turn, 1000)
    }
    db.prepare("UPDATE baby SET state = ? WHERE id = 1").run(JSON.stringify(baby))
    db.exec("COMMIT")

    const ledger = db.prepare("SELECT (SELECT count(*) FROM receipts) AS total, cutoff FROM baby WHERE id = 1")
    a.settle("512", 531, turn, 1000)
    expect(ledger.get()).toEqual({ total: 512, cutoff: 0 })
    a.settle("513", 532, turn, 1000)
    expect(ledger.get()).toEqual({ total: 512, cutoff: 20 })
    expect(a.read()?.bond).toBe(510)
    a.settle("oldest", 20, turn, 1001)
    expect(a.read()?.bond).toBe(510)
  } finally {
    db.close()
  }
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

test("a v2 pet keeps its progress and the first unread letter freezes the actual work and teaching", () => {
  const old = { ...adoptBaby(1), born: 2, warmth: 12000, bond: 7, star: "dot" as const }
  expect(isBaby(old)).toBeTrue()
  const taught = teachBaby(old, { command: "look", revision: old.revision }, 3)!
  let b = settleBaby(taught, { ...turn, report }, 4)
  const envelope = b.post?.inbox
  expect(envelope).toMatchObject({ subject: "hello", tone: "look", bond: 8, stamp: { ...report, activity: "coding" } })
  expect(babyDisplay(b)?.last).toEqual(envelope?.stamp)
  expect(babyDisplay(b)).not.toHaveProperty("post")
  expect(() => teachBaby(b, { command: "bell", revision: b.revision }, 4)).toThrow()
  b = teachBaby(b, { command: "hug", revision: b.revision }, 5)!
  for (let i = 0; i < 12; i++) b = settleBaby(b, { ...turn, report: { output: 1, tools: 0 } }, 6)
  expect(b.last?.hit).toBeUndefined()
  expect(b.post?.inbox).toEqual(envelope)
  const read = teachBaby(b, { command: "open", revision: b.revision }, 7)!
  expect(read.post?.album).toEqual([envelope!])
  expect(read.bond).toBe(b.bond)
  expect(() => teachBaby(read, { command: "open", revision: b.revision }, 8)).toThrow()
  expect(() => teachBaby(read, { command: "open", revision: read.revision }, 8)).toThrow()
  expect(settleBaby(read, { ...turn, output: 0 }, 9)).toBe(read)
  expect(settleBaby(read, turn, 10).post?.inbox).toMatchObject({ subject: "bell", tone: "hug" })
})

test("ordinary chat can collect all six decorations; rotating post never replaces the originals", () => {
  let b = { ...adoptBaby(1), born: 2, warmth: 12000 }
  const chat = { ...turn, activity: "chat" as const, report: { output: 6000, tools: 0 } }
  const arrivals: number[] = []
  for (let i = 0; i < 400; i++) {
    b = settleBaby(b, chat, 3)
    if (!b.post?.inbox) continue
    arrivals.push(b.bond)
    b = teachBaby(b, { command: "open", revision: b.revision }, 4)!
  }
  expect(arrivals.slice(0, 2)).toEqual([8, 16])
  expect(arrivals.some((n) => n > 300)).toBeTrue()
  expect(arrivals.every((n, i) => !i || (n - arrivals[i - 1] >= 8 && n - arrivals[i - 1] <= 12))).toBeTrue()
  const album = b.post!.album
  expect(album[0].bond).toBe(8)
  expect(album[1].subject).toBe("bell")
  expect(album[2].subject).toBe("bottle")
  expect(album.find((l) => l.subject === "secret")!.bond).toBeGreaterThanOrEqual(60)
  expect(album.map((l) => l.subject).sort()).toEqual([...mailSubjects].sort())
  for (const command of keepsakes) b = teachBaby(b, { command, revision: b.revision }, 5)!
  expect(b.post?.placed).toEqual([...keepsakes])
  expect(isBaby(JSON.parse(JSON.stringify(b)))).toBeTrue()
  b = teachBaby(b, { command: "bell", revision: b.revision }, 6)!
  expect(b.post?.placed).not.toContain("bell")
  const paused = teachBaby(b, { command: "pause", revision: b.revision }, 7)!
  expect(() => teachBaby(paused, { command: "bell", revision: paused.revision }, 8)).toThrow()
  expect(isBabyAction({ command: "upload", revision: 1 })).toBeFalse()
  expect(isBaby({ ...b, last: { ...b.last, hit: 101 } })).toBeFalse()
  expect(isBaby({ ...b, post: { ...b.post, placed: ["missing"] } })).toBeFalse()
})

test("night mail works offline and keeps the first successful task separate from ordinary mail", () => {
  using dir = temporary()
  const store = babyStore(dir.path)
  store.change({ command: "adopt", revision: 0 }, 1)
  for (let i = 2; i <= 12; i++) store.settle(String(i), i, turn, 13)
  const act = (command: "lamp" | "morning") => store.change({ command, revision: store.read()!.revision }, 14)!
  const { bond, post } = act("lamp")
  expect(act("morning")).toMatchObject({ bond, night: { album: [{ wish: "lamp" }] } })
  act("lamp")
  store.settle("failed", 15, { ...turn, failed: true }, 16)
  store.settle("first", 17, { ...turn, activity: "chat" }, 18)
  store.settle("later", 19, turn, 20)
  expect(act("morning")).toMatchObject({ post, night: { album: [{ wish: "lamp", via: "chat" }, { wish: "lamp" }] } })
})

test("two clients see one stamped settlement, a stale open cannot consume another letter", () => {
  using dir = temporary()
  const a = babyStore(dir.path)
  const b = babyStore(dir.path)
  a.change({ command: "adopt", revision: 0 }, 100)
  for (let i = 1; i <= 11; i++) a.settle(`job-${i}`, i + 100, { ...turn, report }, 130)
  const unread = b.read()!
  expect(unread.post?.inbox?.stamp?.hit).toBe(0)
  b.settle("job-11", 111, turn, 132)
  a.change({ command: "open", revision: unread.revision }, 133)
  expect(() => b.change({ command: "open", revision: unread.revision }, 134)).toThrow()
  expect(b.read()?.post?.album).toEqual([unread.post!.inbox!])
  a.change({ command: "release", revision: a.read()!.revision }, 135)
  expect(b.change({ command: "adopt", revision: 0 }, 136)?.post).toBeUndefined()
})

test("detaching hides the pet without stopping an in-flight settlement, resetting the profile or claiming mail", () => {
  using dir = temporary()
  const store = babyStore(dir.path)
  const change = (command: "adopt" | "detach" | "attach" | "pause" | "resume" | "release" | "open", now: number) =>
    store.change({ command, revision: store.read()?.revision ?? 0 }, now)
  const egg = change("adopt", 10)!
  expect(babyDisplay(egg)).toBeDefined()
  const separate = change("detach", 13)!
  expect(babyDisplay(separate)).toBeUndefined()
  expect(isBaby({ ...separate, detached: "yes" })).toBe(false)
  expect(separate.since).toBe(egg.since)
  expect(() => store.change({ command: "attach", revision: egg.revision }, 14)).toThrow()
  for (let i = 0; i < 11; i++) store.settle("turn-" + i, 12 + i, { ...turn, report }, 15 + i)
  const grown = store.read()!
  expect(grown.bond).toBe(8)
  expect(grown.post?.inbox?.subject).toBe("hello")
  expect(babyDisplay(grown)).toBeUndefined()
  expect(change("open", 31)?.post?.album).toHaveLength(1)
  change("pause", 32)
  expect(babyDisplay(change("attach", 33))).toBeUndefined()
  const back = change("resume", 34)!
  expect(babyDisplay(back)?.adopted).toBe(egg.adopted)
  expect(back.bond).toBe(8)
  expect(back.last).toEqual(grown.last)
  change("detach", 35)
  change("release", 36)
  expect(babyDisplay(change("adopt", 37))).toBeDefined()
})
