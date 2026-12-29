import { validComputerRegion, type ComputerRegion } from "@redcode-ai/core/computer-use"
import type { WindowElement } from "./driver"

// Read once so that an active session's tool schema and behavior agree.
export const adaptiveResults = process.env.REDSPACE_CUA_14 !== "0"
export const ordinaryDelays = [100, 200, 350, 350] as const
export const resultDelays = [...ordinaryDelays, 950, 950, 300] as const
export const resultDeadlineMs = 6000

export type ResultGrid = { left: number; right: number; top: number; bottom: number }

// Tile centres inside the half-open rectangle. Do not widen a tiny target to
// include unrelated pixels just to meet visualChange's four-tile threshold.
export function resultGrid(region: ComputerRegion): ResultGrid {
  if (!validComputerRegion(region)) throw new Error("Invalid result region")
  const edge = (v: number) => Math.ceil((v * 32) / 1000 - 0.5)
  const left = edge(region.x)
  const right = edge(region.x + region.width)
  const top = edge(region.y)
  const bottom = edge(region.y + region.height)
  if (right - left < 2 || bottom - top < 2) throw new Error("Result region too small")
  return { left, right, top, bottom }
}

// UIA evidence is advisory. Missing controls, moved or replaced buttons and
// a button that was always enabled cannot establish a busy -> ready cycle.
export function watchReadyButton(button: WindowElement) {
  let busy = false
  let restored = 0
  return (items: WindowElement[] | undefined) => {
    const item = items?.find(
      (other) =>
        other.id === button.id &&
        other.parent === button.parent &&
        other.role === "Button" &&
        other.x === button.x &&
        other.y === button.y,
    )
    if (!item || !item.name.trim()) {
      restored = 0
      return false
    }
    if (item.name !== button.name || (button.enabled && !item.enabled)) {
      busy = true
      restored = 0
      return false
    }
    restored = busy && item.enabled ? restored + 1 : 0
    return restored >= 2
  }
}
