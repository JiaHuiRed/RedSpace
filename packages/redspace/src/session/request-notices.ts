import { createHash } from "node:crypto"
import type { ModelMessage } from "ai"

type Live = {
  settings?: string
  date?: string
  personal?: string
  workspace?: string
  page?: string
  recovery?: string
}

// Only immutable host facts can survive on disk. For live state retain just
// a digest in memory: each request must supply the text and authority anew.
export type ShellNotice = { anchor: string; lines: string[] }
export type NoticePosition = ShellNotice | { anchor: string; source: keyof Live; digest: string }

export function placeNotices(
  history: ModelMessage[],
  projection: { messages: ModelMessage[]; covered?: number; offsets: ReadonlyMap<string, number> },
  prior: readonly NoticePosition[],
  anchor: string,
  live: Live,
  exits: readonly string[] = [],
) {
  const { covered, offsets } = projection
  const positions: NoticePosition[] = []
  const messages: ModelMessage[] = []
  const tail: string[] = []
  let offset = 0
  let extra = 0
  const place = (at: number, position: NoticePosition, text: string) => {
    while (offset < at) messages.push(history[offset++])
    messages.push({ role: "user", content: text })
    positions.push(position)
    if (at === history.length) tail.push(text)
    if (covered !== undefined && at < covered) extra++
  }

  const current = new Map<keyof Live, { text: string; digest: string }>()
  for (const source of Object.keys(live) as (keyof Live)[]) {
    const text = live[source]
    if (text) current.set(source, { text, digest: createHash("sha256").update(text).digest("hex") })
  }
  const rendered = (lines: string[]) => ["[RedSpace shell receipts v2] Exits confirmed before this step:", ...lines].join("\n")
  const seen = new Set<string>()
  const ordered = prior.flatMap((item) => {
    const index = offsets.get(item.anchor)
    if (index === undefined) return []
    // Sanitization can drop whole orphan tool results before an anchor.
    const at = history.length === projection.messages.length ? index : history.indexOf(projection.messages[index])
    return at < 0 ? [] : [{ at, item }]
  }).sort((a, b) => a.at - b.at)
  for (const { at, item } of ordered) {
    if ("lines" in item) {
      place(at, item, rendered(item.lines))
      for (const line of item.lines) seen.add(line)
      continue
    }
    const value = current.get(item.source)
    if (value?.digest !== item.digest) continue
    place(at, item, value.text)
    current.delete(item.source)
  }
  // Limit the new delivery, not the old prefix. A later poll or 17th exit
  // cannot remove a line from a batch the model has already seen.
  const lines = exits.filter((line) => !seen.has(line))
  const receipt = lines.length ? rendered(lines) : undefined
  if (receipt) place(history.length, { anchor, lines }, receipt)
  for (const [source, { text, digest }] of current) place(history.length, { anchor, source, digest }, text)
  while (offset < history.length) messages.push(history[offset++])
  return { positions, messages, tail, receipt, covered: covered === undefined ? undefined : covered + extra }
}
