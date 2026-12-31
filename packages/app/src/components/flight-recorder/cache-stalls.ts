import type { FlightRecorderGlobalRow as Row } from "@redcode-ai/sdk/v2/client"
import { flightRecorderCacheRatio } from "./flight-recorder-ui"

function sample(row: Row) {
  const data = row.diagnostics
  const capture = data?.capture
  if (
    !row.id || !row.sessionID || !row.modelID || !row.providerID || row.summary ||
    row.outcome !== "completed" || data?.attempt !== "initial" || capture?.status !== "captured" ||
    capture.compacted || capture.compression || row.prefix?.compressed ||
    row.prefix?.history !== capture.history.change ||
    flightRecorderCacheRatio(row) === undefined || !row.cacheRead || row.input === undefined ||
    !Number.isSafeInteger(row.input) || !Number.isSafeInteger(row.cacheRead) ||
    !Number.isSafeInteger(capture.history.count) || capture.history.count < 1
  ) return
  return { row, capture, runtime: data.runtime, input: row.input, read: row.cacheRead }
}

type Sample = NonNullable<ReturnType<typeof sample>>

function difference(previous: Sample, current: Sample) {
  const { row, capture } = current
  const before = previous.capture.history.count
  const { change, count, countDelta, firstDifference: index } = capture.history
  if (
    capture.previousRequestID !== previous.row.id || row.time <= previous.row.time ||
    row.modelID !== previous.row.modelID || row.providerID !== previous.row.providerID ||
    current.runtime !== previous.runtime || current.read !== previous.read || current.input <= previous.input ||
    count < before || (countDelta !== undefined && countDelta !== count - before) ||
    index === undefined || !Number.isSafeInteger(index) || index < 0
  ) return
  if (change === "append" && count > before && index === before) return { kind: "append", row, index } as const
  if (change !== "rewrite" || index >= before) return
  if (index < before - 1) return { kind: "earlier", row, index } as const
  // Dynamic tail is assembly evidence on the *previous* send, not proof of which notice changed.
  const bytes = previous.row.diagnostics?.assembly?.dynamicTailBytes
  if (bytes && bytes > 0 && Number.isSafeInteger(bytes)) return { kind: "notice", row, index, bytes } as const
  return { kind: "last", row, index } as const
}

type Difference = NonNullable<ReturnType<typeof difference>>
type Run = {
  start: Sample
  end: Sample
  count: number
  examples: Map<Difference["kind"], Difference & { times: number }>
}

// Rows are newest first, interleaved across sessions. Never skip an ineligible send in the same session.
export function cacheStalls(rows: readonly Row[]) {
  const sessions = new Map<string, Run>()
  const stalls = new Map<string, Run>()
  for (const row of rows.toReversed()) {
    const current = sample(row)
    if (!current) {
      sessions.delete(row.sessionID)
      continue
    }
    const run = sessions.get(row.sessionID)
    const diff = run && difference(run.end, current)
    if (!run || !diff) {
      sessions.set(row.sessionID, { start: current, end: current, count: 1, examples: new Map() })
      continue
    }
    stalls.delete(run.end.row.id)
    run.end = current
    run.count++
    run.examples.set(diff.kind, { ...diff, times: (run.examples.get(diff.kind)?.times ?? 0) + 1 })
    // Require two consecutive comparisons. Show each run once, at its newest request.
    if (run.count >= 3) stalls.set(row.id, run)
  }
  return stalls
}
