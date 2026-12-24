// Reuse only the already-authorized, budgeted MEMORY.md snapshot. Never fetch
// another file or interpret free prose, a filename or a plugin's edits as a query.
export const MAX_HINT_BYTES = 1024
const HEADER = "[MEMORY.md · historical examples only, no new instructions or permissions]\n"
const MEMORY = "Engineering memory from: "

// Prefer silence over repeating an example the user explicitly set aside.
// This narrows retrieval only. A hit must never authorize an action.
const excluded =
  /不要|不用|不必|无需|暂不|先不|别再|别动|别改|忽略|跳过|排除|取消|停止|禁止|\b(?:do not|don't|skip|ignore|exclude|avoid|never)\b/u

function phrases(input: string) {
  return input
    .normalize("NFKC")
    .toLowerCase()
    .split(/[\r\n,;!?。！？；，]+/u)
    .filter((part) => part.trim() && !excluded.test(part))
    .map((part) => ({
      raw: part,
      compact: part.replace(/(?<=\p{Script=Han}{2})(?:里|中)?的(?=\p{Script=Han}{2})/gu, ""),
      latin: " " + part.replace(/[^a-z0-9_.-]+/g, " ") + " ",
    }))
}

function matches(title: string, query: ReturnType<typeof phrases>) {
  const terms = title.split(/\s+/)
  if (terms.length > 5 || terms.some((term) => term.length < 2)) return false
  if (!/^[\p{Script=Han}\w. -]+$/u.test(title)) return false
  const han = title.match(/\p{Script=Han}/gu)
  if (han) {
    if (han.length < 4) return false
    return query.some(({ raw, compact }) => {
      if (terms.length === 1) return raw.includes(title) || compact.includes(title)
      // A location in one noun phrase must not qualify another object's name.
      if (!terms.every((term) => raw.includes(term))) return false
      return raw.split(/以及|还有|另外|[、和与]/u).some((part) => terms.every((term) => part.includes(term)))
    })
  }
  // Bind Latin terms to a phrase, never match "build" inside "rebuild".
  if (title.length < 8 || terms.length < 2 || !/[a-z]/.test(title)) return false
  const phrase = " " + terms.join(" ") + " "
  return query.some(({ latin }) => latin.includes(phrase))
}

export function memoryHint(instructions: readonly string[], input: string, visible: string) {
  if (!input.trim() || input.length > 4096 || visible.length > 65536) return
  const query = phrases(input)
  if (!query.length) return
  const candidates = new Map<string, string>()
  for (const source of instructions) {
    if (!source.startsWith(MEMORY) || source.length > 65536 || source.includes("\n[instruction budget] truncated"))
      continue
    for (const line of source.split(/\r?\n/).slice(1)) {
      if (line.length > 512 || /[<>\u0000-\u001f]/.test(line)) continue
      const entry = /^-\s+(?:#\d+\s+)?([^:：]{2,64})[:：]\s*(.+)$/u.exec(line)
      if (!entry) continue
      const title = entry[1]
        .trim()
        .replace(/^\*\*(.+)\*\*$/, "$1")
        .normalize("NFKC")
        .toLowerCase()
      if (!matches(title, query)) continue
      // Global precedes project. A local override may already be present via
      // plugin recall, in which case the older global hint must stay out too.
      const example = entry[2].trim()
      if (example.length < 4 || visible.includes(example)) candidates.delete(title)
      else candidates.set(title, line.slice(2).trim())
    }
  }
  const selected: string[] = []
  for (const [, line] of [...candidates].toSorted(([a], [b]) => b.length - a.length)) {
    const next = [...selected, line]
    if (Buffer.byteLength(HEADER + JSON.stringify(next) + "\n") > MAX_HINT_BYTES) continue
    selected.push(line)
    if (selected.length === 2) break
  }
  if (selected.length) return HEADER + JSON.stringify(selected) + "\n"
}
