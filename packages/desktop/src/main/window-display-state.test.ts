import { describe, expect, test } from "bun:test"
import { displayActive, windowDisplayState } from "./window-display-state"

const source = (visible: boolean, minimized: boolean, maximized: boolean) => ({
  isVisible: () => visible,
  isMinimized: () => minimized,
  isMaximized: () => maximized,
})

describe("window display state", () => {
  test("reads the native window state", () => {
    expect(windowDisplayState(source(true, false, true))).toEqual({ visible: true, minimized: false, maximized: true })
    expect(windowDisplayState(source(false, false, false))).toEqual({
      visible: false,
      minimized: false,
      maximized: false,
    })
  })

  test("treats hidden and minimized windows as inactive", () => {
    expect(displayActive({ visible: true, minimized: false, maximized: false })).toBe(true)
    expect(displayActive({ visible: false, minimized: false, maximized: false })).toBe(false)
    expect(displayActive({ visible: true, minimized: true, maximized: false })).toBe(false)
  })
})
