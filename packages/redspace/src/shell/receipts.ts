import { Context, Deferred, Effect } from "effect"
import path from "node:path"
import type { BackgroundShellReceipt } from "@/tool/tool"

// One host observation per launch. Timing out a reader must not cancel the job
// or leave a Promise continuation attached to a long-lived server.
export class ShellCompletion {
  private readonly done = Deferred.makeUnsafe<string>()
  readonly completed = Deferred.await(this.done)
  status?: string

  constructor(receipt: Promise<BackgroundShellReceipt>) {
    void receipt.then(({ exit, stopped }) => {
      const status = typeof exit === "string" ? `signal ${exit}` : `exit ${exit ?? "unknown"}`
      this.status = stopped ? `stopped: ${status}` : status
      Deferred.doneUnsafe(this.done, Effect.succeed(this.status))
    })
  }

  wait(ms: number, signal: AbortSignal) {
    const cancelled = Effect.callback<never>((resume) => {
      const abort = () => resume(Effect.interrupt)
      if (signal.aborted) return abort()
      signal.addEventListener("abort", abort, { once: true })
      return Effect.sync(() => signal.removeEventListener("abort", abort))
    })
    return Effect.raceFirst(this.completed, cancelled).pipe(
      Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.void }),
    )
  }
}

// Owned by a single prompt turn, never by the lifetime of the shell process.
export class ShellReceipts {
  private readonly jobs = new Map<string, ShellCompletion>()
  private readonly collected = new WeakSet<ShellCompletion>()
  private readonly shown = new Map<ShellCompletion, string>()

  constructor(readonly sessionID: string) {}

  track(dir: string, job: ShellCompletion, notify: boolean) {
    this.jobs.set(dir, job)
    if (!notify) this.collected.add(job)
  }

  get(dir: string) {
    return this.jobs.get(dir)
  }

  polled(job: ShellCompletion) {
    this.collected.add(job)
    this.shown.delete(job)
  }

  notice() {
    if (!this.jobs.size) return
    const ready = new Map<ShellCompletion, string>()
    for (const [dir, job] of this.jobs) {
      if (!job.status || this.collected.has(job) || this.shown.has(job)) continue
      // Only the generated ID and the host exit go to the request tail. Never
      // forward the command, description, output or writable status file.
      ready.set(job, `${path.basename(dir)}: ${job.status}`.replace(/[^a-zA-Z0-9 _:-]/g, "?").slice(0, 96))
      if (ready.size === 16) break
    }
    // The request tail isn't conversation history. Keep recent exits available
    // while doing more work, until an explicit poll puts them in history.
    const lines = [...this.shown.values(), ...ready.values()].slice(-16)
    if (!lines.length) return
    return {
      text: ["[RedSpace shell receipts v1] Recent exits this turn:", ...lines].join("\n"),
      acknowledge: () => ready.forEach((line, job) => this.shown.set(job, line)),
    }
  }
}

export const CurrentShellReceipts = Context.Reference<ShellReceipts | undefined>("redspace/ShellReceipts", {
  defaultValue: () => undefined,
})
