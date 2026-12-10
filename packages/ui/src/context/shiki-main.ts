import type { BundledLanguage, Highlighter } from "shiki"
import { redcodeShikiTheme } from "./shiki-theme"

let engine: Promise<Highlighter> | undefined

// Match the worker's Shiki engine and theme, but don't bring either onto the main
// thread until the worker isn't available.
export async function mainThreadHighlighter(language: BundledLanguage | "text") {
  engine ??= import("shiki")
    .then(({ createHighlighter }) => createHighlighter({ themes: [redcodeShikiTheme()], langs: [] }))
    .catch((error) => {
      engine = undefined
      throw error
    })
  const highlighter = await engine
  if (language !== "text" && !highlighter.getLoadedLanguages().includes(language)) {
    await highlighter.loadLanguage(language)
  }
  return highlighter
}
