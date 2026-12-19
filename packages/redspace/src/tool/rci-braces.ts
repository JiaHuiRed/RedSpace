import type { OutlineItem } from "./rci-symbol"

export const braceLanguage = /^\.(?:[ch]|[ch](?:pp|xx|\+\+)|cc|hh|inl|java|cs|go|rs|php|kt|kts|swift|dart)$/i

// Only a fallback for finding candidates. Never send an inferred binding to a language server.
function mask(text: string, ext: string) {
  const blank = (s: string) => s.replace(/[^\n]/g, " ")
  // Preserve UTF-16 offsets and hide delimiters in comments, strings and preprocessor bodies.
  const tokens =
    /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)|"""[\s\S]*?(?:"""|$)|@"(?:[^"]|"")*(?:"|$)|"(?:[^"\\\n]|\\[\s\S])*"|`[^`]*`|'(?:[^'\\\n]|\\.)*'/g
  const clean = text.replace(tokens, blank)
  if (ext === ".rs") return clean.replace(/^\s*#!?\[[^\n]*\]/gm, blank)
  if (ext === ".php") return clean.replace(/<\?php|#[^\n]*/g, blank)
  return clean.replace(/^[ \t]*#(?:[^\n]*\\\n)*[^\n]*/gm, blank)
}

const typeHead =
  /\b(class|struct|interface|enum|namespace|record|union|trait|protocol|object|extension)\s+(?:(?:class|struct)\s+)?([_\p{ID_Start}][\p{ID_Continue}]*)/u
const goHead = /\b(func|type|const|var)\s+(?:\([^()]*\)\s*)?([_\p{ID_Start}][\p{ID_Continue}]*)/u
const rustHead = /\b(fn|struct|enum|mod|trait|type|const|static|union)\s+([_\p{ID_Start}][\p{ID_Continue}]*)/u
const ignored =
  /^(?:if|for|foreach|while|switch|do|return|break|catch|throw|new|try|using|sizeof|static_assert|decltype|alignof|noexcept|requires|assert|else|when|synchronized|base|this)$/
const unscoped = new Set([
  "namespace",
  "class",
  "struct",
  "trait",
  "interface",
  "protocol",
  "enum",
  "record",
  "union",
  "impl",
  "object",
  "extension",
  "mod",
  "type",
])

type Decl = { name: string; kind: string; index: number; owner?: string }
function parse(ext: string, raw: string, parent?: string): Decl | undefined {
  const head = raw
    .replace(/^\s*(?:public|protected|private)\s*:\s*/, (s) => " ".repeat(s.length))
    .replace(/(?:\btemplate\s*<[^;{}]*?>|@[\w.]+(?:\([^()]*\))?|\[[^\]\n]*\])/g, (s) => " ".repeat(s.length))
  const part = (m: RegExpExecArray, kind = m[1]) => ({ name: m[2], kind, index: m.index + m[0].lastIndexOf(m[2]) })
  if (ext === ".go") {
    const m = goHead.exec(head)
    if (!m) return
    const receiver = /\bfunc\s*\(\s*(?:\w+\s+)?\*?(\w+)/.exec(m[0])?.[1]
    return { ...part(m, m[1] === "func" ? "function" : m[1]), owner: receiver }
  }
  if (ext === ".rs") {
    const impl = /\b(impl)(?:<[^>]*>)?\s+(?:[\w:<>]+\s+for\s+)?(\w+)/.exec(head)
    if (impl) return part(impl)
    const m = rustHead.exec(head.replace(/\bconst\s+(?=fn\b)/g, (s) => " ".repeat(s.length)))
    if (m) return part(m, m[1] === "fn" ? "function" : m[1])
    return
  }
  const type = typeHead.exec(head)
  if (
    type &&
    !/[=(]/.test(head.slice(0, type.index)) &&
    !/^[\s*&]+[\w:]+\s*\(/.test(head.slice(type.index + type[0].length))
  )
    return part(type)
  const named = /\b(function|fun|func)\s+&?\s*(?:<[^>]*>\s*)?([_\p{ID_Start}][\p{ID_Continue}]*)/u.exec(head)
  if (named) return part(named, parent ? "method" : "function")
  // Consider only outer parameter lists. Calls in defaults, expressions and constructor initializers are not declarations.
  let depth = 0
  for (const token of head.matchAll(/[()]/g)) {
    if (token[0] === ")") {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth++ !== 0) continue
    const left = head.slice(0, token.index).trimEnd()
    const m = /([_\p{ID_Start}][\p{ID_Continue}]*)(?:\s*<[^<>(){};]+>)?$/u.exec(left)
    if (!m || ignored.test(m[1])) continue
    const before = left.slice(0, m.index).trim()
    const owner = /(\w+)(?:<[^>]*>)?::$/.exec(before)?.[1]
    const ctor = (owner ?? parent) === m[1]
    if (!ctor && !before) continue
    if (
      /[.=]|(?:^|\s)(?:return|throw|new|if|while|for|switch)\b/.test(
        before.replace(/<[^>]*>/g, "").replace(/\b[\w.]+\.[\w.]+/g, "T"),
      )
    )
      continue
    if (!ctor && !/[\s*&>:?\]]/.test(left[m.index - 1] ?? "")) continue
    if (!ctor && /^(?:public|private|protected|internal|static|async)$/.test(before)) continue
    return { name: m[1], kind: ctor ? "constructor" : parent || owner ? "method" : "function", index: m.index, owner }
  }
}

// Split at structural boundaries. Only the last 2 KiB of a declaration is inspected,
// and function bodies are skipped without scanning their content for declarations.
export function braced(ext: string, text: string): OutlineItem[] {
  const clean = mask(text, ext)
  const result: OutlineItem[] = []
  const frames: { item?: OutlineItem; skip: boolean; owner?: string }[] = []
  let cursor = 0,
    line = 1,
    columnStart = 0,
    parens = 0
  const newline = ext === ".go" || ext === ".kt" || ext === ".kts" || ext === ".swift"
  for (const tok of clean.matchAll(/[(){};\n]/g)) {
    const mark = tok[0]
    const i = tok.index
    if (mark === "(") {
      parens++
      continue
    }
    if (mark === ")") {
      parens = Math.max(0, parens - 1)
      continue
    }
    const parent = frames.at(-1)
    // An opening brace inside parentheses never opened a frame (named Dart
    // parameters, C++ defaults, callbacks). Its closing brace must not pop one.
    if (mark === "}" && !parens) {
      const closed = frames.pop()
      if (closed?.item) closed.item.end = line
      cursor = i + 1
    } else if (!parens && (mark !== "\n" || newline)) {
      const start = Math.max(cursor, i - 2048)
      const raw = clean.slice(start, i)
      const decl = !parent?.skip && raw.trim() ? parse(ext, raw, parent?.item?.name) : undefined
      let item: OutlineItem | undefined
      if (decl) {
        const at = start + decl.index
        const lineAt = (p: number) => line - (clean.slice(p, i).match(/\n/g)?.length ?? 0)
        const owner = decl.owner ?? parent?.owner
        item = {
          name: decl.name,
          kind: decl.kind,
          candidate: true,
          start: lineAt(start + raw.search(/\S/)),
          line: lineAt(at),
          column: at - (at >= columnStart ? columnStart : clean.lastIndexOf("\n", at - 1) + 1) + 1,
          end: line,
          ...(owner && { owner }),
        }
        result.push(item)
      }
      if (mark === "{") {
        const owner = item ? [item.owner, item.name].filter(Boolean).join(".").slice(-256) : parent?.owner
        const skip = !!parent?.skip || (!!item && !unscoped.has(item.kind))
        frames.push({ item, skip, owner })
      }
      cursor = i + 1
    }
    if (mark === "\n") {
      line++
      columnStart = i + 1
    }
  }
  if (cursor < clean.length && !frames.at(-1)?.skip) {
    const tail = clean.slice(Math.max(cursor, clean.length - 2048))
    if (tail.trim() && !tail.includes("\n")) {
      const decl = parse(ext, tail)
      if (decl)
        result.push({
          name: decl.name,
          kind: decl.kind,
          candidate: true,
          line,
          start: line,
          end: line,
          column: clean.length - tail.length + decl.index - columnStart + 1,
        })
    }
  }
  return result
}
