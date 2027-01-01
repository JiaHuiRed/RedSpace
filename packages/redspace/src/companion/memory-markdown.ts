export const GROUP_MEMORY_LABEL = "【我们仨 · 群聊回忆】"

// 261230 Red&Qiu Keep provenance in Markdown source, not in the reader or the startup excerpt.
// A reference definition is invisible even when a viewer disables raw HTML. The full marker
// still identifies entries/<key>.json and must remain readable by older clients on retry.
export function sourceReference(key: string, source?: string) {
  const marker = `<!-- companion-entry:${key} -->`
  const title = source ? `Source: ${source} · ${marker}` : marker
  return { marker, line: `[companion-source-${key.slice(0, 16)}]: # ${JSON.stringify(title)}` }
}

export function withoutReferences(text: string) {
  return text.replace(
    /^\[companion-source-[a-f0-9]{16}\]: # "[^\r\n]*<!-- companion-entry:[a-f0-9]{64} -->"(?:\r?\n|$)/gm,
    "",
  )
}

// retain stores [local date] + JSON string in the retry ledger. Only change the presentation.
function quote(text: string) {
  const match = /^\[(\d{4}-\d\d-\d\d)\] ("[^\r\n]*")$/.exec(text)
  if (!match) return
  try {
    const value: unknown = JSON.parse(match[2])
    if (typeof value !== "string") return
    return `> **${match[1]} · 用户原话**\n>\n> 「${value.replace(/\r\n?|\n/g, "\n> ")}」`
  } catch {
    return
  }
}

// Add only the missing line breaks. Do not trim imported notes (including hard line breaks).
function gap(text: string, eol: string) {
  if (!text || /\n\r?\n$/.test(text)) return ""
  return text.endsWith("\n") ? eol : eol + eol
}

export function diaryAddition(current: string, text: string, reference: string) {
  const eol = current.match(/\r?\n/)?.[0] ?? "\n"
  return gap(current, eol) + text.replace(/\r?\n/g, eol) + eol + eol + reference + eol
}

export function retainInMarkdown(current: string, text: string, reference: string) {
  const yaml = /^---[ \t]*\r?\n[\s\S]*?^(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/m.exec(current)
  const front = yaml?.index === 0 ? yaml[0] : ""
  // Only consume complete, contiguous blocks emitted by the previous retain writer.
  // Never search forward: an example in the user's notes must remain verbatim.
  const legacy =
    /\r?\n\r?\nSource: (session:[^\s/]+\/message:\S+)\r?\n\r?\n([^\r\n]+)\r?\n<!-- companion-entry:([a-f0-9]{64}) -->\r?\n/y
  const entries = [quote(text) ?? text]
  const references = [reference]
  let offset = front.length
  while (offset < current.length) {
    legacy.lastIndex = offset
    const block = legacy.exec(current)
    if (!block) break
    const previous = quote(block[2])
    if (!previous) break
    entries.push(previous)
    references.push(sourceReference(block[3], block[1]).line)
    offset = legacy.lastIndex
  }
  const body = current.slice(offset)
  const eol = (front || body).match(/\r?\n/)?.[0] ?? "\n"
  // Only a leading title belongs above new quotes. Never scan for headings inside old prose or code.
  const heading =
    /^(?:[ \t]*\r?\n)*(?: {0,3}#(?:[ \t]+[^\r\n]*)?|[^\r\n]+\r?\n {0,3}=+[ \t]*)\r?(?:\n|$)/.exec(body)?.[0] ?? ""
  const header = body.trim() ? front + heading : front + gap(front, eol) + "# 长期记忆"
  const rest = body.slice(heading.length)
  const entry = header + gap(header, eol) + entries.join("\n\n").replace(/\r?\n/g, eol)
  const notes = rest ? entry + eol + (/^\r?\n/.test(rest) ? "" : eol) + rest : entry
  return notes + gap(notes, eol) + references.join(eol) + eol
}
