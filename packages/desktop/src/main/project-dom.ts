import type { ProjectTab } from "./project-tab"

export type ElementAction = "observe" | "waitFor" | "click" | "hover" | "fill" | "type" | "screenshot"
type Query = { action: ElementAction; epoch: number; selector?: string; maxChars?: number; serial: number }

// Runs only in the guest's isolated world. Refs point to the actual nodes, not to
// positions in a list which may have been re-ordered by a hot update.
function inspect(query: Query) {
  const { action, selector, epoch } = query
  const world = globalThis as typeof globalThis & { observed?: { epoch: number; nodes: Map<string, Element> } }
  const ref = selector?.match(/^aria-ref=(e\d+)$/)?.[1]
  let element: Element | undefined | null
  if (ref) {
    if (world.observed?.epoch === epoch) element = world.observed.nodes.get(ref)
    if (!element?.isConnected) throw Error("Expired element reference. Observe again.")
  } else {
    element = document.querySelector(selector || "body")
  }
  function visible(el: Element) {
    const box = el.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden"
  }
  if (action === "waitFor") return { found: !!element && visible(element) }
  if (!element) throw Error("Element not found. Observe again.")
  if (action === "observe") {
    const nodes = new Map<string, Element>()
    const previous = world.observed?.epoch === epoch ? world.observed.nodes.entries() : undefined
    const limit = Math.min(query.maxChars ?? 120000, 120000)
    const lines: string[] = []
    let length = 0
    let count = 0
    const tree = document.createTreeWalker(element, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (
          node instanceof Element &&
          node.matches("script,style,template,noscript,[hidden],[aria-hidden=true],option")
        )
          return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_ACCEPT
      },
    })
    const clean = (s: string) => s.slice(0, 512).replace(/\s+/g, " ").trim()
    do {
      const el = tree.currentNode
      if (++count > 6000 || length >= limit || nodes.size >= 1000) break
      let line = ""
      if (el instanceof Element) {
        if (
          !visible(el) ||
          !el.matches(
            "a[href],button,input,select,textarea,summary,[contenteditable],[role],[tabindex],h1,h2,h3,h4,h5,h6,canvas,img",
          )
        )
          continue
        const role = el.getAttribute("role") || (el.localName === "a" ? "link" : el.localName)
        const name = el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("placeholder") || ""
        // Keep an unchanged observation stable. A replacement node must never inherit a ref.
        const prior = previous?.next().value
        const id = prior?.[1] === el ? prior[0] : "e" + query.serial + String(nodes.size + 1).padStart(4, "0")
        nodes.set(id, el)
        line = clean(role) + (name ? " " + JSON.stringify(clean(name)) : "") + " [ref=" + id + "]"
        if (el.matches(":disabled,[aria-disabled=true]")) line += " [disabled]"
        if (el.matches(":checked,[aria-checked=true]")) line += " [checked]"
      } else if (el instanceof Text) {
        const parent = el.parentElement
        if (!parent || parent.closest("input,textarea,select,[contenteditable],script,style") || !visible(parent))
          continue
        line = clean(el.data)
      }
      if (!line) continue
      lines.push("- " + line)
      length += line.length + 3
    } while (tree.nextNode())
    world.observed = { epoch, nodes }
    return {
      snapshot:
        lines.join("\n").slice(0, limit) +
        (length >= limit || count > 6000 || nodes.size >= 1000 ? "\n[truncated — narrow selector]" : ""),
    }
  }
  if (!visible(element)) throw Error("Element is hidden")
  element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" })
  const box = element.getBoundingClientRect()
  if (action === "screenshot")
    return { box: { x: box.left + scrollX, y: box.top + scrollY, width: box.width, height: box.height } }
  if (action === "fill" || action === "type") {
    if (
      !(element instanceof HTMLElement) ||
      element.matches(":disabled,[readonly]") ||
      !(element.isContentEditable || element.matches("input:not([type=file]),textarea"))
    )
      throw Error("Element is not editable")
    element.focus()
    if (document.activeElement !== element) throw Error("Could not focus the editor")
    if (action === "fill") {
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.select()
      else document.getSelection()?.selectAllChildren(element)
    }
    return { focused: true }
  }
  const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2
  const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2
  const hit = document.elementFromPoint(x, y)
  if (!hit || !element.contains(hit) || element.matches(":disabled")) throw Error("Element is covered or disabled")
  return { point: { x, y } }
}

let serial = 0
export async function queryPage(tab: ProjectTab, action: ElementAction, selector?: string, maxChars?: number) {
  if (!selector && action !== "observe") throw Error("This action needs a selector")
  const query: Query = { epoch: tab.epoch, action, selector, maxChars, serial: ++serial }
  const result: ReturnType<typeof inspect> = await tab.page.executeJavaScriptInIsolatedWorld(1005, [
    { code: "(" + inspect.toString() + ")(" + JSON.stringify(query) + ")" },
  ])
  if (query.epoch !== tab.epoch) throw Error("Page changed. Observe again.")
  return result
}
