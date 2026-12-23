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
test("each of 24 scenes is a playable sequence, including a silent night and an anniversary callback", () => {
  expect(chapters.map((name) => episodes.filter((e) => e.chapter === name).length)).toEqual([6, 6, 4, 4, 4])
  expect(new Set(episodes.map((e) => e.id)).size).toBe(24)
  for (const e of episodes) {
    expect(e.beats.length).toBeGreaterThanOrEqual(3)
    for (const beat of e.beats) expect(poses).toContain(beat.pose)
    if (e.id === "blanket") expect(e.beats.every((b) => !b.line)).toBeTrue()
    else expect(new Set(e.beats.map((b) => b.who))).toContain("赤豆")
    expect(unlocked(e, baby, noon + 366 * 86400000)).toBeTrue()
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
  const dot = { ...baby, star: "dot" as const }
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
