import { highlightRanges } from "@/pages/session/timeline-locate"

const name = "gui-v2-search"

/** The SDK and the reader both match literal, case-sensitive text. Never rewrite Markdown's DOM or the user's selection. */
export function markSearchPart(part: HTMLElement, query: string) {
  const registry = globalThis.CSS?.highlights
  let painted: Highlight | undefined
  function paint() {
    const ranges = highlightRanges(part, query)
    // The search API includes the tool name. It lives on its disclosure button, whose
    // other chrome (status, actions, etc.) is intentionally excluded by highlightRanges.
    const tool = part.dataset.slot === "tool" && part.querySelector(".session-reader-tool-name")?.firstChild
    if (tool instanceof Text) {
      const start = tool.data.indexOf(query)
      if (start !== -1) {
        const nameRange = part.ownerDocument.createRange()
        nameRange.setStart(tool, start)
        nameRange.setEnd(tool, start + query.length)
        ranges.unshift(nameRange)
      }
    }
    if (registry && typeof Highlight !== "undefined") {
      painted = new Highlight(...ranges)
      registry.set(name, painted)
    }
    return ranges[0]
  }
  const range = paint()
  if (!range) {
    if (painted && registry?.get(name) === painted) registry.delete(name)
    return
  }
  part.dataset.searchTarget = ""
  // Markdown can replace its initial text with highlighted spans. Follow only this selected part,
  // never the entire timeline, and don't move the user's viewport a second time.
  const observer = part.hasAttribute("data-markdown") ? new MutationObserver(paint) : undefined
  observer?.observe(part, { childList: true, subtree: true, characterData: true })
  return {
    range,
    part,
    clear() {
      observer?.disconnect()
      delete part.dataset.searchTarget
      if (painted && registry?.get(name) === painted) registry.delete(name)
    },
  }
}
