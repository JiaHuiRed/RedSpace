import { Binary } from "@redcode-ai/core/util/binary"
import type { Part } from "@redcode-ai/sdk/v2/client"
import { produce, reconcile, unwrap } from "solid-js/store"

export const SKIP_PARTS: ReadonlySet<string> = new Set(["patch", "step-start", "step-finish"])

// Tools can arrive before reasoning. Both snapshots and live inserts put reasoning
// first, then order each group by ID. The whole list is never sorted by ID alone.
function compareParts(a: Part, b: Part) {
  const group = Number(b.type === "reasoning") - Number(a.type === "reasoning")
  return group || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

export function sortParts(parts: readonly Part[]) {
  return parts.filter((part) => !!part?.id).sort(compareParts)
}

export function insertPart(parts: Part[], part: Part) {
  const at = Binary.searchBy(parts, part, compareParts).index
  parts.splice(at, 0, part)
}

// Deltas and removals carry only an ID. Most target the last streaming part.
// Read IDs from the raw array, keeping writes on the reactive store.
export function partIndex(parts: Part[], id: string) {
  return unwrap(parts).findLastIndex((part) => part.id === id)
}

export function upsertPart(part: Part) {
  return produce<Part[]>((parts) => {
    const index = partIndex(parts, part.id)
    if (index >= 0) {
      const existing = unwrap(parts)[index]!
      if (existing.type === part.type) {
        reconcile(part)(existing)
        return
      }
      parts.splice(index, 1)
    }
    insertPart(parts, part)
  })
}

export function appendPartDelta(field: string, delta: string) {
  return produce<Part>((part) => {
    if (field === "raw" && part.type === "tool" && part.state.status === "pending") part.state.raw += delta
    if (field === "text" && (part.type === "text" || part.type === "reasoning")) part.text += delta
  })
}
