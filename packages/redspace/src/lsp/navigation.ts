import { Effect, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { realpath, stat, readFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath } from "node:url"
import type { LSP } from "./lsp"

export const NavigationInput = Schema.Struct({
  operation: Schema.Literals(["definition", "references"]),
  path: Schema.String.check(Schema.isMaxLength(4096)),
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(2_000_000)),
  column: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(8192)),
  lineText: Schema.String.check(Schema.isMaxLength(8192)),
})
export const NavigationLocation = Schema.Struct({ path: Schema.String, line: Schema.Int, column: Schema.Int })
export const NavigationResult = Schema.Struct({
  status: Schema.Literals(["ok", "unsupported", "stale", "unavailable"]),
  locations: Schema.Array(NavigationLocation),
  limited: Schema.Boolean,
})
type Input = typeof NavigationInput.Type
type Location = typeof NavigationLocation.Type
const MAX_BYTES = 2 * 1024 * 1024
const MAX_RESULTS = 100

async function localFile(root: string, file: string, alias = root) {
  // LSP URIs may retain the supplied workspace spelling, e.g. a Windows 8.3 path.
  if (file === root || (!AppFileSystem.contains(root, file) && !AppFileSystem.contains(alias, file))) return
  const physical = await realpath(file).catch(() => undefined)
  if (!physical || !AppFileSystem.contains(root, physical)) return
  const info = await stat(physical).catch(() => undefined)
  if (info?.isFile() && info.size <= MAX_BYTES) return physical
}

function location(raw: unknown) {
  if (!raw || typeof raw !== "object") return
  const item = raw as {
    uri?: unknown
    targetUri?: unknown
    range?: { start?: { line?: unknown; character?: unknown } }
    targetSelectionRange?: { start?: { line?: unknown; character?: unknown } }
  }
  const uri = item.targetUri ?? item.uri
  const start = (item.targetSelectionRange ?? item.range)?.start
  if (typeof uri !== "string" || !uri.startsWith("file:") || !start) return
  const { line, character } = start
  if (typeof line !== "number" || typeof character !== "number" ||
      !Number.isSafeInteger(line) || !Number.isSafeInteger(character) || line < 0 || character < 0 ||
      line >= 2_000_000 || character >= 8192) return
  try {
    return { absolute: fileURLToPath(uri), line: line + 1, column: character + 1 }
  } catch {
    return
  }
}

export function navigate(lsp: Pick<LSP.Interface, "hasClients" | "touchFile" | "definition" | "references">, directory: string, input: Input) {
  const empty = (status: typeof NavigationResult.Type.status): typeof NavigationResult.Type => ({ status, locations: [], limited: false })
  return Effect.gen(function* () {
    const alias = path.resolve(directory)
    const root = yield* Effect.promise(() => realpath(alias).catch(() => undefined))
    if (!root || path.isAbsolute(input.path)) return empty("unavailable")
    const file = yield* Effect.promise(() => localFile(root, path.resolve(root, input.path)))
    if (!file) return empty("unavailable")
    // Diff rows may represent a previous snapshot. Never send LSP a position from
    // a deleted line, or from a displayed line that no longer matches the working copy.
    const body = yield* Effect.promise(() => readFile(file, "utf8").catch(() => undefined))
    if (body === undefined || body.length > MAX_BYTES || body.includes("\0")) return empty("unavailable")
    let offset = 0
    for (let i = 1; i < input.line; i++) {
      offset = body.indexOf("\n", offset) + 1
      if (!offset) return empty("stale")
    }
    const end = body.indexOf("\n", offset)
    const lineText = body.slice(offset, end < 0 ? body.length : end).replace(/\r$/, "")
    if (lineText !== input.lineText || input.column > lineText.length) return empty("stale")
    if (!(yield* lsp.hasClients(file))) return empty("unsupported")
    // TypeScript can return the local import alias before its project graph
    // is ready. Use the existing bounded document wait only on first open.
    yield* lsp.touchFile(file, "first-open")
    const position = { file, line: input.line - 1, character: input.column - 1 }
    const raw: unknown[] = yield* lsp[input.operation](position)
    const locations = yield* Effect.promise(async () => {
      const seen = new Set<string>()
      const files = new Map<string, Promise<string | undefined>>()
      const found: Location[] = []
      for (const value of raw.slice(0, 1000)) {
        const resolved = location(value)
        if (!resolved) continue
        if (!files.has(resolved.absolute)) files.set(resolved.absolute, localFile(root, resolved.absolute, alias))
        const target = await files.get(resolved.absolute)
        if (!target) continue
        const relative = path.relative(root, target).split(path.sep).join("/")
        const key = JSON.stringify([relative, resolved.line, resolved.column])
        if (seen.has(key)) continue
        seen.add(key)
        found.push({ path: relative, line: resolved.line, column: resolved.column })
        if (found.length > MAX_RESULTS) break
      }
      return found
    })
    return { status: "ok", locations: locations.slice(0, MAX_RESULTS), limited: raw.length > 1000 || locations.length > MAX_RESULTS } as const
  }).pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(empty("unavailable")) }))
}
