import { describe, expect, test } from "bun:test"
import { Selection } from "../../../../src/cli/cmd/tui/util/selection"

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function createHarness(text: string) {
  let selection = {
    getSelectedText: () => text,
    selectedRenderables: [],
    anchor: { x: 1, y: 1 },
    focus: { x: 2, y: 1 },
  }
  let cleared = 0
  let settle!: () => void
  const settled = new Promise<void>((resolve) => {
    settle = resolve
  })
  const errors: unknown[] = []

  return {
    renderer: {
      getSelection: () => selection,
      clearSelection: () => {
        cleared += 1
      },
      currentFocusedRenderable: null,
    },
    toast: {
      show: () => settle(),
      error: (error: unknown) => {
        errors.push(error)
        settle()
      },
    },
    settled,
    errors,
    cleared: () => cleared,
    select(next: string) {
      selection = {
        getSelectedText: () => next,
        selectedRenderables: [],
        anchor: { x: 1, y: 1 },
        focus: { x: 2, y: 1 },
      }
    },
  }
}

describe("TUI clipboard selection", () => {
  test("clears the selection only after the clipboard write succeeds", async () => {
    const clipboard = deferred<void>()
    const harness = createHarness("selected text")

    expect(Selection.copy(harness.renderer, harness.toast, () => clipboard.promise)).toBe(true)
    expect(harness.cleared()).toBe(0)

    clipboard.resolve()
    await harness.settled

    expect(harness.cleared()).toBe(1)
  })

  test("keeps the selection when the clipboard write fails", async () => {
    const clipboard = deferred<void>()
    const harness = createHarness("selected text")
    const error = new Error("clipboard unavailable")

    expect(Selection.copy(harness.renderer, harness.toast, () => clipboard.promise)).toBe(true)
    clipboard.reject(error)
    await harness.settled

    expect(harness.cleared()).toBe(0)
    expect(harness.errors).toEqual([error])
  })

  test("does not clear a newer selection when an older copy completes", async () => {
    const clipboard = deferred<void>()
    const harness = createHarness("first selection")

    Selection.copy(harness.renderer, harness.toast, () => clipboard.promise)
    harness.select("new selection")
    clipboard.resolve()
    await harness.settled

    expect(harness.cleared()).toBe(0)
  })
})

describe("selection key handling", () => {
  function keyEvent(name: string, ctrl = false) {
    const calls = { preventDefault: 0, stopPropagation: 0 }
    return {
      event: {
        name,
        ctrl,
        preventDefault: () => {
          calls.preventDefault += 1
        },
        stopPropagation: () => {
          calls.stopPropagation += 1
        },
      },
      calls,
    }
  }

  function selectionHarness(input: { text?: string; focusedOwnsSelection?: boolean } = {}) {
    const text = input.text ?? "selected text"
    const focus = {
      hasSelection: () => Boolean(input.focusedOwnsSelection),
    }
    let cleared = 0
    const writes: string[] = []
    const selection = {
      getSelectedText: () => text,
      selectedRenderables: [focus],
      anchor: { x: 1, y: 1 },
      focus: { x: 2, y: 1 },
    }
    return {
      renderer: {
        getSelection: () => selection,
        clearSelection: () => {
          cleared += 1
        },
        currentFocusedRenderable: focus,
      },
      toast: { show: () => {}, error: () => {} },
      writes,
      cleared: () => cleared,
      writeClipboard: (value: string) => {
        writes.push(value)
        return Promise.resolve()
      },
    }
  }

  test("y copies the active selection", () => {
    const harness = selectionHarness()
    const { event, calls } = keyEvent("y")

    Selection.handleSelectionKey(harness.renderer, harness.toast, event, harness.writeClipboard)

    expect(harness.writes).toEqual(["selected text"])
    expect(calls.preventDefault).toBe(1)
    expect(calls.stopPropagation).toBe(1)
  })

  test("leaves y to a focused input that owns the selection", () => {
    const harness = selectionHarness({ focusedOwnsSelection: true })
    const { event, calls } = keyEvent("y")

    Selection.handleSelectionKey(harness.renderer, harness.toast, event, harness.writeClipboard)

    expect(harness.writes).toEqual([])
    expect(calls.preventDefault).toBe(0)
    expect(harness.cleared()).toBe(0)
  })

  test("clears the selection when y has nothing to copy", () => {
    const harness = selectionHarness({ text: "" })
    const { event, calls } = keyEvent("y")

    Selection.handleSelectionKey(harness.renderer, harness.toast, event, harness.writeClipboard)

    expect(harness.writes).toEqual([])
    expect(harness.cleared()).toBe(1)
    expect(calls.preventDefault).toBe(0)
  })
})
