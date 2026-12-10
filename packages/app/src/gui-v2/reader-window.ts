import { createMemo, createSignal, onCleanup, untrack, type Accessor } from "solid-js"

const BUFFER = 650
const ESTIMATED_HEIGHT = 104
const FULL_ROWS = 24
const TAIL_ROWS = 16

// Match the existing V1 diagnostic switch. Plain DOM also restores browser Find and
// cross-row selection for loaded messages when those take priority over virtualization.
function nativeTimeline() {
  try {
    return localStorage.getItem("redcode:native-timeline") === "1"
  } catch {
    return false
  }
}

export function readerWindow<T>(rows: Accessor<readonly T[]>, id: (row: T) => string) {
  const native = nativeTimeline()
  const heights = new Map<string, number>()
  const elements = new Map<HTMLElement, string>()
  const [revision, revise] = createSignal(0)
  const [range, setRange] = createSignal<[number, number]>([0, 0], {
    equals: (a, b) => a[0] === b[0] && a[1] === b[1],
  })
  const layout = createMemo(() => {
    revision()
    const ids = rows().map(id)
    const index = new Map<string, number>()
    const offsets = [0]
    ids.forEach((key, i) => {
      index.set(key, i)
      offsets.push(offsets[i]! + (heights.get(key) ?? ESTIMATED_HEIGHT))
    })
    return { offsets, index, end: offsets.at(-1)! }
  })
  const limits = () => {
    const n = rows().length
    if (native || n <= FULL_ROWS) return [0, n] as const
    const [start, end] = range()
    return end > 0 ? ([Math.min(start, n - 1), Math.min(end, n)] as const) : ([n - TAIL_ROWS, n] as const)
  }
  const top = (key: string) => {
    const { index, offsets } = layout()
    const i = index.get(key)
    return i === undefined ? undefined : offsets[i]
  }
  function refresh(offset: number, height: number, anchor?: string) {
    if (native || height <= 0 || rows().length <= FULL_ROWS) return
    const { offsets, index } = layout()
    const firstAfter = (position: number) => {
      let lo = 0
      let hi = offsets.length - 1
      while (lo < hi) {
        const mid = (lo + hi) >>> 1
        if (offsets[mid + 1]! <= position) lo = mid + 1
        else hi = mid
      }
      return lo
    }
    let start = Math.min(rows().length - 1, firstAfter(offset - BUFFER))
    let end = Math.min(rows().length, firstAfter(offset + height + BUFFER) + 1)
    // Rows above a jump may still be unmeasured, so the estimated index of `offset` drifts.
    // Keep the reading anchor mounted; scroll compensation and the search mark depend on it.
    const at = anchor === undefined ? undefined : index.get(anchor)
    if (at !== undefined) {
      start = Math.min(start, at)
      end = Math.max(end, at + 1)
    }
    setRange([start, end])
  }
  let observer: ResizeObserver | undefined
  let changed: (() => void) | undefined
  function setHeight(el: HTMLElement, height: number) {
    const key = elements.get(el)
    if (!key || height <= 0 || heights.get(key) === height) return false
    heights.set(key, height)
    return true
  }
  function observe(callback: () => void) {
    changed = callback
    if (native || typeof ResizeObserver === "undefined") return
    observer = new ResizeObserver((entries) => {
      let dirty = false
      for (const { target, borderBoxSize } of entries) {
        const el = target as HTMLElement
        dirty = setHeight(el, borderBoxSize?.[0]?.blockSize ?? el.offsetHeight) || dirty
      }
      if (dirty) {
        revise((v) => v + 1)
        changed?.()
      }
    })
    for (const el of elements.keys()) observer.observe(el)
    onCleanup(() => observer?.disconnect())
  }
  function bind(el: HTMLElement, key: string) {
    elements.set(el, key)
    observer?.observe(el)
    onCleanup(() => {
      elements.delete(el)
      observer?.unobserve(el)
    })
  }
  function invalidateWidth() {
    heights.clear()
    for (const el of elements.keys()) setHeight(el, el.getBoundingClientRect().height)
    revise((v) => v + 1)
  }
  function prune() {
    const { index } = untrack(layout)
    let dirty = false
    for (const key of heights.keys()) if (!index.has(key)) dirty = heights.delete(key) || dirty
    if (dirty) revise((v) => v + 1)
  }
  return {
    rows: createMemo(() => rows().slice(...limits())),
    before: () => layout().offsets[limits()[0]] ?? 0,
    after: () => layout().end - (layout().offsets[limits()[1]] ?? 0),
    top,
    refresh,
    observe,
    bind,
    invalidateWidth,
    prune,
  }
}
