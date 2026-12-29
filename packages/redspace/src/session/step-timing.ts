import type { LLMEvent } from "@redcode-ai/llm"
import type { MessageV2 } from "./message-v2"

// One window per real outbound attempt. No payloads, per-token arrays or database writes.
export class OutputWindow {
  private first?: number
  private last?: number

  observe(type: string, delta: unknown) {
    if (type !== "text-delta" && type !== "reasoning-delta" && type !== "tool-input-delta") return
    if (typeof delta !== "string" || !delta.length) return
    this.last = performance.now()
    this.first ??= this.last
  }

  measure(started: number) {
    if (this.first === undefined || this.last === undefined || this.first < started) return
    const firstOutputMs = Math.round(this.first - started)
    const generationMs = Math.round(this.last - started) - firstOutputMs
    // A single buffered chunk has a first output but no observable generation rate.
    return { firstOutputMs, ...(generationMs > 0 && { generationMs }) }
  }
}

type Finish = Extract<LLMEvent, { type: "step-finish" }>
type Output = { firstOutput: number; generationMs?: number }

// The same finish object reaches the recorder and the processor. Do not guess a
// request by order, or read an eventually consistent, bounded flight history.
const outputs = new WeakMap<Finish, Output>()

export function linkOutput(event: Finish, measurement: Output) {
  outputs.set(event, measurement)
}

export function bookOutput(message: MessageV2.Assistant, event: Finish, generated: number) {
  if (!(generated > 0)) return
  const { time, tokens } = message
  const output = outputs.get(event)
  // Continuations accumulate tokens. A missing denominator in any contributing
  // request makes the combined rate unknown, even if a later request is timed.
  if (!tokens.output && !tokens.reasoning) {
    if (output) time.firstOutput = output.firstOutput
    if (output?.generationMs !== undefined) time.generationMs = output.generationMs
    return
  }
  if (time.generationMs === undefined || output?.generationMs === undefined) delete time.generationMs
  else time.generationMs += output.generationMs
}

// Count concurrent and nested local calls only once, from admission to return
// (including approvals). Background jobs stop occupying the step at launch receipt.
export class ToolClock {
  private active = 0
  private start = 0
  private elapsed = 0

  enter() {
    if (this.active++ === 0) this.start = performance.now()
    return () => {
      if (--this.active === 0) this.elapsed += performance.now() - this.start
    }
  }

  get ms() {
    if (!this.active) return Math.round(this.elapsed)
  }
}
