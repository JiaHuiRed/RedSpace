import { bundledLanguages } from "shiki/langs"
import type { BundledLanguage } from "shiki"
import { highlightPoolAvailable, tokenizeViaWorker, type SyntaxLine } from "../context/highlight-pool"
import { mainThreadHighlighter } from "../context/shiki-main"

export type { SyntaxLine }
export const MAX_SYNTAX_LENGTH = 96 * 1024
export const MAX_SYNTAX_LINES = 1600

type Target = { path?: string; language?: string }
const SIMPLE_LANGUAGES: Record<string, BundledLanguage> = {
  ts: "typescript", mts: "typescript", cts: "typescript", tsx: "tsx",
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "jsx",
  md: "markdown", json: "json", jsonc: "jsonc", css: "css",
  yaml: "yaml", yml: "yaml", py: "python", rs: "rust", gd: "gdscript",
  c: "c", h: "objective-cpp", cpp: "cpp", hpp: "cpp",
}
const MAX_CACHED_REQUESTS = 8
const MAX_CACHED_TOKENS = 12_000
const cached = new Map<string, SyntaxLine[][]>()
const pending = new Map<string, Promise<SyntaxLine[][] | undefined>>()

function filenameLanguage(path?: string): BundledLanguage | undefined {
  const basename = path?.split(/[/\\]/).pop()
  if (!basename || /(?:^|\.)(?:component|vine)\.ts$/.test(basename)) return
  const suffix = basename.slice(basename.lastIndexOf(".") + 1)
  return Object.hasOwn(SIMPLE_LANGUAGES, suffix) ? SIMPLE_LANGUAGES[suffix] : undefined
}

async function resolveLanguage({ language, path }: Target) {
  const fast = language ?? filenameLanguage(path)
  const candidate = fast ?? (path && (await import("@pierre/diffs")).getFiletypeFromFileName(path))
  if (candidate && Object.hasOwn(bundledLanguages, candidate)) return candidate as BundledLanguage
}

// Start the worker while the requested file is still being read.
export function prepareSourceSyntax() {
  highlightPoolAvailable()
}

// A bounded request may contain several independent hunks. Each starts with a clean grammar
// state, so a deletion cannot color the additions or leak into the next unrelated hunk.
export async function sourceSyntax(chunks: string[], target: Target): Promise<SyntaxLine[][] | undefined> {
  if (!chunks.length) return
  let size = 0
  let lines = 0
  for (const chunk of chunks) {
    size += chunk.length
    if (size > MAX_SYNTAX_LENGTH) return
    lines += chunk.split("\n").length
    if (lines > MAX_SYNTAX_LINES) return
  }
  try {
    const lang = await resolveLanguage(target)
    if (!lang) return
    // Exact text and chunk boundaries are part of the grammar state. File paths,
    // row indices and viewer types do not affect the tokens.
    const key = JSON.stringify([lang, chunks])
    const hit = cached.get(key)
    if (hit) {
      cached.delete(key)
      cached.set(key, hit)
      return hit
    }
    const active = pending.get(key)
    if (active) return active
    const job = tokenize(chunks, lang)
      .then((result) => {
        if (size <= 64 * 1024 && countTokens(result) <= MAX_CACHED_TOKENS) {
          cached.set(key, result)
          if (cached.size > MAX_CACHED_REQUESTS) cached.delete(cached.keys().next().value!)
        }
        return result
      })
      .catch(() => undefined)
      .finally(() => pending.delete(key))
    pending.set(key, job)
    return job
  } catch {
    // Syntax is decoration. Never replace readable plain text with a loader or an error.
    return undefined
  }
}

function countTokens(blocks: SyntaxLine[][]) {
  let count = 0
  for (const block of blocks) for (const row of block) count += row.length
  return count
}

async function tokenize(chunks: string[], lang: BundledLanguage) {
  if (typeof Worker !== "undefined") {
    try {
      return await tokenizeViaWorker(chunks, lang)
    } catch {
      // Like Markdown, fall back when a renderer does not have a working worker.
    }
  }
  const highlighter = await mainThreadHighlighter(lang)
  return chunks.map((code) =>
    highlighter.codeToTokens(code, { lang, theme: "RedCode" }).tokens.map((line) =>
      line.map(({ content, color }) => ({ content, color })),
    ),
  )
}
