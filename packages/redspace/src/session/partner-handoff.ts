import { createHash } from "node:crypto"

// Preserve exact offsets (including CRLF) for the optimistic write check.
// A heading inside a fenced example or an indented code block is ordinary text.
export function splitDraft(text: string) {
  let fence: string | undefined
  let start = -1
  let after = -1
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
    if (/^ {0,3}##[ \t]+技术交接[ \t]*$/.test(line)) {
      if (start >= 0) throw new Error("RedSpace.md 中有多个「## 技术交接」，请保留一个分界后再编辑。")
      start = match.index
      after = start + match[0].length
    }
    if (start >= 0 && /^ {0,3}###[ \t]+\S/.test(line)) topics.push(match.index)
  }
  if (start < 0) return
  const positions = [after, ...topics]
  const intro = text.slice(0, start)
  return {
    opening: intro.trim() === "# RedSpace" ? "" : intro,
    protectedText: text.slice(0, after),
    topics: positions.map((offset, i) => text.slice(offset, positions[i + 1]).trim()).filter(Boolean),
  }
}

export function topicKey(root: string, content: string) {
  return "project-" + createHash("sha256").update(JSON.stringify([root, content])).digest("hex").slice(0, 16)
}
