type Hit = { file: string; line: number; text: string }

const documentationExtensions =
  /\.(?:md|mdx|markdown|txt|rst|adoc|json|jsonc|json5|yml|yaml|toml|ini|cfg|conf|csv|tsv|xml|svg)$/i
const testPath =
  /(?:^|[\\/])(?:__tests__|tests?|specs?|e2e)(?:[\\/]|$)|(?:^|[\\/])(?:test_[^\\/]+\.py|[^\\/]+_test\.\w+|[^\\/]*\.(?:test|spec|e2e)\.[^\\/]+)$/i
const testing = /^(?:tests?|testing|specs?|unittests?|e2e|测试|单测|用例|断言|回归)$/i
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

// Added only while resolving a query; these hints never enter the model prefix.
export function concepts(query: string, keywords: string[]) {
  const dictionary = [
    ["脱敏", "redact"],
    ["侧聊", "sideChat"],
    ["重试", "retry"],
    ["退避", "backoff"],
    ["并发", "concurrency"],
    ["提示词", "prompt"],
    ["序列化", "serialize"],
    ["压缩", "compact"],
  ]
  return [...new Set([...keywords, ...dictionary.filter(([word]) => query.includes(word)).map(([, id]) => id)])].slice(
    0,
    12,
  )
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
  const multilingual = query.length > 1 && words.some((w) => /[a-zA-Z]/.test(w))
  const wantsTests = words.some((word) => testing.test(word))
  const identifiers = new Set(words.filter((w) => /[_$]|[a-z][A-Z]/.test(w)).map((w) => w.toLowerCase()))
  const lines = new Map<string, Map<number, string[]>>()
  const frequency = new Map<string, Set<string>>()
  if (multilingual) {
    for (const hit of hits) {
      const text = hit.text.toLowerCase()
      const matched = query.filter((w) => text.includes(w))
      const rows = lines.get(hit.file) ?? new Map<number, string[]>()
      rows.set(hit.line, matched)
      lines.set(hit.file, rows)
      for (const word of matched) {
        const seen = frequency.get(word) ?? new Set<string>()
        seen.add(hit.file)
        frequency.set(word, seen)
      }
    }
  }
  // Prefer a recognizable declaration over a line that happens to use many search terms.
  // Multi-word identifiers often abbreviate the task's verbs or include a receiver.
  const affinity = (id: string) => {
    if (wantsTests) return 0
    const lower = id.toLowerCase()
    if (identifiers.has(lower)) return 30
    const parts = id
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
    const shared = new Set(
      parts.filter(
        (part) =>
          part.length >= 3 &&
          query.some(
            (word) => part === word || (part.length >= 4 && word.length - part.length <= 3 && word.startsWith(part)),
          ),
      ),
    )
    return shared.size >= 2 ? 14 : shared.size ? 7 : 0
  }
  const scored = hits.flatMap((hit) => {
    const text = hit.text.toLowerCase()
    const matched = query.filter((word) => text.includes(word))
    if (!matched.length) return []

    const file = hit.file.toLowerCase()
    const gd = file.endsWith(".gd") ? gdDeclaration.exec(hit.text)?.[1] : undefined
    const candidate = gd ?? declaration.exec(hit.text)?.[1] ?? method.exec(hit.text)?.[1]
    const name = candidate?.toLowerCase()
    const tokens = new Set(text.match(/[\p{L}\p{M}\p{N}_$]+/gu))
    const comment = /^\s*(?:\/\/|#\s|\/\*|\*|<!--)/.test(hit.text)
    const call = !comment && !name && callers.some((caller) => caller.pattern.test(text))
    const tier = fileTier(hit.file)
    let extra = wantsTests && tier === "test" ? 12 : 0
    let boost = multilingual && candidate && !comment ? affinity(candidate) : 0
    if (multilingual) {
      const nearby = new Set<string>()
      const rows = lines.get(hit.file)!
      for (let offset = -contextBefore; offset <= contextAfter; offset++) {
        for (const word of rows.get(hit.line + offset) ?? []) nearby.add(word)
      }
      const pathTokens = new Set(file.split(/[^a-z0-9]+/))
      for (const word of nearby) {
        const rare = Math.log2((lines.size + 1) / ((frequency.get(word)?.size ?? 0) + 1))
        extra += Math.min(4, 1 + rare)
        if (pathTokens.has(word)) extra += 1.25
        if (tokens.has(word)) extra += 0.75
        if (identifiers.has(word) && tokens.has(word)) extra += 17
      }
      if (name && matched.some((w) => name.includes(w))) extra += 2
      if (comment || /^\s*(?:["'`]|(?:\/\/|#|\/\*))/.test(hit.text)) extra -= 2
    }
    if (!comment && /\.(?:java|cs|[ch](?:pp|xx)?|cc|hh|go|rs|kt|swift|dart|php)$/i.test(file)) {
      const method =
        /(?:\b(?:fn|fun|func|function)\s+(?:\([^()]*\)\s+)?|(?:[\w*?>\]]|[A-Z_]+\([^()]*\))\s+\*?)([_\p{ID_Start}][\p{ID_Continue}]*)(?:<[^()]{1,200}>)?\s*\(/gu
      for (const m of hit.text.slice(0, 1024).matchAll(method)) {
        if (
          /\b(?:return|new|throw|if|else)\b/.test(hit.text.slice(0, m.index + 1)) ||
          /^(?:if|while|for|switch|catch|return)$/.test(m[1])
        )
          continue
        const id = m[1].toLowerCase()
        if (multilingual) boost = Math.max(boost, affinity(m[1]))
        if (multilingual && query.some((w, i) => i > 0 && id.replaceAll("_", "").includes(query[i - 1] + w))) extra += 8
        if (query.includes(id)) extra += 7
        else if (multilingual) extra += Math.min(8, matched.filter((w) => id.includes(w)).length * 3)
      }
    }
    const score =
      extra +
      boost +
      10 * matched.length +
      (matched.some((word) => name?.includes(word)) ? 4 : 0) +
      (matched.some((word) => tokens.has(word)) ? 2 : 0) +
      (matched.some((word) => file.includes(word)) ? 1 : 0) +
      tierBonus[tier] -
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
