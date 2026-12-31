import { Effect } from "effect"
import path from "node:path"
import type { MessageV2 } from "./message-v2"
import { Snapshot } from "../snapshot"
import type { Blobs } from "../snapshot/rewind"
import { createKeyedLock } from "@/util/keyed-lock"
import type { SessionID } from "./schema"
import { writes } from "./latest-edits"

// A snapshot lock ends before the selected branch and the revert point are
// saved. Two windows selecting different branches must not plan from the same suffix.
export const lock = createKeyedLock<SessionID>()

// The processor writes step-finish before the patch. An interrupted step uses a
// snapshot part instead: recording a second billing event would count usage twice.
type Step = {
  hash: string
  expected: string
  files: string[]
  ignoredHash?: string
  recorded: Map<string, Blobs | undefined>
}

const isBlob = (value: unknown) => value === null || typeof value === "string"

// Moves consume the source and create a previously absent destination.
// Receipts from older sessions identify paths only.
function versions(name: string, moved: string | undefined, blobs: unknown): [string, Blobs | undefined][] {
  if (blobs === undefined) return moved ? [[name, undefined], [moved, undefined]] : [[name, undefined]]
  if (!blobs || typeof blobs !== "object" || !("before" in blobs) || !("after" in blobs)) return []
  const { before, after } = blobs
  if (!isBlob(before) || !isBlob(after)) return []
  if (!moved) return [[name, { before, after }]]
  return [[name, { before, after: null }], [moved, { before: null, after }]]
}

const missing = (file: string) =>
  new Snapshot.RestoreError({ file, message: `Missing file snapshot for ${file}. Cannot restore the whole turn.` })

function recordWrites(recorded: Step["recorded"] | undefined, tool: string, metadata: unknown) {
  for (const { name, moved, blobs } of writes(tool, metadata)) {
    const paths = versions(name, moved, blobs)
    if (!recorded || !paths.length) return missing(name)
    for (const [file, version] of paths) {
      const key = path.normalize(file)
      const previous = recorded.get(key)
      if (previous && previous.after !== version?.before)
        return new Snapshot.RestoreError({ file, message: `File changed between writes: ${file}` })
      recorded.set(key, previous && version ? { before: previous.before, after: version.after } : version)
    }
  }
}

export const changes = Effect.fnUntraced(function* (
  snapshot: Snapshot.Interface,
  rows: readonly MessageV2.WithParts[],
  point?: { messageID: string; partID?: string },
  filesOnly = false,
) {
  const steps: Step[] = []
  const undone = new Set(rows.flatMap(({ info }) => info.role === "user" && info.filesUndone ? [info.id] : []))
  let active = !point
  for (const row of rows) {
    if (row.info.role === "assistant" && undone.has(row.info.parentID)) {
      if (row.info.id === point?.messageID) active = true
      continue
    }
    let start: MessageV2.StepStartPart | undefined
    let step: (Step & { ranTool: boolean }) | undefined
    let ranTool = false
    let recorded = new Map<string, Blobs | undefined>()
    if (row.info.id === point?.messageID && !point.partID) active = true
    for (const part of row.parts) {
      if (part.id === point?.partID) active = true
      if (part.type === "step-start") {
        if (ranTool && active && (yield* snapshot.enabled())) return yield* Snapshot.incomplete()
        start = part
        step = undefined
        recorded = new Map()
      }
      if (part.type === "tool") {
        if (active && (start || filesOnly) && part.state.status === "completed") {
          const error = recordWrites(start ? recorded : undefined, part.tool, part.state.metadata)
          if (error) return yield* error
        }
        if (!start) continue
        if (part.state.status === "error" && part.state.metadata?.notStarted === true) continue
        ranTool = true
      }
      if (part.type === "step-finish" || part.type === "snapshot") {
        if (start?.snapshot && part.snapshot && part.snapshot !== start.snapshot) {
          // Older chat-only steps captured the whole worktree. Consume their
          // paired patch, but never replay another writer's changes.
          step = { hash: start.snapshot, expected: part.snapshot, files: [], recorded, ranTool }
          // Keep even an empty list: a dropped patch must not turn into a successful partial undo.
          if (active && ranTool) steps.push(step)
        } else if (filesOnly && start && recorded.size) {
          return yield* missing(recorded.keys().next().value!)
        } else if (active && ranTool && (!start?.snapshot || !part.snapshot) && (yield* snapshot.enabled())) {
          return yield* Snapshot.incomplete()
        }
        ranTool = false
        start = undefined
      }
      if (part.type !== "patch") continue
      if (step?.hash === part.hash) {
        step.files = part.files
        step.ignoredHash = part.ignoredHash
        if (active && step.ranTool && steps.at(-1) !== step) steps.push(step)
      } else if (active) {
        return yield* Snapshot.incomplete()
      }
      step = undefined
    }
    if (active && ranTool && (yield* snapshot.enabled())) return yield* Snapshot.incomplete()
  }
  if (!active) return yield* Snapshot.incomplete()
  return steps
})

// Require both directions per step. An ignored write can be missing from a
// non-empty patch, or have no patch at all while another step has one.
export const turnChanges = Effect.fnUntraced(function* (snapshot: Snapshot.Interface, rows: MessageV2.WithParts[]) {
  const steps = yield* changes(snapshot, rows, undefined, true)
  for (const { files, recorded } of steps) {
    const captured = new Set(files.map((file) => path.normalize(file)))
    for (const file of recorded.keys()) {
      if (!captured.has(file)) return yield* missing(file)
    }
    if (recorded.size !== captured.size) return yield* Snapshot.incomplete()
  }
  if (!steps.some((step) => step.files.length)) return yield* Snapshot.incomplete()
  return steps
})

// Snapshot.revert uses the first destination and checks the last source for
// each path. Replay in the opposite direction, scoped to the recorded paths.
export function forward(steps: Step[], tip?: string): Snapshot.RewindPatch[] {
  return [
    ...(tip === undefined ? [] : [{ hash: tip, files: steps.flatMap((step) => step.files), checkpoint: true }]),
    ...steps.toReversed().map((step) => ({
      ...step, hash: step.expected, expected: step.hash,
      recorded: new Map([...step.recorded].map(([file, v]) => [file, v && { before: v.after, after: v.before }] as const)),
    })),
  ]
}
