import { createHash } from "node:crypto"

const openingMarker = "<system-reminder>\n[RedSpace.md · 开头更新]"
const openingHashRe = /\[sha256:([0-9a-f]{16})\]/
const openingNoticeBytesMax = 4096
const linkLineRe = /^\s*(?:\[[^\]\n]+\]\([^)\n]*\)[\s·•|｜/、—–-]*)+$/
const hrLineRe = /^\s*([-*_])(?:\s*\1){2,}\s*$/

function shortHash(text: string) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16)
}

function stripLinkFooter(slice: string) {
  const eol = slice.includes("\r\n") ? "\r\n" : "\n"
  const lines = slice.split(/\r?\n/)
  while (lines.length && !lines.at(-1)?.trim()) lines.pop()
  let cut = lines.length
  while (cut > 0 && linkLineRe.test(lines[cut - 1]!)) cut--
  if (cut === lines.length || cut === 0 || lines[cut - 1]?.trim()) return slice
  if (!lines.slice(1, cut).join("").trim()) return slice
  let end = cut - 1
  while (end > 1 && !lines[end - 1]?.trim()) end--
  if (lines[end - 1] && hrLineRe.test(lines[end - 1]!)) end--
  return lines.slice(0, end).join(eol)
}

function capBytes(text: string, maxBytes: number) {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (Buffer.byteLength(text.slice(0, mid), "utf8") <= maxBytes) lo = mid
    else hi = mid - 1
  }
  let out = text.slice(0, lo)
  const code = out.charCodeAt(out.length - 1)
  if (code >= 0xd800 && code <= 0xdbff) out = out.slice(0, -1)
  return out.trimEnd() + "\n…（开头较长已截断，完整内容请 read 工作区 RedSpace.md）"
}

// Headings delimit recall topics. Both sides are editable.
// A heading inside a fenced example or an indented code block is ordinary text.
export function splitDraft(text: string) {
  let fence: string | undefined
  let start = -1
  let after = -1
  let end = -1
  const topics: number[] = []
  for (const match of text.matchAll(/[^\n]+\n?|\n/g)) {
    const line = match[0].replace(/\r?\n$/, "")
    if (fence) {
      const run = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)?.[1]
      if (run?.startsWith(fence)) fence = undefined
      continue
    }
    fence = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (fence) continue
    if (start < 0) {
      if (/^ {0,3}##[ \t]+技术交接[ \t]*$/.test(line)) {
        start = match.index
        after = start + match[0].length
      }
      continue
    }
    // `## 技术交接` ends at the next level-1/2 heading; later sections and their `###` are not topics.
    if (/^ {0,3}#{1,2}[ \t]+\S/.test(line)) {
      end = match.index
      break
    }
    if (/^ {0,3}###[ \t]+\S/.test(line)) topics.push(match.index)
  }
  if (start < 0) return
  const handoffEnd = end < 0 ? text.length : end
  const positions = [after, ...topics]
  const intro = text.slice(0, start)
  // Both generations of the notebook start blank, even when only the handoff has been filled in.
  const empty = /^# RedSpace(?:[ \t]*\r?\n\s*## 我是谁)?$/.test(intro.trim())
  return {
    opening: empty ? "" : intro,
    topics: positions
      .map((offset, i) => text.slice(offset, positions[i + 1] ?? handoffEnd))
      .map((slice, i) => (i === positions.length - 1 ? stripLinkFooter(slice) : slice).trim())
      .filter(Boolean),
  }
}

// Message-tail notice when RedSpace.md opening changed on disk since the pinned system prefix or last notice.
// Prior notices in priorParts make repeat delivery idempotent across restarts; compaction only re-delivers once.
export function openingNotice(
  liveOpening: string | undefined,
  baseOpening: string,
  priorParts: readonly (readonly unknown[])[],
) {
  const raw = liveOpening?.trim()
  if (!raw) return
  const hash = shortHash(raw)
  for (let i = priorParts.length - 1; i >= 0; i--) {
    const parts = priorParts[i] ?? []
    for (let j = parts.length - 1; j >= 0; j--) {
      const part = parts[j]
      if (!part || typeof part !== "object") continue
      const { type, text } = part as { type?: unknown; text?: unknown }
      if (type !== "text" || typeof text !== "string" || !text.startsWith(openingMarker)) continue
      if (openingHashRe.exec(text)?.[1] === hash) return
      return formatOpeningNotice(raw, hash)
    }
  }
  if (shortHash(baseOpening.trim()) === hash) return
  return formatOpeningNotice(raw, hash)
}

function formatOpeningNotice(body: string, hash: string) {
  const escaped = capBytes(body, openingNoticeBytesMax).replace(
    /<\/?system-reminder\b[^>]*>/gi,
    (tag) => tag.replace("<", "&lt;").replace(">", "&gt;"),
  )
  return (
    openingMarker +
    "\n[sha256:" +
    hash +
    "]\n本窗口固定前缀里的 RedSpace.md 开头是早期快照；以下是当前磁盘上 ## 技术交接 之前的最新开头，不一致处以这份新内容为准：\n" +
    escaped +
    "\n</system-reminder>"
  )
}

export function topicKey(root: string, content: string) {
  return "project-" + createHash("sha256").update(JSON.stringify([root, content])).digest("hex").slice(0, 16)
}
