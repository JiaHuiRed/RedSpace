import { highlightRanges } from "@/pages/session/timeline-locate"

const name = "gui-v2-search"

/** The SDK and the reader both match literal, case-sensitive text. Never rewrite Markdown's DOM or the user's selection. */
export function markSearchPart(part: HTMLElement, query: string) {
  const registry = globalThis.CSS?.highlights
  let painted: Highlight | undefined
  let first: Range | undefined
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
    first = ranges[0]
    return first
  }
  const range = paint()
  if (!range) {
    if (painted && registry?.get(name) === painted) registry.delete(name)
    return
  }
  part.dataset.searchTarget = ""
  // Markdown and tool syntax highlighting can replace their initial text. Follow only this part,
  // never the entire timeline, and don't move the user's viewport a second time.
  const observer = part.matches('[data-markdown], [data-slot="tool"]') ? new MutationObserver(paint) : undefined
  observer?.observe(part, { childList: true, subtree: true, characterData: true })
  return {
    range,
    part,
    refresh() {
      // Moving an existing virtual row can collapse its live DOM Range at the old parent.
      if (first?.collapsed) paint()
    },
    clear() {
      observer?.disconnect()
      delete part.dataset.searchTarget
      if (painted && registry?.get(name) === painted) registry.delete(name)
    },
  }
}
