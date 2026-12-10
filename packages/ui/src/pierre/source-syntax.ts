import { bundledLanguages } from "shiki/langs"
import type { BundledLanguage } from "shiki"
import { highlightPoolAvailable, tokenizeViaWorker, type SyntaxLine } from "../context/highlight-pool"
import { redcodeShikiTheme } from "../context/shiki-theme"

export type { SyntaxLine }
export const MAX_SYNTAX_LENGTH = 96 * 1024
export const MAX_SYNTAX_LINES = 1600

// Start the worker while the requested file is still being read.
export function prepareSourceSyntax() {
  highlightPoolAvailable()
}

// A bounded request may contain several independent hunks. Each starts with a clean grammar
// state, so a deletion cannot color the additions or leak into the next unrelated hunk.
export async function sourceSyntax(chunks: string[], target: { path?: string; language?: string }): Promise<SyntaxLine[][] | undefined> {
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
    const pierre = await import("@pierre/diffs")
    const candidate = target.language ?? (target.path && pierre.getFiletypeFromFileName(target.path))
    if (!candidate || !Object.hasOwn(bundledLanguages, candidate)) return
    const lang = candidate as BundledLanguage
    if (typeof Worker !== "undefined") {
      try {
        return await tokenizeViaWorker(chunks, lang)
      } catch {
        // Like Markdown, fall back when a renderer does not have a working worker.
      }
    }
    if (!pierre.RegisteredCustomThemes.has("RedCode")) {
      pierre.registerCustomTheme("RedCode", () => Promise.resolve(redcodeShikiTheme()))
    }
    const highlighter = await pierre.getSharedHighlighter({ themes: ["RedCode"], langs: [], preferredHighlighter: "shiki-wasm" })
    if (!highlighter.getLoadedLanguages().includes(lang)) await highlighter.loadLanguage(lang)
    return chunks.map((code) =>
      highlighter.codeToTokens(code, { lang, theme: "RedCode" }).tokens.map((line) =>
        line.map(({ content, color }) => ({ content, color })),
      ),
    )
  } catch {
    // Syntax is decoration. Never replace readable plain text with a loader or an error.
    return undefined
  }
}
