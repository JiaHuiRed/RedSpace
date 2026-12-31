import type { ProjectTab } from "./project-tab"

export type ElementAction = "observe" | "form" | "waitFor" | "click" | "hover" | "fill" | "type" | "screenshot"
type Query = { action: ElementAction; epoch: number; selector?: string; maxChars?: number; serial: number }

// Runs only in the guest's isolated world. Refs point to the actual nodes, not to
// positions in a list which may have been re-ordered by a hot update.
function inspect(query: Query) {
  const { action, selector, epoch } = query
  const world = globalThis as typeof globalThis & {
    observed?: { epoch: number; nodes: Map<string, Element> }
    edits?: number
  }
  const ref = selector?.match(/^aria-ref=(e\d+)$/)?.[1]
  let element: Element | undefined | null
  if (ref) {
    if (world.observed?.epoch === epoch) element = world.observed.nodes.get(ref)
    if (!element?.isConnected) return { error: "Expired element reference. Observe again." }
  } else {
    try {
      element = document.querySelector(selector || "body")
    } catch {
      return { error: "Invalid CSS selector. Use CSS or an aria-ref from the latest observation." }
    }
  }
  function visible(el: Element) {
    const box = el.getBoundingClientRect()
    return box.width > 0 && box.height > 0 && getComputedStyle(el).visibility !== "hidden" && !collapsed(el)
  }
  // Descendants of a collapsed accordion can have full-sized boxes even at max-height:0.
  function clipped(el: Element) {
    if (!el.firstChild || (el.clientHeight && el.clientWidth)) return false
    const style = getComputedStyle(el)
    if (style.display === "inline" || style.display === "contents") return false
    return (
      style.display === "none" ||
      (!el.clientHeight && style.overflowY !== "visible") ||
      (!el.clientWidth && style.overflowX !== "visible")
    )
  }
  const hidden = new Map<Element, boolean>()
  function collapsed(el: Element): boolean {
    const parent = el.parentElement
    if (!parent) return false
    const cached = hidden.get(el)
    if (cached !== undefined) return cached
    // A viewport-fixed dialog can escape a zero-height overlay host.
    const result = (clipped(parent) || collapsed(parent)) &&
      !(el instanceof HTMLElement && !el.offsetParent && getComputedStyle(el).position === "fixed")
    hidden.set(el, result)
    return result
  }
  const signIn = 'input[type="password"]:not(:disabled,[readonly],[autocomplete~="new-password"])'
  if (action === "form") {
    // Compare activity, not field contents. This check must not replace the model's refs.
    const fields = document.querySelectorAll(signIn)
    if (!Array.from(fields).some(visible)) return {}
    if (world.edits === undefined) {
      world.edits = 0
      document.addEventListener("input", () => { world.edits = (world.edits ?? 0) + 1 }, true)
    }
    return { edits: world.edits }
  }
  if (action === "waitFor") return { found: !!element && visible(element), matched: !!element }
  if (!element) return { error: "Element not found. Observe again." }
  if (collapsed(element)) return { error: "Element is hidden by a collapsed container. Expand it first." }
  if (action === "observe") {
    const nodes = new Map<string, Element>()
    const previous = world.observed?.epoch === epoch ? world.observed.nodes.entries() : undefined
    const limit = Math.min(query.maxChars ?? 120000, 120000)
    const lines: string[] = []
    const named = new Set<Element>()
    let password = false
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
    const label = (el?: Element | null) => {
      if (
        !(el instanceof HTMLElement) || !visible(el) || el.closest("[contenteditable]") ||
        el.querySelector("textarea,select,[contenteditable]")
      )
        return ""
      return clean(el.innerText)
    }
    function roleOf(el: Element, type: string) {
      if (el.localName === "a") return "link"
      if (el instanceof HTMLTextAreaElement || ["text", "email", "password", "tel", "url"].includes(type)) return "textbox"
      if (type === "submit" || el.matches("button,summary,[onclick]:not(input,select)")) return "button"
      return type || el.localName
    }
    do {
      const el = tree.currentNode
      if (++count > 6000 || length >= limit || nodes.size >= 1000) break
      let line = ""
      if (el instanceof Element) {
        if (
          !visible(el) ||
          !el.matches(
            "a[href],button,input,select,textarea,summary,[onclick],[contenteditable],[role],[tabindex],h1,h2,h3,h4,h5,h6,canvas,img",
          )
        )
          continue
        const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement
        const type = el instanceof HTMLInputElement ? el.type : ""
        const role = el.getAttribute("role") || roleOf(el, type)
        const text = role === "button" || role === "link" ? label(el) : ""
        const name = el.getAttribute("aria-label") || el.getAttribute("alt") ||
          (field && label(el.labels?.[0])) || el.getAttribute("placeholder") || text
        if (text) named.add(el)
        // Keep an unchanged observation stable. A replacement node must never inherit a ref.
        const prior = previous?.next().value
        const id = prior?.[1] === el ? prior[0] : "e" + query.serial + String(nodes.size + 1).padStart(4, "0")
        nodes.set(id, el)
        line = clean(role) + (name ? " " + JSON.stringify(clean(name)) : "") + " [ref=" + id + "]"
        if (type === "password") {
          line += " [type=password]"
          if (el.matches(signIn)) password = true
        }
        if (el.matches("[readonly]")) line += " [readonly]"
        if (el.matches('[aria-expanded="true"]')) line += " [expanded]"
        if (el.matches('[aria-expanded="false"]')) line += " [collapsed]"
        if (el.matches(":disabled,[aria-disabled=true]")) line += " [disabled]"
        if (el.matches(":checked,[aria-checked=true]")) line += " [checked]"
      } else if (el instanceof Text) {
        const parent = el.parentElement
        if (!parent || parent.closest("input,textarea,select,[contenteditable],script,style") || !visible(parent))
          continue
        const control = parent.closest("button,a,summary,[onclick],[role=button],[role=link]")
        if (control && named.has(control)) continue
        line = clean(el.data)
      }
      if (!line) continue
      lines.push("- " + line)
      length += line.length + 3
    } while (tree.nextNode())
    world.observed = { epoch, nodes }
    return {
      password,
      snapshot:
        lines.join("\n").slice(0, limit) +
        (length >= limit || count > 6000 || nodes.size >= 1000 ? "\n[truncated — narrow selector]" : ""),
    }
  }
  if (!visible(element)) return { error: "Element is hidden. Check its visibility before interacting." }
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
      return { error: "Element is not editable" }
    element.focus()
    if (document.activeElement !== element) return { error: "Could not focus the editor" }
    if (action === "fill") {
      if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) element.select()
      else document.getSelection()?.selectAllChildren(element)
    }
    return { focused: true }
  }
  const x = (Math.max(0, box.left) + Math.min(innerWidth, box.right)) / 2
  const y = (Math.max(0, box.top) + Math.min(innerHeight, box.bottom)) / 2
  const hit = document.elementFromPoint(x, y)
  if (element.matches(":disabled,[aria-disabled=true]")) return { error: "Element is disabled" }
  if (!hit || !element.contains(hit)) return { error: "Element is covered. Check the visible page before clicking." }
  return { point: { x, y } }
}

let serial = 0
export async function queryPage(tab: ProjectTab, action: ElementAction, selector?: string, maxChars?: number) {
  if (!selector && action !== "observe" && action !== "form") throw Error("This action needs a selector")
  const query: Query = { epoch: tab.epoch, action, selector, maxChars, serial: ++serial }
  const result: ReturnType<typeof inspect> = await tab.page.executeJavaScriptInIsolatedWorld(1005, [
    { code: "(" + inspect.toString() + ")(" + JSON.stringify(query) + ")" },
  ])
  if (query.epoch !== tab.epoch) throw Error("Page changed. Observe again.")
  // Electron flattens exceptions thrown in an isolated world to "Script failed to execute".
  if (result.error) throw Error(result.error)
  return result
}
