import { luaFunction } from "./rci-symbol"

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

// Small query-time bridge for Chinese tasks in English code. Descriptive words
// stay in the query, and literal identifiers keep priority over inferred words.
const aliases: Record<string, string> = {
  脱敏: "redact",
  侧聊: "sideChat",
  重试: "retry",
  退避: "backoff",
  并发: "concurrency",
  提示词: "prompt",
  序列化: "serialize",
  压缩: "compact",
  缓存: "cache",
  历史: "history",
  消息: "message",
  会话: "session",
  工具: "tool",
  参数: "param",
  签名: "signature",
  上下文: "context",
  输入: "input",
  输出: "output",
  预览: "preview",
  截断: "truncat",
  日志: "log",
  诊断: "diagnostic",
  请求: "request",
  响应: "response",
  保留: "retention",
  批量: "batch",
  排队: "queue",
  队列: "queue",
  文件: "file",
  目录: "directory",
  路径: "path",
  加锁: "lock",
  编辑: "edit",
  失败: "fail",
  恢复: "recover",
  快照: "snapshot",
  计数: "count",
  校验: "validat",
  配置: "config",
  环境变量: "env",
  环境: "env",
  读取: "read",
  写入: "write",
  查询: "query",
  加载: "load",
  解析: "parse",
  编译: "compile",
  格式: "format",
  超时: "timeout",
  代理: "proxy",
  重定向: "redirect",
  路由: "route",
  中间件: "middleware",
  数组: "array",
  字符串: "string",
  数字: "number",
  类型: "type",
  映射: "map",
  适配器: "adapter",
  字符: "char",
  错误: "error",
  对象: "object",
  长度: "length",
  内容: "content",
  浮点: "float",
  前缀: "prefix",
  合并: "merge",
  转义: "escape",
  忽略: "ignore",
  并行: "parallel",
  视口: "viewport",
  按钮: "button",
  事件: "event",
  图片: "image",
  保存: "save",
  日期: "date",
  发送: "send",
}

export function concepts(query: string, keywords: string[]) {
  if (!/\p{Script=Han}/u.test(query)) return keywords
  const literal = keywords.filter((word) => !/\p{Script=Han}/u.test(word))
  if (literal.some((word) => /[_$]|[a-z][A-Z]|^[A-Z][a-z]/.test(word))) return keywords

  // Avoid filling a bounded search with translations like tool or session.
  const common = /^(?:tool|session|message|file|param|read|write|query|type|image|path|request|context|event)$/
  const matches = Object.keys(aliases)
    .filter((key) => query.includes(key))
    .sort((a, b) => b.length - a.length)
  const hints = matches
    .filter((key, i) => !matches.slice(0, i).some((word) => word.includes(key)))
    .map((key) => aliases[key])
  const specific = hints.filter((word) => !common.test(word))
  const useful = specific.length >= 2 || literal.length ? specific : hints
  const rest = literal.length ? keywords.filter((word) => !/^(?:时|后|里|按|中)$/.test(word)) : keywords
  return [...new Set([...literal, ...useful.slice(0, 4), ...rest])].slice(0, 12)
}

export function escapeTerm(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

// Favor terms found in at most one out of thirty sampled rows. If all terms
// are common, look for adjacent query terms close together on one line.
export function refine(words: string[], sample: string[]) {
  const ids = words.filter((word) => /[_$]|[a-z][A-Z]/.test(word))
  if (ids.length) return "(?i:" + ids.map(escapeTerm).join("|") + ")"
  const candidates = words.filter((word) => word.length >= 2)
  const counts = candidates.map((word) => ({ word: word.toLowerCase(), hits: 0 }))
  for (const line of sample) {
    const text = line.toLowerCase()
    for (const item of counts) if (text.includes(item.word)) item.hits++
  }
  const rare = counts
    .filter((item) => item.hits * 30 <= sample.length)
    .sort((a, b) => a.hits - b.hits)
    .slice(0, 4)
  const anchors = rare.map(({ word }) => (/^[a-z]{2}$/.test(word) ? "\\b" + word + "\\b" : escapeTerm(word)))
  const parts = candidates.filter((word) => /^[a-z0-9]+$/i.test(word))
  for (let i = 1; i < parts.length; i++) {
    anchors.push(parts[i - 1] + (rare.length ? "_?" : ".{0,40}") + parts[i])
  }
  if (!anchors.length) return words.map((w) => "\\b" + escapeTerm(w) + "\\b").join("|")
  return "(?i:" + anchors.join("|") + ")"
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

function nameBonus(id: string, matched: string[]) {
  return Math.min(8, matched.filter((word) => id.includes(word)).length * 3)
}

export function rank(words: string[], hits: Hit[], dense = false): Hit[] {
  const query = [...new Set(words.filter(Boolean).map((word) => word.toLowerCase()))]
  const callers = query.map((word) => ({
    pattern: new RegExp(`(?:^|[^\\p{L}\\p{N}_$])${escapeTerm(word)}\\s*(?:\\?\\.\\s*)?\\(`, "u"),
  }))
  const multilingual = query.length > 1 && words.some((w) => /[a-zA-Z]/.test(w))
  const hasHan = words.some((word) => /\p{Script=Han}/u.test(word))
  const wantsTests = words.some((word) => testing.test(word))
  const identifiers = new Set(words.filter((w) => /[_$]|[a-z][A-Z]/.test(w)).map((w) => w.toLowerCase()))
  // A generic translation such as file need not be searched in every line
  // to be useful as evidence from a path that already contains another hit.
  const stems = new Set([...identifiers].map((word) => word.replaceAll("_", "")))
  const pathWords = [...new Set(query.map((w) => (Object.hasOwn(aliases, w) ? aliases[w].toLowerCase() : w)))]
  // Compute path evidence once per file. Also recognize short suffixes
  // on translated terms, e.g. a route in a router or routes module.
  function fileEvidence(file: string) {
    const parts = file.toLowerCase().split(/[^a-z0-9]+/)
    const path = new Set(parts)
    let bonus = 0
    if (!wantsTests && !identifiers.size) {
      const matches = pathWords.filter(
        (word) =>
          (word.length >= 3 && path.has(word)) ||
          (hasHan && word.length >= 4 && parts.some((part) => part.startsWith(word) && part.length - word.length <= 3)),
      ).length
      if (matches > 1) bonus = 18
      else if (hasHan && matches) bonus = 4
    }
    if (!wantsTests && identifiers.size) {
      const stem = file.split(/[\\/]/).at(-1)!.split(".")[0].toLowerCase().replaceAll(/[_-]/g, "")
      if (stem.length >= 3 && stems.has(stem)) bonus += 12
    }
    // Pair matching loses the neighborhood evidence of a full line scan.
    // Give the owning module a chance against callers that mention the same pair.
    if (dense && !wantsTests && !identifiers.size) {
      const stem = file.split(/[\\/]/).at(-1)!.split(".")[0].toLowerCase()
      if (pathWords.some((word) => word.length >= 4 && stem.startsWith(word) && stem.length - word.length <= 3))
        bonus += 14
    }
    return { path, bonus, rows: new Map<number, string[]>() }
  }
  const filesByPath = new Map<string, ReturnType<typeof fileEvidence>>()
  const frequency = new Map<string, Set<string>>()
  if (multilingual) {
    for (const hit of hits) {
      const text = hit.text.toLowerCase()
      const matched = query.filter((w) => text.includes(w))
      const file = filesByPath.get(hit.file) ?? fileEvidence(hit.file)
      file.rows.set(hit.line, matched)
      filesByPath.set(hit.file, file)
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
    const lua = file.endsWith(".lua") ? luaFunction.exec(hit.text)?.[2] : undefined
    const candidate = gd ?? lua ?? declaration.exec(hit.text)?.[1] ?? method.exec(hit.text)?.[1]
    const name = candidate?.toLowerCase()
    const tokens = new Set(text.match(/[\p{L}\p{M}\p{N}_$]+/gu))
    const comment = (file.endsWith(".lua") && /^\s*--/.test(hit.text)) || /^\s*(?:\/\/|#\s|\/\*|\*|<!--)/.test(hit.text)
    const call = !comment && !name && callers.some((caller) => caller.pattern.test(text))
    const tier = fileTier(hit.file)
    let extra = wantsTests && tier === "test" ? 12 : 0
    if (lua && name && !wantsTests) extra += nameBonus(name, matched)
    let boost = multilingual && candidate && !comment ? affinity(candidate) : 0
    if (!comment && !wantsTests && name && (query.length === 1 ? name === query[0] : identifiers.has(name))) {
      // Prefer public entry points over a local value with the same spelling.
      if (/^\s*(?:export|public)\b/.test(hit.text)) boost += 7
      if (/\b(?:def|function|func)\s/.test(hit.text)) boost += 4
    }
    if (multilingual) {
      const nearby = new Set<string>()
      const { rows, path: pathTokens, bonus } = filesByPath.get(hit.file)!
      for (let offset = -contextBefore; offset <= contextAfter; offset++) {
        for (const word of rows.get(hit.line + offset) ?? []) nearby.add(word)
      }
      extra += bonus
      for (const word of nearby) {
        const rare = Math.log2((filesByPath.size + 1) / ((frequency.get(word)?.size ?? 0) + 1))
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
        else if (multilingual) extra += nameBonus(id, matched)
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
