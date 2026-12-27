const clusters = new Intl.Segmenter(undefined, { granularity: "grapheme" })

/** Plain labels only. Keep joined emoji, modifiers and combining accents together. */
export function ellipsize(text: string, width: number, keep: "prefix" | "suffix" = "prefix") {
  if (width < 1) return ""
  if (Bun.stringWidth(text) <= width) return text
  const chars = Array.from(clusters.segment(text), (part) => part.segment)
  if (keep === "suffix") chars.reverse()
  const kept: string[] = []
  let used = Bun.stringWidth("…")
  for (const char of chars) {
    used += Bun.stringWidth(char)
    if (used > width) break
    kept.push(char)
  }
  return keep === "suffix" ? "…" + kept.reverse().join("") : kept.join("") + "…"
}
