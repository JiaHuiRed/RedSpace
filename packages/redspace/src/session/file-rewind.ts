import { Effect } from "effect"
import type { MessageV2 } from "./message-v2"
import { Snapshot } from "../snapshot"
import { createKeyedLock } from "@/util/keyed-lock"
import type { SessionID } from "./schema"

// A snapshot lock ends before the selected branch and the revert point are
// saved. Two windows selecting different branches must not plan from the same suffix.
export const lock = createKeyedLock<SessionID>()

// The processor writes step-finish before the patch. An interrupted step uses a
// snapshot part instead: recording a second billing event would count usage twice.
type Step = { hash: string; expected: string; files: string[]; ignoredHash?: string }

export const changes = Effect.fnUntraced(function* (
  snapshot: Snapshot.Interface,
  rows: readonly MessageV2.WithParts[],
  point?: { messageID: string; partID?: string },
) {
  const steps: Step[] = []
  let active = !point
  for (const row of rows) {
    let start: MessageV2.StepStartPart | undefined
    let step: Step | undefined
    let ranTool = false
    if (row.info.id === point?.messageID && !point.partID) active = true
    for (const part of row.parts) {
      if (part.id === point?.partID) active = true
      if (part.type === "step-start") {
        if (ranTool && active && (yield* snapshot.enabled())) return yield* Snapshot.incomplete()
        start = part
        step = undefined
      }
      if (part.type === "tool" && start && active) {
        if (part.state.status === "error" && part.state.metadata?.notStarted === true) continue
        ranTool = true
      }
      if (part.type === "step-finish" || part.type === "snapshot") {
        if (start?.snapshot && part.snapshot && part.snapshot !== start.snapshot) {
          step = { hash: start.snapshot, expected: part.snapshot, files: [] }
          // Keep even an empty list: a dropped patch must not turn into a successful partial undo.
          if (active) steps.push(step)
        } else if (ranTool && (!start?.snapshot || !part.snapshot) && (yield* snapshot.enabled())) {
          return yield* Snapshot.incomplete()
        }
        ranTool = false
        start = undefined
      }
      if (part.type !== "patch") continue
      if (step?.hash === part.hash) {
        step.files = part.files
        step.ignoredHash = part.ignoredHash
        if (active && steps.at(-1) !== step) steps.push(step)
      } else if (active) {
        return yield* Snapshot.incomplete()
      }
      step = undefined
    }
    if (ranTool && (yield* snapshot.enabled())) return yield* Snapshot.incomplete()
  }
  if (!active) return yield* Snapshot.incomplete()
  return steps
})

// Snapshot.revert uses the first destination and checks the last source for
// each path. Replay in the opposite direction, scoped to the recorded paths.
export function forward(steps: Step[], tip: string): Snapshot.RewindPatch[] {
  return [
    { hash: tip, files: steps.flatMap((step) => step.files), checkpoint: true },
    ...steps.toReversed().map((step) => ({ ...step, hash: step.expected, expected: step.hash })),
  ]
}
