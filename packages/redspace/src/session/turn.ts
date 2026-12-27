import type { MessageV2 } from "./message-v2"
import type { MessageID, SessionID } from "./schema"

export type StopReason =
  | "completed"
  | "already_settled"
  | "incomplete"
  | "structured"
  | "permission"
  | "step_limit"
  | "compaction"
  | "empty_response"
  | "tool_failure"
  | "repeat_loop"
  | "content_filter"
  | "model_error"
  | "processor_stop"
  | "output_loss"
  | "tool_format"
  | "verification_failed"
  | "verification_blocked"
  | "no_progress"

export type Exit =
  | { sessionID: SessionID; messageID: MessageID; reason: StopReason }
  | { sessionID: SessionID; reason: "cancelled" | "runner_error" }

type NextReason = "steer" | "tools" | "response" | "compaction" | "recovery" | "verification_repair" | "verification_summary"
export const stop = (reason: StopReason) => ({ kind: "stop", reason }) as const
export const next = (reason: NextReason) => ({ kind: "continue", reason }) as const
export type Decision = ReturnType<typeof stop | typeof next>

export function delivery(input: {
  step: number
  exhaustedTools: boolean
  outputLoss: boolean
  delivered: boolean
}): StopReason {
  if (!input.step) return "already_settled"
  if (input.exhaustedTools) return "tool_format"
  if (input.outputLoss) return "output_loss"
  return input.delivered ? "completed" : "incomplete"
}

export function completed(reply: MessageV2.Assistant) {
  return (
    reply.finish === "stop" &&
    !!reply.time.completed &&
    !reply.error &&
    !reply.summary &&
    reply.structured === undefined
  )
}

export * as Turn from "./turn"
