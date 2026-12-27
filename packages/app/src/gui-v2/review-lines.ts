import type { ReviewRevision } from "@/utils/comment-note"
import { PREVIEW_LIMIT, type ReviewAnchor } from "./review-comments"

export const PAGE_LINES = 400
export type ReviewSide = ReviewRevision["side"]
type Cursor = { at: number; index: number; hunk: number; before: number; after: number }
export type CodeLine = {
  text: string
  index: number
  hunk: number
  kind: "hunk" | "file" | "meta" | "add" | "del" | "context"
  additions?: number
  deletions?: number
}

// One checkpoint per page. The initial pass only slices hunk headers; the DOM and
// line strings stay bounded even for a full-context diff or a 2 MB source preview.
export function indexReviewLines(content: string, diff: boolean) {
  const checkpoints: Cursor[] = []
  const initial: Cursor = { at: 0, index: 0, hunk: 0, before: 0, after: diff ? 0 : 1 }
  function advance(cursor: Cursor, end: number, row?: CodeLine) {
    const at = cursor.at
    if (!diff) {
      if (row && at < content.length) row.additions = cursor.after
      cursor.after++
    } else if (content.startsWith("@@", at)) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(content.slice(at, end))
      if (match) {
        cursor.hunk = cursor.index + 1
        cursor.before = Number(match[1])
        cursor.after = Number(match[2])
      } else cursor.hunk = 0
      if (row) row.kind = "hunk"
    } else if (cursor.hunk && at < end && "+- ".includes(content[at]!)) {
      const prefix = content[at]
      if (prefix !== "+") {
        if (row) row.deletions = cursor.before
        cursor.before++
      }
      if (prefix !== "-") {
        if (row) row.additions = cursor.after
        cursor.after++
      }
      if (row) row.kind = prefix === "+" ? "add" : prefix === "-" ? "del" : "context"
    } else if (row) {
      row.kind = !cursor.hunk && (content.startsWith("+++ ", at) || content.startsWith("--- ", at)) ? "file" : "meta"
    }
    cursor.at = end + 1
    cursor.index++
  }

  const cursor = { ...initial }
  let hasHunk = false
  while (cursor.at <= content.length) {
    if (cursor.index % PAGE_LINES === 0) checkpoints.push({ ...cursor })
    const lf = content.indexOf("\n", cursor.at)
    advance(cursor, lf === -1 ? content.length : lf)
    if (cursor.hunk) hasHunk = true
  }
  function rows(page: number) {
    const position = { ...checkpoints[page]! }
    const lines: CodeLine[] = []
    while (position.at <= content.length && lines.length < PAGE_LINES) {
      const lf = content.indexOf("\n", position.at)
      const end = lf === -1 ? content.length : lf
      const line: CodeLine = {
        text: content.slice(position.at, end),
        index: position.index,
        hunk: position.hunk,
        kind: "context",
      }
      advance(position, end, line)
      lines.push(line)
    }
    return lines
  }
  const sourceLines = cursor.index - (content.length === 0 || content.endsWith("\n") ? 1 : 0)
  function find(line: number, side: ReviewSide) {
    if (!diff) return side === "additions" && line <= sourceLines && line > 0 ? Math.floor((line - 1) / PAGE_LINES) : -1
    const field = side === "deletions" ? "before" : "after"
    const next = checkpoints.findIndex((point) => point[field] > line)
    const page = next === -1 ? checkpoints.length - 1 : Math.max(0, next - 1)
    return rows(page).some((row) => row[side] === line) ? page : -1
  }

  function preview(start: CodeLine, end: CodeLine, side: ReviewSide) {
    const lo = Math.min(start.index, end.index)
    const hi = Math.max(start.index, end.index)
    let text = ""
    let first = true
    for (let page = Math.floor(lo / PAGE_LINES); page <= Math.floor(hi / PAGE_LINES); page++) {
      for (const row of rows(page)) {
        if (row.index < lo || row.index > hi || row[side] === undefined) continue
        const value = diff ? row.text.slice(1) : row.text
        text += (first ? "" : "\n") + value.slice(0, PREVIEW_LIMIT)
        if (text.length > PREVIEW_LIMIT || value.length > PREVIEW_LIMIT) return text.slice(0, PREVIEW_LIMIT - 1) + "…"
        first = false
      }
    }
    return text
  }
  // Sequential edits may repeat or rewind file coordinates. A saved draft
  // knows its patch row; clipboard links have only the line and preview.
  function latestRow(note: ReviewAnchor) {
    const first = note.patchRow === undefined ? 0 : Math.floor(note.patchRow / PAGE_LINES)
    let start: CodeLine | undefined
    for (let page = first; page < checkpoints.length; page++) {
      for (const row of rows(page)) {
        if (row.hunk !== start?.hunk) start = undefined
        if (row[note.side] === note.start && (note.patchRow === undefined || note.patchRow === row.index)) start = row
        if (!start || row[note.side] !== note.end) continue
        if (preview(start, row, note.side) === note.preview) return start.index
        start = undefined
      }
      if (note.patchRow !== undefined && !start) break
    }
    return -1
  }
  function locateRow(note: ReviewAnchor) {
    if (note.source === "latest") return latestRow(note)
    const firstPage = find(note.start, note.side)
    if (firstPage < 0) return -1
    const lastPage = note.start === note.end ? firstPage : find(note.end, note.side)
    if (lastPage < 0) return -1
    const firstRows = rows(firstPage)
    const start = firstRows.find((row) => row[note.side] === note.start)
    const lastRows = firstPage === lastPage ? firstRows : rows(lastPage)
    const end = lastRows.find((row) => row[note.side] === note.end)
    if (!start || !end || start.hunk !== end.hunk) return -1
    return preview(start, end, note.side) === note.preview ? start.index : -1
  }
  return { rows, find, locateRow, preview, lines: cursor.index, pages: checkpoints.length, hasHunk }
}
