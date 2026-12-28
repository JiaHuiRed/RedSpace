import type { Part } from "@redcode-ai/sdk/v2/client"

// Only prose already rendered in the current reader. Raw message text may include
// hidden links, attachment references, model-only parts or an unrendered tail.
const prose = '[data-slot="text"][data-part-id]'
type Parts = ReadonlyMap<string, readonly Part[]>

function proseBody(element: HTMLElement) {
  const body = element.querySelector<HTMLElement>('[data-component="markdown"]') ?? element
  // innerText falls back to textContent on a hidden node, exposing collapsed prose.
  if (body.closest('[hidden], [inert], [aria-hidden="true"]')) return
  if (body.isConnected && body.checkVisibility?.({ visibilityProperty: true }) === false) return
  return body
}

function role(element: HTMLElement, parts: Parts) {
  const row = element.closest<HTMLElement>('[data-slot="row"][data-row-id]')
  if (!row || row.hasAttribute("data-delivery")) return
  const part = parts.get(row.dataset.rowId!)?.find((p) => p.id === element.dataset.partId)
  if (part?.type !== "text" || part.synthetic || part.ignored) return
  const speaker = row.dataset.role
  if (speaker === "assistant" || speaker === "user") return speaker
}

export function sideChatContext(viewport: HTMLElement | undefined, parts: Parts) {
  if (!viewport) return ""
  const nodes = viewport.querySelectorAll<HTMLElement>(prose)
  const lines: string[] = []
  let remaining = 12_000
  for (let i = nodes.length - 1; i >= 0 && lines.length < 12 && remaining > 20; i--) {
    const node = nodes[i]
    const speaker = role(node, parts)
    if (!speaker) continue
    const body = proseBody(node)
    if (!body) continue
    const text = body.innerText.trim()
    if (!text) continue
    const prefix = speaker + ": "
    const limit = remaining - prefix.length
    const tail = text.length <= limit ? text : "…" + text.slice(1 - limit).replace(/^[\uDC00-\uDFFF]/, "")
    lines.unshift(prefix + tail)
    remaining -= prefix.length + tail.length + 2
  }
  return lines.join("\n\n")
}

export function sideChatSelection(
  viewport: HTMLElement,
  parts: Parts,
  selection: Pick<Selection, "rangeCount" | "isCollapsed" | "getRangeAt" | "toString">,
) {
  if (selection.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const node = range.commonAncestorContainer
  if (!viewport.contains(node)) return
  const element = node instanceof Element ? node : node.parentElement
  const body = element?.closest<HTMLElement>(prose)
  const history = element?.closest<HTMLElement>(".daily-history article p")
  const source = history ?? (body && role(body, parts) ? body : undefined)
  if (!source || !proseBody(source)?.contains(node)) return
  if (element?.closest('button, [role="button"], [hidden], [inert], [aria-hidden="true"]')) return
  const text = selection.toString().trim()
  if (text) return { text, range }
}

export function appendSideChatQuote(draft: string, text: string) {
  const quote = text.replace(/\r\n?/g, "\n").replace(/^/gm, "> ")
  const gap = !draft || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n"
  return draft + gap + quote
}
