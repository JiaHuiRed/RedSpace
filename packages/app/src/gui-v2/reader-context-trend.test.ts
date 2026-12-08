import { expect, test } from "bun:test"
import type { SessionFeedRow } from "./session-feed"
import { readerContextSamples } from "./reader-context-trend"

function request(turn: string, context?: number, summary?: boolean): SessionFeedRow {
  return { info: { role: "assistant", parentID: turn, tokens: { context }, summary }, parts: [] } as unknown as SessionFeedRow
}

function compaction(tokens_after?: number): SessionFeedRow {
  return { info: { role: "user" }, parts: [{ type: "compaction", tokens_after }] } as unknown as SessionFeedRow
}

test("uses the last measured request per turn and caps visible history at seven", () => {
  const rows = Array.from({ length: 9 }, (_, i) => request("turn-" + i, 1000 * (i + 1)))
  rows.push(request("turn-8", 9900), request("turn-8"), request("turn-9", 0))
  const trend = readerContextSamples(rows)
  expect(trend.map((point) => point.turn)).toEqual(rows.slice(2, 9).map((_, i) => "turn-" + (i + 2)))
  expect(trend.at(-1)?.tokens).toBe(9900)
})

test("marks only the real turn after completed compaction; its estimate and summary do not become bars", () => {
  const rows = [
    request("before", 390000),
    compaction(),
    request("next", 398000),
    compaction(220000),
    request("summary", 400000, true),
    request("after", 221000),
    request("after", 223000),
    compaction(190000),
  ]
  expect(readerContextSamples(rows)).toEqual([
    { turn: "before", tokens: 390000, compacted: false },
    { turn: "next", tokens: 398000, compacted: false },
    { turn: "after", tokens: 223000, compacted: true },
  ])
})
