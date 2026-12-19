import path from "node:path"
import { Effect, Schema } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { Ripgrep } from "@/file/ripgrep"
import { excludes, workspace } from "./rci-workspace"
import { rank, terms } from "./rci-context"
import { symbols } from "./rci-symbol"
import * as Tool from "./tool"

const budget = Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 512, maximum: 16384 })))
const contextParams = Schema.Struct({
  query: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(512)),
  maxBytes: budget,
})
const symbolParams = Schema.Struct({
  name: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
  file: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024))),
  maxBytes: budget,
})

const notice = "\n[Partial results: search, source or output limit; missing results do not prove absence.]"
const maxBlocks = 16
const maxLineColumns = 200
const contextBefore = 3
const contextAfter = 4

function result(
  title: string,
  blocks: string[],
  partial: boolean,
  maxBytes = 8192,
  metadata: Record<string, number | boolean> = {},
) {
  const text = blocks.join("\n\n") || "No matches in searched sources."
  const bytes = Buffer.from(text)
  const truncated = partial || bytes.length > maxBytes
  const output = truncated
    ? new TextDecoder().decode(bytes.subarray(0, maxBytes - notice.length), { stream: true }) + notice
    : text
  return { title, output, metadata: { truncated, ...metadata } }
}

function clipLine(text: string, words: string[]) {
  const chars = Array.from(text)
  if (chars.length <= maxLineColumns) return text
  const lower = text.toLowerCase()
  let at = -1
  for (const word of words) {
    const found = lower.indexOf(word.toLowerCase())
    if (found < 0) continue
    const index = Array.from(text.slice(0, found)).length
    if (at < 0 || index < at) at = index
  }
  const start = at < 0 ? 0 : Math.max(0, Math.min(at - 56, chars.length - maxLineColumns))
  const end = Math.min(chars.length, start + maxLineColumns)
  return `${start > 0 ? "…" : ""}${chars.slice(start, end).join("")}${end < chars.length ? "…" : ""}`
}

// Only this query owns the source snapshots. Never reuse positions across edits.
const sources = Effect.fnUntraced(function* (
  fs: AppFileSystem.Interface,
  rg: Ripgrep.Interface,
  ctx: Tool.Context,
  words: string[],
  file?: string,
  exact = false,
) {
  const { root, getFile, askRead, readSource } = yield* workspace(fs, ctx)
  let partial = false
  const hits: { file: string; line: number; text: string }[] = []
  if (!file) {
    const pattern = (exact ? "" : "(?i)") + words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")
    yield* ctx.ask({ permission: "grep", patterns: [pattern], always: ["*"], metadata: { pattern } })
    const found = yield* rg.search({
      cwd: root,
      pattern,
      glob: excludes,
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
  const files = file ? [file] : [...new Set(ranked.map((hit) => hit.file))]
  const loaded = new Map<string, string>()
  const limit = exact ? 24 : 10
  for (const key of files.slice(0, limit)) {
    ctx.abort.throwIfAborted()
    const target = yield* getFile(path.resolve(root, key))
    if (!target) {
      if (file) throw new Error("Expected an existing workspace file")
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
    loaded.set(key, source)
  }
  return { ranked, loaded, partial: partial || files.length > limit }
})

export const CodeContextTool = Tool.define(
  "code_context",
  Effect.gen(function* () {
    const fs = yield* AppFileSystem.Service
    const rg = yield* Ripgrep.Service
    return {
      description:
        "Find ranked source excerpts in the current workspace from task keywords or identifiers. maxBytes defaults to 8192.",
      parameters: contextParams,
      execute: (params: typeof contextParams.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const words = terms(params.query)
          if (!words.length) throw new Error("Provide source keywords or identifiers")
          const data = yield* sources(fs, rg, ctx, words)
          const lines = new Map(Array.from(data.loaded, ([file, src]) => [file, src.split(/\r\n?|\n/)]))
          let partial = data.partial
          type Window = { file: string; line: number; start: number; end: number }
          const windows: Window[] = []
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
            const overlap = list.find((window) => start <= window.end + 1 && end >= window.start - 1)
            if (overlap) {
              overlap.start = Math.min(overlap.start, start)
              overlap.end = Math.max(overlap.end, end)
              continue
            }
            const window = { file: hit.file, line: hit.line, start, end }
            list.push(window)
            windows.push(window)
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
          let truncated = selected.length < windows.length
          const rendered = selected.map((window) => {
            const src = lines.get(window.file)!
            const excerpt = src.slice(window.start - 1, window.end)
            return `${window.file}:${window.line}\n${excerpt.map((s, i) => `${window.start + i}: ${clipLine(s, words)}`).join("\n")}`
          })
          const maxBytes = params.maxBytes ?? 8192
          const available = maxBytes - Buffer.byteLength(notice)
          const blocks: string[] = []
          let used = 0
          for (const block of rendered) {
            const size = Buffer.byteLength(block)
            const next = blocks.length === 0 ? size : used + 2 + size
            if (next > available) {
              truncated = true
              break
            }
            blocks.push(block)
            used = next
          }
          // A single oversized block still goes through the final UTF-8 slice with a Partial marker.
          if (blocks.length === 0 && rendered.length > 0) {
            blocks.push(rendered[0])
            truncated = true
          }
          const shown = blocks.length
          const files = new Set(selected.slice(0, shown).map((window) => window.file)).size
          return result(params.query, blocks, partial || truncated, maxBytes, { blocks: shown, files })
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
        "Find exact declarations and source by name, optionally in one workspace file. Pass only file for an outline. @line:column marks the name (1-based UTF-16) for code_refs.",
      parameters: symbolParams,
      execute: (params: typeof symbolParams.Type, ctx: Tool.Context) =>
        Effect.gen(function* () {
          const name = params.name?.trim()
          if (!name && !params.file) throw new Error("Provide a name or file")
          const data = yield* sources(fs, rg, ctx, name ? [name] : [], params.file, true)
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
          return result(name || params.file || "Outline", blocks, partial, params.maxBytes)
        }).pipe(Effect.orDie),
    }
  }),
)
