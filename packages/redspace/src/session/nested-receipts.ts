import { toolReceipt } from "./tool-receipt"

type Outcome = ReturnType<typeof toolReceipt> | "not-started" | "unknown"
type Details = { denied: boolean; writeChecked: boolean }

// The program can handle an exception and return normally. Its own outcome
// never proves a child ran or completed. Keep one small receipt per dispatch.
export class ChildReceipt {
  private started = false
  private read = false
  private outcome?: Outcome
  private evidence?: () => Details
  private readonly tool: string

  constructor(private readonly callID: string, name: string) {
    this.tool = /^[a-zA-Z0-9_.-]{1,80}$/.test(name) ? name : "external"
  }

  dispatch(read: boolean, evidence?: () => Details) {
    this.started = true
    this.read = read
    this.evidence = evidence
  }

  settle(metadata?: Record<string, unknown>) {
    const receipt = toolReceipt(metadata)
    this.outcome = receipt === "failed" && !this.read ? "unknown" : receipt
  }

  rejected(cancelled: boolean) {
    if (this.outcome) return
    if (!this.started) this.outcome = cancelled ? "not-started" : "blocked"
    else if (this.read) this.outcome = "failed"
  }

  snapshot() {
    const proof = this.evidence?.()
    const state = proof?.denied ? "blocked" : this.outcome ?? (this.started ? "unknown" : "not-started")
    const effect = proof?.writeChecked ? "write-checked" : !this.started || state === "blocked" ? "none" :
      this.read ? "read" : "unverified"
    return { callID: this.callID, tool: this.tool, started: this.started, state, effect }
  }
}

// Scoped to a single assistant message. No child arguments or output are
// copied into the receipt, model history, or recovery log.
export class NestedReceipts {
  private readonly groups = new Map<string, ChildReceipt[]>()

  plan(parent: string, id: string, name: string) {
    const group = this.groups.get(parent) ?? []
    const child = new ChildReceipt(id, name)
    group.push(child)
    this.groups.set(parent, group)
    return child
  }

  hint(tool: string, parent: string) {
    const group = tool === "run_code" && this.groups.get(parent)
    if (!group || !group.length) return ""
    // Dispatch is capped at 64 calls. Never replay a child on the strength of its parent failing.
    const rows = group.map((child, i) => {
      const entry = child.snapshot()
      return `#${i + 1} ${entry.tool} ${entry.state}`
    })
    return `Child calls: ${rows.join(", ")}. Check unknown effects before retrying.`
  }

  metadata(tool: string, parent: string) {
    const group = tool === "run_code" && this.groups.get(parent)
    if (!group) return {}
    return { nestedCalls: { parent, children: group.map((child) => child.snapshot()) } }
  }
}
