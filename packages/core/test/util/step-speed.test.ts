import { expect, test } from "bun:test"
import { stepSpeed } from "@redcode-ai/core/util/step-speed"

const tokens = { output: 60, reasoning: 40 }
const time = { created: 1000, firstChunk: 1100, firstOutput: 1250, firstText: 1500, generationMs: 500, toolMs: 1200, completed: 3000 }

test("model throughput is independent of tool and cleanup latency", () => {
  expect(stepSpeed({ tokens, time })).toEqual({
    firstEventMs: 100, firstOutputMs: 250, firstTextMs: 500,
    generationMs: 500, generationRate: 200, toolMs: 1200, stepMs: 2000, stepRate: 50,
  })
  const later = stepSpeed({ tokens, time: { ...time, completed: 11000, toolMs: 9200 } })
  expect(later?.generationRate).toBe(200)
  expect(later?.stepRate).toBe(10)
})

test("legacy protocol events are neither output nor visible text", () => {
  const old = stepSpeed({ tokens, time: { created: 0, firstChunk: 0, completed: 1500 } })
  expect(old?.stepRate).toBe(66.7)
  expect(old?.firstEventMs).toBe(0)
  expect(old?.firstOutputMs).toBeUndefined()
  expect(old?.firstTextMs).toBeUndefined()
  expect(old?.generationRate).toBeUndefined()
  expect(old?.toolMs).toBeUndefined()
})

test("invalid windows cannot give a speed; zero tool time is a real measurement", () => {
  expect(stepSpeed({ tokens, time: { ...time, generationMs: 0, toolMs: 0 } })).toMatchObject({ toolMs: 0 })
  for (const generationMs of [0, -1, 1800, NaN]) {
    expect(stepSpeed({ tokens, time: { ...time, generationMs } })?.generationRate).toBeUndefined()
  }
  expect(stepSpeed({ tokens, time: { ...time, firstText: 3200 } })?.firstTextMs).toBeUndefined()
  expect(stepSpeed({ tokens, time: { created: 1 } })).toBeUndefined()
  expect(stepSpeed({ tokens, time: { created: 1, completed: 1 } })).toBeUndefined()
  expect(stepSpeed({ tokens, time, summary: true })).toBeUndefined()
  expect(stepSpeed({ tokens, time, error: {} })).toBeUndefined()
  expect(stepSpeed({ tokens: { output: 0, reasoning: 0 }, time })).toBeUndefined()
})
