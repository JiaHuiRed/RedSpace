// Node/Bun only. The GUI, pet-only host and session worker may be different
// processes. Never use a renderer cache or a display snapshot as a ledger.
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, watch } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { isBaby, settleBaby, teachBaby, type Baby, type BabyAction, type BabyTurn } from "./token-baby"

const file = "token-baby.sqlite"
const day = 86_400_000

export function babyStore(dir: string) {
  const path = join(dir, file)
  function open(create: boolean) {
    if (create) mkdirSync(dir, { recursive: true })
    const db = new DatabaseSync(path)
    try {
      db.exec("PRAGMA busy_timeout=80")
      if (create)
        db.exec(
          "CREATE TABLE IF NOT EXISTS baby (id INTEGER PRIMARY KEY, state TEXT NOT NULL, cutoff INTEGER NOT NULL DEFAULT 0); CREATE TABLE IF NOT EXISTS receipts (id TEXT PRIMARY KEY, started INTEGER NOT NULL)",
        )
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  function load(db: DatabaseSync) {
    const row = db.prepare("SELECT state FROM baby WHERE id=1").get()
    if (!row) return null
    const b: unknown = JSON.parse(String(row.state))
    if (!isBaby(b)) throw new Error("无法识别赤豆的存档，已保留原文件")
    return b
  }
  function read() {
    if (!existsSync(path)) return null
    const db = open(false)
    try {
      return load(db)
    } finally {
      db.close()
    }
  }
  function mutate(create: boolean, fn: (value: Baby | null, db: DatabaseSync) => Baby | null) {
    const db = open(create)
    try {
      db.exec("BEGIN IMMEDIATE")
      const before = load(db)
      const after = fn(before, db)
      if (after !== before) {
        if (after)
          db.prepare("INSERT INTO baby(id,state) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state").run(
            JSON.stringify(after),
          )
        else db.exec("DELETE FROM receipts; DELETE FROM baby")
      }
      db.exec("COMMIT")
      return after
    } finally {
      // Closing an uncommitted transaction rolls it back, including its receipt.
      db.close()
    }
  }

  return {
    read,
    exists: () => existsSync(path),
    change: (action: BabyAction, now = Date.now()) =>
      mutate(action.command === "adopt", (b) => teachBaby(b, action, now)),
    settle(userID: string, started: number, turn: BabyTurn, now = Date.now()) {
      if (!existsSync(path) || started <= now - day || started > now || !turn.output) return
      return mutate(false, (b, db) => {
        if (!b || b.paused || started <= b.since) return b
        const cutoff = Number(db.prepare("SELECT cutoff FROM baby WHERE id=1").get()?.cutoff)
        if (started <= cutoff) return b
        const key = createHash("sha256").update(userID).digest("hex")
        const { changes } = db.prepare("INSERT OR IGNORE INTO receipts VALUES(?,?)").run(key, started)
        if (!changes) return b
        // Even an evicted ID cannot be applied a second time by a late worker.
        const evicted = db.prepare("SELECT started FROM receipts ORDER BY started DESC LIMIT 1 OFFSET 512").get()
        const floor = Math.max(cutoff, now - day, Number(evicted?.started ?? 0))
        db.prepare("DELETE FROM receipts WHERE started<=?").run(floor)
        db.prepare("UPDATE baby SET cutoff=? WHERE id=1").run(floor)
        return settleBaby(b, turn, now)
      })
    },
    // Directory watch survives creation and release. Only the main database
    // matters, never journal/temp changes, per-token SSE events or idle ticks.
    watch(refresh: () => void, onError: (error: Error) => void) {
      mkdirSync(dir, { recursive: true })
      let timer: ReturnType<typeof setTimeout> | undefined
      const watcher = watch(dir, { persistent: false }, (_, name) => {
        if (name && name !== file) return
        clearTimeout(timer)
        timer = setTimeout(refresh, 60)
      })
      watcher.on("error", onError)
      return () => {
        clearTimeout(timer)
        watcher.close()
      }
    },
  }
}
