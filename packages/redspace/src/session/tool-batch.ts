import * as Log from "@redcode-ai/core/util/log"
import { toolReceipt } from "./tool-receipt"

const log = Log.create({ service: "session.tool-batch" })
type ParallelRead = boolean | ((args: unknown) => boolean)
const owners = new WeakMap<object, { batch: ToolBatch; read: ParallelRead }>()
const timers = new WeakMap<object, Timing>()

// Only the actual local executor can grant a slot. Tool names and model-generated IDs
// are not capabilities. Keep the model's arguments in memory only until paired.
export function declareTool(execute: object | undefined, id: string, args: unknown, signal: AbortSignal) {
  if (!execute) return
  const owner = owners.get(execute)
  if (owner) owner.batch.declare(execute, id, args, signal)
}

type Slot = {
  execute: object
  id: string
  args: unknown
  index: number
  read: boolean
  queued: number
  start?: () => void
  reject?: (reason: unknown) => void
}

type Span = [number, number]
class Timing {
  private depth = 0
  private since: number
  private spans: Span[] | undefined = []
  constructor(
    private now: () => number,
    readonly start: number,
  ) {
    this.since = start
  }
  private record(end: number) {
    if (!this.spans || end <= this.since) return
    // Bound telemetry even for tools asking for many separate permissions.
    if (this.spans.length >= 16) this.spans = undefined
    else this.spans.push([this.since, end])
  }
  pause() {
    if (this.depth++ === 0) this.record(this.now())
    return () => {
      if (--this.depth === 0) this.since = this.now()
    }
  }
  finish(end: number) {
    if (this.depth) return
    this.record(end)
    return this.spans
  }
}

export function pauseToolTiming(options: object) {
  return timers.get(options)?.pause()
}

// One per assistant step. Both runtimes announce only valid local executions,
// before their asynchronous callbacks can overtake a preceding write.
export class ToolBatch {
  readonly id = crypto.randomUUID()
  private readonly origin = performance.now()
  private readonly stop = new AbortController()
  private readonly signals = new Set<AbortSignal>()
  private queue: Slot[] = []
  private active = 0
  private exclusive = false
  private index = 0
  private readonly waiting = new Set<string>()
  private readonly started = new Set<string>()
  private peak = 0
  private cancelled = 0
  private failures = 0
  private queuedMs = 0
  private runningMs = 0
  private closed = false
  private gap?: ReturnType<typeof setTimeout>

  constructor(
    readonly limit: number,
    private readonly pairTimeout = 2000,
  ) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 10) throw new RangeError("Invalid tool concurrency")
  }

  bind(execute: object, read: ParallelRead) {
    owners.set(execute, { batch: this, read })
  }

  // Duplicate provider IDs are ambiguous. Never describe a possibly started call as safe to reissue.
  notStarted(id: string) {
    return this.waiting.has(id) && !this.started.has(id)
  }

  get dispatched() {
    return this.started.size > 0
  }

  private now = () => Math.round(performance.now() - this.origin)
  abort = () => this.cancel(new DOMException("Tool batch stopped", "AbortError"))

  declare(execute: object, id: string, args: unknown, signal: AbortSignal) {
    const policy = owners.get(execute)?.read
    const read = typeof policy === "function" ? policy(args) : policy === true
    if (this.closed) return
    if (signal.aborted) this.abort()
    if (this.stop.signal.aborted) return
    if (!this.signals.has(signal)) {
      this.signals.add(signal)
      signal.addEventListener("abort", this.abort, { once: true })
    }
    this.waiting.add(id)
    this.queue.push({ execute, id, args, read, index: this.index++, queued: this.now() })
  }

  private cancel(reason: Error) {
    if (this.stop.signal.aborted) return
    clearTimeout(this.gap)
    this.stop.abort(reason)
    this.cancelled += this.queue.length
    for (const slot of this.queue.splice(0)) slot.reject?.(reason)
    this.detach()
  }

  private detach() {
    for (const signal of this.signals) signal.removeEventListener("abort", this.abort)
    this.signals.clear()
  }

  private drain() {
    while (!this.exclusive && this.active < this.limit && this.queue.length) {
      const next = this.queue[0]
      if (this.active && !next.read) return
      if (!next.start) {
        // Native dispatch can hold back callbacks beyond its own concurrency cap.
        // Only time out an actual inversion, never a slow active call or approval.
        if (!this.active && !this.gap && this.queue.some((slot) => slot.start)) {
          this.gap = setTimeout(
            () => this.cancel(new Error("Tool dispatch order could not be established")),
            this.pairTimeout,
          )
        }
        return
      }
      clearTimeout(this.gap)
      this.gap = undefined
      this.queue.shift()
      this.exclusive = !next.read
      this.peak = Math.max(this.peak, ++this.active)
      next.start()
    }
  }

  async run<T>(
    execute: object,
    options: { toolCallId: string; abortSignal?: AbortSignal },
    args: unknown,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const signal = this.stop.signal
    signal.throwIfAborted()
    const slot = this.queue.find(
      (s) => !s.start && s.execute === execute && s.id === options.toolCallId && Object.is(s.args, args),
    )
    if (!slot) {
      const error = new Error("Unmatched tool execution")
      this.cancel(error)
      throw error
    }
    slot.args = undefined
    await new Promise<void>((resolve, reject) => {
      slot.start = resolve
      slot.reject = reject
      // Attach this waiter before resolving any later waiter that arrived first.
      queueMicrotask(() => this.drain())
    })
    const start = this.now()
    const timing = new Timing(this.now, start)
    this.queuedMs += start - slot.queued
    timers.set(options, timing)
    try {
      const combined = options.abortSignal ? AbortSignal.any([signal, options.abortSignal]) : signal
      combined.throwIfAborted()
      this.started.add(slot.id)
      const value = await work(combined)
      const end = this.now()
      if (!value || typeof value !== "object" || !("metadata" in value)) return value
      const metadata = value.metadata as Record<string, unknown> | undefined
      if (toolReceipt(metadata) !== "completed") {
        this.failures++
        return value
      }
      const batch = { id: this.id, index: slot.index, start, end, spans: timing.finish(end) }
      return { ...value, metadata: { ...metadata, redspaceBatch: batch } }
    } catch (error) {
      if (signal.aborted || options.abortSignal?.aborted) this.cancelled++
      else this.failures++
      throw error
    } finally {
      this.runningMs += this.now() - start
      timers.delete(options)
      this.active--
      this.exclusive = false
      this.drain()
    }
  }

  finish() {
    if (this.closed) return
    this.closed = true
    if (this.active || this.queue.length) this.abort()
    else this.detach()
    if (!this.index) return
    log.info("tool.batch", {
      batch: this.id,
      count: this.index,
      limit: this.limit,
      peak: this.peak,
      queuedMs: this.queuedMs,
      runningMs: this.runningMs,
      failed: this.failures,
      cancelled: this.cancelled,
      pending: this.active,
    })
  }
}
