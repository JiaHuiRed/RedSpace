import { realpathSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { createKeyedLock } from "@/util/keyed-lock"
import * as Bom from "@/util/bom"
import { identity } from "@/session/recovery-proof"
import { save } from "@/session/partner-guard"
import { FileTime } from "@/file/time"
import type { Format } from "@/format"
import type * as Tool from "./tool"

const locks = createKeyedLock<string>()
export const fileLockCount = locks.size

function canonical(file: string): string {
  try {
    return realpathSync.native(file)
  } catch {
    const dir = path.dirname(file)
    return dir === file ? file : path.join(canonical(dir), path.basename(file))
  }
}

export function withFileLock<A, E, R>(filePath: string, effect: Effect.Effect<A, E, R>) {
  const key = canonical(AppFileSystem.resolve(filePath))
  // Path protects creation/replacement; the second namespace also serializes hard-link aliases.
  return locks.withLock(process.platform === "win32" ? key.toLowerCase() : key)(
    Effect.suspend(() => {
      const id = identity(key)
      return id ? locks.withLock("file:" + id)(effect) : effect
    }),
  )
}

export function fileVersion(file: string) {
  return JSON.stringify([canonical(file), identity(path.dirname(file)), identity(file)])
}

export const verifyFile = Effect.fn("FileLock.verifyFile")(function* (
  fs: AppFileSystem.Interface,
  file: string,
  version: string,
  source: Bom.Decoded | undefined,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  if ((yield* fs.existsSafe(file)) !== !!source || fileVersion(file) !== version)
    throw new Error("File replaced while awaiting permission. Read the current file and try again.")
  if (source) {
    const current = yield* Bom.readFile(fs, file)
    if (
      current.bom !== source.bom ||
      current.text !== source.text ||
      current.encoding !== source.encoding ||
      fileVersion(file) !== version
    )
      throw new Error("File changed while awaiting permission. Read the current file and try again.")
  }
  signal.throwIfAborted()
})

// Called inside withFileLock. Both write and edit must journal in disk order,
// including the final bytes after formatting and BOM restoration.
export const writeLockedFile = Effect.fn("FileLock.writeLockedFile")(function* (
  fs: AppFileSystem.Interface,
  format: Format.Interface,
  ctx: Tool.Context,
  input: { file: string; version: string; source: Bom.Decoded | undefined; text: string; bom: boolean },
) {
  const { file, version, source, text, bom } = input
  yield* verifyFile(fs, file, version, source, ctx.abort)
  const content = Bom.join(text, bom)
  const checkpoint = ctx.checkpoint
  const oldContent = source?.bom ? "\uFEFF" + source.text : source?.text
  const before = () => {
    ctx.abort.throwIfAborted()
    checkpoint?.writing(file, oldContent ?? null, content)
  }
  const { saved, notice } = yield* save(
    ctx,
    [{ filePath: file, oldContent, newContent: content, type: source ? "update" : "add" }],
    before,
  )
  let formatted = false
  if (!saved.has(file)) {
    before()
    yield* fs.writeWithDirs(file, content)
    formatted = yield* format.file(file)
  }
  const result = formatted ? yield* Bom.syncFile(fs, file, bom) : text
  // partner-guard commits by atomic rename, so the inode changed without an ordinary write.
  if (saved.has(file)) checkpoint?.replaced()
  if (checkpoint) yield* Effect.promise(() => checkpoint.written(formatted))
  yield* FileTime.record(ctx.sessionID, file)
  return { text: result, notice }
})
