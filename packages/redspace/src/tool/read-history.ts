import type * as Tool from "./tool"

export const MAX_LINE_LENGTH = 2000
export const MAX_LINE_SUFFIX = `... (line truncated to ${MAX_LINE_LENGTH} chars)`

// --- 折叠重读 ---------------------------------------------------------------
// 260827 cc 实测每周 928 次「同会话内重复 read 同一文件」，其中 902 次文件确实变了，
// 每次把整份文件重新灌进上下文；这些副本之后每一步都要再被读一遍（放大约 195M token/周）。
// 这里在重复读同一文件时，把没变的区段折起来，只展开改动附近。
//
// 为什么不发 diff：hashline 补丁靠 `replace N..M` 定位，纯 diff 会让模型自己数行号，
// 刚修完的标签失效会以另一种形式回来。折叠保留绝对行号，一个都不错。
//
// 会话历史只提供候选页。触发这次调用的模型请求里仍有对应原文，才能拿来折叠。
const COLLAPSE_CONTEXT_LINES = 3
export const COLLAPSE_MIN_RUN = 8 // 连续未变行少于这个数就不值得折
const COLLAPSE_MIN_SAVING = 0.3 // 至少省下三成才折，否则原样发全文

// Only trust contiguous numbered rows with a complete, consistent read footer.
// Snippets, instructions and file content may themselves contain read-like text.
export function recoverWindow(output: string) {
  const marker = "<content>\n"
  const start = output.indexOf(marker)
  if (start < 0) return
  const end = output.indexOf("\n\n(", start + marker.length)
  if (end < 0) return
  const footer = output.slice(end + 2, end + 180)
  const eof = /^\(End of file - total (\d+) lines\)\n<\/content>/.exec(footer)
  const page = /^\(Showing lines (\d+)-(\d+) of (\d+)\. Use offset=(\d+) to continue\.\)\n<\/content>/.exec(footer)
  const capped = /^\(Output capped at \d+ KB\. Showing lines (\d+)-(\d+)\. Use offset=(\d+) to continue\.\)\n<\/content>/.exec(footer)
  if (!eof && !page && !capped) return
  const last = Number(eof?.[1] ?? page?.[2] ?? capped?.[2])
  if (capped && last + 1 !== Number(capped[3])) return
  if (!Number.isSafeInteger(last) || (page && (last >= Number(page[3]) || last + 1 !== Number(page[4])))) return
  const raw = output.slice(start + marker.length, end).split("\n")
  const first = last - raw.length + 1
  if (first < 1 || (!eof && first !== Number(page?.[1] ?? capped?.[1]))) return
  const lines: string[] = []
  for (const row of raw) {
    const prefix = `${first + lines.length}: `
    if (!row.startsWith(prefix) || row.endsWith(MAX_LINE_SUFFIX)) return
    lines.push(row.slice(prefix.length))
  }
  return { first, last, lines, whole: !!eof && first === 1 }
}

export function recoverPriorLines(output: string) {
  const prior = recoverWindow(output)
  return prior?.whole ? prior.lines : undefined
}

/** 把与 prev 相同的长区段折起来，返回带绝对行号的正文；不值得折时返回 undefined。 */
export function collapseUnchanged(prev: (string | undefined)[], cur: string[], offset = 1): string | undefined {
  const same = new Array<boolean>(cur.length)
  for (let i = 0; i < cur.length; i++) same[i] = prev[i] !== undefined && prev[i] === cur[i]
  const keep = new Array<boolean>(cur.length).fill(false)
  for (let i = 0; i < cur.length; i++) {
    if (same[i]) continue
    for (
      let j = Math.max(0, i - COLLAPSE_CONTEXT_LINES);
      j <= Math.min(cur.length - 1, i + COLLAPSE_CONTEXT_LINES);
      j++
    )
      keep[j] = true
  }
  const out: string[] = []
  let i = 0
  let collapsed = 0
  while (i < cur.length) {
    if (keep[i]) {
      out.push(`${i + offset}: ${cur[i]}`)
      i++
      continue
    }
    let j = i
    while (j < cur.length && !keep[j]) j++
    const run = j - i
    if (run < COLLAPSE_MIN_RUN) {
      for (let k = i; k < j; k++) out.push(`${k + offset}: ${cur[k]}`)
    } else {
      out.push(`... (lines ${i + offset}-${j + offset - 1} unchanged since your last read of this range) ...`)
      collapsed += run
    }
    i = j
  }
  if (collapsed / cur.length < COLLAPSE_MIN_SAVING) return undefined
  return out.join("\n")
}

// Only complete, single-block code_symbol results have this metadata. Original bytes stay in
// the visible tool message. A signature, a compacted message or a clipped range is insufficient.
function symbolWindow(output: string, meta: Record<string, unknown>) {
  const first = meta.sourceFirst
  const count = meta.sourceRows
  if (typeof first !== "number" || !Number.isSafeInteger(first) || first < 1) return
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < COLLAPSE_MIN_RUN || count > 120) return
  if (Array.isArray(meta.loaded) && meta.loaded.length) {
    const suffix = output.lastIndexOf("\n\n<system-reminder>\nInstructions from: ")
    if (suffix >= 0) output = output.slice(0, suffix)
  }
  if (output.length > 16384 || Buffer.byteLength(output) !== meta.sourceBytes) return
  const rows = output.split("\n")
  if (rows.length !== count + 1) return
  return { first, last: first + count - 1, lines: rows.slice(1), whole: false }
}

// Compare the actual lines, not just the short edit tag. Keep history work local and bounded.
// Never fill a hole from another session, an older revision or a compacted tool result.
function priorReadLines(
  ctx: Tool.Context,
  filepath: string,
  readPath: string,
  tag: string,
  file: Window,
  sameTurn: boolean,
) {
  if (!ctx.hasToolOutput) return
  const prefix = `<path>${filepath}</path>\n<type>file</type>\n[${filepath}#`
  const same = prefix + tag + "]\n<content>\n"
  const previous: (string | undefined)[] = []
  let covered = 0
  let remaining = 8
  const start = Math.max(0, ctx.messages.length - 64)
  history: for (let m = ctx.messages.length - 1; m >= start; m--) {
    const { info, parts } = ctx.messages[m]
    if (sameTurn && (info.role === "user" || info.summary)) break
    for (let p = parts.length - 1; p >= 0; p--) {
      const part = parts[p]
      if (part.type === "compaction") break history
      if (part.type !== "tool" || part.sessionID !== ctx.sessionID || part.state.status !== "completed") continue
      const meta = part.state.metadata
      const symbol = part.tool === "code_symbol" && meta.sourceFile === readPath
      if (!symbol && (part.tool !== "read" || meta.readPath !== readPath)) continue
      if (part.state.time.compacted !== undefined || part.state.metadata.outputPath || remaining === 0) break history
      remaining--
      const out = part.state.output
      if (symbol ? meta.sourceTag !== tag || meta.truncated : !out.startsWith(prefix)) break history
      const visible = ctx.hasToolOutput(part)
      if (!symbol && !out.startsWith(same)) {
        // Preserve whole-file change folding, but never mix pages from different snapshots.
        if (visible && !sameTurn && !covered && file.offset === 1 && !file.more) return recoverPriorLines(out)
        break history
      }
      if (!visible) continue
      const page = symbol ? symbolWindow(out, meta) : recoverWindow(out)
      if (!page) continue
      const last = Math.min(page.last, file.offset + file.raw.length - 1)
      for (let line = Math.max(file.offset, page.first); line <= last; line++) {
        const i = line - file.offset
        if (previous[i] !== undefined) continue
        previous[i] = page.lines[line - page.first]
        covered++
      }
      if (covered === file.raw.length) break history
    }
  }
  return covered ? previous : undefined
}

type Window = { raw: string[]; offset: number; more: boolean }

export function foldVisibleLines(
  ctx: Tool.Context,
  filepath: string,
  readPath: string,
  tag: string,
  file: Window,
  body: string,
  tool: "read" | "code_symbol",
) {
  if (ctx.extra?.programmaticRead || file.raw.length < COLLAPSE_MIN_RUN || !ctx.messages.length) return
  if (file.raw.some((line) => line.endsWith(MAX_LINE_SUFFIX))) return
  const prior = priorReadLines(ctx, filepath, readPath, tag, file, tool === "code_symbol")
  const folded = prior && collapseUnchanged(prior, file.raw, file.offset)
  if (!folded) return
  const hint =
    tool === "read" ? "\n[Use expand=true to show unchanged lines.]" : "\n[Use read(expand=true) for source.]"
  if (Buffer.byteLength(folded + hint) <= Buffer.byteLength(body) * (1 - COLLAPSE_MIN_SAVING)) return folded + hint
}
