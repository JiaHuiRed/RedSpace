import { Global } from "@redcode-ai/core/global"
import { addCache, cacheHitPercent, emptyCache } from "@redcode-ai/core/util/cache-rate"
import * as Log from "@redcode-ai/core/util/log"
import { classifyTool } from "@redcode-ai/ui/pet-state"
import { TURN_CAP, type BabyReport, type BabyTurn } from "@redcode-ai/ui/token-baby"
import { babyStore } from "@redcode-ai/ui/token-baby-store"
import type { MessageV2 } from "./message-v2"
import type { Session } from "./session"

const edits = new Set(["edit", "write", "apply_patch"])
const log = Log.create({ service: "session.token-baby" })

// A queued prompt can be claimed by a different loop. Only IDs seen on a
// live local submission qualify, never stored messages or automatic follow-ups.
const submitted = new Map<string, string>()
export function noteBabyInput(sessionID: string, userID: string | undefined) {
  if (!userID || !babyStore(Global.Path.state).exists()) return
  submitted.set(userID, sessionID)
  if (submitted.size > 512) submitted.delete(submitted.keys().next().value!)
}

// Live processor notifications only. Nothing in the history projection, replay,
// branch switch or GUI/TUI streams is allowed to manufacture another receipt.
export function beginBabyTurn(sessionID: string, userID: string, created: number) {
  if (submitted.get(userID) !== sessionID) return
  submitted.delete(userID)
  const store = babyStore(Global.Path.state)
  if (process.argv.includes("--trial") || !store.exists()) return
  const turn: BabyTurn = { output: 0, activity: "chat", failed: false, recovered: false }
  const report: BabyReport = { output: 0, tools: 0 }
  const cache = emptyCache()
  const requests = new Set<string>()
  const errors = new Map<string, number>()
  let skipped = false
  return {
    step(tokens: MessageV2.StepFinishPart["tokens"], limit: number, request?: string) {
      if (!Number.isSafeInteger(tokens.output) || tokens.output < 0) return
      if (request && requests.has(request)) return
      if (request) requests.add(request)
      report.output += tokens.output
      if (tokens.context !== undefined) report.context = tokens.context
      else delete report.context
      if (limit > 0) report.limit = limit
      else delete report.limit
      addCache(cache, tokens)
      turn.output = Math.min(TURN_CAP, report.output)
    },
    tool(name: string, result: "completed" | "error" | "rejected", started: number) {
      if (result === "rejected") {
        skipped = true
        return
      }
      const kind = edits.has(name) ? "coding" : classifyTool(name)
      if (kind === "coding" || (kind === "searching" && turn.activity === "chat")) turn.activity = kind
      if (result === "error") {
        turn.failed = true
        if (edits.has(name)) errors.set(name, Date.now())
        return
      }
      report.tools++
      // A parallel edit that happened to finish later is not a retry.
      const failedAt = errors.get(name)
      if (failedAt !== undefined && started > failedAt) turn.recovered = true
    },
    finish(last: Pick<MessageV2.Assistant, "time" | "tokens">, ledger: Session.Info["tokens"]) {
      if (skipped || !turn.output) return
      try {
        const decoded = last.tokens.output + last.tokens.reasoning
        const { firstChunk, completed } = last.time
        if (firstChunk && completed && completed > firstChunk && decoded > 0)
          report.tps = Math.round((decoded / (completed - firstChunk)) * 1000 * 10) / 10
        const hit = cacheHitPercent(cache, 2)
        if (hit !== undefined) report.hit = hit
        if (ledger)
          report.total = ledger.input + ledger.output + ledger.reasoning + ledger.cache.read + ledger.cache.write
        turn.report = report
        store.settle(userID, created, turn)
      } catch {
        // A locked or damaged pet profile must not fail the user's turn.
        log.warn("Skipped unavailable local pet record")
      }
    },
  }
}

export type BabyObserver = ReturnType<typeof beginBabyTurn>
