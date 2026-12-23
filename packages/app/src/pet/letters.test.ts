import { expect, test } from "bun:test"
import { mailSubjects, type BabyLetter, type MailSubject, type WorkStamp } from "@redcode-ai/ui/token-baby"
import { letterText, titles } from "./letters"

const base: WorkStamp = { activity: "searching", recovered: false, output: 12567, tools: 3 }
const full = { ...base, tps: 12.5, hit: 67, total: 89012, context: 23456 }
const zero = { ...base, tps: 0, hit: 0, total: 0, context: 0, tools: 0, output: 0 }

function letters(stamp?: WorkStamp) {
  return mailSubjects.flatMap((subject) =>
    (["hug", "look", "joke"] as const).map((tone): BabyLetter => ({ subject, tone, bond: 60, stamp })),
  )
}

test("all 36 letters have distinct short prose even without a work stamp", () => {
  expect(new Set(Object.values(titles)).size).toBe(12)
  for (const stamp of [undefined, base, full, zero]) {
    const texts = letters(stamp).map(letterText)
    expect(new Set(texts).size).toBe(36)
    for (const text of texts) {
      expect(text).not.toMatch(/undefined|NaN|Infinity/)
      expect([2, 3, 4]).toContain(text.match(/[。？！]/g)?.length ?? 0)
      if (!stamp) expect(text).not.toMatch(/\d/)
      if (stamp === base) expect(text).not.toMatch(/命中率|解码速度|累计|上下文/)
    }
  }
})

test("each voice uses one relevant measurement, preserving zero and uncapped output", () => {
  for (const l of letters(full)) {
    const expected: Partial<Record<MailSubject, [string, string]>> = {
      pinwheel: ["12.5 Token/秒", "0 Token/秒"],
      lights: ["67%", "0%"],
      swing: ["89,012 Token", "0 Token"],
      draft: ["23,456 Token", "0 Token"],
      steps: ["3 次", "0 次"],
      picnic: ["3 次", "0 次"],
      bookmark: ["3 次", "0 次"],
    }
    const [value, empty] = expected[l.subject] ?? ["12,567 Token", "0 Token"]
    expect(letterText(l)).toContain(value)
    expect(letterText({ ...l, stamp: zero })).toContain(empty)
    expect(letterText(l).match(/\d[\d,.]*/g)).toHaveLength(1)
    if (l.subject === "hello") expect(letterText(l)).toContain("我把「明天」划掉，写「下次见面」")
    if (l.subject === "bell") expect(letterText(l)).toMatch(/Return.*回家/)
    if (l.subject === "star") {
      const retry = letterText({ ...l, stamp: { ...base, recovered: true } })
      expect(retry).toContain("编辑重试完成")
      expect(retry).not.toMatch(/测试通过|成功/)
    }
  }
})
