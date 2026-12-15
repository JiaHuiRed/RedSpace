import { createHash } from "node:crypto"
import { lstatSync, realpathSync, statSync } from "node:fs"
import { open } from "node:fs/promises"
import path from "node:path"
import type { WriteProof } from "./session.sql"

const limit = 8 * 1024 * 1024
export const digest = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

export function identity(file: string) {
  try {
    const s = statSync(file, { bigint: true })
    return String(s.dev) + "/" + String(s.ino)
  } catch {
    return undefined
  }
}

// A proof is only valid inside the original directory. Do not follow a link introduced after approval.
function local(root: string, file: string) {
  const relative = path.relative(root, file)
  if (!relative || relative.length > 1024 || relative.split(path.sep)[0] === ".." || path.isAbsolute(relative)) return
  try {
    const base = realpathSync(root)
    let cursor = base
    for (const part of relative.split(path.sep)) {
      cursor = path.join(cursor, part)
      const s = lstatSync(cursor, { throwIfNoEntry: false })
      if (!s) break
      if (s.isSymbolicLink() || (!s.isDirectory() && (!s.isFile() || s.nlink !== 1))) return
    }
    const key = identity(base)
    if (key) return { path: relative, root: key }
  } catch {
    return
  }
}

export function prepare(root: string, file: string, before: string | null, content: string): WriteProof | undefined {
  if (Buffer.byteLength(content) > limit) return
  const target = local(root, file)
  if (!target) return
  return {
    ...target,
    before: before === null ? null : digest(before),
    expected: digest(content),
    identity: identity(file),
  }
}

export async function snapshot(root: string, proof: WriteProof) {
  const file = path.resolve(root, proof.path)
  if (local(root, file)?.root !== proof.root) return
  const key = identity(file)
  if (!key || (proof.identity && proof.identity !== key)) return
  const handle = await open(file, "r").catch(() => undefined)
  if (!handle) return
  try {
    const info = await handle.stat({ bigint: true })
    if (!info.isFile() || info.size > limit || String(info.dev) + "/" + String(info.ino) !== key) return
    const data = Buffer.alloc(Number(info.size))
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) return
      offset += bytesRead
    }
    const after = await handle.stat({ bigint: true })
    if (
      info.ctimeNs !== after.ctimeNs ||
      info.size !== after.size ||
      identity(file) !== key ||
      local(root, file)?.root !== proof.root
    )
      return
    return { expected: digest(data), identity: key }
  } catch {
    return
  } finally {
    await handle.close()
  }
}
