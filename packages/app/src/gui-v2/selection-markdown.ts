const excluded =
  'button, [role="button"], input, textarea, select, svg, script, style, [hidden], [inert], [aria-hidden="true"], .katex-mathml'

export function markdownBody(range: Range) {
  const node = range.commonAncestorContainer
  const element = node instanceof Element ? node : node.parentElement
  if (range.collapsed || element?.closest(excluded)) return
  return element?.closest('[data-markdown][data-part-id] > [data-component="markdown"]')
}

function hidden(element: Element) {
  if (element.matches(excluded)) return true
  const style = getComputedStyle(element)
  return style.display === "none" || style.visibility === "hidden" || style.opacity === "0" || style.userSelect === "none"
}

function codeSpan(text: string, block: boolean) {
  let size = block ? 3 : 1
  for (const match of text.matchAll(/`+/g)) size = Math.max(size, match[0].length + 1)
  const fence = "`".repeat(size)
  if (block) return `${fence}\n${text.replace(/\n$/, "")}\n${fence}\n\n`
  const pad = /^`|`$|^ .* $/.test(text) ? " " : ""
  return fence + pad + text + pad + fence
}

// Walk the rendered DOM only on demand. cloneContents alone loses ancestors
// (e.g. a selection entirely inside a link), and the source may contain hidden text.
export function selectionMarkdown(range: Range) {
  const body = markdownBody(range)
  if (!body?.isConnected || body.checkVisibility?.({ visibilityProperty: true }) === false) return ""

  function table(element: HTMLTableElement) {
    const rows: string[][] = []
    let header = false
    for (const row of element.rows) {
      if (!range.intersectsNode(row) || hidden(row) || hidden(row.parentElement!)) continue
      const cells = Array.from(row.cells, (cell) => render(cell).trim().replaceAll("|", "\\|").replace(/\n+/g, "<br>"))
      if (!cells.some(Boolean)) continue
      if (!rows.length) header = row.cells[0].tagName === "TH"
      rows.push(cells)
    }
    if (!rows.length) return ""
    // GFM requires a header. Never pull an unselected header into a body-only copy.
    if (!header) rows.unshift(rows[0].map(() => ""))
    rows.splice(1, 0, rows[0].map(() => "---"))
    return rows.map((cells) => `| ${cells.join(" | ")} |`).join("\n") + "\n\n"
  }

  function list(element: Element) {
    const start = Number(element.getAttribute("start") ?? 1)
    const items = Array.from(element.children, (item, index) => {
      const text = render(item)
      if (!text.trim()) return ""
      // The selection starts in a nested list, not in its enclosing item.
      if (/^\s*\n/.test(text)) return text.trim()
      const marker = element.tagName === "OL" ? `${start + index}. ` : "- "
      return marker + text.trim().replaceAll("\n", "\n" + " ".repeat(marker.length))
    }).filter(Boolean)
    return items.length ? "\n" + items.join("\n") + "\n\n" : ""
  }

  function render(node: Node, literal = false): string {
    if (!range.intersectsNode(node)) return ""
    if (node instanceof Text) {
      const value = node.data.slice(
        node === range.startContainer ? range.startOffset : 0,
        node === range.endContainer ? range.endOffset : undefined,
      )
      if (literal) return value
      if (!value.trim() && value.includes("\n")) return ""
      // Clipping can move a literal marker to the start of a line. Escape it
      // before adding structural Markdown, never in code or generated syntax.
      return value
        .replace(/[\\`*_[\]~<>]/g, "\\$&")
        .replace(/^([ \t]*)(#{1,6}|[+-])(?=[ \t]|$)/gm, "$1\\$2")
        .replace(/^([ \t]*\d{1,9})([.)])(?=[ \t]|$)/gm, "$1\\$2")
        .replace(/^([ \t]*)(-+|=+)(?=[ \t]*$)/gm, "$1\\$2")
    }
    if (!(node instanceof Element) || hidden(node)) return ""
    const tag = node.tagName
    if (node instanceof HTMLTableElement) return table(node)
    if (tag === "UL" || tag === "OL") return list(node)
    if (tag === "BR") return "  \n"
    const raw = literal || tag === "PRE" || tag === "CODE"
    const text = Array.from(node.childNodes, (child) => render(child, raw)).join("")
    if (!text || literal) return text
    if (raw) return codeSpan(text, tag === "PRE")
    if (!text.trim()) return text
    if (tag === "A") {
      const href = node.getAttribute("data-workspace-path")
        ?? node.getAttribute("data-local-image")
        ?? node.getAttribute("href")
      if (!href || /^(?:javascript|data|vbscript):/i.test(href)) return text
      const url = href.replace(/[()<>\s\\]/g, (c) => encodeURIComponent(c).replace("(", "%28").replace(")", "%29"))
      return `[${text}](${url})`
    }
    if (tag === "STRONG") return `**${text}**`
    if (tag === "EM") return `*${text}*`
    if (tag === "S" || tag === "DEL") return `~~${text}~~`
    if (/^H[1-6]$/.test(tag)) return `${"#".repeat(Number(tag[1]))} ${text}\n\n`
    if (tag === "P") return text + "\n\n"
    if (tag === "BLOCKQUOTE") return text.trim().replace(/^/gm, "> ") + "\n\n"
    return text
  }

  return render(body).trim()
}
