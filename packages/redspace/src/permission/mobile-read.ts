import path from "node:path"
import { constants, type BigIntStats } from "node:fs"
import { lstat, open, realpath } from "node:fs/promises"

const MAX_BYTES = 128 * 1024
const MAX_LINES = 200
const MAX_LINE_LENGTH = 2_000
const MAX_EXCERPT_LENGTH = 32_000
const sourceExtension = /\.(?:[cm]?[jt]sx?|rs|go|py|kt|java|cs|c|cc|cpp|h|hpp|md)$/i
const secretSegment = /(?:^|[-_.])(?:env|secret[s]?|credentials?|password[s]?|tokens?|keys?|private)(?:$|[-_.])/i
let epoch = 0
let globalEpoch = 0
const projectEpochs = new Map<string, number>()
export function invalidateMobileApprovalPolicy(directories?: ReadonlySet<string>) {
  epoch++
  if (directories) {
    for (const dir of directories) projectEpochs.set(dir, epoch)
    return
  }
  globalEpoch = epoch
  projectEpochs.clear()
}
export function mobileApprovalPolicyEpoch(directory: string) {
  return projectEpochs.get(directory) ?? globalEpoch
}

function identity(stat: BigIntStats) {
  if (!stat.isFile() || stat.ino <= 0n || stat.nlink !== 1n || stat.size > BigInt(MAX_BYTES)) return
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":")
}

function samePath(a: string, b: string) {
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b
}

export type MobileRead = {
  directory: string
  path: string
  relative: string
  offset: number
  lines: number
  identity: string
}

export type MobileReadIntent = {
  directory: string
  file: string
  offset: number
  limit?: number
  approved?: MobileRead
}
const proofs = new WeakMap<object, MobileReadIntent>()
export function markMobileRead<A extends object>(request: A, intent: MobileReadIntent | undefined): A {
  if (intent) proofs.set(request, intent)
  return request
}
export function mobileRead(request: object) {
  return proofs.get(request)
}

export async function prepareMobileRead(
  workspace: string,
  file: string,
  offset = 1,
  limit = MAX_LINES,
): Promise<MobileRead | undefined> {
  try {
    const directory = path.resolve(workspace)
    const absolute = path.resolve(file)
    const relative = path.relative(directory, absolute)
    if (
      !relative ||
      path.isAbsolute(relative) ||
      relative.length > 512 ||
      relative
        .split(path.sep)
        .some(
          (segment) => segment.startsWith(".") || secretSegment.test(segment) || /[\p{Cc}\p{Cf}:*?"<>|]/u.test(segment),
        ) ||
      !sourceExtension.test(relative) ||
      !Number.isSafeInteger(offset) ||
      offset < 1 ||
      offset > MAX_BYTES ||
      !Number.isSafeInteger(limit) ||
      limit < 1
    )
      return
    if (!samePath(await realpath(directory), directory) || !samePath(await realpath(absolute), absolute)) return
    const fingerprint = identity(await lstat(absolute, { bigint: true }))
    if (!fingerprint) return
    return {
      directory,
      path: absolute,
      relative,
      offset,
      lines: Math.min(limit, MAX_LINES),
      identity: fingerprint,
    }
  } catch {
    return undefined
  }
}

export async function mobileReadMatches(proof: MobileRead) {
  try {
    return (
      samePath(await realpath(proof.path), proof.path) &&
      identity(await lstat(proof.path, { bigint: true })) === proof.identity
    )
  } catch {
    return false
  }
}

// Read exactly the displayed file, not a replacement, alias, directory or file
// reached by an auxiliary lookup. Verify the already open handle before reading.
export async function readMobileSnippet(proof: MobileRead) {
  if (!(await mobileReadMatches(proof))) throw new Error("Approved file changed. Ask again on the desktop.")
  const file = await open(proof.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const before = await file.stat({ bigint: true })
    if (identity(before) !== proof.identity) throw new Error("Approved file changed. Ask again on the desktop.")
    const data = Buffer.alloc(Number(before.size))
    let count = 0
    while (count < data.length) {
      const part = await file.read(data, count, data.length - count, count)
      if (!part.bytesRead) break
      count += part.bytesRead
    }
    if (count !== data.length || identity(await file.stat({ bigint: true })) !== proof.identity)
      throw new Error("Approved file changed. Ask again on the desktop.")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(data)
    if (text.includes("\0")) throw new Error("Only UTF-8 source text can be read via mobile approval.")
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    if (proof.offset > Math.max(1, lines.length))
      throw new Error("Offset " + proof.offset + " is out of range for this file (" + lines.length + " lines)")
    const from = proof.offset - 1
    let content = ""
    let clipped = false
    let index = from
    for (; index < Math.min(lines.length, from + proof.lines); index++) {
      const raw = lines[index]
      const cut = raw.length > MAX_LINE_LENGTH
      const line = cut ? raw.slice(0, MAX_LINE_LENGTH).replace(/[\uD800-\uDBFF]$/, "") + "… [line truncated]" : raw
      const row = (content ? "\n" : "") + (index + 1) + ": " + line
      // Stop before a row that will not fit, so the next offset never skips a partial row.
      if (content.length + row.length > MAX_EXCERPT_LENGTH) break
      content += row
      clipped ||= cut
    }
    const next = index < lines.length ? index + 1 : undefined
    return { content, next, truncated: clipped || next !== undefined }
  } finally {
    await file.close()
  }
}
