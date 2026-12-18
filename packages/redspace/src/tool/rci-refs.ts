import path from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { excludes, workspace, type LocalFile } from "./rci-workspace"
import { Ripgrep } from "@/file/ripgrep"
import { LSP } from "@/lsp/lsp"
import * as Tool from "./tool"

const MAX_OUTPUT_BYTES = 16 * 1024
const MAX_RESULTS = 100
const MAX_LSP_LOCATIONS = 500
const MAX_SOURCE_FILES = 8
const MAX_SOURCE_BYTES = 256 * 1024
const MAX_ANCHOR_BYTES = 1024 * 1024
const SEARCH_BUDGET = { recordBytes: 64 * 1024, totalBytes: 2 * 1024 * 1024 }
const IDENTIFIER_PART = "[$\\p{ID_Continue}\\u200C\\u200D]"
const IDENTIFIER = /^[$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*$/u
const POSITION = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))

export const Parameters = Schema.Struct({
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)).annotate({ description: "Exact identifier spelling" }),
  file: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(4096))).annotate({
    description: "Anchor file (workspace-relative or absolute); requires line and column",
  }),
  line: Schema.optional(POSITION).annotate({ description: "1-based anchor line on disk; requires file and column" }),
  column: Schema.optional(POSITION).annotate({ description: "1-based UTF-16 anchor column; requires file and line" }),
})

const LspLocation = Schema.Struct({
  uri: Schema.String,
  range: Schema.Struct({
    start: Schema.Struct({ line: Schema.Int, character: Schema.Int }),
  }),
})
const decodeLocation = Schema.decodeUnknownOption(LspLocation)

type Site = { file: LocalFile; line: number; column: number; text?: string }

function location(raw: unknown) {
  const decoded = decodeLocation(raw)
  if (decoded._tag === "None" || !decoded.value.uri.startsWith("file:")) return
  const { line, character } = decoded.value.range.start
  if (line < 0 || character < 0 || line >= Number.MAX_SAFE_INTEGER || character >= Number.MAX_SAFE_INTEGER) return
  try {
    return { requested: fileURLToPath(decoded.value.uri), line: line + 1, column: character + 1 }
  } catch {
    return
  }
}

function clue(file: string, text: string, column: number) {
  const mark = column - 1
  const python = /\.pyi?$/i.test(file)
  if (/^\s*(?:\* |#!)/.test(text)) return "comment"
  const tokens = python
    ? /#.*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g
    : /\/\/.*|\/\*.*?(?:\*\/|$)|<!--.*?(?:-->|$)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g
  for (const token of text.matchAll(tokens)) {
    if (token.index > mark) break
    if (mark < token.index + token[0].length) return /^(?:#|\/\/|\/\*|<!--)/.test(token[0]) ? "comment" : "string"
  }
  const before = text.slice(0, mark)
  const after = text.slice(mark)
  if (/^\s*(?:import\b(?!\s*\()|from\s+\S+\s+import\b|export\s+(?:type\s+)?\{)/.test(text)) return "import/export"
  if (/\b(?:function\s*\*?|def|class|interface|type|enum|const|let|var|fn)\s+$/.test(before)) return "declaration"
  if (/^[$\p{ID_Continue}\u200C\u200D]+\s*(?:\?\.\s*)?\(/u.test(after)) return "call"
  return "mention"
}

function outputRow(root: string, site: Site) {
  const { file, line, column, text } = site
  const relative = path.relative(root, file.physical).split(path.sep).join("/")
  const label = /[\x00-\x1f\x7f]/.test(relative) ? JSON.stringify(relative) : relative
  const position = `${label}:${line}:${column}`
  if (text === undefined) return `${position} [reference]`
  const start = Math.max(0, column - 65)
  const end = column + 279
  const excerpt = `${start ? "…" : ""}${text.slice(start, end).trim()}${text.length > end ? "…" : ""}`
  return `${position} [${clue(relative, text, column)}] ${excerpt}`
}

function result(name: string, root: string, mode: "semantic" | "text", sites: Site[], notes: string[], fallback = "") {
  const output = [
    mode === "semantic"
      ? `LSP semantic references for ${name} (server coverage may vary; declarations may be included).`
      : `Ripgrep text candidates for ${name} (not verified bindings; ignored, binary and excluded paths are not searched).`,
    ...(fallback ? [fallback] : []),
    "Locations are workspace-relative, 1-based UTF-16. Kind labels are same-line clues, not semantic classifications.",
    ...(sites.length === 0 ? ["No results in the searched scope; this does not prove absence."] : []),
  ]
  const notice = "Output exceeded 16 KiB; additional locations omitted."
  let remaining = MAX_OUTPUT_BYTES - Buffer.byteLength(output.join("\n")) - Buffer.byteLength(`\nIncomplete: ${notice}`)
  for (const note of notes) remaining -= Buffer.byteLength(`\nIncomplete: ${note}`)
  let shown = 0
  for (const site of sites) {
    const row = outputRow(root, site)
    remaining -= Buffer.byteLength(row) + 1
    if (remaining < 0) {
      notes.push(notice)
      break
    }
    output.push(row)
    shown++
  }
  return {
    title: name,
    metadata: { mode, shown, incomplete: notes.length > 0, truncated: notes.length > 0 },
    output: output.concat(notes.map((note) => `Incomplete: ${note}`)).join("\n"),
  }
}

export const CodeRefsTool = Tool.define(
  "code_refs",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service

    const execute = Effect.fn("CodeRefsTool.execute")(function* (params: typeof Parameters.Type, ctx: Tool.Context) {
      const { name, file, line, column } = params
      if (!IDENTIFIER.test(name)) throw new Error("Provide a single identifier as name")
      if (
        file === undefined ? line !== undefined || column !== undefined : line === undefined || column === undefined
      ) {
        throw new Error("Provide file, line and column together, or omit all three")
      }
      ctx.abort.throwIfAborted()
      const { alias, root, getFile, askRead, readSource } = yield* workspace(fs, ctx)
      const readLines = (file: string, limit: number) =>
        readSource(file, limit).pipe(Effect.map((src) => src?.split(/\r\n|\r|\n/)))

      const pattern = name.replaceAll("$", "\\$")
      const whole = new RegExp(`(?<!${IDENTIFIER_PART})${pattern}(?!${IDENTIFIER_PART})`, "gu")
      let fallback = ""
      if (file !== undefined && line !== undefined && column !== undefined) {
        const requested = AppFileSystem.resolveFrom(alias, file)
        const anchor = yield* getFile(requested)
        if (!anchor) throw new Error("Expected an existing anchor file inside the current workspace")
        // Look up the optional service at execution so tool registration does not require it.
        const lsp = yield* Effect.serviceOption(LSP.Service)
        fallback = "No LSP service available; using text candidates."
        if (lsp._tag === "Some") {
          yield* ctx.ask({
            permission: "lsp",
            patterns: ["*"],
            always: ["*"],
            metadata: { operation: "findReferences", filePath: anchor.physical, line, character: column },
          })
          yield* askRead([anchor])
          const anchorLines = yield* readLines(anchor.physical, MAX_ANCHOR_BYTES)
          const text = anchorLines?.[line - 1]
          const matchesAnchor =
            text &&
            Array.from(text.matchAll(whole)).some(
              (match) => match.index <= column - 1 && column - 1 < match.index + name.length,
            )
          fallback = "The anchor could not be verified on disk at the supplied position; using text candidates."
          if (matchesAnchor) {
            const raw: unknown[] | undefined = yield* Effect.gen(function* () {
              if (!(yield* lsp.value.hasClients(anchor.physical))) return
              yield* lsp.value.touchFile(anchor.physical, "first-open")
              return yield* lsp.value.references({ file: anchor.physical, line: line - 1, character: column - 1 })
            }).pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(undefined) }))
            ctx.abort.throwIfAborted()
            fallback = "LSP was unavailable or returned no locations; using text candidates."
            if (raw?.length) {
              const sites: Site[] = []
              const notes: string[] = []
              const seen = new Set<string>()
              const readTargets: LocalFile[] = []
              let omitted = raw.length > MAX_LSP_LOCATIONS
              for (const value of raw.slice(0, MAX_LSP_LOCATIONS)) {
                ctx.abort.throwIfAborted()
                const loc = location(value)
                const local = loc && (yield* getFile(loc.requested))
                if (!loc || !local) {
                  omitted = true
                  continue
                }
                const key = `${local.physical}\0${loc.line}:${loc.column}`
                if (seen.has(key)) {
                  readTargets.push(local)
                  continue
                }
                if (sites.length === MAX_RESULTS) {
                  omitted = true
                  break
                }
                readTargets.push(local)
                seen.add(key)
                sites.push({ file: local, line: loc.line, column: loc.column })
              }
              if (omitted)
                notes.push(
                  "Some LSP locations were outside the workspace, unavailable, invalid, or over the location limit.",
                )
              yield* askRead(readTargets)
              const lines = new Map<string, string[] | undefined>([[anchor.physical, anchorLines]])
              let cluesOmitted = false
              for (const site of sites) {
                ctx.abort.throwIfAborted()
                const target = site.file.physical
                if (!lines.has(target) && lines.size <= MAX_SOURCE_FILES) {
                  lines.set(target, yield* readLines(target, MAX_SOURCE_BYTES))
                }
                const source = lines.get(target)?.[site.line - 1]
                if (source === undefined || site.column > source.length) cluesOmitted = true
                else site.text = source
              }
              if (cluesOmitted)
                notes.push("Some locations have no source clue (file size, read limit, or stale position).")
              return result(name, root, "semantic", sites, notes)
            }
          }
        }
      }

      yield* ctx.ask({
        permission: "grep",
        patterns: [pattern],
        always: ["*"],
        metadata: { pattern, path: root },
      })
      const found = yield* rg.search({
        cwd: root,
        pattern,
        follow: false,
        glob: excludes,
        maxMatches: 300,
        budget: SEARCH_BUDGET,
        signal: ctx.abort,
      })
      const notes: string[] = []
      if (found.partial) notes.push("Ripgrep could not search some paths.")
      if (found.capped || found.byteLimit || found.oversized)
        notes.push("Ripgrep search limits omitted some candidate lines.")
      const sites: Site[] = []
      let skipped = false
      let capped = false
      search: for (const item of found.items) {
        ctx.abort.throwIfAborted()
        const text = item.lines.text.replace(/\r?\n$/, "")
        for (const match of text.matchAll(whole)) {
          if (sites.length === MAX_RESULTS) {
            capped = true
            break search
          }
          const local = yield* getFile(path.resolve(root, item.path.text))
          if (!local) {
            skipped = true
            break
          }
          sites.push({ file: local, line: item.line_number, column: match.index + 1, text })
        }
      }
      if (skipped) notes.push("Some paths could not be verified inside the workspace.")
      if (capped) notes.push(`More than ${MAX_RESULTS} text candidates; additional locations omitted.`)
      yield* askRead(sites.map((site) => site.file))
      return result(name, root, "text", sites, notes, fallback)
    }, Effect.orDie)

    return {
      description:
        "Find references to an exact identifier in the current workspace. Supply name and optionally file, line and column to use LSP semantic references. Without usable LSP, returns live Ripgrep text candidates, not verified bindings.",
      parameters: Parameters,
      execute,
    }
  }),
)
