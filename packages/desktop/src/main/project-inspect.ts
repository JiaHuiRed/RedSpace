import { pageLocation } from "@redcode-ai/core/project-browser"
import type { WebContents } from "electron"

// This function runs in an isolated JS world. Describe layout, never innerText, HTML,
// input values or attributes containing data. Keep the path useful even without IDs.
function elementAt(x: number, y: number) {
  const element = document.elementFromPoint(x, y)
  if (!element) return
  const path: string[] = []
  for (let node: Element | null = element; node && path.length < 8; node = node.parentElement) {
    if (/^[a-z][a-z0-9_-]{0,39}$/i.test(node.id)) {
      path.unshift("#" + CSS.escape(node.id))
      break
    }
    let index = 1
    for (let p = node.previousElementSibling; p; p = p.previousElementSibling)
      if (p.localName === node.localName) index++
    path.unshift(node.localName + ":nth-of-type(" + index + ")")
  }
  const rect = element.getBoundingClientRect()
  const css = getComputedStyle(element)
  return {
    selector: path.join(" > ").slice(0, 520),
    box: [rect.x, rect.y, rect.width, rect.height].map(Math.round),
    viewport: [innerWidth, innerHeight],
    style: [
      "display",
      "position",
      "color",
      "background-color",
      "font-size",
      "padding",
      "gap",
      "border-radius",
      "overflow",
    ]
      .map((key) => key + ": " + css.getPropertyValue(key).slice(0, 60))
      .join("; "),
  }
}

export async function describeElement(page: WebContents, x: number, y: number, errors: string[]) {
  const location = pageLocation(page.getURL())
  if (!location || !Number.isFinite(x) || !Number.isFinite(y)) return
  const data = await page.executeJavaScriptInIsolatedWorld(1004, [
    { code: "(" + elementAt.toString() + ")(" + x + "," + y + ")" },
  ])
  if (!data || page.isDestroyed() || location !== pageLocation(page.getURL())) return
  return [
    "请检查当前预览中的这个元素。保持现场，先观察再操作。",
    "页面 " + location + " · " + data.viewport.join(" × "),
    "元素 " + data.selector,
    "位置与尺寸 (x, y, w, h) " + data.box.join(", "),
    data.style,
    ...errors.slice(-4),
  ].join("\n")
}
