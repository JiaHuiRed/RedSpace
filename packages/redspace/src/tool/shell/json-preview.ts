export const JSON_LIMIT = 2 * 1024 * 1024

function flagged(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return (
    row.success === false ||
    row.ok === false ||
    !!row.error ||
    (Array.isArray(row.errors) && row.errors.length > 0) ||
    (typeof row.status === "string" && /^(error|fail|failed|failure)$/i.test(row.status)) ||
    (typeof row.status === "number" && row.status >= 400 && row.status < 600)
  )
}

// Keep the response envelope, including pagination and application-specific status fields.
// If the samples themselves are too large, prefer the normal tail over clipping a record.
export function jsonPreview(text: string) {
  let sampled = false
  try {
    const preview = JSON.stringify(JSON.parse(text), (_, value: unknown) => {
      if (typeof value === "number" && (!Number.isFinite(value) || Math.abs(value) > Number.MAX_SAFE_INTEGER))
        throw new Error("Inexact JSON number")
      if (!Array.isArray(value) || value.length <= 5) return value
      sampled = true
      const examples: { index: number; row: unknown }[] = []
      for (let i = 1; i < value.length - 1 && examples.length < 3; i++) {
        if (flagged(value[i])) examples.push({ index: i, row: value[i] })
      }
      return { length: value.length, first: value[0], ...(examples.length && { examples }), last: value.at(-1) }
    })
    if (sampled) return preview
  } catch {
    // Mixed logs, invalid JSON and unrepresentable values keep the original preview.
    return
  }
}
