import path from "node:path"
import { Effect, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Instruction } from "@/session/instruction"
import { Ripgrep } from "@/file/ripgrep"
import { Filesystem } from "@/util/filesystem"
import { Scope, sourceFilter, untilCancelled, workspace } from "./rci-workspace"
import { concepts, contextAfter, contextBefore, escapeTerm, rank, refine, terms } from "./rci-context"
import { maxSymbolLines, outline } from "./rci-outline"
import type { OutlineItem } from "./rci-symbol"
import { importHints } from "./rci-imports"
import * as Tool from "./tool"

const budget = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 16384 })))
const contextParams = Schema.Struct({
  imports: Schema.optional(Schema.Boolean),
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  scope: Scope,
  maxBytes: budget,
})
const symbolParams = Schema.Struct({
  offset: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  lines: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: maxSymbolLines }))),
  semantic: Schema.optional(Schema.Boolean),
  name: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  file: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  scope: Scope,
  maxBytes: budget,
})

const notice = "\n[Partial results: coverage limited, absence unproven.]"
// 首屏预算覆盖常见单标识符查询（如 recordMcpCall 约 9 KiB），宽查超 24 段仍标 partial。
const contextBudget = 12288
const maxBlocks = 24
const maxLineColumns = 200

function result(
  title: string,
  blocks: string[],
  partial: boolean,
  maxBytes = 8192,
  metadata: Record<string, string | number | boolean | undefined> = {},
) {
  const text = blocks.join("\n\n") || "No matches in searched sources."
  const bytes = Buffer.from(text)
  const truncated = partial || bytes.length > maxBytes
  const suffix = metadata.timedOut ? "\n[Partial results: scan timed out. Narrow scope.]" : notice
  const output = truncated
    ? new TextDecoder().decode(bytes.subarray(0, maxBytes - suffix.length), { stream: true }) + suffix
    : text
  return { title, output, metadata: { truncated, ...metadata } }
}

function clipLine(text: string, words: string[], columns = maxLineColumns) {
  const chars = Array.from(text)
  if (chars.length <= columns) return text
  const lower = text.toLowerCase()
  let at = -1
  for (const word of words) {
    const found = lower.indexOf(word.toLowerCase())
    if (found < 0) continue
    const index = Array.from(text.slice(0, found)).length
    if (at < 0 || index < at) at = index
  }
  const start = at < 0 ? 0 : Math.max(0, Math.min(at - Math.min(56, Math.floor(columns / 4)), chars.length - columns))
  const end = Math.min(chars.length, start + columns)
  return `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`
}

type Window = { file: string; line: number; start: number; end: number; focused?: boolean }

// In a tight budget prefer the first few lines of a matching implementation
// over surrounding prose. Use whole name components, not substrings.
function bodyFirst(text: string, words: string[]) {
  if (words.length < 2) return false
  const name =
    /^\s*(?:(?:static|export|default|public|private|async|pub)\s+)*(?:func|function|fn|fun|def)\s+(?:\([^()]*\)\s*)?([\w$]+)/.exec(
      text,
    )?.[1]
  if (!name) return false
  const parts = new Set(
    name
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[ _]+/),
  )
  return words.every((word) => word.length >= 3 && parts.has(word.toLowerCase()))
}

function excerpts(
  selected: Window[],
  primary: number,
  lines: Map<string, string[]>,
  words: string[],
  maxBytes: number,
) {
  let left = maxBytes - Buffer.byteLength(notice)
  let truncated = false
  const blocks: string[] = []
  const files = new Set<string>()
  const format = (w: Window, start: number, end: number, width = maxLineColumns) => {
    const src = lines.get(w.file)!
    const last = src.length - Number(src.at(-1) === "")
    const body = src
      .slice(start - 1, Math.min(end, last))
      .map((text, i) => `${start + i}: ${clipLine(text, words, width)}`)
    return `${w.file}:${w.line}\n${body.join("\n")}${end >= last ? "\n[EOF]" : ""}`
  }
  const add = (w: Window, block: string) => {
    const cost = Buffer.byteLength(block) + (blocks.length ? 2 : 0)
    if (cost > left) return false
    left -= cost
    blocks.push(block)
    files.add(w.file)
    return true
  }

  // Reserve the best hit from each file before any one window can spend the budget.
  const reserved = selected.slice(0, primary).filter((w) => add(w, format(w, w.line, w.line, 100)))
  if (reserved.length < primary) truncated = true
  for (const pass of ["body", "near", "full"]) {
    for (const [i, w] of reserved.entries()) {
      if (pass === "body" && !w.focused) continue
      const block =
        pass === "full"
          ? format(w, w.start, w.end)
          : format(w, Math.max(w.line - 1, w.start), Math.min(w.line + (pass === "body" ? 6 : 1), w.end))
      const delta = Buffer.byteLength(block) - Buffer.byteLength(blocks[i])
      if (delta > left) {
        if (pass === "full") truncated = true
        continue
      }
      if (pass === "near" && w.focused && delta < 0) continue
      left -= delta
      blocks[i] = block
    }
  }
  for (const w of selected.slice(primary)) {
    if (add(w, format(w, w.start, w.end))) continue
    truncated = true
    add(w, format(w, w.line, w.line, 100))
  }
  // A single path can exceed a very small budget. result() clips at a UTF-8 boundary.
  if (!blocks.length && selected.length) {
    const w = selected[0]
    blocks.push(format(w, w.line, w.line, 100))
    files.add(w.file)
  }
  return { blocks, files: files.size, truncated }
}

function covers(words: string[], items: Ripgrep.Item[]) {
  const missing = new Set(words.map((word) => word.toLowerCase()))
  for (const item of items) {
    const line = item.lines.text.toLowerCase()
    for (const term of missing) if (line.includes(term)) missing.delete(term)
    if (!missing.size) return true
  }
  return false
}

function combinations(words: string[]) {
  const tokens = words.map(escapeTerm)
  const patterns = tokens.map((token, i) => {
    if (/[_$]|[a-z][A-Z]/.test(words[i])) return token
    return token + ".{0,48}(?:" + tokens.filter((_, j) => j !== i).join("|") + ")"
  })
  return "(?i:" + patterns.join("|") + ")"
}

// Only this query owns the source snapshots. Never reuse positions across edits.
const sources = Effect.fnUntraced(function* (
  fs: AppFileSystem.Interface,
  rg: Ripgrep.Interface,
  ctx: Tool.Context,
  words: string[],
  file?: string,
  exact = false,
  scope?: string,
) {
  const access = yield* workspace(fs, ctx)
  const { root, alias, scopeFor, getFile, askRead, readSource } = access
  const area = yield* scopeFor(scope, rg)
  if (exact) {
    file ??= area.file
    if (!file && !words.length) throw new Error("Provide a name or file")
  }
  let partial = false
  let timedOut = false
  const hits: { file: string; line: number; text: string }[] = []
  const declarations: typeof hits = []
  let dense = false
  if (!file) {
    const literals = words.map(escapeTerm)
    const pattern = exact
      ? literals.join("|")
      : literals
          .map((w, i) => {
            // Short Latin terms such as PR must not spend the match budget on every "private".
            if (/^[a-zA-Z]{1,2}$/.test(words[i])) return `(?i:\\b${w}\\b)|${words[i].toUpperCase()}`
            return `(?i:${w})`
          })
          .join("|")
    const authorize = (pattern: string) =>
      ctx.ask({
        permission: "grep",
        patterns: [pattern],
        always: ["*"],
        metadata: { pattern, path: area.path },
      })
    const lookup = (pattern: string, maxMatches: number, totalBytes: number, limit?: number) =>
      rg.search({
        cwd: root,
        pattern,
        ...sourceFilter,
        file: area.paths,
        signal: ctx.abort,
        maxMatches,
        limit,
        budget: { recordBytes: 128 * 1024, totalBytes, maxDurationMs: area.maxDurationMs },
      })
    yield* authorize(pattern)
    const sample =
      !exact && !area.file && words.length > 1 && words.every((word) => !/^[a-z]{1,2}$/i.test(word))
        ? yield* rg.sample({ cwd: area.path, words, signal: ctx.abort })
        : undefined
    // When the index already sees many declarations, look for combinations
    // before the first 3,000 incidental occurrences exhaust the live scan.
    const pairs = sample && sample.length >= 64 ? combinations(words) : undefined
    if (pairs) yield* authorize(pairs)
    const narrow = pairs ? yield* lookup(pairs, 1200, 4 * 1024 * 1024, 12) : undefined
    const paths = new Set(narrow?.items.map((item) => item.path.text))
    dense = !!narrow && paths.size >= 10 && covers(words, narrow.items)
    const found = narrow && (dense || narrow.timedOut) ? narrow : yield* lookup(pattern, 3000, 8 * 1024 * 1024)
    partial = !!(dense || found.partial || found.capped || found.oversized || found.byteLimit)
    const batches = [found]
    if (!exact && !dense && !found.timedOut && (found.capped || found.byteLimit)) {
      // Reserve space for later files in the same authorized scope. Coverage
      // already carries the partial marker from the first, capped search.
      const focused = refine(
        words,
        found.items.map((item) => item.lines.text),
      )
      if (focused !== pattern) {
        // In a small set of files, a per-file cap can hide late overloads
        // while leaving most of the match budget unused.
        const files = new Set(found.items.map((item) => item.path.text))
        const budget = 500
        const perFile = 6
        const limit = files.size * perFile >= budget ? perFile : undefined
        yield* authorize(focused)
        batches.unshift(yield* lookup(focused, budget, 1024 * 1024, limit))
      }
    }
    timedOut = batches.some((batch) => batch.timedOut)
    const seen = new Set<string>()
    for (const batch of batches)
      for (const hit of batch.items) {
        if (hits.length === 3000) break
        const file = path.normalize(hit.path.text)
        const key = file + "\0" + hit.line_number
        if (seen.has(key)) continue
        seen.add(key)
        hits.push({ file, line: hit.line_number, text: hit.lines.text.trimEnd() })
      }
    // A stale hint must not displace a live match or influence read authorization.
    if (dense && sample) {
      for (const item of sample) {
        const file = path.relative(root, path.resolve(area.path, item.file))
        if (!paths.has(file) || seen.has(file + "\0" + item.line) || item.text.length > 2000) continue
        declarations.push({ file, line: item.line, text: item.text })
      }
    }
  }
  const ranked = rank(words, hits, dense)
  const files = file ? [AppFileSystem.resolveFrom(alias, file)] : [...new Set(ranked.map((hit) => hit.file))]
  const loaded = new Map<string, string>()
  const limit = exact ? 24 : 10
  for (const key of files.slice(0, limit)) {
    ctx.abort.throwIfAborted()
    const target = yield* getFile(path.resolve(root, key))
    if (!target || !Filesystem.contains(area.path, target.physical)) {
      if (file) throw new Error("Expected an existing workspace file inside the search scope")
      partial = true
      continue
    }
    yield* askRead([target])
    const source = yield* readSource(target.physical, 1024 * 1024)
    if (source === undefined) {
      if (file) throw new Error("Expected a readable text file up to 1 MiB")
      partial = true
      continue
    }
    loaded.set(file ? path.relative(root, target.physical) : key, source)
  }
  return {
    access,
    directory: area.path,
    single: area.file,
    root,
    ranked,
    declarations,
    hits,
    loaded,
    scope: area.label,
    timedOut,
    partial: partial || files.length > limit,
  }
})

// A task can describe the body without spelling the function name. Look only in
// already authorized source, and only offer a declaration supported by several terms.
function containingTask(items: OutlineItem[], lines: string[], terms: string[], minimum: number) {
  let highest = minimum
  let best: OutlineItem | undefined
  for (const item of items.slice(0, 256)) {
    if (!/^(?:function|method|constructor)$/.test(item.kind) || item.line >= item.end) continue
    const body = lines
      .slice(item.line - 1, Math.min(item.end, item.line + 31))
      .join("\n")
      .slice(0, 4096)
      .toLowerCase()
    const matches = terms.filter((word) => body.includes(word)).length
    if (matches < highest) continue
    if (matches === highest && best && item.end - item.line >= best.end - best.line) continue
    highest = matches
    best = item
  }
  return best
}

export const CodeContextTool = Tool.define(
  "code_context",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    return {
      description: `Find entry points by ranking source terms. Try {"query":"saveSettings","scope":"src"}. Set imports=true for local imports. Default ${contextBudget} bytes, up to ${maxBlocks} excerpts. Narrow partial results to the relevant scope before ruling out a match.`,
      parameters: contextParams,
      execute: (params: typeof contextParams.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const words = concepts(params.query, terms(params.query))
          if (!words.length) throw new Error("Provide source keywords or identifiers")
          const data = yield* sources(fs, rg, ctx, words, undefined, false, params.scope)
          const lines = new Map(Array.from(data.loaded, ([file, src]) => [file, src.split(/\r\n?|\n/)]))
          const verified = data.declarations.filter(
            (hit) => lines.get(hit.file)?.[hit.line - 1]?.trimEnd() === hit.text,
          )
          const ranked = verified.length
            ? rank(words, data.hits.filter((hit) => lines.has(hit.file)).concat(verified), true)
            : data.ranked
          let partial = data.partial
          const windows = new Set<Window>()
          const byFile = new Map<string, Window[]>()
          // A chain of incidental keyword hits can span an entire file. Give the first
          // anchors context, keep distinct alternatives, and let maxBytes opt into full windows.
          const compact = params.maxBytes === undefined && words.length > 1
          const lead = ranked[0]
          let anchors = 0
          for (const hit of ranked) {
            const src = lines.get(hit.file)
            if (!src) continue
            if (src[hit.line - 1]?.trimEnd() !== hit.text) {
              partial = true
              continue
            }
            const list = byFile.get(hit.file) ?? []
            if (compact && list.length === 3) {
              partial = true
              continue
            }
            const near = hit.file === lead.file && hit.line >= lead.line - 5 && hit.line <= lead.line + 11
            const narrow = compact && anchors >= 2 && !near
            anchors++
            const focused = hit === lead && bodyFirst(hit.text, words)
            const start = narrow ? hit.line : Math.max(1, hit.line - contextBefore)
            const end = narrow ? hit.line : Math.min(src.length, hit.line + (focused ? 6 : contextAfter))
            partial ||= narrow
            // A lower-ranked hit can bridge two earlier windows. Keep the
            // strongest anchor in its original position and emit each line once.
            const [overlap, ...others] = list.filter((window) => start <= window.end + 1 && end >= window.start - 1)
            if (overlap) {
              overlap.start = Math.min(overlap.start, start)
              overlap.end = Math.max(overlap.end, end)
              for (const other of others) {
                overlap.start = Math.min(overlap.start, other.start)
                overlap.end = Math.max(overlap.end, other.end)
                list.splice(list.indexOf(other), 1)
                windows.delete(other)
              }
              continue
            }
            const window = { file: hit.file, line: hit.line, start, end, focused }
            list.push(window)
            windows.add(window)
            byFile.set(hit.file, list)
          }
          // Guarantee the best window per file, then fill remaining slots in rank order.
          const selected: Window[] = []
          const seenFiles = new Set<string>()
          for (const window of windows) {
            if (seenFiles.has(window.file)) continue
            seenFiles.add(window.file)
            selected.push(window)
            if (selected.length === maxBlocks) break
          }
          if (selected.length < maxBlocks) {
            const picked = new Set(selected)
            for (const window of windows) {
              if (picked.has(window)) continue
              selected.push(window)
              if (selected.length === maxBlocks) break
            }
          }
          const maxBytes = params.maxBytes ?? contextBudget
          const hints: string[] = []
          const best = selected[0]
          const keywords = words.map((word) => word.toLowerCase()).filter((word) => word.length >= 3)
          const inspect = compact && keywords.length >= 3 && !words.some((word) => /[_$]|[a-z][A-Z]/.test(word))
          const minimum = Math.max(3, Math.ceil(keywords.length * 0.6))
          const candidates: Window[] = []
          for (const hit of selected.slice(0, inspect ? Math.min(3, seenFiles.size) : 1)) {
            if (maxBytes < 2048 || (!inspect && hit.line <= contextBefore + 1)) break
            ctx.abort.throwIfAborted()
            const src = data.loaded.get(hit.file)!
            if (src.length > 128 * 1024) continue
            if (hit !== best) {
              // Avoid parsing a secondary file when even the whole file lacks enough terms.
              const text = src.toLowerCase()
              if (keywords.filter((word) => text.includes(word)).length < minimum) continue
            }
            const items = yield* data.access.declarations(hit.file, src)
            if (inspect) {
              const task = containingTask(items, lines.get(hit.file)!, keywords, minimum)
              if (task && !selected.some((w) => w.file === hit.file && w.start <= task.line && task.line <= w.end))
                candidates.push({ file: hit.file, line: task.line, start: task.line, end: task.line })
            }
            if (hit === best && hit.line > contextBefore + 1) {
              const parent = items.findLast(
                (item) =>
                  item.start < hit.line - contextBefore &&
                  item.end >= hit.line &&
                  /^(?:function|method|constructor)$/.test(item.kind),
              )
              if (
                parent &&
                parent.name.length <= 80 &&
                !candidates.some((w) => w.file === hit.file && w.line === parent.line)
              )
                hints.push(
                  `${parent.candidate ? "Possible scope" : "Scope"} at first hit: ${JSON.stringify(parent.name)} @${parent.line}`,
                )
            }
          }
          if (candidates.length) {
            selected.splice(seenFiles.size, 0, ...candidates)
            if (selected.length > maxBlocks) {
              selected.length = maxBlocks
              partial = true
            }
          }
          if (params.imports && !data.single && !data.timedOut) {
            const imports = yield* importHints(data.access, rg, ctx, data.directory, data.loaded)
            const limit = Math.min(1024, Math.floor(maxBytes / 3))
            if (imports) {
              const rows = imports.split("\n")
              while (rows.length > 1 && Buffer.byteLength(rows.join("\n")) > limit) {
                rows.pop()
                partial = true
              }
              if (rows.length > 1) hints.push(rows.join("\n"))
            }
          }
          const reserved = hints.reduce((bytes, text) => bytes + Buffer.byteLength(text) + 2, 0)
          const shown = excerpts(selected, seenFiles.size, lines, words, maxBytes - reserved)
          if (shown.blocks.length) shown.blocks.push(...hints)
          return result(
            params.query,
            shown.blocks,
            partial || selected.length < windows.size || shown.truncated,
            maxBytes,
            {
              blocks: Math.max(0, shown.blocks.length - hints.length),
              files: shown.files,
              scope: data.scope,
              ...(data.timedOut && { timedOut: true }),
              ...(verified.length && { nativeCandidates: verified.length }),
            },
          )
        }).pipe(untilCancelled(ctx.abort), Effect.orDie),
    }
  }),
)

export const CodeSymbolTool = Tool.define(
  "code_symbol",
  Effect.gen(function* () {
    const instruction = yield* Instruction.Service
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    return {
      description:
        'Find definitions by name or Owner.method. Omit lines for body, 0=signature, N=rows from the name. For an outline use {"file":"src/view.ts"} and page with the returned offset. With name, omit offset. Set semantic=true for LSP. Positions use 1-based lines and UTF-16 columns.',
      parameters: symbolParams,
      execute: (params: typeof symbolParams.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const parts = params.name?.trim().split(".")
          const name = parts?.pop()
          if (name && params.offset !== undefined) throw new Error("offset is for file outlines without a name")
          const data = yield* sources(fs, rg, ctx, name ? [name] : [], params.file, true, params.scope)
          const view = yield* outline(data, ctx, params, name, parts?.join("."), Buffer.byteLength(notice))
          const answer = result(name || params.file || "Outline", view.blocks, view.partial, params.maxBytes, {
            scope: data.scope,
            ...(data.timedOut && { timedOut: true }),
            matches: view.count,
            ...(view.nextOffset !== undefined && { nextOffset: view.nextOffset }),
            ...view.location,
            ...view.source,
          })
          const file = view.location?.symbolFile ?? (data.loaded.size === 1 ? data.loaded.keys().next().value : undefined)
          if (!file || !view.count || ctx.extra?.programmaticRead) return answer
          const items = yield* instruction.resolve(ctx.messages, path.resolve(data.root, file), ctx.messageID)
          if (!items.length) return answer
          yield* ctx.ask({ permission: "read", patterns: items.map((item) => item.filepath), always: [], metadata: {} })
          const rules = Instruction.attach(answer.output, items)
          return { ...answer, output: rules.output, metadata: { ...answer.metadata, loaded: rules.loaded } }
        }).pipe(untilCancelled(ctx.abort), Effect.orDie),
    }
  }),
)
