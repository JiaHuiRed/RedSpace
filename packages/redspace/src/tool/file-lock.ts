import { realpathSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { createKeyedLock } from "@/util/keyed-lock"
import * as Bom from "@/util/bom"
import { identity } from "@/session/recovery-proof"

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
  source: { text: string; bom: boolean; encoding: string } | undefined,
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
