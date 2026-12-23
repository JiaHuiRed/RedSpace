import { expect, test } from "bun:test"
import { type BabyDisplay, firstWords, replies } from "@redcode-ai/ui/token-baby"
import { beatMs, chapters, createDuo, episodes, lines, poses, unlocked } from "./duo"

const noon = new Date(2026, 11, 23, 12).getTime()
const baby: BabyDisplay = {
  born: noon - 86400000,
  adopted: noon - 86400000,
  warmth: 12000,
  word: "chat",
  bond: 20,
  star: "cross",
}
const input = {
  baby,
  now: noon,
  scope: "one",
  busy: false,
  auto: true,
  coffee: false,
  idleMs: 25000,
  kind: "idle" as const,
}
test("32 scenes and the home special are playable with the original nine poses", () => {
  expect(chapters.map((name) => episodes.filter((e) => e.chapter === name).length)).toEqual([6, 6, 4, 4, 5, 8])
  expect(episodes).toHaveLength(33)
  expect(new Set(episodes.map((e) => e.id)).size).toBe(33)
  expect(poses).toHaveLength(9)
  expect(episodes[23].id).toBe("year")
  expect(episodes.slice(24, 32).every((e) => e.chapter === "赤豆邮局")).toBeTrue()
  expect(episodes[32]).toMatchObject({ id: "home", chapter: "纪念日", title: "我们家" })
  expect(lines(episodes[32], baby).at(-1)).toMatchObject({ who: "一起", line: "回来啦！" })
  for (const e of episodes) {
    expect(e.beats.length).toBeGreaterThanOrEqual(3)
    for (const beat of e.beats) expect(poses).toContain(beat.pose)
    if (e.id === "blanket") expect(e.beats.every((b) => !b.line)).toBeTrue()
    else expect(new Set(e.beats.map((b) => b.who))).toContain("赤豆")
    expect(unlocked(e, { ...baby, bond: 100 }, noon + 366 * 86400000)).toBeTrue()
  }
  const year = episodes.find((e) => e.id === "year")!
  expect(unlocked(year, baby, noon)).toBeFalse()
  expect(lines(year, baby)[1].line).toBe(firstWords.chat)
})
test("existing idle clock drives both actors and any work transition preempts a scene", () => {
  for (const kind of [
    "permission",
    "waiting",
    "error",
    "success",
    "coding",
    "tool",
    "thinking",
    "compacting",
    "unknown",
    "searching",
  ] as const) {
    const play = createDuo(() => 0)
    expect(play(input)).toBeUndefined()
    const now = noon + input.idleMs
    expect(play({ ...input, now })?.who).toBe("赤")
    expect(play({ ...input, now: now + beatMs })?.who).toBe("赤豆")
    expect(play({ ...input, now: now + beatMs + 1, kind })).toBeUndefined()
    expect(play({ ...input, now: now + beatMs + 2 })).toBeUndefined()
  }
})
test("work cues, idle switch, a manual request and the echo of a lesson are independent", () => {
  const play = createDuo(() => 0)
  play({ ...input, kind: "searching" })
  expect(play({ ...input, now: noon + 5001 })?.pose).toBe("book")
  expect(play({ ...input, scope: "two", now: noon + 6000 })).toBeUndefined()
  expect(play({ ...input, scope: "two", now: noon + 300000, auto: false })).toBeUndefined()
  expect(play({ ...input, scope: "two", now: noon + 300000, auto: false, manual: true })).toBeDefined()
  const second = createDuo(() => 0)
  second(input)
  const next = { ...input, baby: { ...baby, bond: 21, reply: "hug" as const } }
  second({ ...next, kind: "success" })
  expect(second({ ...next, now: noon + 5000 })?.who).toBe("赤")
  expect(second({ ...next, now: noon + 5000 + beatMs })?.line).toBe(replies.hug)
})
test("eggs cannot start a duo episode and three taps keep the small surprise", () => {
  const play = createDuo()
  const egg = { ...input, baby: { ...baby, born: 0, warmth: 0 } }
  expect(play(egg)).toBeUndefined()
  for (let i = 0; i < 2; i++) expect(play({ ...egg, manual: true })?.line).toBe("叩。")
  expect(play({ ...egg, manual: true })?.line).toContain("211")
  expect(play({ ...egg, baby: undefined })).toBeUndefined()
})

test("all scenes are available on the clean route, even without a red cross", () => {
  const dot = { ...baby, bond: 100, star: "dot" as const }
  const retry = episodes.find((e) => e.id === "retry")!
  for (const e of episodes) expect(unlocked(e, dot, noon + 366 * 86400000)).toBeTrue()
  expect(unlocked(retry, { ...baby, star: null }, noon)).toBeFalse()
  expect(lines(retry, dot)[1].line).toContain("句号")
})

test("milestones survive work and idle cooldowns without interrupting a pending permission", () => {
  const play = createDuo(() => 0)
  const fresh = { ...baby, bond: 2, star: null }
  play({ ...input, baby: fresh })
  play({ ...input, baby: { ...fresh, bond: 3, star: "dot" }, kind: "success", now: noon + 100 })
  play({ ...input, baby: { ...fresh, bond: 4, star: "dot" }, kind: "permission", now: noon + 500 })
  const after = { ...input, baby: { ...baby, bond: 4, star: "dot" as const } }
  expect(play({ ...after, now: noon + 700 })).toBeUndefined()
  expect(play({ ...after, now: noon + 26000 })?.line).toBe("姐姐。")
  expect(play({ ...after, now: noon + 46000 })).toBeUndefined()
  expect(play({ ...after, now: noon + 112000 })?.line).toContain("小圆点")
})

test("help precedes post at eight; both wait for idle and run only once", () => {
  const play = createDuo(() => 0)
  play({ ...input, baby: { ...baby, bond: 7 } })
  const next = { ...input, baby: { ...baby, bond: 8 } }
  expect(play({ ...next, now: noon + 25000, auto: false })).toBeUndefined()
  expect(play({ ...next, now: noon + 26000 })?.line).toBe("你把书签放好了？")
  expect(play({ ...next, now: noon + 40000 })).toBeUndefined()
  expect(play({ ...next, now: noon + 110000 })).toBeUndefined()
  expect(play({ ...next, now: noon + 111000 })?.line).toBe("姐姐，怎么寄信呀？")
  expect(play({ ...next, now: noon + 131000 })).toBeUndefined()
  expect(play({ ...next, now: noon + 196000 })?.line).toBe("这里能按吗？")
})

test("new milestones unlock for replay on crossing, behind the actual anniversary", () => {
  const play = createDuo(() => 0)
  const adopted = new Date(2025, 11, 23, 12).getTime()
  play({ ...input, baby: { ...baby, adopted, bond: 15 } })
  const next = { ...input, baby: { ...baby, adopted, bond: 100 }, manual: true }
  expect(play(next)?.line).toBe("还记得你第一次说的话吗？")
  const milestones = { post: 8, return: 16, garden: 30, secret: 60, home: 100 }
  for (const [id, bond] of Object.entries(milestones)) {
    const e = episodes.find((e) => e.id === id)!
    expect(unlocked(e, { ...baby, bond: bond - 1 }, noon)).toBeFalse()
    expect(unlocked(e, { ...baby, bond }, noon)).toBeTrue()
    if (bond > 15) expect(play(next)).toEqual(e.beats[0])
  }
  expect(play(next)?.line).toBe("这里能按吗？")
})

test("ordinary rotation at full bond includes four postal stories but never milestones", () => {
  const play = createDuo(() => 0)
  const next = { ...input, baby: { ...baby, bond: 100 }, manual: true }
  const ordinary = episodes.filter(
    (e) => e.chapter !== "纪念日" && !["blanket", "post", "return", "garden", "secret"].includes(e.id),
  )
  for (const e of ordinary) expect(play(next)).toEqual(lines(e, next.baby)[0])
  expect(play(next)).toEqual(ordinary[0].beats[0])
})

test("a fresh work receipt becomes a two-person debrief, but gives way to the next task", () => {
  const play = createDuo(() => 0)
  const last = { activity: "searching" as const, recovered: false, tools: 3, output: 820, context: 90600, limit: 100000, tps: 73.3, hit: 0, total: 284000 }
  play(input)
  const next = { ...input, baby: { ...baby, bond: 21, last } }
  play({ ...next, kind: "success" })
  expect(play({ ...next, now: noon + 5001, auto: false })).toBeUndefined()
  const opening = play({ ...next, now: noon + 5002 })
  expect(opening?.who).toBe("赤")
  expect(opening?.line).toContain("91%")
  expect(play({ ...next, now: noon + 5002 + beatMs })?.who).toBe("赤豆")
  expect(play({ ...next, now: noon + 5003 + beatMs, kind: "permission", report: true })).toBeUndefined()
  const review = () => play({ ...next, now: noon + 10000, auto: false, report: true })?.line
  const facts = Array.from({ length: 5 }, review).join(" ")
  for (const metric of ["91%", "73.3", "命中 0%", "284,000", "3 次"]) expect(facts).toContain(metric)
  expect(play({ ...next, kind: "thinking" })).toBeUndefined()
  const short = { ...last, tps: undefined, hit: undefined, context: undefined, total: undefined }
  expect(play({ ...next, scope: "other", baby: { ...baby, last: short }, report: true })?.line).toContain("3 次")
})
