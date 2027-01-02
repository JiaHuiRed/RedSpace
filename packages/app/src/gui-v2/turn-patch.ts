import { indexReviewLines, type CodeLine } from "./review-lines"

export type TurnPatchSection = {
  index: number
  additions: number
  deletions: number
  rows: CodeLine[]
}

// 文件头只可能出现在 hunk 外或是没有行号的 meta 行；真正删除的 SQL 注释 `--- x`
// 在 hunk 内以 "-" 开头，indexReviewLines 会标成 del 并给出 deletions 行号，不会被误删。
const FRAMING_LINE = /^(?:Index:|={3,}|diff --git |--- |\+\+\+ )/

export function parseTurnPatch(patch: string, index = 0): TurnPatchSection {
  const shape = indexReviewLines(patch, true)
  const all: CodeLine[] = []
  for (let page = 0; page < shape.pages; page++) all.push(...shape.rows(page))

  // 首个 hunk 行自身的 row.hunk 还是前一个值（0），不能用 row.hunk === 0 过滤。
  let started = !shape.hasHunk
  const rows: CodeLine[] = []
  let additions = 0
  let deletions = 0
  for (const line of all) {
    if (!started) {
      if (line.kind !== "hunk") continue
      started = true
    }
    // DOM 文本节点不会把 \r 归一成 \n，white-space: pre 会把行尾 \r 再渲染成一个空行。
    const text = line.text.endsWith("\r") ? line.text.slice(0, -1) : line.text
    if (line.kind === "file") continue
    if (line.kind === "meta" && (!text.trim() || FRAMING_LINE.test(text))) continue
    const row: CodeLine = shape.hasHunk ? { ...line, text } : { ...line, text, kind: "context" }
    if (row.kind === "add") additions++
    else if (row.kind === "del") deletions++
    rows.push(row)
  }
  return { index, additions, deletions, rows }
}

export function summarizeTurnPatches(patches: readonly string[]): TurnPatchSection[] {
  return patches.map((patch, index) => parseTurnPatch(patch, index))
}

export function turnPatchTotals(sections: readonly TurnPatchSection[]) {
  let additions = 0
  let deletions = 0
  for (const section of sections) {
    additions += section.additions
    deletions += section.deletions
  }
  return { additions, deletions }
}
