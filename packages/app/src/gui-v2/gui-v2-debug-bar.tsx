import { batch, createSignal, onCleanup, onMount } from "solid-js"
import { createStore } from "solid-js/store"
import { debugBarT } from "./gui-v2-debug-bar.strings"
import "./gui-v2-debug-bar.css"

// 5 秒滑动窗口，与 V1 调试栏同一口径：数字都只描述最近这段时间。
export const DEBUG_WINDOW_MS = 5000
export const JANK_FRAME_MS = 32
export const LONG_TASK_MS = 50
export const INTERACTION_MIN_MS = 16
export const INTERACTION_CAP = 200
export const CULPRIT_KEEP = 20

type Mem = Performance & {
  memory?: {
    usedJSHeapSize: number
    jsHeapSizeLimit: number
  }
}

type Evt = PerformanceEntry & {
  interactionId?: number
  processingStart?: number
}

type Shift = PerformanceEntry & {
  hadRecentInput: boolean
  value: number
}

type Obs = PerformanceObserverInit & {
  durationThreshold?: number
}

type LoAFScript = {
  duration: number
  invoker?: string
  invokerType?: string
  sourceURL?: string
  sourceFunctionName?: string
  sourceCharPosition?: number
}

export type LoafInput = {
  startTime: number
  duration: number
  blockingDuration?: number
  scripts?: LoAFScript[]
}

export type FrameSample = { at: number; dur: number }
export type LongSample = { at: number; dur: number }
export type InteractionSample = { at: number; delay: number; dur: number }

export type DebugCulprit = { at: number; frame: number; blocking: number; script: number; who: string }

export type DebugNavArea = "home" | "project" | "session" | "chat" | "settings"

// V2 只有 hash 路由：`#code`（首页）、`#code/<project>`、`#code/<project>/<session>`、
// `#chat/...`、`#settings/...`。这里只认这些形态，其他哈希按首页处理。
export function navArea(hash: string): DebugNavArea {
  const [name, ...ids] = hash.replace(/^#/, "").split("/")
  if (name === "settings") return "settings"
  if (name === "chat") return "chat"
  if (name !== "code") return "home"
  const filled = ids.filter(Boolean)
  if (filled.length === 0) return "home"
  return filled.length === 1 ? "project" : "session"
}

export function samplingVisible(visibility: string | undefined) {
  return visibility === "visible"
}

// 滑动窗口：丢弃早于 `at - span` 的样本。窗口边界上的样本保留。
export function trimWindow<T extends { at: number }>(list: T[], at: number, span = DEBUG_WINDOW_MS) {
  while (list.length > 0 && at - list[0]!.at > span) list.shift()
}

// 一帧的采样：页面不可见时既不记样本也不推进基准时间；回到前台的第一帧只重新起算。
export function sampleFrame(frames: FrameSample[], at: number, last: number, visible: boolean) {
  if (!visible) return last
  if (last === 0) return at
  frames.push({ at, dur: at - last })
  return at
}

export function frameMetrics(frames: FrameSample[]) {
  const total = frames.reduce((sum, item) => sum + item.dur, 0)
  const max = frames.reduce((hi, item) => Math.max(hi, item.dur), 0)
  return {
    fps: total > 0 ? (frames.length * 1000) / total : undefined,
    frame: max > 0 ? max : undefined,
    jank: frames.filter((item) => item.dur > JANK_FRAME_MS).length,
  }
}

export function longMetrics(tasks: LongSample[]) {
  return {
    block: tasks.reduce((sum, item) => sum + Math.max(0, item.dur - LONG_TASK_MS), 0),
    count: tasks.length,
    max: tasks.reduce((hi, item) => Math.max(hi, item.dur), 0),
  }
}

// 同一 interactionId 可能上报多条（不同事件类型），只保留更贵的延迟与时长。
export function mergeInteraction(
  seen: Map<string | number, InteractionSample>,
  key: string | number,
  sample: InteractionSample,
) {
  const prev = seen.get(key)
  seen.set(key, {
    at: sample.at,
    delay: Math.max(prev?.delay ?? 0, sample.delay),
    dur: Math.max(prev?.dur ?? 0, sample.dur),
  })
}

export function trimInteractions(seen: Map<string | number, InteractionSample>, at: number, span = DEBUG_WINDOW_MS) {
  for (const [key, item] of seen) {
    if (at - item.at > span) seen.delete(key)
  }
}

export function pruneInteractions(seen: Map<string | number, InteractionSample>, cap = INTERACTION_CAP) {
  while (seen.size > cap) {
    const first = seen.keys().next().value
    if (first === undefined) return
    seen.delete(first)
  }
}

// INP 近似：窗口内最长交互的持续时间；DELAY 取最大输入延迟。
export function interactionMetrics(seen: Iterable<InteractionSample>) {
  let delay = 0
  let inp = 0
  for (const item of seen) {
    delay = Math.max(delay, item.delay)
    inp = Math.max(inp, item.dur)
  }
  return {
    delay: delay > 0 ? delay : undefined,
    inp: inp > 0 ? inp : undefined,
  }
}

// CLS 近似：带用户输入的布局偏移不计入，其余按应用寿命累加。
export function layoutShiftValue(entry: { hadRecentInput: boolean; value: number }) {
  return entry.hadRecentInput ? 0 : entry.value
}

export function accumulateCls(current: number, entries: Array<{ hadRecentInput: boolean; value: number }>) {
  return entries.reduce((sum, entry) => sum + layoutShiftValue(entry), current)
}

// V1 的 LoAF 归因没有导出可复用的观测器，这里单独实现并挂在 __redcodePerfV2 上，
// 不与 V1 的 __redcodePerf 共用全局名（两个入口可能先后加载）。
export function recordCulprit(culprits: DebugCulprit[], entry: LoafInput, keep = CULPRIT_KEEP) {
  const blocking = entry.blockingDuration ?? 0
  // 阻塞 50ms 以下属于正常帧，记了会把真正的元凶淹掉。
  if (blocking < LONG_TASK_MS) return
  const scripts = entry.scripts ?? []
  if (scripts.length === 0) {
    culprits.push({ at: entry.startTime, frame: entry.duration, blocking, script: 0, who: "(no script attribution)" })
  } else {
    const worst = scripts.reduce((hi, item) => (item.duration > hi.duration ? item : hi), scripts[0]!)
    const where = worst.sourceURL
      ? `${worst.sourceURL}${worst.sourceCharPosition ? `:${worst.sourceCharPosition}` : ""}`
      : ""
    culprits.push({
      at: entry.startTime,
      frame: entry.duration,
      blocking,
      script: worst.duration,
      who: [worst.sourceFunctionName || worst.invoker || "(anonymous)", where].filter(Boolean).join("  @  "),
    })
  }
  culprits.sort((a, b) => b.blocking - a.blocking)
  if (culprits.length > keep) culprits.length = keep
}

const time = (n?: number) => {
  if (n === undefined || Number.isNaN(n)) return
  return `${Math.round(n)}`
}

const ms = (n?: number) => {
  if (n === undefined || Number.isNaN(n)) return
  return `${n.toFixed(0)}ms`
}

const mb = (n?: number) => {
  if (n === undefined || Number.isNaN(n)) return
  const value = n / 1024 / 1024
  return `${value >= 1024 ? value.toFixed(0) : value.toFixed(1)}MB`
}

const bad = (n: number | undefined, limit: number, low = false) => {
  if (n === undefined || Number.isNaN(n)) return false
  return low ? n < limit : n > limit
}

function Cell(props: { bad?: boolean; dim?: boolean; metric: string; label: string; tip: string; value: string }) {
  return (
    <div
      classList={{
        "gui-v2-debug-bar-cell": true,
        "is-bad": !!props.bad,
        "is-dim": !!props.dim,
      }}
      data-slot="gui-v2-debug-bar-cell"
      data-metric={props.metric}
      data-v2-tooltip={props.tip}
    >
      <div class="gui-v2-debug-bar-label">{props.label}</div>
      <div class="gui-v2-debug-bar-value">{props.value}</div>
    </div>
  )
}

type PerfApi = {
  top: (n?: number) => DebugCulprit[]
  reset: () => void
  raw: () => DebugCulprit[]
}

export function GuiV2DebugBar() {
  const [state, setState] = createStore({
    cls: undefined as number | undefined,
    delay: undefined as number | undefined,
    fps: undefined as number | undefined,
    gap: undefined as number | undefined,
    heap: {
      limit: undefined as number | undefined,
      used: undefined as number | undefined,
    },
    inp: undefined as number | undefined,
    jank: undefined as number | undefined,
    long: {
      block: undefined as number | undefined,
      count: undefined as number | undefined,
      max: undefined as number | undefined,
    },
  })

  const [area, setArea] = createSignal<DebugNavArea>(
    typeof window === "undefined" ? "home" : navArea(window.location.hash),
  )

  const na = () => debugBarT("na")
  const heap = () => (state.heap.limit ? (state.heap.used ?? 0) / state.heap.limit : undefined)
  const heapv = () => {
    const value = heap()
    if (value === undefined) return na()
    return `${Math.round(value * 100)}%`
  }
  const longv = () => (state.long.count === undefined ? na() : `${time(state.long.block) ?? na()}/${state.long.count}`)

  onMount(() => {
    const obs: PerformanceObserver[] = []
    const frames: FrameSample[] = []
    const tasks: LongSample[] = []
    const seen = new Map<string | number, InteractionSample>()
    const culprits: DebugCulprit[] = []
    let hasLong = false
    let poll: number | undefined
    let raf = 0
    let last = 0
    let snap = 0

    const syncFrame = (at: number) => {
      trimWindow(frames, at)
      const stats = frameMetrics(frames)
      batch(() => {
        setState("fps", stats.fps)
        setState("gap", stats.frame)
        setState("jank", stats.jank)
      })
    }

    const syncLong = (at = performance.now()) => {
      if (!hasLong) return
      trimWindow(tasks, at)
      setState("long", longMetrics(tasks))
    }

    const syncInp = (at = performance.now()) => {
      trimInteractions(seen, at)
      const stats = interactionMetrics(seen.values())
      batch(() => {
        setState("delay", stats.delay)
        setState("inp", stats.inp)
      })
    }

    const syncHeap = () => {
      const mem = (performance as Mem).memory
      if (!mem) return
      setState("heap", { limit: mem.jsHeapSizeLimit, used: mem.usedJSHeapSize })
    }

    const reset = () => {
      frames.length = 0
      tasks.length = 0
      seen.clear()
      last = 0
      snap = 0
      batch(() => {
        setState("fps", undefined)
        setState("gap", undefined)
        setState("jank", undefined)
        setState("delay", undefined)
        setState("inp", undefined)
        if (hasLong) setState("long", { block: 0, count: 0, max: 0 })
      })
    }

    const watch = (type: string, init: Obs, fn: (entries: PerformanceEntry[]) => void) => {
      if (typeof PerformanceObserver === "undefined") return false
      if (!(PerformanceObserver.supportedEntryTypes ?? []).includes(type)) return false
      const ob = new PerformanceObserver((list) => fn(list.getEntries()))
      try {
        ob.observe(init)
        obs.push(ob)
        return true
      } catch {
        ob.disconnect()
        return false
      }
    }

    if (
      watch("layout-shift", { buffered: true, type: "layout-shift" }, (entries) => {
        if (!samplingVisible(document.visibilityState)) return
        const add = accumulateCls(0, entries as Shift[])
        if (add === 0) return
        setState("cls", (value) => (value ?? 0) + add)
      })
    ) {
      setState("cls", 0)
    }

    if (
      watch("longtask", { buffered: true, type: "longtask" }, (entries) => {
        if (!samplingVisible(document.visibilityState)) return
        tasks.push(...entries.map((entry) => ({ at: entry.startTime, dur: entry.duration })))
        syncLong()
      })
    ) {
      hasLong = true
      setState("long", { block: 0, count: 0, max: 0 })
    }

    // LoAF 只做归因，不参与 HUD 上的数字；结果走 window.__redcodePerfV2.top()。
    watch("long-animation-frame", { buffered: true, type: "long-animation-frame" }, (entries) => {
      if (!samplingVisible(document.visibilityState)) return
      for (const entry of entries) recordCulprit(culprits, entry as LoafInput)
    })

    watch("event", { buffered: true, durationThreshold: INTERACTION_MIN_MS, type: "event" }, (entries) => {
      if (!samplingVisible(document.visibilityState)) return
      for (const raw of entries) {
        const entry = raw as Evt
        if (entry.duration < INTERACTION_MIN_MS) continue
        const key =
          entry.interactionId && entry.interactionId > 0
            ? entry.interactionId
            : `${entry.name}:${Math.round(entry.startTime)}`
        mergeInteraction(seen, key, {
          at: entry.startTime,
          delay: Math.max(0, (entry.processingStart ?? entry.startTime) - entry.startTime),
          dur: entry.duration,
        })
      }
      pruneInteractions(seen)
      syncInp()
    })

    const loop = (at: number) => {
      const visible = samplingVisible(document.visibilityState)
      last = sampleFrame(frames, at, last, visible)
      if (!visible) {
        raf = 0
        return
      }
      if (at - snap >= 250) {
        snap = at
        syncFrame(at)
      }
      raf = requestAnimationFrame(loop)
    }

    const stop = () => {
      if (raf !== 0) cancelAnimationFrame(raf)
      raf = 0
      if (poll === undefined) return
      window.clearInterval(poll)
      poll = undefined
    }

    const start = () => {
      if (!samplingVisible(document.visibilityState)) return
      if (poll === undefined) {
        poll = window.setInterval(() => {
          syncLong()
          syncInp()
          syncHeap()
        }, 1000)
      }
      if (raf !== 0) return
      raf = requestAnimationFrame(loop)
    }

    const vis = () => {
      if (!samplingVisible(document.visibilityState)) {
        stop()
        return
      }
      reset()
      start()
    }

    const syncArea = () => setArea(navArea(window.location.hash))

    const api: PerfApi = {
      top(n = 10) {
        console.table(
          culprits.slice(0, n).map((item) => ({
            blocking: Math.round(item.blocking),
            frame: Math.round(item.frame),
            script: Math.round(item.script),
            source: item.who,
          })),
        )
        return culprits.slice(0, n)
      },
      reset() {
        culprits.length = 0
      },
      raw: () => culprits.slice(),
    }
    const host = window as unknown as { __redcodePerfV2?: PerfApi }
    host.__redcodePerfV2 = api

    syncHeap()
    syncArea()
    start()
    window.addEventListener("hashchange", syncArea)
    document.addEventListener("visibilitychange", vis)

    onCleanup(() => {
      stop()
      for (const ob of obs) ob.disconnect()
      window.removeEventListener("hashchange", syncArea)
      document.removeEventListener("visibilitychange", vis)
      if (host.__redcodePerfV2 === api) delete host.__redcodePerfV2
    })
  })

  return (
    <details
      class="gui-v2-debug-bar"
      data-slot="gui-v2-debug-bar"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || !event.currentTarget.open) return
        event.stopPropagation()
        event.currentTarget.open = false
        event.currentTarget.querySelector("summary")?.focus()
      }}
    >
      <summary class="gui-v2-debug-bar-toggle" aria-label={debugBarT("ariaLabel")} data-v2-tooltip={debugBarT("ariaLabel")}>
        <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" aria-hidden="true">
          <path d="M1.5 8h3l2-4.5 3 9 2-4.5h3" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </summary>
      <div class="gui-v2-debug-bar-grid">
        <Cell
          metric="nav"
          label={debugBarT("nav.label")}
          tip={debugBarT("nav.tip")}
          value={debugBarT(`area.${area()}`)}
        />
        <Cell
          metric="fps"
          label={debugBarT("fps.label")}
          tip={debugBarT("fps.tip")}
          value={state.fps === undefined ? na() : `${Math.round(state.fps)}`}
          bad={bad(state.fps, 50, true)}
          dim={state.fps === undefined}
        />
        <Cell
          metric="frame"
          label={debugBarT("frame.label")}
          tip={debugBarT("frame.tip")}
          value={time(state.gap) ?? na()}
          bad={bad(state.gap, 50)}
          dim={state.gap === undefined}
        />
        <Cell
          metric="jank"
          label={debugBarT("jank.label")}
          tip={debugBarT("jank.tip")}
          value={state.jank === undefined ? na() : `${state.jank}`}
          bad={bad(state.jank, 8)}
          dim={state.jank === undefined}
        />
        <Cell
          metric="long"
          label={debugBarT("long.label")}
          tip={debugBarT("long.tip", { max: ms(state.long.max) ?? na() })}
          value={longv()}
          bad={bad(state.long.block, 200)}
          dim={state.long.count === undefined}
        />
        <Cell
          metric="delay"
          label={debugBarT("delay.label")}
          tip={debugBarT("delay.tip")}
          value={time(state.delay) ?? na()}
          bad={bad(state.delay, 100)}
          dim={state.delay === undefined}
        />
        <Cell
          metric="inp"
          label={debugBarT("inp.label")}
          tip={debugBarT("inp.tip")}
          value={time(state.inp) ?? na()}
          bad={bad(state.inp, 200)}
          dim={state.inp === undefined}
        />
        <Cell
          metric="cls"
          label={debugBarT("cls.label")}
          tip={debugBarT("cls.tip")}
          value={state.cls === undefined ? na() : state.cls.toFixed(2)}
          bad={bad(state.cls, 0.1)}
          dim={state.cls === undefined}
        />
        <Cell
          metric="mem"
          label={debugBarT("mem.label")}
          tip={
            state.heap.used === undefined
              ? debugBarT("mem.tipUnavailable")
              : debugBarT("mem.tip", {
                  used: mb(state.heap.used) ?? na(),
                  limit: mb(state.heap.limit) ?? na(),
                })
          }
          value={heapv()}
          bad={bad(heap(), 0.8)}
          dim={state.heap.used === undefined}
        />
      </div>
    </details>
  )
}
