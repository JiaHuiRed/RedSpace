import { Schema } from "effect"
import { isRecord } from "@/util/record"
import type { MessageV2 } from "./message-v2"

// The SDK can repair the tool name's case after streaming the arguments.
export function isTyping(name: unknown) {
  return typeof name === "string" && name.toLowerCase() === "computer_type"
}

const observationID = Schema.is(Schema.String.check(Schema.isUUID(4)))
export const typingError = "Text input failed or could not be confirmed. Do not repeat it."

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
  const metadata = {
    ...(meta?.computer && { computer: meta.computer }),
    ...(meta?.failureGuard && { failureGuard: meta.failureGuard }),
    ...(meta?.interrupted === true && { interrupted: true }),
    ...(meta?.blocked === true && { blocked: true }),
  }
  const common = { input, time: state.time, metadata }
  if (state.status === "error") return { ...base, state: { ...common, status: "error", error: typingError } }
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
