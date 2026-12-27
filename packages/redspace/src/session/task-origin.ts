import { Context } from "effect"
import { and, eq, sql } from "drizzle-orm"
import { Database } from "@/storage/db"
import type { SessionID, MessageID } from "./schema"
import { GoalTable } from "./session.sql"

export type Origin = {
  rootSessionID: SessionID
  rootTurnID: MessageID
  budget?: { created: number; limit: number }
}

// Passed through the dispatch effect only. Tool input and message metadata
// are never trusted to assign consumption to another session.
export const Active = Context.Reference<(Origin & { child: SessionID }) | undefined>(
  "redspace/TaskOrigin", { defaultValue: () => undefined },
)

function goal(sessionID: SessionID) {
  return Database.use((db) => db.select({
    created: GoalTable.time_created, status: GoalTable.status, used: GoalTable.tokens_used,
  }).from(GoalTable).where(eq(GoalTable.session_id, sessionID)).get())
}

export function activeGoal(sessionID: SessionID) {
  const current = goal(sessionID)
  return current?.status === "active" ? current.created : undefined
}

export function capture(parent: SessionID, turn: MessageID, limit: number, active?: Origin & { child: SessionID }): Origin {
  if (active?.child === parent) {
    const { rootSessionID, rootTurnID, budget } = active
    return { rootSessionID, rootTurnID, budget }
  }
  const current = goal(parent)
  return {
    rootSessionID: parent,
    rootTurnID: turn,
    ...(current?.status === "active" ? { budget: { created: current.created, limit } } : {}),
  }
}

export function blocked(origin: Origin) {
  if (!origin.budget) return
  const current = goal(origin.rootSessionID)
  if (!current || current.created !== origin.budget.created || current.status !== "active")
    return "The original goal is no longer active. Dispatch a new task to continue."
  if (current.used >= origin.budget.limit) return "The original goal's token budget is exhausted."
}

export function charge(origin: Origin, tokens: number) {
  const budget = origin.budget
  if (!budget || !Number.isSafeInteger(tokens) || tokens <= 0) return
  // A goal can be replaced while a model response is in flight.
  Database.use((db) => db.update(GoalTable)
    .set({ tokens_used: sql`${GoalTable.tokens_used} + ${tokens}` })
    .where(and(eq(GoalTable.session_id, origin.rootSessionID), eq(GoalTable.time_created, budget.created)))
    .run())
}
