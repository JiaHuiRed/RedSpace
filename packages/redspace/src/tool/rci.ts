import path from "node:path"
import { Effect, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Ripgrep } from "@/file/ripgrep"
import { Filesystem } from "@/util/filesystem"
import { excludes, Scope, workspace } from "./rci-workspace"
import { contextAfter, contextBefore, rank, terms } from "./rci-context"
import { symbols } from "./rci-symbol"
import * as Tool from "./tool"

const budget = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 16384 })))
const contextParams = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  scope: Scope,
  maxBytes: budget,
})
const symbolParams = Schema.Struct({
  name: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  file: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  scope: Scope,
  maxBytes: budget,
})

const notice = "\n[Partial results: search, source or output limit; missing results do not prove absence.]"
const contextBudget = 4096
const maxBlocks = 16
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
  const output = truncated
    ? new TextDecoder().decode(bytes.subarray(0, maxBytes - notice.length), { stream: true }) + notice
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

type Window = { file: string; line: number; start: number; end: number }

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
    const body = src.slice(start - 1, end).map((text, i) => `${start + i}: ${clipLine(text, words, width)}`)
    return `${w.file}:${w.line}\n${body.join("\n")}`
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
  for (const full of [false, true]) {
    for (const [i, w] of reserved.entries()) {
      const block = full
        ? format(w, w.start, w.end)
        : format(w, Math.max(w.line - 1, w.start), Math.min(w.line + 1, w.end))
      const delta = Buffer.byteLength(block) - Buffer.byteLength(blocks[i])
      if (delta > left) {
        if (full) truncated = true
        continue
      }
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
  const { root, alias, scopeFor, getFile, askRead, readSource } = yield* workspace(fs, ctx)
  const area = yield* scopeFor(scope)
  let partial = false
  const hits: { file: string; line: number; text: string }[] = []
  if (!file) {
    const pattern = (exact ? "" : "(?i)") + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
    yield* ctx.ask({
      permission: "grep",
      patterns: [pattern],
      always: ["*"],
      metadata: { pattern, path: area.directory },
    })
    const found = yield* rg.search({
      cwd: root,
      pattern,
      glob: excludes,
      file: area.paths,
      signal: ctx.abort,
      maxMatches: 3000,
      budget: { recordBytes: 128 * 1024, totalBytes: 8 * 1024 * 1024 },
    })
    partial = !!(found.partial || found.capped || found.oversized || found.byteLimit)
    for (const hit of found.items) {
      hits.push({ file: path.normalize(hit.path.text), line: hit.line_number, text: hit.lines.text.trimEnd() })
    }
  }
  const ranked = rank(words, hits)
  const files = file ? [AppFileSystem.resolveFrom(alias, file)] : [...new Set(ranked.map((hit) => hit.file))]
  const loaded = new Map<string, string>()
  const limit = exact ? 24 : 10
  for (const key of files.slice(0, limit)) {
    ctx.abort.throwIfAborted()
    const target = yield* getFile(path.resolve(root, key))
    if (!target || !Filesystem.contains(area.directory, target.physical)) {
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
  return { ranked, loaded, scope: area.label, partial: partial || files.length > limit }
})

export const CodeContextTool = Tool.define(
  "code_context",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    return {
      description: `Use first for task keywords or unknown entry points: return ranked source excerpts from the live workspace, no index setup needed. maxBytes defaults to ${contextBudget}.`,
      parameters: contextParams,
      execute: (params: typeof contextParams.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const words = terms(params.query)
          if (!words.length) throw new Error("Provide source keywords or identifiers")
          const data = yield* sources(fs, rg, ctx, words, undefined, false, params.scope)
          const lines = new Map(Array.from(data.loaded, ([file, src]) => [file, src.split(/\r\n?|\n/)]))
          let partial = data.partial
          const windows = new Set<Window>()
          const byFile = new Map<string, Window[]>()
          for (const hit of data.ranked) {
            const src = lines.get(hit.file)
            if (!src) continue
            if (src[hit.line - 1]?.trimEnd() !== hit.text) {
              partial = true
              continue
            }
            const start = Math.max(1, hit.line - contextBefore)
            const end = Math.min(src.length, hit.line + contextAfter)
            const list = byFile.get(hit.file) ?? []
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
            const window = { file: hit.file, line: hit.line, start, end }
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
          const shown = excerpts(selected, seenFiles.size, lines, words, maxBytes)
          return result(
            params.query,
            shown.blocks,
            partial || selected.length < windows.size || shown.truncated,
            maxBytes,
            {
              blocks: shown.blocks.length,
              files: shown.files,
              scope: data.scope,
            },
          )
        }).pipe(Effect.orDie),
    }
  }),
)

export const CodeSymbolTool = Tool.define(
  "code_symbol",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    return {
      description:
        "Use for definitions or a file outline: find exact declarations and source by name in the live workspace; pass only file for an outline. Prefer this over shell grep for symbols. @line:column marks the name (1-based UTF-16) for code_refs.",
      parameters: symbolParams,
      execute: (params: typeof symbolParams.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const name = params.name?.trim()
          if (!name && !params.file) throw new Error("Provide a name or file")
          const data = yield* sources(fs, rg, ctx, name ? [name] : [], params.file, true, params.scope)
          const blocks: string[] = []
          let partial = data.partial
          let remaining = params.maxBytes ?? 8192
          for (const [file, src] of data.loaded) {
            if (remaining < 0) break
            ctx.abort.throwIfAborted()
            const lines = src.split(/\r\n?|\n/)
            const declarations = yield* Effect.promise(() => symbols(file, src))
            for (const entry of declarations) {
              if (name && name !== entry.name) continue
              const loc = `${file}:${entry.start}-${entry.end}`
              const label = `${loc} ${entry.candidate ? "candidate " : ""}${entry.kind} ${entry.name} @${entry.line}:${entry.column}`
              if (entry.end - entry.start >= 100 && name) partial = true
              const block = name
                ? `${label}\n${lines.slice(entry.start - 1, Math.min(entry.end, entry.start + 99)).join("\n")}`
                : label
              blocks.push(block)
              remaining -= Buffer.byteLength(block)
              if (remaining < 0) break
            }
          }
          return result(name || params.file || "Outline", blocks, partial, params.maxBytes, { scope: data.scope })
        }).pipe(Effect.orDie),
    }
  }),
)
