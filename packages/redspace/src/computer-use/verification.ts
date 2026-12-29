import { createHash } from "node:crypto"
import type { ComputerRecord } from "@redcode-ai/core/computer-use"
import { isSelectionKey, matchesEdit, sameControl } from "./actions"
import type { ResultGrid } from "./result-wait"
import type { NativeAction } from "./native-input"
import type { ControlEvidence } from "./window-watch"

export function atEdge(action: NativeAction, evidence?: ControlEvidence) {
  return action.kind === "scroll" && evidence?.scrollPercent === (action.delta > 0 ? 100 : 0)
}

// A few noisy tiles (cursor blink, antialiasing) cannot establish progress.
// Only the 32×32 RGB thumbnail is compared. Neither it nor its deltas enter history.
export function visualChange(before?: string, after?: string, grid?: ResultGrid) {
  if (!before || !after || before.length !== 4096 || after.length !== 4096) return
  const a = Buffer.from(before, "base64")
  const b = Buffer.from(after, "base64")
  if (a.length !== 3072 || b.length !== 3072) return
  let tiles = 0
  for (let i = 0; i < a.length; i += 3) {
    if (grid) {
      const x = (i / 3) % 32
      const y = Math.floor(i / 96)
      if (x < grid.left || x >= grid.right || y < grid.top || y >= grid.bottom) continue
    }
    const diff = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2])
    if (diff >= 36 && ++tiles >= 4) return true
  }
  return false
}

export function verification(
  action: NativeAction,
  before: ControlEvidence | undefined,
  after: ControlEvidence | undefined,
  sent: true | "matched" | "unchanged",
  stable: boolean,
  changed: boolean | undefined,
): Pick<ComputerRecord, "outcome" | "reason"> & { note: string } {
  const verified = (note: string) => ({ outcome: "verified" as const, note })
  if (action.kind === "type" && sent === "matched") return verified("Requested edit observed in the same field.")
  if (action.kind === "key" && isSelectionKey(action.key)) {
    if (
      sent === "matched" &&
      before?.role === "Edit" &&
      before.focused &&
      before.enabled &&
      !before.password &&
      sameControl(before, after)
    )
      return verified("Requested selection confirmed in the same field.")
    return { outcome: "uncertain", reason: "unverified", note: "Could not confirm the selection. Do not repeat." }
  }
  const alternate = action.kind === "click" && action.variant !== undefined && action.variant !== "single"
  if (before && after && !after.password) {
    if (
      action.kind === "scroll" &&
      before.scrollID &&
      before.scrollID === after.scrollID &&
      before.scrollPercent !== undefined &&
      after.scrollPercent !== undefined &&
      (after.scrollPercent - before.scrollPercent) * action.delta > 0
    ) {
      return verified(
        atEdge(action, after) ? "Scroll moved and reached the edge." : "Scroll moved in the requested direction.",
      )
    }
    if (action.kind === "click" && !alternate && before.id === after.id && before.role === after.role) {
      if (before.checked !== undefined && after.checked === !before.checked) return verified("Toggle state changed.")
      if (before.selected === false && after.selected === true) return verified("Control became selected.")
    }
    if (action.kind === "key" && action.key === "Tab" && before.id !== after.id && after.focused)
      return verified("Focus moved to a different control.")
  }
  if (!stable)
    return { outcome: "uncertain", reason: "unstable", note: "View not settled. Observe again before acting." }
  if (alternate && (sent !== true || !before?.enabled || before.password || !changed))
    return { outcome: "uncertain", reason: "unverified", note: "Could not confirm the click. Do not repeat." }
  if (action.kind === "type" && before?.role === "Edit") {
    if (!matchesEdit(before, after) || !after?.focused)
      return { outcome: "uncertain", reason: "target_changed", note: "Edit focus lost. Text not confirmed." }
    if (sent === "unchanged")
      return { outcome: "unchanged", reason: "no_effect", note: "Same field still focused. Text appeared unchanged." }
  }
  if (action.kind === "type" && sent !== "unchanged")
    return { outcome: "uncertain", reason: "unverified", note: "Could not verify the requested text." }
  if (sent === "unchanged" || changed === false)
    return {
      outcome: "unchanged",
      reason: "no_effect",
      note: sent === "unchanged" ? "Field appeared unchanged." : "No clear visual change.",
    }
  if (changed === true) return { outcome: "changed", note: "View changed. Confirm the intended effect visually." }
  return { outcome: "uncertain", reason: "unverified", note: "No reliable confirmation." }
}

// Keep only a transient digest, never typed content. A fresh observation alone
// cannot authorize a blind retry. A different control can have the same coordinates.
export function actionDigest(action: NativeAction, evidence?: ControlEvidence) {
  // A new observation can hit another pixel of the same named control or scroll container.
  const point = "x" in action ? [action.x, action.y, action.width, action.height] : undefined
  const target = action.kind === "scroll" ? evidence?.scrollID : evidence && [evidence.id, evidence.role, evidence.name]
  const operation =
    action.kind === "click"
      ? [action.kind, action.variant === "invoke" ? "single" : (action.variant ?? "single")]
      : action.kind === "type"
        ? [action.kind, action.text]
        : action.kind === "scroll"
          ? [action.kind, action.delta]
          : action
  return createHash("sha256")
    .update(JSON.stringify([operation, target ?? point]))
    .digest("hex")
}

export class OperationError extends Error {
  constructor(
    message: string,
    readonly record: ComputerRecord,
  ) {
    super(message)
  }
}
