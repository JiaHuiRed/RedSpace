import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { Effect } from "effect"
import { LSP } from "@/lsp/lsp"
import { symbols, type OutlineItem } from "./rci-symbol"
import type * as Tool from "./tool"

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
  data: { root: string; loaded: Map<string, string>; partial: boolean },
  ctx: Tool.Context,
  params: { name?: string; file?: string; semantic?: boolean },
  name?: string,
  owner?: string,
) {
  const files = new Map<string, Source>()
  let partial = data.partial
  for (const [file, src] of data.loaded) {
    ctx.abort.throwIfAborted()
    const items = yield* Effect.promise(() => symbols(file, src))
    files.set(path.resolve(data.root, file), { file, lines: src.split(/\r\n?|\n/), items })
  }
  let fallback = false
  if (params.semantic && files.size) {
    fallback = true
    const client = ctx.extra?.lspDenied ? undefined : yield* Effect.serviceOption(LSP.Service)
    if (client?._tag === "Some") {
      const file = params.file ? files.keys().next().value : undefined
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
  if (fallback) blocks.push("No verified LSP locations. Showing local matches.")
  let body: string | undefined
  let count = 0
  let bytes = 0
  for (const { file, lines, items } of files.values()) {
    const parents: Item[] = []
    for (const entry of items.sort((a, b) => a.line - b.line || a.column - b.column)) {
      while (parents.length && parents.at(-1)!.end < entry.line) parents.pop()
      const parent = entry.owner ?? parents.at(-1)?.owner
      if (
        entry.end > entry.line &&
        /^(class|struct|interface|namespace|type|function|method|module|enum|trait)$/.test(entry.kind)
      ) {
        parents.push({ ...entry, owner: [parent, entry.name].filter(Boolean).join(".").slice(-256) })
      }
      if (name && name !== entry.name) continue
      if (owner && parent !== owner && !parent?.endsWith("." + owner)) continue
      count++
      const loc = `${file}:${entry.start}-${entry.end}`
      const label = `${loc} ${entry.server ? "lsp " : entry.candidate ? "candidate " : ""}${entry.kind} ${entry.name} @${entry.line}:${entry.column}${parent ? " in " + parent : ""}`
      const signature = lines
        .slice(entry.line - 1, Math.min(entry.end, entry.line + 2))
        .map((l) => l.slice(0, 200).trim())
        .join(" ")
        .split(/\{|=>/)[0]
        .trim()
        .slice(0, 160)
      const head = name && signature ? label + " | " + signature : label
      bytes += Buffer.byteLength(head) + 2
      if (bytes > 16384) {
        partial = true
        break
      }
      blocks.push(head)
      if (name && count === 1 && entry.end - entry.start < 40) {
        const code = lines.slice(entry.start - 1, entry.end).join("\n")
        if (Buffer.byteLength(code) <= 4096) body = label + "\n" + code
      }
    }
    if (bytes > 16384) break
  }
  if (name && count === 1 && body && !partial) blocks[blocks.length - 1] = body
  else if (name && count) blocks.push("Read the selected range for source.")
  return { blocks, partial, count }
})
