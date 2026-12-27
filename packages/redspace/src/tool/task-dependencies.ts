import { Context, Effect } from "effect"
import type { SessionID } from "@/session/schema"

// Each dispatch owns a fresh set, including when a task_id is reused. Tool
// callbacks and steering inherit it through the existing Effect bridge.
export class TaskDependencies {
  readonly pending = new Map<string, Effect.Effect<string>>()
  readonly polled = new Map<string, string>()
  readonly owner = Symbol()
  closed = false
  waiting = false

  constructor(readonly sessionID: SessionID) {}

  // No command, output or path is copied into a wake-up. Keep at most 16
  // ASCII receipts per prompt, including failures and unknown exits.
  readonly collect = Effect.gen({ self: this }, function* () {
    const receipts: string[] = []
    for (const [key, wait] of this.pending) {
      this.waiting = true
      const receipt = yield* wait
      this.waiting = false
      if (this.pending.get(key) !== wait) continue
      this.pending.delete(key)
      // A status file is writable. It can suppress a redundant wake-up only
      // after the host independently observed the exact same exit.
      const seen = this.polled.get(key)
      this.polled.delete(key)
      if (seen === receipt) continue
      receipts.push(receipt.replace(/[^a-zA-Z0-9 _:-]/g, "?").slice(0, 96))
      if (receipts.length === 16) break
    }
    if (!receipts.length) return
    return [
      "[RedSpace background receipts v1]",
      ...receipts,
      "Review the results before reporting. Use the original poll arguments or task_status for details; do not relaunch.",
    ].join("\n")
  })
}

export const TaskOwner = Context.Reference<TaskDependencies | undefined>("redspace/TaskOwner", {
  defaultValue: () => undefined,
})
