import path from "node:path"
import { fileURLToPath } from "node:url"
import { Effect, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Scope, sourceFilter, workspace, type LocalFile } from "./rci-workspace"
import { fileTier } from "./rci-context"
import { symbols, type OutlineItem } from "./rci-symbol"
import { Ripgrep } from "@/file/ripgrep"
import { LSP } from "@/lsp/lsp"
import { Filesystem } from "@/util/filesystem"
import * as Tool from "./tool"

const MAX_OUTPUT_BYTES = 16 * 1024
const MAX_RESULTS = 100
const MAX_LSP_LOCATIONS = 500
const MAX_SOURCE_FILES = 8
const MAX_SOURCE_BYTES = 256 * 1024
const MAX_ANCHOR_BYTES = 1024 * 1024
const MAX_DECLARATION_FILES = 24
const MAX_CANDIDATES = 8
const MAX_SITES = 2000
const SEARCH_BUDGET = { recordBytes: 64 * 1024, totalBytes: 2 * 1024 * 1024 }
const IDENTIFIER_PART = "[$\\p{ID_Continue}\\u200C\\u200D]"
const IDENTIFIER = /^[$_\p{ID_Start}][$\p{ID_Continue}\u200C\u200D]*$/u
const POSITION = Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))
const TIER_ORDER = { source: 0, test: 1, docs: 2 } as const

export const Parameters = Schema.Struct({
  scope: Scope,
  relation: Schema.optional(Schema.Literals(["references", "implementation", "callers", "callees"])),
  name: Schema.NonEmptyString.check(Schema.isMaxLength(256)),
  file: Schema.optional(Schema.NonEmptyString.check(Schema.isMaxLength(4096))),
  line: Schema.optional(POSITION),
  column: Schema.optional(POSITION),
})

const LspLocation = Schema.Struct({
  uri: Schema.String,
  range: Schema.Struct({
    start: Schema.Struct({ line: Schema.Int, character: Schema.Int }),
  }),
})
const decodeLocation = Schema.decodeUnknownOption(LspLocation)

type Site = { file: LocalFile; line: number; column: number; text?: string; hint?: string; context?: string }
type Declaration = OutlineItem & { file: LocalFile }
type Relation = NonNullable<typeof Parameters.Type.relation>
type ResultOptions = {
  relation?: Relation
  fallback?: string
  details?: string[]
  scope?: string
  corroborated?: boolean
}

function location(raw: unknown, relation: Relation) {
  const entry = raw as {
    from?: unknown
    to?: unknown
    targetUri?: unknown
    targetSelectionRange?: unknown
    targetRange?: unknown
  }
  const dest = relation === "callers" ? entry?.from : relation === "callees" ? entry?.to : raw
  const site = dest as { uri?: unknown; selectionRange?: unknown }
  const decoded = decodeLocation(
    relation === "implementation" && entry?.targetUri
      ? { uri: entry.targetUri, range: entry.targetSelectionRange ?? entry.targetRange }
      : site?.selectionRange
        ? { uri: site.uri, range: site.selectionRange }
        : dest,
  )
  if (decoded._tag === "None" || !decoded.value.uri.startsWith("file:")) return
  const { line, character } = decoded.value.range.start
  if (line < 0 || character < 0 || line >= Number.MAX_SAFE_INTEGER || character >= Number.MAX_SAFE_INTEGER) return
  try {
    return { requested: fileURLToPath(decoded.value.uri), line: line + 1, column: character + 1 }
  } catch {
    return
  }
}

function relativePath(root: string, file: string) {
  return path.relative(root, file).split(path.sep).join("/")
}

function displayPath(root: string, file: string) {
  const relative = relativePath(root, file)
  return /[\x00-\x1f\x7f]/.test(relative) ? JSON.stringify(relative) : relative
}

function clue(file: string, text: string, column: number) {
  const mark = column - 1
  const gd = /\.gd$/i.test(file)
  const scene = /\.tscn$/i.test(file) && /^\s*\[connection\s/.test(text)
  if (/^\s*(?:\* |#!)/.test(text)) return "comment"
  const tokens =
    gd || /\.pyi?$/i.test(file)
      ? /#.*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g
      : /\/\/.*|\/\*.*?(?:\*\/|$)|<!--.*?(?:-->|$)|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g
  for (const token of text.matchAll(tokens)) {
    if (token.index > mark) break
    if (
      scene &&
      mark === token.index + 1 &&
      /^"[$\p{ID_Continue}\u200C\u200D]+"$/u.test(token[0]) &&
      /\smethod\s*=\s*$/.test(text.slice(0, token.index))
    )
      return "connection"
    if (mark < token.index + token[0].length) return /^(?:#|\/\/|\/\*|<!--)/.test(token[0]) ? "comment" : "string"
  }
  const before = text.slice(0, mark)
  const after = text.slice(mark)
  if (gd) {
    if (/\b(?:func|signal|class_name)\s+$/.test(before)) return "declaration"
    if (/\.connect\s*\(\s*(?:self\.)?$/.test(before) && /^[$\p{ID_Continue}\u200C\u200D]+\s*[,)]/u.test(after))
      return "connection"
  }
  if (/^\s*(?:import\b(?!\s*\()|from\s+\S+\s+import\b|export\s+(?:type\s+)?\{)/.test(text)) return "import/export"
  if (/\b(?:function\s*\*?|def|class|interface|type|enum|const|let|var|fn)\s+$/.test(before)) return "declaration"
  if (/^[$\p{ID_Continue}\u200C\u200D]+\s*(?:\?\.\s*)?\(/u.test(after)) return "call"
  if (/^[$\p{ID_Continue}\u200C\u200D]+\s*(?:[+\-*/%&|^]?=(?!=|>)|\+\+|--)/u.test(after)) return "write"
  if (/(?:\breturn|=|\(|,)\s*$/.test(before)) return "read"
  return "mention"
}

// Join only literal, local scene records. A resource ID or node path alone proves no binding.
function sceneTargets(source: string) {
  const scripts = new Map<string, string>()
  const nodes = new Map<string, string>()
  const targets = new Map<number, string>()
  const field = (line: string, key: string) => new RegExp(" " + key + '="([^"\\\\]+)"').exec(line)?.[1]
  let node: string | undefined
  for (const [i, line] of source.split(/\r?\n/).entries()) {
    if (line.startsWith("[")) node = undefined
    if (line.startsWith("[ext_resource ") && field(line, "type") === "Script") {
      const id = field(line, "id"),
        file = field(line, "path")
      if (id && file?.startsWith("res://") && file.length <= 256) scripts.set(id, file)
    }
    if (line.startsWith("[node ") && !line.includes(" instance=")) {
      const name = field(line, "name"),
        parent = field(line, "parent")
      if (name) node = parent === undefined ? "." : parent === "." ? name : parent + "/" + name
    }
    if (node) {
      const id = /^script\s*=\s*ExtResource\("([^"]+)"\)/.exec(line)?.[1]
      const file = id && scripts.get(id)
      if (file) nodes.set(node, file)
    }
    if (line.startsWith("[connection ")) {
      const to = field(line, "to"),
        file = to && nodes.get(to)
      if (file && to && to.length <= 128) targets.set(i + 1, `${to} → ${file}`)
    }
  }
  return targets
}

// Only quote a short, parsed definition or a conditional call at its exact disk
// position. Neighboring lines provide context, not additional LSP locations.
function referenceContext(site: Site, rows: string[], whole: RegExp, definition?: Declaration) {
  const { line, column, text } = site
  if (!text || text.length > 240) return
  let start: number
  let end: number
  if (
    definition?.file.physical === site.file.physical &&
    definition.line === line &&
    definition.column === column &&
    /^(function|method|constructor)$/.test(definition.kind)
  ) {
    if (definition.end === definition.start || definition.end - definition.start >= 12) return
    start = definition.start - 1
    end = definition.end
  } else {
    if (!/^\s*(?:else\s+)?if\b/.test(text)) return
    if (!Array.from(text.matchAll(whole)).some((match) => match.index === column - 1)) return
    if (clue(site.file.physical, text, column) !== "call") return
    start = Math.max(0, line - 3)
    end = line + 2
  }
  const window = rows.slice(start, end)
  if (window.some((row) => row.length > 240)) return
  return window.map((row, i) => `    ${start + i + 1} | ${row}`).join("\n")
}

function outputRow(root: string, site: Site, previous?: Site, expand = false) {
  const { file, line, column, text } = site
  const label = displayPath(root, file.physical)
  const samePath = text !== undefined && label.length >= 16 && previous?.file.physical === file.physical
  const position = `${samePath ? "  " : label}:${line}:${column}`
  if (text === undefined) return `${position} [reference]`
  const start = Math.max(0, column - 65)
  const end = column + 279
  const excerpt = `${start ? "…" : ""}${text.slice(start, end).trim()}${text.length > end ? "…" : ""}`
  const kind = clue(relativePath(root, file.physical), text, column)
  if (expand && site.context) return `${position} [${kind}]\n${site.context}`
  const hint = kind === "connection" && site.hint ? ` (${site.hint})` : ""
  // Keep every address and its clue, but avoid copying the same complete line for each token.
  const repeated =
    previous?.file.physical === file.physical &&
    previous.line === line &&
    previous.text === text &&
    previous.column <= 65 &&
    text.length <= previous.column + 279
  return `${position} [${kind}]${repeated ? "" : " " + excerpt}${hint}`
}

function result(
  name: string,
  root: string,
  mode: "semantic" | "text",
  sites: Site[],
  notes: string[],
  options: ResultOptions = {},
) {
  const relation = options.relation ?? "references"
  const output = [
    mode === "semantic"
      ? `LSP semantic ${relation} for ${name} (server coverage may vary; declarations may be included).`
      : `Text matches for ${name}, not verified bindings. Ignored, binary and excluded files skipped.`,
    ...(mode === "text" && relation !== "references" ? [`No verified ${relation}. Name matches only.`] : []),
    ...(options.scope ? [`Search scope: ${JSON.stringify(options.scope)}.`] : []),
    ...(options.fallback ? [options.fallback] : []),
    ...(options.details ?? []),
    mode === "text"
      ? "Workspace paths, 1-based UTF-16. Indent repeats path. [Kinds] are clues."
      : "Workspace paths, 1-based UTF-16. [Kinds] inferred; | marks adjacent source.",
    ...(sites.length === 0 ? ["No results in the searched scope; this does not prove absence."] : []),
  ]
  const notice = "Output exceeded 16 KiB; additional locations omitted."
  let remaining = MAX_OUTPUT_BYTES - Buffer.byteLength(output.join("\n")) - Buffer.byteLength(`\nIncomplete: ${notice}`)
  for (const note of notes) remaining -= Buffer.byteLength(`\nIncomplete: ${note}`)
  const first = output.length
  let shown = 0
  for (const site of sites) {
    const row = outputRow(root, site, sites[shown - 1])
    remaining -= Buffer.byteLength(row) + 1
    if (remaining < 0) {
      notes.push(notice)
      break
    }
    output.push(row)
    shown++
  }
  // Never trade a location for extra evidence.
  if (options.corroborated && !notes.length) {
    const summary =
      "All exact identifier hits in this text scan are listed above. Use these source lines directly; look up only missing logic."
    remaining -= Buffer.byteLength(summary) + 1
    if (remaining >= 0) output.push(summary)
  }
  let spare = Math.min(remaining, 1024)
  for (let i = 0; i < shown && spare > 0; i++) {
    if (!sites[i].context) continue
    const expanded = outputRow(root, sites[i], sites[i - 1], true)
    const delta = Buffer.byteLength(expanded) - Buffer.byteLength(output[first + i])
    if (delta > spare) continue
    output[first + i] = expanded
    spare -= delta
  }
  return {
    title: name,
    metadata: {
      mode,
      relation,
      shown,
      scope: options.scope,
      incomplete: notes.length > 0,
      truncated: notes.length > 0,
    },
    output: output.concat(notes.map((note) => `Incomplete: ${note}`)).join("\n"),
  }
}

function bounded(text: string, limit = 1600) {
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

export const CodeRefsTool = Tool.define(
  "code_refs",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service

    const execute = Effect.fn("CodeRefsTool.execute")(function* (params: typeof Parameters.Type, ctx: Tool.Context) {
      const { name, file, line, column } = params
      const relation: Relation = params.relation ?? "references"
      const operation = (
        {
          references: "findReferences",
          implementation: "goToImplementation",
          callers: "incomingCalls",
          callees: "outgoingCalls",
        } as const
      )[relation]
      if (!IDENTIFIER.test(name)) throw new Error("Provide a single identifier as name")
      if (
        file === undefined ? line !== undefined || column !== undefined : line === undefined || column === undefined
      ) {
        throw new Error("Provide file, line and column together, or omit all three")
      }
      ctx.abort.throwIfAborted()
      const { alias, root, scopeFor, getFile, askRead, readSource } = yield* workspace(fs, ctx)
      const area = yield* scopeFor(params.scope)
      const readLines = (file: string, limit: number) =>
        readSource(file, limit).pipe(Effect.map((src) => src?.split(/\r\n|\r|\n/)))

      const pattern = name.replaceAll("$", "\\$")
      const whole = new RegExp(`(?<!${IDENTIFIER_PART})${pattern}(?!${IDENTIFIER_PART})`, "gu")
      // An optional semantic lookup must not prevent an allowed text search.
      // Once we ask for LSP, any rejection still terminates the call.
      const lsp = ctx.extra?.lspDenied === true ? undefined : yield* Effect.serviceOption(LSP.Service)
      const unavailable = lsp ? "No LSP service available." : "LSP disabled by policy."
      let fallback = ""
      const details: string[] = []

      const queryLsp = Effect.fnUntraced(function* (
        client: LSP.Interface,
        anchor: LocalFile,
        anchorLine: number,
        anchorColumn: number,
        anchorLines: string[] | undefined,
        resolved?: { scan: Ripgrep.SearchResult; declaration: Declaration },
      ) {
        const raw: unknown[] | undefined = yield* Effect.gen(function* () {
          if (!(yield* client.hasClients(anchor.physical))) return
          yield* client.touchFile(anchor.physical, "first-open")
          const position = { file: anchor.physical, line: anchorLine - 1, character: anchorColumn - 1 }
          if (relation === "implementation") return yield* client.implementation(position)
          if (relation === "callers") return yield* client.incomingCalls(position)
          if (relation === "callees") return yield* client.outgoingCalls(position)
          return yield* client.references(position)
        }).pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(undefined) }))
        ctx.abort.throwIfAborted()
        if (!raw?.length) return
        const sites: Site[] = []
        const notes: string[] = []
        const seen = new Set<string>()
        const readTargets: LocalFile[] = []
        let omitted = raw.length > MAX_LSP_LOCATIONS
        for (const value of raw.slice(0, MAX_LSP_LOCATIONS)) {
          ctx.abort.throwIfAborted()
          const loc = location(value, relation)
          const local = loc && (yield* getFile(loc.requested))
          if (!loc || !local) {
            omitted = true
            continue
          }
          if (!Filesystem.contains(area.directory, local.physical)) continue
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
          notes.push("Some LSP locations were outside the workspace, unavailable, invalid, or over the location limit.")
        yield* askRead(readTargets)
        const lines = new Map<string, string[] | undefined>([[anchor.physical, anchorLines]])
        let cluesOmitted = false
        const expanded = new Set<string>()
        for (const site of sites) {
          ctx.abort.throwIfAborted()
          const target = site.file.physical
          if (!lines.has(target) && lines.size <= MAX_SOURCE_FILES) {
            lines.set(target, yield* readLines(target, MAX_SOURCE_BYTES))
          }
          const rows = lines.get(target)
          const source = rows?.[site.line - 1]
          if (!rows || source === undefined || site.column > source.length) {
            cluesOmitted = true
            continue
          }
          site.text = source
          const key = `${target}\0${site.line}`
          if (relation !== "references" || expanded.has(key)) continue
          site.context = referenceContext(site, rows, whole, resolved?.declaration)
          if (site.context) expanded.add(key)
        }
        if (cluesOmitted) notes.push("Some locations have no source clue (file size, read limit, or stale position).")
        if (relation !== "references")
          sites.sort((a, b) => a.file.physical.localeCompare(b.file.physical) || a.line - b.line || a.column - b.column)
        // Only automatic resolution has a complete authorized text scan. Compare actual
        // lines and UTF-16 offsets, not counts: overloads and comments can share a name.
        const corroborated =
          relation === "references" &&
          !notes.length &&
          !!resolved?.scan.items.length &&
          resolved.scan.items.every((item) => {
            const target = path.resolve(root, item.path.text)
            const text = item.lines.text.replace(/\r?\n$/, "")
            for (const match of text.matchAll(whole)) {
              if (lines.get(target)?.[item.line_number - 1] !== text) return false
              if (!seen.has(`${target}\0${item.line_number}:${match.index + 1}`)) return false
            }
            return true
          })
        return result(name, root, "semantic", sites, notes, { relation, details, scope: area.label, corroborated })
      })

      const search = Effect.fnUntraced(function* () {
        yield* ctx.ask({
          permission: "grep",
          patterns: [pattern],
          always: ["*"],
          metadata: { pattern, path: area.directory },
        })
        return yield* rg.search({
          cwd: root,
          pattern,
          follow: false,
          ...sourceFilter,
          file: area.paths,
          maxMatches: 300,
          budget: { ...SEARCH_BUDGET, maxDurationMs: area.maxDurationMs },
          signal: ctx.abort,
        })
      })

      const sceneHints = new Map<string, Map<number, string>>()
      const textResult = Effect.fnUntraced(function* (
        found: Ripgrep.SearchResult,
        skippedPaths: boolean,
        readGranted: Set<string>,
        lookupIncomplete: boolean,
      ) {
        const notes: string[] = []
        if (lookupIncomplete) notes.push("Declaration scan was incomplete.")
        if (found.timedOut) notes.push("Workspace scan timed out. Narrow scope to a directory.")
        else if (found.partial) notes.push("Ripgrep could not search some paths.")
        if (found.capped || found.byteLimit || found.oversized)
          notes.push("Ripgrep search limits omitted some candidate lines.")
        const sites: Site[] = []
        let skipped = skippedPaths
        let capped = false
        search: for (const item of found.items) {
          ctx.abort.throwIfAborted()
          const text = item.lines.text.replace(/\r?\n$/, "")
          for (const match of text.matchAll(whole)) {
            if (sites.length === MAX_SITES) {
              capped = true
              break search
            }
            const local = yield* getFile(path.resolve(root, item.path.text))
            if (!local || !Filesystem.contains(area.directory, local.physical)) {
              skipped = true
              break
            }
            sites.push({ file: local, line: item.line_number, column: match.index + 1, text })
          }
        }
        const ordered = sites.map((site) => ({ site, relative: relativePath(root, site.file.physical) }))
        ordered.sort(
          (a, b) =>
            TIER_ORDER[fileTier(a.relative)] - TIER_ORDER[fileTier(b.relative)] ||
            (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0) ||
            a.site.line - b.site.line ||
            a.site.column - b.site.column,
        )
        if (ordered.length > MAX_RESULTS) capped = true
        // Under the location cap, one noisy file must not consume every available slot.
        // Keep source/test/docs priority inside each pass and preserve order within a file.
        const represented = new Set<string>()
        const first: Site[] = []
        const rest: Site[] = []
        for (const entry of ordered) {
          if (ordered.length > MAX_RESULTS && represented.has(entry.relative)) rest.push(entry.site)
          else first.push(entry.site)
          represented.add(entry.relative)
          if (first.length === MAX_RESULTS) break
        }
        const shown = first.concat(rest.slice(0, MAX_RESULTS - first.length))
        if (skipped) notes.push("Some paths could not be verified inside the workspace.")
        if (capped) notes.push(`More than ${MAX_RESULTS} text candidates; additional locations omitted.`)
        for (const site of shown) site.hint = sceneHints.get(site.file.physical)?.get(site.line)
        const pending = shown.filter((site) => !readGranted.has(site.file.physical))
        if (pending.length) yield* askRead(pending.map((site) => site.file))
        return result(name, root, "text", shown, notes, { relation, fallback, details, scope: area.label })
      })

      let found: Ripgrep.SearchResult | undefined
      let skippedPaths = false
      const readGranted = new Set<string>()
      let lookupIncomplete = false

      if (file !== undefined && line !== undefined && column !== undefined) {
        const requested = AppFileSystem.resolveFrom(alias, file)
        const anchor = yield* getFile(requested)
        if (!anchor) throw new Error("Expected an existing anchor file inside the current workspace")
        fallback = unavailable
        if (lsp?._tag === "Some") {
          yield* ctx.ask({
            permission: "lsp",
            patterns: ["*"],
            always: ["*"],
            metadata: { operation, filePath: anchor.physical, line, character: column },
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
            const semanticResult = yield* queryLsp(lsp.value, anchor, line, column, anchorLines)
            if (semanticResult) return semanticResult
            fallback = "LSP was unavailable or returned no locations; using text candidates."
          }
        }
      } else {
        found = yield* search()
        const paths = [...new Set(found.items.map((item) => path.normalize(item.path.text)))]
        paths.sort((a, b) => TIER_ORDER[fileTier(a)] - TIER_ORDER[fileTier(b)] || (a < b ? -1 : a > b ? 1 : 0))
        lookupIncomplete =
          found.partial || found.capped || found.oversized || found.byteLimit || paths.length > MAX_DECLARATION_FILES
        const targets: LocalFile[] = []
        for (const key of paths.slice(0, MAX_DECLARATION_FILES)) {
          const target = yield* getFile(path.resolve(root, key))
          if (target && Filesystem.contains(area.directory, target.physical)) targets.push(target)
          else {
            skippedPaths = true
            lookupIncomplete = true
          }
        }
        if (targets.length) {
          yield* askRead(targets)
          for (const target of targets) readGranted.add(target.physical)
        }
        const sources = new Map<string, string>()
        const declarations: Declaration[] = []
        for (const target of targets) {
          ctx.abort.throwIfAborted()
          const source = yield* readSource(target.physical, MAX_ANCHOR_BYTES)
          if (source === undefined) {
            lookupIncomplete = true
            continue
          }
          sources.set(target.physical, source)
          if (/\.tscn$/i.test(target.physical)) sceneHints.set(target.physical, sceneTargets(source))
          for (const entry of yield* Effect.promise(() => symbols(target.physical, source))) {
            if (entry.name !== name) continue
            declarations.push({ ...entry, file: target })
          }
        }
        const describe = (declaration: Declaration) =>
          `${displayPath(root, declaration.file.physical)}:${declaration.line}:${declaration.column} ${
            declaration.candidate ? "candidate " : ""
          }${declaration.kind} ${name}`
        if (lookupIncomplete) {
          fallback = "Declaration scan was incomplete; narrow scope or pass file, line and column."
        }
        if (declarations.length === 1 && !lookupIncomplete && !declarations[0].candidate) {
          const declaration = declarations[0]
          details.push(`Auto-resolved declaration: ${describe(declaration)}.`)
          const anchorLines = sources.get(declaration.file.physical)?.split(/\r\n|\r|\n/)
          const text = anchorLines?.[declaration.line - 1]
          const matchesAnchor =
            text &&
            Array.from(text.matchAll(whole)).some(
              (match) => match.index <= declaration.column - 1 && declaration.column - 1 < match.index + name.length,
            )
          if (!matchesAnchor) {
            fallback = "The declaration could not be verified on disk; using text candidates."
          } else if (lsp?._tag !== "Some") {
            fallback = unavailable
          } else {
            fallback = "LSP was unavailable or returned no locations; using text candidates."
            const available = yield* lsp.value
              .hasClients(declaration.file.physical)
              .pipe(Effect.timeoutOrElse({ duration: "20 seconds", orElse: () => Effect.succeed(false) }))
            if (available) {
              yield* ctx.ask({
                permission: "lsp",
                patterns: ["*"],
                always: ["*"],
                metadata: {
                  operation,
                  filePath: declaration.file.physical,
                  line: declaration.line,
                  character: declaration.column,
                },
              })
              const semanticResult = yield* queryLsp(
                lsp.value,
                declaration.file,
                declaration.line,
                declaration.column,
                anchorLines,
                { scan: found, declaration },
              )
              if (semanticResult) return semanticResult
            }
          }
        } else if (declarations.length) {
          const listed = declarations.slice(0, MAX_CANDIDATES).map(describe).join("; ")
          const more = declarations.length > MAX_CANDIDATES ? `; +${declarations.length - MAX_CANDIDATES} more` : ""
          details.push(
            bounded(
              `${declarations.length === 1 ? "Declaration candidate" : "Multiple declarations found"}; pass file, line and column for semantic references: ${listed}${more}.`,
            ),
          )
        }
      }

      if (!found) found = yield* search()
      return yield* textResult(found, skippedPaths, readGranted, lookupIncomplete)
    }, Effect.orDie)

    return {
      description: "Exact identifier. Disambiguate with file+line+column (1-based UTF-16). Text fallback is unverified.",
      parameters: Parameters,
      execute,
    }
  }),
)
