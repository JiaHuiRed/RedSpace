type Hit = { file: string; line: number; text: string }

const documentationExtensions =
  /\.(?:md|mdx|markdown|txt|rst|adoc|json|jsonc|json5|yml|yaml|toml|ini|cfg|conf|csv|tsv|xml|svg)$/i
const testPath =
  /(?:^|[\\/])(?:__tests__|tests?|specs?|e2e)(?:[\\/]|$)|(?:^|[\\/])[^\\/]*\.(?:test|spec|e2e)\.[^\\/]+$/i
const tierBonus = { source: 4, test: 0, docs: -4 } as const

// Expects a workspace-relative path so ancestor directories of the workspace cannot change a file's tier.
export function fileTier(file: string): keyof typeof tierBonus {
  if (documentationExtensions.test(file)) return "docs"
  if (testPath.test(file)) return "test"
  return "source"
}

const chinese = new Intl.Segmenter("zh", { granularity: "word" })
const stop = new Set(
  (
    "a an and are at be by can could did do does find for from how in is it locate of on or please show " +
    "that the this to was what when where which who why with would " +
    "请 帮 帮我 查 查找 找 找到 查看 看看 在 哪 哪里 哪儿 如何 怎么 的 是 和 与 以及 了 吗 呢 什么"
  ).split(" "),
)

function chineseTerms(chunk: string) {
  const words = Array.from(chinese.segment(chunk), (part) => part.segment)
  const single = (word = "") => /^\p{Script=Han}$/u.test(word) && !stop.has(word)
  // ICU may split technical words such as 重试 into individual characters.
  return words.flatMap((word, index) => {
    if (!single(word)) return [word]
    const next = words[index + 1]
    if (next && single(next)) return [word + next]
    return single(words[index - 1]) ? [] : [word]
  })
}

export function terms(query: string): string[] {
  const words = new Map<string, string>()
  // Segment Han runs separately so mixed queries don't glue prose to a code identifier.
  for (const chunk of query.match(/\p{Script=Han}+|[\p{Script=Latin}\p{M}0-9_$]+/gu) ?? []) {
    const tokens = /^\p{Script=Han}/u.test(chunk) ? chineseTerms(chunk) : [chunk]
    for (const token of tokens) {
      const key = token.toLowerCase()
      if (!/\p{L}/u.test(token) || stop.has(key) || words.has(key)) continue
      words.set(key, token)
    }
  }
  // Keep explicit camelCase, PascalCase and snake_case names even after long prose.
  const identifier = (word: string) => /[_$]|[a-z][A-Z]/.test(word)
  return [...words.values()].sort((a, b) => Number(identifier(b)) - Number(identifier(a))).slice(0, 12)
}

const declaration =
  /^\s*(?:<script\b[^>]*>\s*)?(?:(?:export|default|declare|abstract|async)\s+)*(?:function(?:\s*\*\s*|\s+)|(?:class|interface|type|enum|namespace|const|let|var|def)\s+)([\p{L}\p{N}_$]+)/u
const gdDeclaration =
  /^\s*(?:@\w+(?:\s*\([^()]*\))?\s+)*(?:static\s+)?(?:func|class_name|signal|var|const|enum)\s+([_\p{ID_Start}][\p{ID_Continue}]*)/u
const method =
  /^\s*(?:(?:public|private|protected|static|async|override)\s+)*([\p{L}_$][\p{L}\p{N}_$]*)\s*\([^)]*\)\s*(?::[^={\r\n]+)?\s*\{/u
// Suppress only hits already included in the stronger anchor's excerpt.
export const contextBefore = 3
export const contextAfter = 4

export function rank(words: string[], hits: Hit[]): Hit[] {
  const query = [...new Set(words.filter(Boolean).map((word) => word.toLowerCase()))]
  const callers = query.map((word) => ({
    pattern: new RegExp(
      `(?:^|[^\\p{L}\\p{N}_$])${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*(?:\\?\\.\\s*)?\\(`,
      "u",
    ),
  }))
  const scored = hits.flatMap((hit) => {
    const text = hit.text.toLowerCase()
    const matched = query.filter((word) => text.includes(word))
    if (!matched.length) return []

    const file = hit.file.toLowerCase()
    const gd = file.endsWith(".gd") ? gdDeclaration.exec(hit.text)?.[1] : undefined
    const name = (gd ?? declaration.exec(hit.text)?.[1] ?? method.exec(hit.text)?.[1])?.toLowerCase()
    const tokens = new Set(text.match(/[\p{L}\p{M}\p{N}_$]+/gu))
    const comment = /^\s*(?:\/\/|#\s|\/\*|\*|<!--)/.test(hit.text)
    const call = !comment && !name && callers.some((caller) => caller.pattern.test(text))
    const score =
      10 * matched.length +
      (matched.some((word) => name?.includes(word)) ? 4 : 0) +
      (matched.some((word) => tokens.has(word)) ? 2 : 0) +
      (matched.some((word) => file.includes(word)) ? 1 : 0) +
      tierBonus[fileTier(hit.file)] -
      (comment ? 1 : 0) +
      (call ? 2 : 0)
    return [{ hit, score }]
  })

  const files = new Map<string, { blocked: Set<number>; count: number }>()
  return scored
    .sort(
      (a, b) =>
        b.score - a.score || (a.hit.file < b.hit.file ? -1 : a.hit.file > b.hit.file ? 1 : a.hit.line - b.hit.line),
    )
    .flatMap(({ hit, score }) => {
      const file = files.get(hit.file) ?? { blocked: new Set<number>(), count: 0 }
      if (file.blocked.has(hit.line)) return []
      for (let offset = -contextBefore; offset <= contextAfter; offset++) file.blocked.add(hit.line + offset)
      files.set(hit.file, file)
      // Diversify comparably relevant snippets without pushing strong matches behind weak ones.
      return [{ hit, score: score - 2 * Math.min(file.count++, 2) }]
    })
    .sort((a, b) => b.score - a.score)
    .map(({ hit }) => hit)
}
