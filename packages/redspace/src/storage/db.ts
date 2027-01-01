import { profileName } from "@redcode-ai/core/profile"
import { type SQLiteBunDatabase } from "drizzle-orm/bun-sqlite"
import { type SQLiteBunTransaction } from "drizzle-orm/bun-sqlite/session"
import { migrate } from "drizzle-orm/bun-sqlite/migrator"
export * from "drizzle-orm"
import { RuntimeFlags } from "@/effect/runtime-flags"
import { LocalContext } from "@/util/local-context"
import { Global } from "@redcode-ai/core/global"
import * as Log from "@redcode-ai/core/util/log"
import { NamedError } from "@redcode-ai/core/util/error"
import path from "path"
import { readFileSync, readdirSync, existsSync } from "fs"
import { Flag } from "@redcode-ai/core/flag/flag"
import { EffectBridge } from "@/effect/bridge"
import { init } from "#db"
import { Volumes } from "./volumes"
import { Effect, Schema } from "effect"

declare const REDCODE_MIGRATIONS: { sql: string; timestamp: number; name: string }[] | undefined

export const NotFoundError = NamedError.create("NotFoundError", {
  message: Schema.String,
})

const log = Log.create({ service: "db" })

type DatabaseFlags = Pick<RuntimeFlags.Info, "skipMigrations">

const readRuntimeFlags = () =>
  Effect.runSync(RuntimeFlags.Service.useSync((flags) => flags).pipe(Effect.provide(RuntimeFlags.defaultLayer)))

export function getChannelPath() {
  return path.join(Global.Path.data, `${profileName()}.db`)
}

export const getPath = (flags?: Pick<DatabaseFlags, "skipMigrations">) => {
  if (Flag.REDCODE_DB) {
    if (Flag.REDCODE_DB === ":memory:" || path.isAbsolute(Flag.REDCODE_DB)) return Flag.REDCODE_DB
    return path.join(Global.Path.data, Flag.REDCODE_DB)
  }
  return getChannelPath()
}

type Client = ReturnType<typeof init>
export type Transaction = SQLiteBunTransaction<Client["_"]["relations"]>

type Journal = { sql: string; timestamp: number; name: string }[]

// Drizzle's migrate overloads trigger expensive variance checks here; narrow to the journal overload we actually use.
const migrateFromJournal = migrate as unknown as (db: SQLiteBunDatabase, entries: Journal) => void

function applyMigrations(db: SQLiteBunDatabase, entries: Journal) {
  migrateFromJournal(db, entries)
}

function time(tag: string) {
  const match = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(tag)
  if (!match) return 0
  return Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  )
}

function migrations(dir: string): Journal {
  const dirs = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)

  const sql = dirs
    .map((name) => {
      const file = path.join(dir, name, "migration.sql")
      if (!existsSync(file)) return
      return {
        sql: readFileSync(file, "utf-8"),
        timestamp: time(name),
        name,
      }
    })
    .filter(Boolean) as Journal

  return sql.sort((a, b) => a.timestamp - b.timestamp)
}

let client: Client | undefined
let loaded = false
let files: Volumes | undefined

export function volumes() {
  if (!files) throw new Error("Database is not open")
  return files
}

export const Client = Object.assign(
  (flags?: DatabaseFlags): Client => {
    if (loaded) return client as Client

    // Resolving the Effect config layer is only necessary when opening the database.
    flags ??= readRuntimeFlags()
    const dbPath = getPath(flags)
    log.info("opening database", { path: dbPath })

    const db = init(dbPath)

    db.run("PRAGMA journal_mode = WAL")
    db.run("PRAGMA synchronous = NORMAL")
    db.run("PRAGMA busy_timeout = 5000")
    db.run("PRAGMA cache_size = -64000")
    db.run("PRAGMA foreign_keys = ON")
    db.run("PRAGMA wal_checkpoint(PASSIVE)")

    // 261009 Red 跳过迁移不改 SQL、不写 journal；语义见 docs/notes/implemented/bug-fix/2026-10-09-database-audit-safety.md。
    if (flags.skipMigrations) log.info("skipping schema migrations")
    if (!flags.skipMigrations) {
      const entries =
        typeof REDCODE_MIGRATIONS !== "undefined"
          ? REDCODE_MIGRATIONS
          : migrations(path.join(import.meta.dirname, "../../migration"))
      if (entries.length > 0) {
        log.info("applying migrations", {
          count: entries.length,
          mode: typeof REDCODE_MIGRATIONS !== "undefined" ? "bundled" : "dev",
        })
        applyMigrations(db, entries)
      }
    }

    const storage = new Volumes(dbPath)
    // The pinned Bun runtime supports scalar functions (ahead of @types/bun).
    // Never re-enter the primary connection: the bytes live in independent files.
    const sqlite = db.$client
    if (!("function" in sqlite) || typeof sqlite.function !== "function") {
      sqlite.close()
      throw new Error("Database history requires SQLite scalar functions")
    }
    sqlite.function("redspace_history", { directOnly: true }, (ref: string) => storage.read("history", ref).toString("utf8"))
    files = storage
    client = db
    loaded = true
    return db
  },
  {
    reset: () => {
      files?.close()
      files = undefined
      loaded = false
      client = undefined
    },
    loaded: () => loaded,
  },
)

export function close() {
  if (!Client.loaded()) return
  Client().$client.close()
  Client.reset()
}

export type TxOrDb = Transaction | Client

const ctx = LocalContext.create<{
  tx: TxOrDb
  effects: (() => void | Promise<void>)[]
  beforeCommit?: Map<string, () => void>
}>("database")

export function use<T>(callback: (trx: TxOrDb) => T): T {
  const current = ctx.get()
  if (current) return callback(current.tx)
  const effects: (() => void | Promise<void>)[] = []
  const tx = Client()
  const result = ctx.provide({ effects, tx }, () => callback(tx))
  for (const effect of effects) effect()
  return result
}

export function effect(fn: () => any | Promise<any>) {
  const bound = EffectBridge.bind(fn)
  const current = ctx.get()
  if (current) current.effects.push(bound)
  else bound()
}

// Synchronous maintenance is scoped to the actual outer transaction. A
// failed task rolls it back together with its writes. Standalone uses execute
// immediately. This is intentionally separate from post-commit notifications.
export function beforeCommit(tx: TxOrDb, key: string, task: () => void) {
  const current = ctx.get()
  if (!current?.beforeCommit || current.tx !== tx) return task()
  // Last registration runs last (global retention after all per-session trims).
  current.beforeCommit.delete(key)
  current.beforeCommit.set(key, task)
}

type NotPromise<T> = T extends Promise<any> ? never : T

export function transaction<T>(
  callback: (tx: TxOrDb) => NotPromise<T>,
  options?: {
    behavior?: "deferred" | "immediate" | "exclusive"
  },
): NotPromise<T> {
  const current = ctx.get()
  if (current) return callback(current.tx)
  const effects: (() => void | Promise<void>)[] = []
  const beforeCommit = new Map<string, () => void>()
  const txCallback = EffectBridge.bind((tx: TxOrDb) => ctx.provide({ tx, effects, beforeCommit }, () => {
    const result = callback(tx)
    for (const task of beforeCommit.values()) task()
    return result
  }))
  const result = Client().transaction(txCallback, { behavior: options?.behavior })
  for (const effect of effects) effect()
  return result as NotPromise<T>
}

export * as Database from "./db"
