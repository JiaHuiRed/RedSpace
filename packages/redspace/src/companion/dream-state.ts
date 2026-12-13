// 261203 Red Companion dream clock/claim domain. A single separately locked desktop worker advances
// only measured online time; eligibility is a pure function of persisted counters. The 24h allowance
// is the one place wall clock is read, and only as a spend cap. Claims, durable attempts and source
// consumption commit together before the model call; isDreamCurrent fences the result afterwards.
// Decisions: docs/notes/proposed/architecture/2026-11-19-companion-heartbeat-dreams.md
import { randomUUID } from "node:crypto"
import { and, asc, desc, eq, exists, gt, gte, isNotNull, isNull, lte, or, sql } from "drizzle-orm"
import * as Database from "@/storage/db"
import { DreamAttemptTable, DreamSourceTable, DreamStateTable } from "./dream-state.sql"

export const REST_IDLE_MS = 30 * 60 * 1000
// Two hours awake plus the half hour she has already been quiet.
export const MIN_ONLINE_MS = 2 * 60 * 60 * 1000 + REST_IDLE_MS
export const ATTEMPT_WINDOW_MS = 24 * 60 * 60 * 1000

export type DreamModel = { providerID: string; modelID: string }
export type DreamResult = "written" | "interrupted" | "unavailable" | "empty" | "failed"
export type DreamPhase = "off" | "awake" | "resting" | "dreaming"

export type DreamClaim = {
  // Companion ID.
  id: string
  runID: string
  sessionID: string
  messageID: string
  model: DreamModel
}

export type DreamStatus = {
  phase: DreamPhase
  model?: DreamModel
  onlineMs: number
  idleMs: number
  lastAttemptAt?: number
  lastDreamAt?: number
  lastResult?: DreamResult
}

type DreamRow = typeof DreamStateTable.$inferSelect

const RESULTS: ReadonlySet<string> = new Set<DreamResult>([
  "written",
  "interrupted",
  "unavailable",
  "empty",
  "failed",
])

const invalidationListeners = new Set<(id: string) => void>()

class ClaimConflict extends Error {}

// Wall values reach us from settings and from older message callers that may still hand over Date.
function wallMs(value: unknown, fallback: number) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.trunc(value))
  if (value instanceof Date) {
    const time = value.getTime()
    if (Number.isFinite(time)) return Math.max(0, Math.trunc(time))
  }
  return fallback
}

function onlineDelta(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function tokenCount(value: number) {
  return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0
}

function modelOf(row: Pick<DreamRow, "provider_id" | "model_id">): DreamModel | undefined {
  if (!row.provider_id || !row.model_id) return undefined
  return { providerID: row.provider_id, modelID: row.model_id }
}

function resultOf(value: string | null | undefined): DreamResult | undefined {
  return value && RESULTS.has(value) ? (value as DreamResult) : undefined
}

function statusOf(row: DreamRow | undefined, phase: DreamPhase, model?: DreamModel): DreamStatus {
  const lastResult = resultOf(row?.last_result)
  return {
    phase,
    ...(model ? { model } : {}),
    onlineMs: row?.online_ms ?? 0,
    idleMs: row?.idle_ms ?? 0,
    ...(row?.last_attempt_at == null ? {} : { lastAttemptAt: row.last_attempt_at }),
    ...(row?.last_dream_at == null ? {} : { lastDreamAt: row.last_dream_at }),
    ...(lastResult ? { lastResult } : {}),
  }
}

function invalidate(id: string) {
  for (const listener of invalidationListeners) {
    try {
      listener(id)
    } catch {
      // A local abort listener must never roll back a committed state change.
    }
  }
}

const enrolled = and(isNotNull(DreamStateTable.provider_id), isNotNull(DreamStateTable.model_id))

function due(now: number, delta = 0) {
  return and(
    gte(DreamStateTable.online_ms, MIN_ONLINE_MS - delta),
    gte(DreamStateTable.idle_ms, REST_IDLE_MS - delta),
    or(isNull(DreamStateTable.last_attempt_at), lte(DreamStateTable.last_attempt_at, now - ATTEMPT_WINDOW_MS)),
  )
}

export function dreamStatus(id: string): DreamStatus {
  return Database.use((db) => {
    const row = db.select().from(DreamStateTable).where(eq(DreamStateTable.companion_id, id)).get()
    const model = row ? modelOf(row) : undefined
    if (!row || !model) return statusOf(row, "off")
    const active = db
      .select({ run_id: DreamAttemptTable.run_id })
      .from(DreamAttemptTable)
      .where(and(eq(DreamAttemptTable.companion_id, id), eq(DreamAttemptTable.status, "attempted")))
      .limit(1)
      .get()
    return statusOf(
      row,
      // Going quiet is enough to fall asleep; the measured awake time only decides whether the
      // night may also produce a paid dream. Being permitted to rest is not permission to spend.
      active ? "dreaming" : row.idle_ms >= REST_IDLE_MS ? "resting" : "awake",
      model,
    )
  })
}

// Setting the same model again is a no-op. Any real enrollment change resets the clock and kills
// unconsumed material, while last_attempt_at survives so toggling cannot release the spend cap.
export function configureDream(id: string, model: DreamModel | null): void {
  const changed = Database.transaction(
    (db) => {
      const row = db
        .select({
          provider_id: DreamStateTable.provider_id,
          model_id: DreamStateTable.model_id,
        })
        .from(DreamStateTable)
        .where(eq(DreamStateTable.companion_id, id))
        .get()

      if (!model) {
        if (!row) {
          db.insert(DreamStateTable).values({ companion_id: id }).run()
          return false
        }
        if (!row.provider_id && !row.model_id) return false
        db.update(DreamStateTable)
          .set({ provider_id: null, model_id: null, online_ms: 0, idle_ms: 0, enabled_at: null })
          .where(eq(DreamStateTable.companion_id, id))
          .run()
        db.update(DreamSourceTable)
          .set({ consumed: 1 })
          .where(and(eq(DreamSourceTable.companion_id, id), eq(DreamSourceTable.consumed, 0)))
          .run()
        return true
      }

      if (row?.provider_id === model.providerID && row.model_id === model.modelID) return false

      const enabled_at = Date.now()
      if (!row) {
        db.insert(DreamStateTable)
          .values({
            companion_id: id,
            provider_id: model.providerID,
            model_id: model.modelID,
            enabled_at,
          })
          .run()
        return true
      }
      db.update(DreamStateTable)
        .set({
          provider_id: model.providerID,
          model_id: model.modelID,
          online_ms: 0,
          idle_ms: 0,
          enabled_at,
        })
        .where(eq(DreamStateTable.companion_id, id))
        .run()
      db.update(DreamSourceTable)
        .set({ consumed: 1 })
        .where(and(eq(DreamSourceTable.companion_id, id), eq(DreamSourceTable.consumed, 0)))
        .run()
      return true
    },
    { behavior: "immediate" },
  )
  if (changed) invalidate(id)
}

// Only accepted, current-enrollment user messages become dream sources. No transcript is read here.
export function recordDreamActivity(input: {
  companionID: string
  sessionID: string
  messageID: string
  createdAt: number
}): void {
  const createdAt = wallMs(input.createdAt, Date.now())
  const accepted = Database.transaction(
    (db) => {
      const row = db
        .select({
          provider_id: DreamStateTable.provider_id,
          model_id: DreamStateTable.model_id,
          enabled_at: DreamStateTable.enabled_at,
          last_attempt_at: DreamStateTable.last_attempt_at,
          last_source_at: DreamStateTable.last_source_at,
        })
        .from(DreamStateTable)
        .where(eq(DreamStateTable.companion_id, input.companionID))
        .get()
      if (!row?.provider_id || !row.model_id || row.enabled_at == null) return false
      // Material from before enrollment, or from before the last attempt, is never a new dream source.
      if (createdAt < row.enabled_at) return false
      if (row.last_attempt_at != null && createdAt <= row.last_attempt_at) return false

      const inserted = db
        .insert(DreamSourceTable)
        .values({
          companion_id: input.companionID,
          session_id: input.sessionID,
          message_id: input.messageID,
          created_at: createdAt,
          consumed: 0,
        })
        .onConflictDoNothing()
        .returning({ message_id: DreamSourceTable.message_id })
        .get()
      if (!inserted) return false

      db.update(DreamStateTable)
        .set({
          idle_ms: 0,
          last_source_at: row.last_source_at == null ? createdAt : Math.max(row.last_source_at, createdAt),
        })
        .where(eq(DreamStateTable.companion_id, input.companionID))
        .run()
      return true
    },
    { behavior: "immediate" },
  )
  if (accepted) invalidate(input.companionID)
}

// The enrollment read also tells the owner whether this measured delta can make anyone due.
// SQLite max() returns null for no enrolled companions, so we never take a write lock while off.
export function advanceDreamTime(deltaMs: number): boolean {
  const delta = onlineDelta(deltaMs)
  return Database.use((db) => {
    // Probe the pending-source index only for due companions. A quiet day without material
    // must not open an empty immediate transaction at every tick.
    const waiting = db
      .select({ id: DreamSourceTable.message_id })
      .from(DreamSourceTable)
      .where(and(
        eq(DreamSourceTable.companion_id, DreamStateTable.companion_id),
        eq(DreamSourceTable.consumed, 0),
        or(isNull(DreamStateTable.last_attempt_at), gt(DreamSourceTable.created_at, DreamStateTable.last_attempt_at)),
      ))
    const ready = sql<number | null>`max(case when ${due(Date.now(), delta)} then ${exists(waiting)} else 0 end)`
    const clock = db
      .select({ ready })
      .from(DreamStateTable)
      .where(enrolled)
      .get()
    if (clock?.ready == null) return false
    if (delta) {
      db.update(DreamStateTable)
        .set({
          online_ms: sql`${DreamStateTable.online_ms} + ${delta}`,
          idle_ms: sql`${DreamStateTable.idle_ms} + ${delta}`,
        })
        .where(enrolled)
        .run()
    }
    return clock.ready === 1
  })
}

export function claimDream(now: number): DreamClaim | undefined {
  const wall = wallMs(now, Date.now())
  try {
    return Database.transaction(
      (db) => {
        const candidates = db
          .select({
            companion_id: DreamStateTable.companion_id,
            provider_id: DreamStateTable.provider_id,
            model_id: DreamStateTable.model_id,
            last_attempt_at: DreamStateTable.last_attempt_at,
          })
          .from(DreamStateTable)
          .where(and(enrolled, due(wall)))
          .orderBy(asc(DreamStateTable.companion_id))
          .all()

        for (const row of candidates) {
          if (!row.provider_id || !row.model_id) continue
          const active = db
            .select({ run_id: DreamAttemptTable.run_id })
            .from(DreamAttemptTable)
            .where(
              and(
                eq(DreamAttemptTable.companion_id, row.companion_id),
                eq(DreamAttemptTable.status, "attempted"),
              ),
            )
            .limit(1)
            .get()
          if (active) continue

          // Keep the oldest waiting conversation first. Within it, use the latest accepted
          // exchange in the same (created, id) order as MessageV2.page and prepare().
          const pending = and(
            eq(DreamSourceTable.companion_id, row.companion_id),
            eq(DreamSourceTable.consumed, 0),
            row.last_attempt_at == null ? undefined : gt(DreamSourceTable.created_at, row.last_attempt_at),
          )
          const nextSession = db
            .select({ session_id: DreamSourceTable.session_id })
            .from(DreamSourceTable)
            .where(pending)
            .orderBy(asc(DreamSourceTable.created_at), asc(DreamSourceTable.message_id))
            .limit(1)
          const source = db
            .select({
              session_id: DreamSourceTable.session_id,
              message_id: DreamSourceTable.message_id,
            })
            .from(DreamSourceTable)
            .where(and(pending, eq(DreamSourceTable.session_id, nextSession)))
            .orderBy(desc(DreamSourceTable.created_at), desc(DreamSourceTable.message_id))
            .limit(1)
            .get()
          if (!source) continue

          // Second check: reserve the clock only if the row selected above is still claimable.
          const reserved = db
            .update(DreamStateTable)
            .set({ online_ms: 0, idle_ms: 0, last_attempt_at: wall })
            .where(
              and(
                eq(DreamStateTable.companion_id, row.companion_id),
                eq(DreamStateTable.provider_id, row.provider_id),
                eq(DreamStateTable.model_id, row.model_id),
                due(wall),
              ),
            )
            .returning({ companion_id: DreamStateTable.companion_id })
            .get()
          if (!reserved) continue

          // Older material from this conversation is superseded even if no request is sent.
          // The immediate transaction prevents a new message from joining this set mid-claim.
          const consumed = db
            .update(DreamSourceTable)
            .set({ consumed: 1 })
            .where(and(pending, eq(DreamSourceTable.session_id, source.session_id)))
            .run()
          if (!consumed.changes) throw new ClaimConflict()

          const runID = randomUUID()
          db.insert(DreamAttemptTable)
            .values({
              run_id: runID,
              companion_id: row.companion_id,
              session_id: source.session_id,
              message_id: source.message_id,
              provider_id: row.provider_id,
              model_id: row.model_id,
              status: "attempted",
              claimed_at: wall,
            })
            .run()
          return {
            id: row.companion_id,
            runID,
            sessionID: source.session_id,
            messageID: source.message_id,
            model: { providerID: row.provider_id, modelID: row.model_id },
          }
        }
        return undefined
      },
      { behavior: "immediate" },
    )
  } catch (error) {
    if (error instanceof ClaimConflict) return undefined
    throw error
  }
}

// Post-await fence: the attempt is still the one this owner recorded, and consent was not changed.
export function isDreamCurrent(claim: DreamClaim): boolean {
  return Database.use((db) => {
    const attempt = db
      .select({ run_id: DreamAttemptTable.run_id })
      .from(DreamAttemptTable)
      .where(
        and(
          eq(DreamAttemptTable.run_id, claim.runID),
          eq(DreamAttemptTable.companion_id, claim.id),
          eq(DreamAttemptTable.session_id, claim.sessionID),
          eq(DreamAttemptTable.message_id, claim.messageID),
          eq(DreamAttemptTable.provider_id, claim.model.providerID),
          eq(DreamAttemptTable.model_id, claim.model.modelID),
          eq(DreamAttemptTable.status, "attempted"),
        ),
      )
      .limit(1)
      .get()
    if (!attempt) return false
    const state = db
      .select({ provider_id: DreamStateTable.provider_id, model_id: DreamStateTable.model_id })
      .from(DreamStateTable)
      .where(eq(DreamStateTable.companion_id, claim.id))
      .get()
    return state?.provider_id === claim.model.providerID && state.model_id === claim.model.modelID
  })
}

export function finishDream(
  claim: DreamClaim,
  result: DreamResult,
  usage?: { input: number; output: number },
): void {
  if (!RESULTS.has(result)) return
  Database.transaction(
    (db) => {
      // 261203 Red Close the attempt even when consent changed mid-flight. Otherwise disabling while
      // a dream is in the air leaves an "attempted" row that permanently blocks the next claim.
      const finishedAt = Date.now()
      const updated = db
        .update(DreamAttemptTable)
        .set({
          status: result,
          finished_at: finishedAt,
          ...(usage
            ? { input_tokens: tokenCount(usage.input), output_tokens: tokenCount(usage.output) }
            : {}),
        })
        .where(
          and(
            eq(DreamAttemptTable.run_id, claim.runID),
            eq(DreamAttemptTable.companion_id, claim.id),
            eq(DreamAttemptTable.provider_id, claim.model.providerID),
            eq(DreamAttemptTable.model_id, claim.model.modelID),
            eq(DreamAttemptTable.status, "attempted"),
          ),
        )
        .returning({ run_id: DreamAttemptTable.run_id })
        .get()
      if (!updated) return

      const state = db
        .select({ provider_id: DreamStateTable.provider_id, model_id: DreamStateTable.model_id })
        .from(DreamStateTable)
        .where(eq(DreamStateTable.companion_id, claim.id))
        .get()
      if (state?.provider_id !== claim.model.providerID || state.model_id !== claim.model.modelID) return

      db.update(DreamStateTable)
        .set({
          last_result: result,
          ...(result === "written" ? { last_dream_at: finishedAt } : {}),
          // No request left this process (bad price, missing model): it was not a paid attempt, so
          // it must not block the next 24h window. The consumed message stays spent.
          ...(result === "unavailable" ? { last_attempt_at: null } : {}),
        })
        .where(eq(DreamStateTable.companion_id, claim.id))
        .run()
    },
    { behavior: "immediate" },
  )
}

// Called when the single owner is acquired: a leftover attempted row is ambiguous and must never be
// replayed. It stays consumed, and the next dream needs a new user source and a new allowance.
export function interruptDreams(): void {
  Database.transaction(
    (db) => {
      const finishedAt = Date.now()
      const interrupted = db
        .update(DreamAttemptTable)
        .set({ status: "interrupted", finished_at: finishedAt })
        .where(eq(DreamAttemptTable.status, "attempted"))
        .returning({ companion_id: DreamAttemptTable.companion_id })
        .all()
      for (const row of interrupted) {
        db.update(DreamStateTable)
          .set({ last_result: "interrupted" })
          .where(eq(DreamStateTable.companion_id, row.companion_id))
          .run()
      }
    },
    { behavior: "immediate" },
  )
}

// Local, in-process invalidation for the owner's abort path. Not persisted and not broadcast.
export function onDreamInvalidation(listener: (id: string) => void): () => void {
  invalidationListeners.add(listener)
  return () => {
    invalidationListeners.delete(listener)
  }
}
