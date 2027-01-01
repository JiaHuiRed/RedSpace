import { createHash } from "node:crypto"
import { lstatSync, realpathSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { createKeyedLock } from "@/util/keyed-lock"
import * as Bom from "@/util/bom"
import { identity } from "@/session/recovery-proof"
import { checkDiary, save } from "@/session/partner-guard"
import { FileTime } from "@/file/time"
import { Patch } from "@/patch"
import type { Format } from "@/format"
import type * as Tool from "./tool"

const locks = createKeyedLock<string>("FileLock.wait")
export const fileLockCount = locks.size

function canonical(file: string): string {
  try {
    return realpathSync.native(file)
  } catch {
    const dir = path.dirname(file)
    return dir === file ? file : path.join(canonical(dir), path.basename(file))
  }
}

function lockKeys<A, E, R>(keys: string[], effect: Effect.Effect<A, E, R>) {
  let result = effect
  for (const key of [...new Set(keys)].sort().reverse()) result = locks.withLock(key)(result)
  return result
}

function lockKey(resolved: string) {
  return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

// Take every pathname first, then every hard-link identity, in a stable order.
// Opposite-order patches must never wait on each other's second file.
export function withFileLocks<A, E, R>(files: string[], effect: Effect.Effect<A, E, R>) {
  const paths = files.map((file) => canonical(AppFileSystem.resolve(file)))
  return lockKeys(paths.map(lockKey), Effect.suspend(() => {
    const ids = paths.map(identity).filter((id) => id !== undefined)
    return lockKeys(ids.map((id) => "file:" + id), effect)
  }))
}

export function withFileLock<A, E, R>(filePath: string, effect: Effect.Effect<A, E, R>) {
  return withFileLocks([filePath], effect)
}

export function fileSnapshot(file: string) {
  const link = lstatSync(file, { bigint: true, throwIfNoEntry: false })
  const target = identity(file)
  if (link?.isSymbolicLink() && !target) throw new Error("Cannot write through an unresolved symbolic link.")
  const resolved = canonical(file)
  return {
    key: lockKey(resolved),
    id: target,
    version: JSON.stringify([resolved, identity(path.dirname(file)), target, link?.ino.toString()]),
  }
}

export function fileVersion(file: string) {
  return fileSnapshot(file).version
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

// Git blob IDs from the exact bytes already in memory. Matching both ends
// also catches an editor save between parallel tools and the closing tree.
export function writeReceipt(tree: string | undefined, before?: string | Uint8Array, after?: string, moved = false) {
  if (!moved && before === after) return { changed: false }
  if (!tree) return { changed: true }
  const blob = (text?: string | Uint8Array) => {
    if (text === undefined) return null
    return createHash(tree.length === 64 ? "sha256" : "sha1")
      .update(`blob ${Buffer.byteLength(text)}\0`)
      .update(text)
      .digest("hex")
  }
  return { changed: true, blobs: { before: blob(before), after: blob(after) } }
}

// Called inside withFileLock. Both write and edit must journal in disk order,
// including the final bytes after formatting and BOM restoration.
export const writeLockedFile = Effect.fn("FileLock.writeLockedFile")(function* (
  fs: AppFileSystem.Interface,
  format: Format.Interface,
  ctx: Tool.Context,
  input: { file: string; version: string; source: Bom.Decoded | undefined; text: string; bom: boolean },
) {
  const { file, version, source, text, bom } = input
  yield* checkDiary(ctx, [{ filePath: file }])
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
    if (source) yield* fs.writeWithDirs(file, content)
    else yield* Patch.createTarget(fs, file, content, "add")
    formatted = yield* format.file(file)
  }
  const result = formatted ? yield* Bom.syncFile(fs, file, bom) : text
  // partner-guard commits by atomic rename, so the inode changed without an ordinary write.
  if (saved.has(file)) checkpoint?.replaced()
  if (checkpoint) yield* Effect.promise(() => checkpoint.written(formatted))
  yield* FileTime.record(ctx.sessionID, file)
  const receipt = writeReceipt(ctx.snapshot, oldContent, formatted ? Bom.join(result, bom) : content)
  return { text: result, notice, receipt }
})
