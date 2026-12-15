import type { ToolPart } from "@redcode-ai/sdk/v2/client"

type Timing = { id: string; index: number; start: number; end: number; spans?: unknown }

function timing(part: ToolPart): Timing | undefined {
  if (part.state.status !== "completed") return
  const value = part.state.metadata?.redspaceBatch
  if (!value || typeof value !== "object") return
  const { id, index, start, end, spans } = value as Record<string, unknown>
  if (typeof id !== "string" || !id || id.length > 64) return
  if (!offset(index) || !offset(start) || !offset(end) || end < start) return
  return { id, index, start, end, spans }
}

function offset(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0
}

export function toolBatchID(part: ToolPart) {
  return timing(part)?.id
}

// Timings are local monotonic offsets. Only compare within one actual batch.
// The wall span includes approval waits. The overlap estimate omits them.
export function groupTiming(parts: readonly ToolPart[]) {
  if (parts.length < 2) return
  const first = timing(parts[0])
  if (!first) return
  let end = first.end
  const spans: [number, number][] = []
  let complete = true
  for (const [i, part] of parts.entries()) {
    const item = timing(part)
    if (!item || item.id !== first.id || item.index !== first.index + i || item.start < first.start) return
    end = Math.max(end, item.end)
    if (!Array.isArray(item.spans) || item.spans.length > 16) {
      complete = false
      continue
    }
    let last = item.start
    for (const span of item.spans) {
      if (!Array.isArray(span) || span.length !== 2 || !span.every(Number.isSafeInteger)) return
      if (span[0] < last || span[1] < span[0] || span[1] > item.end) return
      spans.push([span[0], span[1]])
      last = span[1]
    }
  }
  let through = 0
  let overlap = 0
  for (const [start, stop] of spans.sort((a, b) => a[0] - b[0])) {
    overlap += Math.max(0, Math.min(stop, through) - start)
    through = Math.max(stop, through)
  }
  return { elapsed: end - first.start, saved: complete && overlap > 0 ? overlap : undefined }
}
