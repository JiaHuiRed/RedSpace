import { createHash } from "node:crypto"
import { closeSync, lstatSync, mkdirSync, openSync, readdirSync, statSync } from "node:fs"
import { join } from "node:path"
import { zstdCompressSync, zstdDecompressSync } from "node:zlib"
import { sql } from "drizzle-orm"
import { init } from "#db"

type Kind = "history" | "media"
type Connection = ReturnType<typeof init>
const MAX = 48 * 1024 * 1024
const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex")

// The directory belongs to one main DB, not to the installation or a project.
// Rows are immutable. A reference contains a size, a volume number and a digest,
// never a filesystem path or anything derived from a message's contents.
export class Volumes {
  readonly directory: string
  private readers = new Map<string, Connection>()
  private writer?: { db: Connection; kind: Kind; volume: number; bytes: number }

  constructor(private readonly path: string, private readonly target = 1024 ** 3) {
    this.directory = path + ".volumes"
  }

  private files() {
    const dir = lstatSync(this.directory, { throwIfNoEntry: false })
    if (this.path === ":memory:" || !dir) return []
    if (!dir.isDirectory()) throw new Error("Invalid database volume directory")
    return readdirSync(this.directory).flatMap((name) => {
      const match = /^(history|media)-(\d{8})\.db$/.exec(name)
      if (!match) return []
      const file = lstatSync(join(this.directory, name))
      if (!file.isFile()) throw new Error("Invalid database volume")
      return [{ kind: match[1], volume: +match[2], bytes: file.size }]
    })
  }

  stats() {
    const result = { historyBytes: 0, mediaBytes: 0, historyVolumes: 0, mediaVolumes: 0 }
    for (const file of this.files()) {
      if (file.kind === "media") {
        result.mediaVolumes++
        result.mediaBytes += file.bytes
      } else {
        result.historyVolumes++
        result.historyBytes += file.bytes
      }
    }
    return result
  }

  private file(kind: Kind, volume: number) {
    if (volume < 1 || volume > 99_999_999) throw new Error("Invalid volume number")
    return join(this.directory, `${kind}-${String(volume).padStart(8, "0")}.db`)
  }

  private reader(file: string) {
    const previous = this.readers.get(file)
    if (previous) return previous
    if (!lstatSync(this.directory).isDirectory() || !lstatSync(file).isFile()) throw new Error("Missing database volume")
    if (this.readers.size >= 4) {
      const first = this.readers.keys().next().value!
      this.readers.get(first)?.$client.close()
      this.readers.delete(first)
    }
    const db = init(file, { readonly: true })
    this.readers.set(file, db)
    return db
  }

  read(kind: Kind, ref: string): Buffer {
    const parts = /^([1-9]\d{0,7}):([1-9]\d{0,7}):([a-f0-9]{64})$/.exec(ref)
    if (!parts || +parts[1] > MAX) throw new Error("Invalid database volume reference")
    const bytes = +parts[1]
    const volume = +parts[2]
    const key = parts[3]
    const db = this.writer?.kind === kind && this.writer.volume === volume
      ? this.writer.db : this.reader(this.file(kind, volume))
    const row = db.get<{ compressed: number; data: Uint8Array }>(sql`
      SELECT compressed, data FROM payload WHERE digest = ${key} AND length(data) <= ${bytes}`)
    if (!row) throw new Error(`Missing payload in ${kind} volume ${volume}`)
    const data = row.compressed ? zstdDecompressSync(row.data, { maxOutputLength: bytes }) : Buffer.from(row.data)
    if (data.length !== bytes || digest(data) !== key) throw new Error(`Damaged ${kind} volume ${volume}`)
    return data
  }

  // The main DB's IMMEDIATE transaction serializes selection of the writable
  // volume. Cross-file WAL is not atomic: flush the payload *before* publishing
  // its pointer. A rollback can then only leave an unreachable copy.
  private begin(kind: Kind, size: number) {
    const last = this.files().filter((v) => v.kind === kind).sort((a, b) => b.volume - a.volume)[0]
    const reuse = last && last.bytes + size <= this.target
    const volume = reuse ? last.volume : (last?.volume ?? 0) + 1
    const file = this.file(kind, volume)
    if (!reuse) {
      mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      closeSync(openSync(file, "wx", 0o600))
    }
    const db = init(file)
    try {
      db.run("PRAGMA busy_timeout = 5000")
      db.run("PRAGMA synchronous = EXTRA")
      db.run("CREATE TABLE IF NOT EXISTS payload (digest TEXT PRIMARY KEY, compressed INTEGER NOT NULL, data BLOB NOT NULL)")
      db.run("BEGIN IMMEDIATE")
      return { db, kind, volume, bytes: statSync(file).size }
    } catch (error) {
      db.$client.close()
      throw error
    }
  }

  write(kind: Kind, value: Buffer) {
    if (!value.length || value.length > MAX || this.path === ":memory:") throw new Error("Invalid volume payload")
    const key = digest(value)
    const packed = kind === "history" ? zstdCompressSync(value) : value
    const data = packed.length < value.length ? packed : value
    if (this.writer && (this.writer.kind !== kind || this.writer.bytes + data.length > this.target)) this.flush()
    const writer = this.writer ??= this.begin(kind, data.length)
    writer.db.run(sql`INSERT INTO payload (digest, compressed, data) VALUES
      (${key}, ${Number(data !== value)}, ${data}) ON CONFLICT(digest) DO NOTHING`)
    writer.bytes += data.length
    const ref = `${value.length}:${writer.volume}:${key}`
    if (!this.read(kind, ref).equals(value)) throw new Error("Database volume round-trip failed")
    return ref
  }

  flush() {
    if (!this.writer) return
    this.writer.db.run("COMMIT")
    this.abort()
  }

  abort() {
    this.writer?.db.$client.close()
    this.writer = undefined
  }

  close() {
    this.abort()
    for (const db of this.readers.values()) db.$client.close()
    this.readers.clear()
  }
}
