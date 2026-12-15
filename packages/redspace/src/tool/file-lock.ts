import { realpathSync } from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { createKeyedLock } from "@/util/keyed-lock"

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
  return locks.withLock(process.platform === "win32" ? key.toLowerCase() : key)(effect)
}
