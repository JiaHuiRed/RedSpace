import { Schema } from "effect"
import { isRecord } from "@/util/record"
import type { MessageV2 } from "./message-v2"

// The SDK can repair the tool name's case after streaming the arguments.
export function isTyping(name: unknown) {
  return typeof name === "string" && name.toLowerCase() === "computer_type"
}

const observationID = Schema.is(Schema.String.check(Schema.isUUID(4)))
export const hiddenArguments = "Historical computer_type arguments are hidden. Do not use this record as a call example."
export const typingError = "Text input may have occurred. Do not repeat it in this user turn; ask the user to verify."
export const typingArgumentsError =
  "No input sent. Invalid arguments: use observationID, purpose and text (1-256 single-line characters), not history fields."
export const typingValidationLimit =
  "Text input was not executed: repeated invalid arguments. Automatic continuation stopped for this user turn."
export const typingRetryBlocked =
  "Text input was not executed: the previous edit did not confirm progress. Do not retry in this user turn; ask the user to verify."

// Only emit this marker at a validation boundary before the desktop dispatcher.
export class TypingArgumentsError extends Error {
  constructor() {
    super(typingArgumentsError)
  }
}

export class TypingRetryBlockedError extends Error {
  constructor() {
    super(typingRetryBlocked)
  }
}

// Older single actions had no dispatch field. A partial sequence must never
// unlock another edit, even if only the last step timed out before dispatch.
export function recoverableTyping(outcome: string | null, reason: string | null, dispatch: string | null) {
  if (outcome !== "blocked" || (dispatch !== null && dispatch !== "not_sent")) return false
  if (reason === "focus_pending") return dispatch === "not_sent"
  return reason === "stale" || reason === "expired" || reason === "unsupported"
}

// Only controller outcomes recorded before dispatch can rule out a partial edit.
function rejectedInput(computer: unknown) {
  if (!isRecord(computer) || computer.outcome !== "blocked") return
  if (computer.dispatch && computer.dispatch !== "not_sent") return
  switch (computer.reason) {
    case "focus_pending":
      return "No input sent. Focus not ready. Observe the full window again before typing."
    case "stale":
    case "expired":
      return "No input sent. Observation expired or stale. Observe the window again before typing."
    case "unsupported":
      return "No input sent. Check purpose and text: one line, 1-256 characters, no controls or surrogate pairs."
    case "budget":
      return "No input sent. Screenshot budget exhausted. Stop desktop operations."
    case "busy":
      return "No input sent. Another desktop operation is active. Stop and verify its result."
  }
}

// The purpose, malformed arguments and validation errors can all quote the text.
// Only the controller's observation ID and the length belong in session history.
export function typingInput(value: unknown) {
  if (!isRecord(value)) return {}
  const length = typeof value.text === "string" ? value.text.length : value.textLength
  return {
    ...(observationID(value.observationID) ? { observationID: value.observationID } : {}),
    ...(typeof length === "number" && Number.isSafeInteger(length) && length >= 0 ? { textLength: length } : {}),
  }
}

export function publicInput(name: string, value: unknown) {
  return isTyping(name) ? typingInput(value) : value
}

// This projection also handles pre-0.4 sessions. Never mutate the object used
// by the SDK, policy hooks or the native approval prompt.
export function publicPart<T extends MessageV2.Part>(part: T): T {
  if (part.type !== "tool" || !isTyping(part.tool)) return part
  const state = part.state
  const input = typingInput(state.input)
  const base = { ...part, metadata: part.metadata?.providerExecuted ? { providerExecuted: true } : undefined }
  if (state.status === "pending") return { ...base, state: { status: "pending", input, raw: "" } }
  const meta = state.metadata
  const typingFailure = meta?.typingFailure
  const metadata = {
    ...(meta?.computer && { computer: meta.computer }),
    ...(meta?.failureGuard && { failureGuard: meta.failureGuard }),
    ...(meta?.interrupted === true && { interrupted: true }),
    ...(meta?.blocked === true && { blocked: true }),
    ...((typingFailure === "arguments" || typingFailure === "validation-limit" || typingFailure === "retry-blocked") && {
      typingFailure,
    }),
  }
  const common = { input, time: state.time, metadata }
  if (state.status === "error") {
    const error =
      typingFailure === "arguments"
        ? typingArgumentsError
        : typingFailure === "validation-limit"
          ? typingValidationLimit
          : typingFailure === "retry-blocked"
            ? typingRetryBlocked
            : (rejectedInput(meta?.computer) ?? typingError)
    return { ...base, state: { ...common, status: "error", error } }
  }
  if (state.status === "running") return { ...base, state: { ...common, status: "running", title: part.tool } }
  // Older repeat reminders can include a preview of the original arguments.
  const output =
    meta?.blocked === true
      ? "Text input was blocked. Do not retry."
      : state.output.split("\n\n[System notice] Repeated tool call detected:", 1)[0]
  return {
    ...base,
    state: { ...common, status: "completed", title: part.tool, output, attachments: state.attachments },
  }
}

export * as ComputerPrivacy from "./computer-privacy"
