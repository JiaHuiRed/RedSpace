import { parsePatch, type StructuredPatchHunk } from "diff"

function compactHunk(hunk: StructuredPatchHunk, context: number) {
  const ranges: { start: number; end: number }[] = []
  for (let index = 0; index < hunk.lines.length; index++) {
    const line = hunk.lines[index]
    if (!line.startsWith("+") && !line.startsWith("-")) continue
    const start = Math.max(0, index - context)
    let end = Math.min(hunk.lines.length, index + context + 1)
    // A no-newline marker belongs to the preceding line, not to the next one.
    if (hunk.lines[end]?.startsWith("\\")) end++
    const last = ranges.at(-1)
    if (last && start <= last.end) last.end = end
    else ranges.push({ start, end })
  }

  let oldStart = hunk.oldStart
  let newStart = hunk.newStart
  let index = 0
  return ranges.flatMap(({ start, end }) => {
    for (; index < start; index++) {
      const line = hunk.lines[index]
      if (!line.startsWith("+") && !line.startsWith("\\")) oldStart++
      if (!line.startsWith("-") && !line.startsWith("\\")) newStart++
    }
    let oldLines = 0
    let newLines = 0
    const lines = hunk.lines.slice(start, end)
    for (const line of lines) {
      if (!line.startsWith("+") && !line.startsWith("\\")) oldLines++
      if (!line.startsWith("-") && !line.startsWith("\\")) newLines++
    }

    // Empty unified-diff ranges are anchored to the preceding line.
    const header = `@@ -${oldStart - Number(oldLines === 0)},${oldLines} +${newStart - Number(newLines === 0)},${newLines} @@`
    oldStart += oldLines
    newStart += newLines
    index = end
    return [header, ...lines]
  })
}

/** Presentation only: the original patch remains intact for the full-context view. */
export function compactDiffLines(patch: string): string[] | undefined {
  try {
    const [file, ...rest] = parsePatch(patch)
    if (!file || rest.length > 0) return
    const lines = file.hunks.flatMap((hunk) => compactHunk(hunk, 3))
    // Fall back to the original for binary/metadata-only changes or unknown formats.
    if (lines.length > 0) return lines
  } catch {
    return undefined
  }
}
