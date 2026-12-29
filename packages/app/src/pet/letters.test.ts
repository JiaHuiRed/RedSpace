import { expect, test } from "bun:test"
import { mailSubjects, type MailSubject, type WorkStamp } from "@redcode-ai/ui/token-baby"
import { letterText } from "./letters"
import { workFacts } from "./work-report"

const base: WorkStamp = { activity: "searching", recovered: false, output: 12567, tools: 3 }
const full = { ...base, tps: 12.5, hit: 67, total: 89012, context: 23456 }
const zero = { ...base, tps: 0, hit: 0, total: 0, context: 0 }

function text(subject: MailSubject, stamp: WorkStamp) {
  return letterText({ subject, tone: "hug", bond: 60, stamp })
}

test("unstamped letters keep distinct voices without inventing work measurements", () => {
  const tones = ["hug", "look", "joke"] as const
  for (const subject of mailSubjects) {
    const voices = tones.map((tone) => letterText({ subject, tone, bond: 60 }))
    expect(new Set(voices).size).toBe(tones.length)
    expect(voices.join(" ")).not.toMatch(/undefined|NaN|Infinity|\d\s*(?:%|Token)/)
  }
})

test("unversioned speed stamps do not promise a specific timing window", () => {
  for (const tone of ["hug", "look", "joke"] as const) {
    const speed = workFacts(full, tone).find((fact) => fact.key === "tps")
    expect(speed?.value).toBe("12.5 TPS")
    expect([speed?.label, speed?.chi, speed?.bean, text("pinwheel", full)].join(" ")).not.toMatch(/解码|生成|首个分片|第一个字|整步/)
  }
  expect(workFacts(base).some((fact) => fact.key === "tps")).toBe(false)
})

test("missing measurements fall back to uncapped output, reported zero stays zero", () => {
  for (const [subject, value, empty] of [
    ["pinwheel", "12.5 Token/秒", "0 Token/秒"],
    ["lights", "67%", "0%"],
    ["swing", "89,012 Token", "0 Token"],
    ["draft", "23,456 Token", "0 Token"],
  ] as const) {
    expect(text(subject, full)).toContain(value)
    expect(text(subject, zero)).toContain(empty)
    expect(text(subject, base)).toContain("12,567 Token")
  }
  for (const subject of ["steps", "picnic", "bookmark"] as const) expect(text(subject, base)).toContain("3 次")
  const retry = text("star", { ...base, recovered: true })
  expect(retry).toContain("3 次")
  expect(retry).not.toMatch(/测试通过|成功/)
})
