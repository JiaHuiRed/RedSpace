import { afterEach, beforeEach, expect, test } from "bun:test"
import { render } from "solid-js/web"
import {
  CULPRIT_KEEP,
  GuiV2DebugBar,
  accumulateCls,
  frameMetrics,
  interactionMetrics,
  layoutShiftValue,
  longMetrics,
  mergeInteraction,
  navArea,
  recordCulprit,
  sampleFrame,
  trimInteractions,
  trimWindow,
  type DebugCulprit,
  type FrameSample,
  type InteractionSample,
} from "./gui-v2-debug-bar"
import { debugBarT } from "./gui-v2-debug-bar.strings"

const cleanups: Array<() => void> = []
const rafCancelled: number[] = []
const intervalCleared: number[] = []
let rafID = 0
let intervalID = 0

class FakePerformanceObserver {
  static supportedEntryTypes = ["layout-shift", "longtask", "long-animation-frame", "event"]
  static instances: FakePerformanceObserver[] = []
  readonly observed: string[] = []
  disconnected = false
  constructor(readonly callback: PerformanceObserverCallback) {
    FakePerformanceObserver.instances.push(this)
    void callback
  }
  observe(init: PerformanceObserverInit = {}) {
    this.observed.push(String(init.type))
  }
  disconnect() {
    this.disconnected = true
  }
  takeRecords(): PerformanceEntry[] {
    return []
  }
}

let originalRaf: typeof requestAnimationFrame
let originalCancel: typeof cancelAnimationFrame
let originalInterval: typeof setInterval
let originalClearInterval: typeof clearInterval
let originalObserver: typeof PerformanceObserver

beforeEach(() => {
  originalRaf = globalThis.requestAnimationFrame
  originalCancel = globalThis.cancelAnimationFrame
  originalInterval = globalThis.setInterval
  originalClearInterval = globalThis.clearInterval
  originalObserver = globalThis.PerformanceObserver
  rafID = 0
  intervalID = 0
  rafCancelled.length = 0
  intervalCleared.length = 0
  FakePerformanceObserver.instances.length = 0
  // 假回调只登记、不执行：组件挂载后仍停在首帧，测试里不会起真循环。
  globalThis.requestAnimationFrame = ((_callback: FrameRequestCallback) => ++rafID) as typeof requestAnimationFrame
  globalThis.cancelAnimationFrame = ((id: number) => {
    rafCancelled.push(id)
  }) as typeof cancelAnimationFrame
  globalThis.setInterval = (() => ++intervalID) as unknown as typeof setInterval
  globalThis.clearInterval = ((id: number) => {
    intervalCleared.push(id)
  }) as typeof clearInterval
  globalThis.PerformanceObserver = FakePerformanceObserver as unknown as typeof PerformanceObserver
})

afterEach(() => {
  for (const dispose of cleanups.splice(0)) dispose()
  document.body.replaceChildren()
  globalThis.requestAnimationFrame = originalRaf
  globalThis.cancelAnimationFrame = originalCancel
  globalThis.setInterval = originalInterval
  globalThis.clearInterval = originalClearInterval
  globalThis.PerformanceObserver = originalObserver
  delete (window as unknown as { __redcodePerfV2?: unknown }).__redcodePerfV2
})

function mount() {
  const root = document.createElement("div")
  document.body.append(root)
  cleanups.push(render(() => <GuiV2DebugBar />, root))
  return root
}

test("renders every metric label and derives NAV from the hash", () => {
  history.replaceState(null, "", "#code/proj_1/ses_1")
  const root = mount()
  expect(root.querySelector('[data-slot="gui-v2-debug-bar"]')).toBeTruthy()
  const labels = Array.from(root.querySelectorAll(".gui-v2-debug-bar-label")).map((node) => node.textContent)
  expect(labels).toEqual(["NAV", "FPS", "FRAME", "JANK", "LONG", "DELAY", "INP", "CLS", "MEM"])
  expect(root.querySelector<HTMLElement>('[data-metric="nav"] .gui-v2-debug-bar-value')?.textContent).toBe(
    debugBarT("area.session"),
  )
  expect(root.querySelector<HTMLElement>('[data-metric="cls"] .gui-v2-debug-bar-value')?.textContent).toBe("0.00")
  expect(typeof (window as unknown as { __redcodePerfV2?: { top?: unknown } }).__redcodePerfV2?.top).toBe("function")
})

test("unmount cancels the frame loop and disconnects every observer", () => {
  history.replaceState(null, "", "#code")
  mount()
  expect(FakePerformanceObserver.instances).toHaveLength(4)
  for (const dispose of cleanups.splice(0)) dispose()
  for (const observer of FakePerformanceObserver.instances) expect(observer.disconnected).toBe(true)
  expect(rafCancelled.length).toBeGreaterThan(0)
  expect(intervalCleared.length).toBeGreaterThan(0)
  expect((window as unknown as { __redcodePerfV2?: unknown }).__redcodePerfV2).toBeUndefined()
})

test("sliding window drops samples older than the span, keeps the boundary", () => {
  const frames: FrameSample[] = [
    { at: 0, dur: 16 },
    { at: 2500, dur: 32 },
    { at: 9000, dur: 48 },
  ]
  trimWindow(frames, 9000)
  expect(frames.map((item) => item.at)).toEqual([9000])

  const boundary: FrameSample[] = [{ at: 4000, dur: 16 }]
  trimWindow(boundary, 9000)
  expect(boundary).toHaveLength(1)
})

test("hidden documents take no frame samples and keep the baseline", () => {
  const frames: FrameSample[] = []
  expect(sampleFrame(frames, 100, 80, false)).toBe(80)
  expect(frames).toEqual([])

  expect(sampleFrame(frames, 116, 100, true)).toBe(116)
  expect(frames).toEqual([{ at: 116, dur: 16 }])

  // 回到前台的第一帧只重新起算，不把隐藏期间的间隔算成卡顿。
  expect(sampleFrame(frames, 9000, 0, true)).toBe(9000)
  expect(frames).toHaveLength(1)
})

test("frame, long-task and interaction metrics classify jank, long and delay", () => {
  const frames = frameMetrics([
    { at: 0, dur: 16 },
    { at: 16, dur: 33 },
    { at: 50, dur: 40 },
  ])
  expect(frames.jank).toBe(2)
  expect(frames.frame).toBe(40)
  expect(frames.fps).toBeCloseTo(3000 / 89)

  expect(frameMetrics([])).toEqual({ fps: undefined, frame: undefined, jank: 0 })

  const tasks = longMetrics([
    { at: 0, dur: 60 },
    { at: 100, dur: 120 },
  ])
  expect(tasks).toEqual({ block: 80, count: 2, max: 120 })
  expect(longMetrics([])).toEqual({ block: 0, count: 0, max: 0 })

  const seen = new Map<string | number, InteractionSample>()
  mergeInteraction(seen, 7, { at: 100, delay: 12, dur: 40 })
  mergeInteraction(seen, 7, { at: 120, delay: 30, dur: 20 })
  expect(seen.get(7)).toEqual({ at: 120, delay: 30, dur: 40 })

  mergeInteraction(seen, "key", { at: 200, delay: 5, dur: 90 })
  expect(interactionMetrics(seen.values())).toEqual({ delay: 30, inp: 90 })

  trimInteractions(seen, 10_000)
  expect(seen.size).toBe(0)
  expect(interactionMetrics(seen.values())).toEqual({ delay: undefined, inp: undefined })
})

test("INP and CLS approximations use the worst interaction and skip recent input", () => {
  expect(layoutShiftValue({ hadRecentInput: true, value: 0.5 })).toBe(0)
  expect(accumulateCls(0, [{ hadRecentInput: false, value: 0.1 }])).toBeCloseTo(0.1)
  expect(
    accumulateCls(0.2, [
      { hadRecentInput: false, value: 0.05 },
      { hadRecentInput: true, value: 0.5 },
    ]),
  ).toBeCloseTo(0.25)
})

test("NAV area follows the V2 hash routes", () => {
  expect(navArea("")).toBe("home")
  expect(navArea("#code")).toBe("home")
  expect(navArea("#code/proj_1")).toBe("project")
  expect(navArea("#code/proj_1/ses_1")).toBe("session")
  expect(navArea("#chat")).toBe("chat")
  expect(navArea("#chat/comp_1")).toBe("chat")
  expect(navArea("#settings/theme")).toBe("settings")
  expect(navArea("#unknown")).toBe("home")
})

test("LoAF culprits keep the worst 20 frames and the worst script per frame", () => {
  const culprits: DebugCulprit[] = []
  recordCulprit(culprits, { startTime: 1, duration: 60, blockingDuration: 40 })
  expect(culprits).toHaveLength(0)

  recordCulprit(culprits, {
    startTime: 2,
    duration: 120,
    blockingDuration: 90,
    scripts: [
      { duration: 20, sourceFunctionName: "cheap" },
      { duration: 35, invoker: "TimerHandler", sourceURL: "app.ts", sourceCharPosition: 12 },
    ],
  })
  expect(culprits[0]).toEqual({
    at: 2,
    frame: 120,
    blocking: 90,
    script: 35,
    who: "TimerHandler  @  app.ts:12",
  })

  recordCulprit(culprits, { startTime: 3, duration: 80, blockingDuration: 60 })
  expect(culprits.find((item) => item.at === 3)?.who).toBe("(no script attribution)")

  for (let index = 0; index < 25; index++) {
    recordCulprit(culprits, { startTime: 100 + index, duration: 60, blockingDuration: 50 + index })
  }
  const blocking = culprits.map((item) => item.blocking)
  expect(blocking).toHaveLength(CULPRIT_KEEP)
  expect(blocking[0]).toBe(90)
  expect(blocking).toEqual([...blocking].sort((a, b) => b - a))
  expect(blocking).toContain(57)
  expect(blocking).not.toContain(56)
})
