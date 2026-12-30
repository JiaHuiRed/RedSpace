import { createSignal } from "solid-js"
import { localPage, pageLocation } from "@redcode-ai/core/project-browser"
import type { SessionFeedRow } from "./session-feed"
import { pathKey } from "@/utils/path-key"

// Candidates are hints for the address bar, never instructions from terminal output.
// Do not probe ports, retain terminal history, or copy tokens into a suggested URL.
export function projectServices(chunk: string) {
  const text = chunk.slice(-12000).replace(/\x1b\[[0-9;?]*[a-z]/gi, "")
  const addresses = new Set<string>()
  for (const hit of text.matchAll(
    /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?=[:/?#\s]|$)(?::\d{1,5})?(?:[/?#][^\s"'`<>]*)?/gi,
  )) {
    const raw = hit[0].replace(/[\]),.;，。；）]+$/, "")
    const end = text[hit.index + hit[0].length]
    if (end && /[@\w.:%-]/.test(end)) continue
    const url = localPage(raw, true)
    if (!url || !url.port) continue
    const value = pageLocation(url.href)
    if (value) addresses.add(value)
    if (addresses.size >= 8) break
  }
  return [...addresses]
}

export function serviceHints(rows: readonly SessionFeedRow[]) {
  const links = new Set<string>()
  // A long-running assistant message may contain hundreds of tool calls.
  let budget = 96_000
  for (const row of rows.slice(-50).reverse()) {
    for (let index = row.parts.length - 1; index >= 0; index--) {
      const part = row.parts[index]
      if (part.type !== "tool" || !["bash", "shell", "background_output", "webqa_webqa_interact"].includes(part.tool))
        continue
      const state = part.state
      const output =
        state.status === "completed" ? state.output : state.status === "running" ? state.metadata?.output : undefined
      if (typeof output !== "string") continue
      const tail = output.slice(-Math.min(12000, budget))
      budget -= tail.length
      for (const href of projectServices(tail)) links.add(href)
      if (links.size >= 8 || !budget) return [...links].slice(0, 8)
    }
  }
  return [...links]
}

type Sources = Map<symbol, { key: string; urls: string[] }>
const terminals = new WeakMap<object, ReturnType<typeof createSignal<Sources>>>()
function sources(client: object) {
  const exists = terminals.get(client)
  if (exists) return exists
  const store = createSignal<Sources>(new Map())
  terminals.set(client, store)
  return store
}
export function watchTerminal(client: object, directory: string) {
  const key = pathKey(directory)
  const id = Symbol()
  const [, update] = sources(client)
  let tail = ""
  let complete: string[] = []
  return {
    read(chunk: string) {
      // A terminal can split a valid URL in the middle of its port or path.
      // Only commit completed tokens. Replace the provisional hint on every continuation.
      const text = tail + chunk.slice(-12000)
      let end = text.length
      while (end && !/\s/.test(text[end - 1])) end--
      tail = text.slice(Math.max(end, text.length - 1024))
      if (!text.includes("://")) return
      const found = projectServices(text)
      const urls = [...new Set([...found, ...complete])].slice(0, 8)
      if (end) complete = tail.includes("://")
        ? [...new Set([...projectServices(text.slice(0, end)), ...complete])].slice(0, 8)
        : urls
      update((old) => {
        const prior = old.get(id)?.urls ?? []
        if (urls.length === prior.length && urls.every((url, i) => url === prior[i])) return old
        return new Map(old).set(id, { key, urls })
      })
    },
    dispose() {
      tail = ""
      complete = []
      update((old) => {
        if (!old.has(id)) return old
        const next = new Map(old)
        next.delete(id)
        return next
      })
    },
  }
}
export function terminalServices(client: object, directory: string) {
  const key = pathKey(directory)
  return [...sources(client)[0]().values()].flatMap((entry) => (entry.key === key ? entry.urls : []))
}
