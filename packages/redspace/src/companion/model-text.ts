export function truncate(value: string, bytes: number) {
  if (Buffer.byteLength(value) <= bytes) return value
  return Buffer.from(value).subarray(0, bytes).toString("utf8").replace(/\uFFFD+$/, "")
}

// Only accept the named array in a JSON object, optionally wrapped in a Markdown fence.
export function modelList(raw: string, field: "entries" | "candidates"): unknown[] {
  const cleaned = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "")
  if (!cleaned) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    return []
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return []
  const items = (parsed as Record<string, unknown>)[field]
  return Array.isArray(items) ? items : []
}
