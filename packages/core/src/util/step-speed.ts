type Step = {
  time: {
    created: number
    firstChunk?: number
    firstOutput?: number
    firstText?: number
    generationMs?: number
    toolMs?: number
    completed?: number
  }
  tokens: { output: number; reasoning: number }
  summary?: boolean
  error?: unknown
}

export type StepSpeed = {
  firstEventMs?: number
  firstOutputMs?: number
  firstTextMs?: number
  generationMs?: number
  generationRate?: number
  toolMs?: number
  stepMs: number
  stepRate: number
}

/** Tokens per second, including reasoning. Missing measurements are not zero. */
function tokenRate(tokens: number, ms: number | undefined) {
  if (!Number.isFinite(tokens) || tokens <= 0 || ms === undefined || !Number.isFinite(ms) || ms <= 0) return
  return Math.round((tokens / ms) * 10_000) / 10
}

// A buffered response can arrive as many deltas in a few milliseconds. Keep
// the observed interval for diagnostics, but don't extrapolate a burst to TPS.
function generationRate(tokens: number, ms: number | undefined) {
  if (ms !== undefined && ms >= 500) return tokenRate(tokens, ms)
}

// A flight row already includes reasoning in output. Do not mix attempts.
export function requestGenerationRate(row: {
  outcome: string
  output?: number
  diagnostics?: { generationMs?: number }
}) {
  if (row.outcome !== "completed" || row.output === undefined) return
  return generationRate(row.output, row.diagnostics?.generationMs)
}

export function latestStepSpeed(messages: ReadonlyArray<({ role: "assistant" } & Step) | { role: "user" }>) {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message?.role !== "assistant") continue
    const speed = stepSpeed(message)
    if (speed) return speed
  }
}

// All fields belong to the same completed step. In particular, neither a protocol
// event nor local tool completion is a substitute for a model output boundary.
export function stepSpeed(message: Step): StepSpeed | undefined {
  const { time, tokens } = message
  if (message.summary || message.error || time.completed === undefined) return
  const stepMs = time.completed - time.created
  const generated = tokens.output + tokens.reasoning
  const stepRate = tokenRate(generated, stepMs)
  if (stepRate === undefined) return
  const elapsed = (at?: number) => at !== undefined && at >= time.created && at - time.created <= stepMs
    ? at - time.created
    : undefined
  const firstOutputMs = elapsed(time.firstOutput)
  const generationMs = time.generationMs !== undefined && time.generationMs > 0 &&
    time.generationMs <= stepMs - (firstOutputMs ?? 0) ? time.generationMs : undefined
  return {
    firstEventMs: elapsed(time.firstChunk),
    firstOutputMs,
    firstTextMs: elapsed(time.firstText),
    generationMs,
    generationRate: generationRate(generated, generationMs),
    toolMs: time.toolMs !== undefined && time.toolMs >= 0 && time.toolMs <= stepMs ? time.toolMs : undefined,
    stepMs,
    stepRate,
  }
}
