import { randomUUID } from "node:crypto"
import { DateTime, IANAZone } from "luxon"
import { Clock, Effect, Schedule, Schema } from "effect"
import * as Console from "effect/Console"
import { and, asc, desc, eq, isNull, lte } from "drizzle-orm"
import { Database } from "@/storage/db"
import { ReminderRunTable, ReminderTable } from "./reminder.sql"

const integer = (from: number, to: number) => Schema.Int.check(Schema.isBetween({ minimum: from, maximum: to }))

export const Timing = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("once"), at: integer(0, 8_640_000_000_000_000) }),
  Schema.Struct({
    kind: Schema.Literal("weekly"),
    weekday: integer(1, 7),
    hour: integer(0, 23),
    minute: integer(0, 59),
    zone: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(128)),
  }),
])

export const Input = Schema.Struct({
  text: Schema.Trimmed.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  schedule: Timing,
})
export const State = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  schedule: Timing,
  next_at: Schema.NullOr(Schema.Int),
  paused: Schema.Boolean,
  created_at: Schema.Int,
})
export const Run = Schema.Struct({
  id: Schema.String,
  reminder_id: Schema.String,
  text: Schema.String,
  scheduled_at: Schema.Int,
  delivered_at: Schema.Int,
  announced_at: Schema.NullOr(Schema.Int),
})
export const Action = Schema.Literals(["pause", "resume", "run", "delete"])

const batch = 50

export function nextWeekly(schedule: Extract<typeof Timing.Type, { kind: "weekly" }>, after: number) {
  if (!IANAZone.isValidZone(schedule.zone)) return undefined
  const local = DateTime.fromMillis(after, { zone: schedule.zone })
  if (!local.isValid) return undefined
  const day = local.startOf("day").plus({ days: (schedule.weekday - local.weekday + 7) % 7 })
  // Build from the civil date each week so a DST gap cannot shift later weeks.
  const at = (date: DateTime) =>
    Math.min(
      ...date
        .set({ hour: schedule.hour, minute: schedule.minute })
        .getPossibleOffsets()
        .map((v) => v.toMillis()),
    )
  const first = at(day)
  return first > after ? first : at(day.plus({ weeks: 1 }))
}

function nextTime(input: typeof Input.Type, now: number) {
  const next = input.schedule.kind === "once" ? input.schedule.at : nextWeekly(input.schedule, now)
  if (next === undefined || !Number.isFinite(next) || next <= now) return
  return next
}

export function update(id: string, input: typeof Input.Type, now: number) {
  const next = nextTime(input, now)
  if (next === undefined) return
  return Database.use((db) => db.update(ReminderTable).set({ ...input, next_at: next })
    .where(eq(ReminderTable.id, id)).returning().get())
}

export function create(input: typeof Input.Type, now: number) {
  const next = nextTime(input, now)
  if (next === undefined) return
  const row = { ...input, id: randomUUID(), next_at: next, created_at: now, paused: false }
  Database.use((db) => db.insert(ReminderTable).values(row).run())
  return row
}

export function list() {
  return Database.use((db) => db.select().from(ReminderTable).orderBy(desc(ReminderTable.created_at)).all())
}

export function history() {
  return Database.use((db) =>
    db
      .select()
      .from(ReminderRunTable)
      .orderBy(desc(ReminderRunTable.delivered_at), desc(ReminderRunTable.id))
      .limit(batch)
      .all(),
  )
}

export function act(id: string, action: typeof Action.Type, now: number) {
  return Database.transaction(
    (db) => {
      const row = db.select().from(ReminderTable).where(eq(ReminderTable.id, id)).get()
      if (!row) return false
      if (action === "delete") {
        db.delete(ReminderTable).where(eq(ReminderTable.id, id)).run()
        return true
      }
      if (action === "run") {
        db.insert(ReminderRunTable)
          .values({
            id: randomUUID(),
            reminder_id: id,
            text: row.text,
            scheduled_at: now,
            delivered_at: now,
          })
          .run()
        return true
      }
      const next =
        action === "resume" && row.paused && row.schedule.kind === "weekly"
          ? (nextWeekly(row.schedule, now) ?? null)
          : row.next_at
      db.update(ReminderTable)
        .set({ paused: action === "pause", next_at: next })
        .where(eq(ReminderTable.id, id))
        .run()
      return true
    },
    { behavior: "immediate" },
  )
}

export function tick(now: number) {
  const condition = and(eq(ReminderTable.paused, false), lte(ReminderTable.next_at, now))
  if (!Database.use((db) => db.select({ id: ReminderTable.id }).from(ReminderTable).where(condition).get())) return 0
  return Database.transaction(
    (db) => {
      const due = db
        .select()
        .from(ReminderTable)
        .where(condition)
        .orderBy(asc(ReminderTable.next_at))
        .limit(batch)
        .all()
      for (const row of due) {
        if (row.next_at === null) continue
        db.insert(ReminderRunTable)
          .values({
            id: randomUUID(),
            reminder_id: row.id,
            text: row.text,
            scheduled_at: row.next_at,
            delivered_at: now,
          })
          .run()
        const next = row.schedule.kind === "weekly" ? (nextWeekly(row.schedule, now) ?? null) : null
        db.update(ReminderTable).set({ next_at: next }).where(eq(ReminderTable.id, row.id)).run()
      }
      return due.length
    },
    { behavior: "immediate" },
  )
}

export function announce(now: number) {
  const pending = isNull(ReminderRunTable.announced_at)
  if (!Database.use((db) => db.select({ id: ReminderRunTable.id }).from(ReminderRunTable).where(pending).get()))
    return []
  return Database.transaction(
    (db) => {
      const rows = db
        .select()
        .from(ReminderRunTable)
        .where(pending)
        .orderBy(asc(ReminderRunTable.delivered_at), asc(ReminderRunTable.id))
        .limit(batch)
        .all()
      for (const row of rows) {
        db.update(ReminderRunTable).set({ announced_at: now }).where(eq(ReminderRunTable.id, row.id)).run()
      }
      return rows.map((row) => ({ ...row, announced_at: now }))
    },
    { behavior: "immediate" },
  )
}

export const loop = Clock.currentTimeMillis.pipe(
  Effect.map(tick),
  Effect.catchCause((cause) => Console.warn("Reminder scheduler tick failed", cause)),
  Effect.repeat(Schedule.spaced("5 seconds")),
)

export * as Reminder from "./reminder"
