import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect } from "effect"
import { LSP } from "@/lsp/lsp"
import { Hash } from "@redcode-ai/core/util/hash"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { withOwners, type OutlineItem } from "./rci-symbol"
import { COLLAPSE_MIN_RUN, foldVisibleLines } from "./read-history"
import type * as Tool from "./tool"

export const maxSymbolLines = 120

const kinds = [
  "",
  "file",
  "module",
  "namespace",
  "package",
  "class",
  "method",
  "property",
  "field",
  "constructor",
  "enum",
  "interface",
  "function",
  "variable",
  "constant",
  "string",
  "number",
  "boolean",
  "array",
  "object",
  "key",
  "null",
  "enum_member",
  "struct",
  "event",
  "operator",
  "type",
]
type Item = OutlineItem & { server?: boolean }
type Source = { file: string; lines: string[]; items: Item[] }

// The response may contain flat SymbolInformation, a DocumentSymbol tree or stale disk coordinates.
// Only use a location inside an already authorized, loaded file, verified against its current text.
function fromServer(values: unknown[], files: Map<string, Source>, file?: string) {
  const queue = values
    .slice(0, 512)
    .reverse()
    .map((value) => ({ value, file, owner: "" }))
  let left = 512
  let count = 0
  while (queue.length && left-- > 0) {
    const row = queue.pop()!
    const raw = row.value as (LSP.DocumentSymbol & LSP.Symbol & { children?: unknown[] }) | undefined
    if (!raw || typeof raw.name !== "string" || raw.name.length > 256 || !raw.name) continue
    const loc = raw.location
    const target = loc ? local(loc.uri) : row.file
    if (!target || (file && file !== target)) continue
    const source = files.get(target)
    if (!source) continue
    const range = loc?.range ?? raw.range
    const pos = raw.selectionRange?.start ?? range?.start
    if (!pos || !Number.isInteger(pos.line) || !Number.isInteger(pos.character) || pos.character < 0) continue
    const name = raw.name.split("(")[0].trim()
    const text = source.lines[pos.line]
    if (
      !text ||
      !name ||
      !text.startsWith(name, pos.character) ||
      /[$\p{ID_Continue}]/u.test(text[pos.character + name.length] ?? "")
    )
      continue
    if (pos.character && /[$\p{ID_Continue}]/u.test(text[pos.character - 1])) continue
    const start = range?.start?.line,
      end = range?.end?.line
    if (
      !Number.isInteger(start) ||
      start < 0 ||
      start > pos.line ||
      !Number.isInteger(end) ||
      end < pos.line ||
      end >= source.lines.length
    )
      continue
    const candidate = {
      name,
      kind: kinds[raw.kind] || "symbol",
      start: start + 1,
      end: Math.max(pos.line + 1, end + (range.end.character === 0 ? 0 : 1)),
      line: pos.line + 1,
      column: pos.character + 1,
      owner: row.owner || undefined,
      server: true,
    }
    const index = source.items.findIndex(
      (i) => i.line === candidate.line && i.column === candidate.column && i.name === name,
    )
    if (index < 0) source.items.push(candidate)
    else source.items[index] = { ...candidate, owner: candidate.owner ?? source.items[index].owner }
    count++
    if (Array.isArray(raw.children)) {
      const owner = [row.owner, name].filter(Boolean).join(".").slice(-256)
      for (const value of raw.children.slice(0, Math.max(0, left - queue.length)).reverse())
        queue.push({ value, file: target, owner })
    }
  }
  return { count, partial: !!queue.length || values.length > 512 }
}
function local(uri: string) {
  try {
    return fileURLToPath(uri)
  } catch {
    return
  }
}

export const outline = Effect.fnUntraced(function* (
  data: {
    root: string
    loaded: Map<string, string>
    partial: boolean
    single?: string
    access: { declarations: (file: string, text: string) => Effect.Effect<OutlineItem[]> }
  },
  ctx: Tool.Context,
  params: { name?: string; file?: string; semantic?: boolean; lines?: number; maxBytes?: number; offset?: number },
  name?: string,
  owner?: string,
  noticeBytes = 0,
) {
  const files = new Map<string, Source>()
  let partial = data.partial
  for (const [file, src] of data.loaded) {
    ctx.abort.throwIfAborted()
    const items = yield* data.access.declarations(file, src)
    files.set(path.resolve(data.root, file), { file, lines: src.split(/\r\n?|\n/), items })
  }
  let fallback = false
  if (params.semantic && files.size) {
    fallback = true
    const client = ctx.extra?.lspDenied ? undefined : yield* Effect.serviceOption(LSP.Service)
    if (client?._tag === "Some") {
      const file = params.file || data.single ? files.keys().next().value : undefined
      yield* ctx.ask({
        permission: "lsp",
        patterns: ["*"],
        always: ["*"],
        metadata: { operation: file ? "documentSymbol" : "workspaceSymbol", filePath: file },
      })
      const server = client.value
      const values = yield* Effect.gen(function* () {
        if (!file) return yield* server.workspaceSymbol(name!)
        if (!(yield* server.hasClients(file))) return []
        yield* server.touchFile(file, "first-open")
        return yield* server.documentSymbol(pathToFileURL(file).href)
      }).pipe(Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.succeed([]) }))
      ctx.abort.throwIfAborted()
      const res = fromServer(values, files, file)
      fallback = !res.count
      partial ||= res.partial
    }
  }
  const blocks: string[] = []
  const skip = params.offset ?? 0
  const rowsPerFile: string[] = []
  if (fallback) blocks.push("No verified LSP locations. Showing local matches.")
  let first: { file: string; lines: string[]; entry: Item; label: string } | undefined
  let count = 0
  let bytes = blocks.length ? Buffer.byteLength(blocks[0]) + 2 : 0
  for (const { file, lines, items } of files.values()) {
    for (const { entry, parent } of withOwners(items, owner)) {
      if (name && name !== entry.name) continue
      count++
      if (count <= skip) continue
      const loc = `${name ? file + ":" : ""}${entry.start}-${entry.end}`
      const label = `${loc} ${entry.server ? "lsp " : entry.candidate ? "candidate " : ""}${entry.kind} ${entry.name} @${entry.line}:${entry.column}${parent ? " in " + parent : ""}`
      // Only one file can be outlined. Share its path and paginate by declaration
      // instead of line number so two definitions on the same line remain reachable.
      if (!name) {
        const header = rowsPerFile.length ? "" : file + (params.lines !== undefined ? " [outline]\n" : "\n")
        const row = header + label
        const more = count < items.length
        const reserve = (more || partial ? noticeBytes : 0) + (more ? 32 : 0)
        const cost = Buffer.byteLength(row) + Number(rowsPerFile.length > 0)
        if (bytes + cost + reserve > (params.maxBytes ?? 8192)) {
          if (!rowsPerFile.length) throw new Error("Increase maxBytes to fit the first outline entry")
          const nextOffset = count - 1
          blocks.push(rowsPerFile.join("\n"), `Next offset=${nextOffset}`)
          return { blocks, partial: true, count: items.length, nextOffset }
        }
        bytes += cost
        rowsPerFile.push(row)
        continue
      }
      const signature = lines
        .slice(entry.line - 1, Math.min(entry.end, entry.line + (/\.(?:pyi?|gd|rb|lua|sh|ps1)$/i.test(file) ? 0 : 2)))
        .map((l) => l.slice(0, 200).trim())
        .join(" ")
        .split(/\{|=>/)[0]
        .trim()
        .slice(0, 160)
      const head = signature ? label + " | " + signature : label
      bytes += Buffer.byteLength(head) + 2
      if (bytes > 16384) {
        partial = true
        break
      }
      blocks.push(head)
      if (count === 1) first = { file, lines, entry, label }
    }
    if (bytes > 16384) break
  }
  if (rowsPerFile.length) blocks.push(rowsPerFile.join("\n"))
  else if (skip && skip >= count) blocks.push("End of outline.")
  if (!first || count !== 1 || partial) return { blocks, partial, count }
  // A declaration location is weaker than the complete visible lines required for read deduplication.
  const location = fallback ? undefined : {
    symbolFile: first.file,
    symbolStart: first.entry.start,
    symbolEnd: first.entry.end,
    symbolRevision: Hash.fast(data.loaded.get(first.file)!).slice(0, 12),
  }
  if (params.lines === 0) return { blocks, partial, count, location }

  // A requested window starts at the identifier, not the start of a decorator or comment.
  // Keep the declaration range separate from the actual rows shown.
  const explicit = params.lines !== undefined
  const start = explicit ? first.entry.line : first.entry.start
  const length = params.lines ?? first.entry.end - start + 1
  // A unique function already has a boundary. Prefer that whole body to a
  // guessed window; keep classes and other broad declarations compact.
  const callable = /^(function|method|constructor)$/.test(first.entry.kind)
  if (!explicit && length > (callable ? maxSymbolLines : 40)) return { blocks, partial, count, location }
  const last = first.lines.length - Number(first.lines.at(-1) === "")
  const rows = first.lines.slice(start - 1, Math.min(last, start - 1 + length))
  const prefix = blocks.slice(0, -1).reduce((n, block) => n + Buffer.byteLength(block) + 2, 0)
  const budget = (params.maxBytes ?? 8192) - prefix
  let size = -1
  let shown = 0
  for (const row of rows) {
    const next = size + 1 + Buffer.byteLength(row)
    if (next > budget || (!explicit && !callable && next > 4096)) break
    size = next
    shown++
  }
  if (!explicit && shown !== rows.length) return { blocks, partial, count, location }
  while (shown > 0) {
    const end = start + shown - 1
    const cut = shown < rows.length
    const range = (explicit ? ` rows ${start}-${end}` : "") + (end === last ? " EOF" : "")
    const header = first.label + range + (cut ? ` next=${end + 1}` : "")
    if (size + 1 + Buffer.byteLength(header) + (cut ? noticeBytes : 0) <= budget) {
      const raw = rows.slice(0, shown)
      const body = raw.join("\n")
      blocks[blocks.length - 1] = header + "\n" + body
      // This is visible evidence, never a FileTime read receipt for editing.
      const source =
        !cut && !fallback && shown >= COLLAPSE_MIN_RUN
          ? {
              sourceFile: AppFileSystem.normalizePath(path.resolve(data.root, first.file)),
              sourceFirst: start,
              sourceRows: shown,
              sourceTag: Hash.fileTag(data.loaded.get(first.file)!),
              sourceBytes: Buffer.byteLength(blocks[0]),
            }
          : undefined
      // Only implicit bodies can fold. An explicit window or a new user turn requests fresh source.
      if (source && !explicit) {
        const folded = foldVisibleLines(
          ctx,
          source.sourceFile,
          source.sourceFile,
          source.sourceTag,
          { raw, offset: start, more: end < last },
          body,
          "code_symbol",
        )
        if (folded) {
          blocks[blocks.length - 1] = header + "\n" + folded
          return { blocks, partial: false, count, location }
        }
      }
      return { blocks, partial: cut, count, source, location: cut ? undefined : location }
    }
    if (!explicit) break
    size -= Buffer.byteLength(rows[--shown]) + 1
  }
  if (explicit) blocks[blocks.length - 1] = first.label + ` next=${start}`
  return { blocks, partial: explicit, count, location: explicit ? undefined : location }
})
