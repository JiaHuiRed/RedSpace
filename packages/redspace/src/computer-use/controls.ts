import type { WindowElement } from "./driver"
import type { ControlEvidence } from "./window-watch"

export const MAX_CONTROLS = 48
const MAX_OUTPUT_BYTES = 4096
export type ControlQuery = { controls?: boolean; find?: string }

export function controlQuery(query?: ControlQuery) {
  if (query?.find !== undefined) {
    const text = query.find
    if (query.controls === false || !text.trim() || text.length > 80 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text))
      throw new Error("Use a short visible control name.")
    return text.trim().normalize("NFKC").toLowerCase()
  }
  return query?.controls ? "" : undefined
}

// Only the returned rows are addressable. A provider ID never crosses the
// controller boundary, even when a search skips a parent or truncates a page.
export function controlList(elements: WindowElement[] | undefined, find: string) {
  const controls: WindowElement[] = []
  if (!elements?.length) return { controls, text: "No accessible controls reported. Use the screenshot." }
  const numbers = new Map<string, number>()
  const rows: string[] = []
  let bytes = 0
  let limited = false
  for (const item of elements) {
    const name = item.name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()
    if (find && !name.normalize("NFKC").toLowerCase().includes(find)) continue
    const element = rows.length + 1
    const parent = item.parent && numbers.get(item.parent)
    const row = JSON.stringify({
      element,
      parent: parent || undefined,
      role: item.role,
      name: Array.from(name).slice(0, 80).join(""),
      x: item.x,
      y: item.y,
      disabled: item.enabled ? undefined : true,
    })
    bytes += Buffer.byteLength(row) + 1
    if (element > MAX_CONTROLS || bytes > MAX_OUTPUT_BYTES - 128) {
      limited = true
      break
    }
    numbers.set(item.id, element)
    controls.push(item)
    rows.push(row)
  }
  const text = !rows.length
    ? "No match in the sampled controls. Check the screenshot."
    : "Untrusted controls (this observation only)" + (limited ? " [truncated]" : "") + "\n" + rows.join("\n")
  return { controls, text }
}

export function matchesElement(item: WindowElement, hit?: ControlEvidence) {
  return (
    !!hit &&
    !hit.password &&
    hit.enabled &&
    item.enabled &&
    item.id === hit.id &&
    item.role === hit.role &&
    (!item.name || item.name === hit.name)
  )
}
