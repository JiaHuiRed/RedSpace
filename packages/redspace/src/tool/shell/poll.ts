import { lstat, open, realpath } from "node:fs/promises"
import path from "node:path"
import { Effect } from "effect"
import { createKeyedLock } from "@/util/keyed-lock"
import type { ShellCompletion } from "@/shell/receipts"
import { PREVIEW_BYTES } from "./output"
import type { Limits } from "./prompt"

export const LOG = "output.log"
export const STATUS = "status.txt"
// This is a Shell tool operation. Never interpolate a job path into shell source.
export const COMMAND = `redspace-poll ${LOG} ${STATUS}`

type Cursor = { identity: string; offset: number; size: number; modified: number }
// Reinitializing the tool is normal between calls. Losing a cursor on restart
// or eviction just replays the bounded tail, never the whole output history.
const cursors = new Map<string, Cursor>()
const locks = createKeyedLock<string>()

async function openFile(file: string) {
  const info = await lstat(file)
  if (!info.isFile()) throw new Error("Expected a regular background job file")
  return open(file, "r")
}

async function status(dir: string) {
  const file = await openFile(path.join(dir, STATUS)).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
    return undefined
  })
  if (!file) return
  try {
    const buf = Buffer.alloc(128)
    const { bytesRead } = await file.read(buf, 0, buf.length, 0)
    return buf.toString("utf8", 0, bytesRead).trim()
  } finally {
    await file.close()
  }
}

// A writer can be halfway through a UTF-8 character. Leave its prefix for the
// next poll instead of losing the character or rendering two replacement marks.
function completeBytes(buf: Buffer) {
  let i = buf.length - 1
  while (i >= 0 && (buf[i] & 0xc0) === 0x80) i--
  if (i < 0) return buf.length
  const length = buf[i] >= 0xf0 ? 4 : buf[i] >= 0xe0 ? 3 : buf[i] >= 0xc0 ? 2 : 1
  return i + length > buf.length ? i : buf.length
}

export function read(root: string, dir: string, sessionID: string, limits: Limits, host?: ShellCompletion) {
  const key = sessionID + "\0" + dir
  return Effect.promise(() => poll(root, dir, key, limits, host)).pipe(locks.withLock(key))
}

async function poll(root: string, dir: string, key: string, limits: Limits, host?: ShellCompletion) {
  const home = await realpath(root)
  const actual = await realpath(dir)
  if (!/^background-[a-zA-Z0-9]+$/.test(path.relative(home, actual))) {
    throw new Error("Use redspace-poll only in the background job directory returned by this tool.")
  }
  const exit = host ? host.status : await status(actual)
  const log = path.join(actual, LOG)
  const file = await openFile(log)
  try {
    const stat = await file.stat()
    const identity = [stat.dev, stat.ino, stat.birthtimeMs].join("/")
    const prev = cursors.get(key)
    const same =
      prev &&
      prev.identity === identity &&
      stat.size >= prev.size &&
      (stat.size > prev.size || stat.mtimeMs === prev.modified)
    const offset = same ? prev.offset : 0
    const start = Math.max(offset, stat.size - Math.min(PREVIEW_BYTES, limits.maxBytes))
    const buf = Buffer.alloc(stat.size - start)
    const { bytesRead } = await file.read(buf, 0, buf.length, start)
    let from = 0
    if (start > offset) {
      while (from < bytesRead && (buf[from] & 0xc0) === 0x80) from++
    }
    const end = exit ? bytesRead : completeBytes(buf.subarray(0, bytesRead))
    const text = buf.toString("utf8", from, end)
    const lines = text.split("\n")
    if (lines.at(-1) === "") lines.pop()
    const count = Math.min(80, limits.maxLines)
    const clipped = start > offset || lines.length > count
    const preview = lines.slice(-count).join("\n")
    const output = [
      ...(clipped ? ["Earlier output omitted. Full log: " + log] : []),
      preview || "(no new output)",
      exit || (host ? "Still running. No exit received." : "Exit status not recorded (still running, or the RedSpace host exited first)"),
    ].join("\n")

    cursors.delete(key)
    cursors.set(key, { identity, offset: start + end, size: stat.size, modified: stat.mtimeMs })
    if (cursors.size > 256) cursors.delete(cursors.keys().next().value!)
    return { output, exit, truncated: clipped, ...(clipped ? { outputPath: log } : {}) }
  } finally {
    await file.close()
  }
}

export * as ShellPoll from "./poll"
