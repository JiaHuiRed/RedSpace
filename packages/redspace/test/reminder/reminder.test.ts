import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { Flag } from "@redcode-ai/core/flag/flag"
import { Database } from "../../src/storage/db"
import { Reminder } from "../../src/reminder/reminder"
import { ReminderTable } from "../../src/reminder/reminder.sql"

const utc = (iso: string) => Date.parse(iso)
const monday = utc("2026-01-05T00:00:00Z")
const shanghai = { kind: "weekly" as const, weekday: 5, hour: 17, minute: 0, zone: "Asia/Shanghai" }

afterEach(() => {
  Database.use((db) => db.delete(ReminderTable).run())
  Database.close()
})

test("a one-off reminder persists exactly one delivery and one announcement across DB reopen", () => {
  const before = Flag.REDCODE_DB
  const dir = mkdtempSync(join(tmpdir(), "redspace-reminder-"))
  Database.close()
  Flag.REDCODE_DB = join(dir, "reminders.db")
  try {
    const at = monday + 1000
    const row = Reminder.create({ text: "Ship the notes", schedule: { kind: "once", at } }, monday)
    expect(row?.next_at).toBe(at)
    expect(Reminder.tick(at - 1)).toBe(0)
    expect(Reminder.tick(at)).toBe(1)
    Database.close()
    expect(Reminder.tick(at + 1)).toBe(0)
    const deliveries = Reminder.history()
    expect(deliveries).toHaveLength(1)
    expect(deliveries[0]).toMatchObject({ text: "Ship the notes", scheduled_at: at, announced_at: null })
    expect(Reminder.announce(at + 1)).toHaveLength(1)
    Database.close()
    expect(Reminder.announce(at + 2)).toEqual([])
    expect(Reminder.history()).toHaveLength(1)
    expect(Reminder.list()[0]?.next_at).toBeNull()
  } finally {
    Database.close()
    Flag.REDCODE_DB = before
    rmSync(dir, { recursive: true, force: true })
  }
})

test("weekly recovery coalesces missed weeks and preserves the local wall-clock schedule", () => {
  expect(Reminder.create({ text: "Changelog", schedule: shanghai }, monday)?.next_at).toBe(utc("2026-01-09T09:00:00Z"))
  const resumed = utc("2026-02-05T10:00:00Z")
  expect(Reminder.tick(resumed)).toBe(1)
  expect(Reminder.tick(resumed)).toBe(0)
  expect(Reminder.list()[0]?.next_at).toBe(utc("2026-02-06T09:00:00Z"))
  expect(Reminder.history()).toHaveLength(1)
})

test("pause suppresses weekly delivery, run now leaves the schedule in place, resume starts in the future", () => {
  const row = Reminder.create({ text: "Changelog", schedule: shanghai }, monday)!
  expect(Reminder.act(row.id, "pause", monday)).toBe(true)
  const next = utc("2026-01-10T09:00:00Z")
  expect(Reminder.tick(next)).toBe(0)
  expect(Reminder.act(row.id, "run", next)).toBe(true)
  expect(Reminder.list()[0]?.next_at).toBe(row.next_at)
  expect(Reminder.act(row.id, "resume", next)).toBe(true)
  expect(Reminder.list()[0]?.next_at).toBe(utc("2026-01-16T09:00:00Z"))
  expect(Reminder.history()).toHaveLength(1)
})

test("weekly calendar survives spring and fall changes without double firing", () => {
  const timing = { ...shanghai, weekday: 7, hour: 2, minute: 30, zone: "America/New_York" }
  const spring = Reminder.nextWeekly(timing, utc("2026-03-07T00:00:00Z"))!
  expect(spring).toBe(utc("2026-03-08T07:30:00Z"))
  expect(Reminder.nextWeekly(timing, spring)).toBe(utc("2026-03-15T06:30:00Z"))
  const fall = { ...timing, hour: 1 }
  const first = Reminder.nextWeekly(fall, utc("2026-10-31T00:00:00Z"))!
  expect(first).toBe(utc("2026-11-01T05:30:00Z"))
  expect(Reminder.nextWeekly(fall, first)).toBe(utc("2026-11-08T06:30:00Z"))
})

test("past one-off times and unknown zones do not create jobs", () => {
  expect(Reminder.create({ text: "Past", schedule: { kind: "once", at: monday } }, monday)).toBeUndefined()
  expect(Reminder.create({ text: "Zone", schedule: { ...shanghai, zone: "Mars/Olympus" } }, monday)).toBeUndefined()
  expect(Reminder.list()).toEqual([])
})
