import path from "node:path"
import { braceLanguage, braced } from "./rci-braces"
import type { SgNode } from "@ast-grep/napi"
import { Parser } from "htmlparser2"

type Symbol = OutlineItem
export type OutlineItem = {
  owner?: string
  name: string
  start: number
  end: number
  endColumn?: number
  kind: string
  line: number
  column: number
  candidate?: boolean
}

export function* withOwners<T extends OutlineItem>(items: T[], owner?: string) {
  const parents: { end: number; endColumn?: number; owner: string }[] = []
  // A GDScript class_name owns top-level members regardless of indentation.
  const script = owner ? items.find((item) => item.kind === "class_name")?.name : undefined
  for (const entry of items.sort((a, b) => a.line - b.line || a.column - b.column)) {
    while (parents.length) {
      const last = parents.at(-1)!
      if (last.end > entry.line || (last.end === entry.line && (last.endColumn ?? Infinity) >= entry.column)) break
      parents.pop()
    }
    const parent = entry.owner ?? parents.at(-1)?.owner ?? (entry.kind === "class_name" ? undefined : script)
    if (
      (entry.end > entry.line || entry.endColumn !== undefined) &&
      /^(class|struct|interface|namespace|type|function|method|module|enum|trait)$/.test(entry.kind)
    ) {
      parents.push({
        end: entry.end,
        endColumn: entry.endColumn,
        owner: [parent, entry.name].filter(Boolean).join(".").slice(-256),
      })
    }
    if (owner && parent !== owner && !parent?.endsWith("." + owner)) continue
    yield { entry, parent }
  }
}

type Script = "ts" | "tsx" | "js"

const scripts: Record<string, Script | undefined> = {
  ".ts": "ts",
  ".mts": "ts",
  ".cts": "ts",
  ".tsx": "tsx",
  ".js": "js",
  ".mjs": "js",
  ".cjs": "js",
  ".jsx": "js",
}

const scriptType =
  /^(?:module|(?:text|application)\/(?:x-)?(?:javascript|ecmascript)(?:1\.[0-5])?|text\/(?:jscript|livescript))$/

export async function symbols(file: string, source: string): Promise<Symbol[]> {
  const ext = path.extname(file).toLowerCase()
  const text = source.replace(/\r\n?/g, "\n")
  const script = scripts[ext]
  if (script) return scriptSymbols(script, text)
  if ([".html", ".htm", ".xhtml", ".vue", ".svelte"].includes(ext)) {
    const blocks: { lang: Script; text: string; offset: number; column: number }[] = []
    const newline = /\n/g
    let next = newline.exec(text)
    let offset = 0
    let lineStart = 0
    let start: number | undefined
    let syntax: Script = "js"
    const parser = new Parser({
      onopentag(name, attrs) {
        if (name !== "script" || Object.hasOwn(attrs, "src")) return
        const type = (attrs.type ?? (attrs.language ? `text/${attrs.language}` : "")).trim().toLowerCase()
        syntax = attrs.lang === "ts" ? "ts" : attrs.lang === "tsx" ? "tsx" : "js"
        if (!type || scriptType.test(type)) start = parser.endIndex + 1
      },
      onclosetag(name) {
        if (name !== "script" || start === undefined) return
        while (next && next.index < start) {
          offset++
          lineStart = next.index + 1
          next = newline.exec(text)
        }
        blocks.push({ lang: syntax, text: text.slice(start, parser.startIndex), offset, column: start - lineStart })
        start = undefined
      },
    })
    parser.end(text)
    return (
      await Promise.all(blocks.map((block) => scriptSymbols(block.lang, block.text, block.offset, block.column)))
    ).flat()
  }
  if (ext === ".py" || ext === ".pyi" || ext === ".pyw") return indentedCandidates(text, false)
  if (ext === ".gd") return indentedCandidates(text, true)
  if (braceLanguage.test(ext)) return braced(ext, text)
  return candidates(ext, text)
}

const declarations: Record<string, string | undefined> = {
  function_declaration: "function",
  generator_function_declaration: "function",
  function_signature: "function",
  method_definition: "method",
  method_signature: "method",
  abstract_method_signature: "method",
  class_declaration: "class",
  abstract_class_declaration: "class",
  interface_declaration: "interface",
  type_alias_declaration: "type",
  enum_declaration: "enum",
  enum_assignment: "member",
  internal_module: "namespace",
  module: "namespace",
  property_signature: "property",
}

const scriptKinds = [
  ...Object.keys(declarations),
  "variable_declarator",
  "public_field_definition",
  "field_definition",
  "pair",
  "assignment_expression",
]

function callable(node: SgNode | null): string | undefined {
  if (!node) return
  const tag = node.kind()
  if (tag === "arrow_function" || tag === "function_expression" || tag === "generator_function") return "function"
  if (tag === "class") return "class"
  if (tag === "parenthesized_expression" || tag === "as_expression" || tag === "satisfies_expression")
    return callable(node.children().find((child) => child.isNamed() && child.kind() !== "comment") ?? null)
}

async function scriptSymbols(lang: Script, source: string, offset = 0, firstColumn = 0): Promise<Symbol[]> {
  try {
    // The native addon is optional in compiled distributions; do not load it at startup.
    const { parse, Lang, kind: kindId } = await import("@ast-grep/napi")
    const syntax = lang === "ts" ? Lang.TypeScript : lang === "tsx" ? Lang.Tsx : Lang.JavaScript
    const output: Symbol[] = []
    // Match inside the native parser. Crossing into JS for every child dominates large files.
    const any = scriptKinds.filter((tag) => kindId(syntax, tag) !== 0).map((kind) => ({ kind }))
    const root: SgNode = parse(syntax, source).root()
    const nodes = root.findAll({ rule: { all: [{ any }, { not: { inside: { kind: "ERROR", stopBy: "end" } } }] } })
    for (const node of nodes) {
      const tag = node.kind()
      if (typeof tag !== "string") continue
      let kind = declarations[tag]
      let name = node.field("name")
      let span = node
      if (tag === "variable_declarator") {
        kind = callable(node.field("value")) ?? "variable"
        if (name?.kind() !== "identifier") continue
        if (!node.prev() && !node.next()) span = node.parent() ?? node
      }
      if (tag === "public_field_definition" || tag === "field_definition") {
        name ??= node.field("property")
        kind = callable(node.field("value")) ?? "property"
      }
      if (tag === "pair") {
        name = node.field("key")
        kind = callable(node.field("value"))
      }
      if (tag === "assignment_expression") {
        const left = node.field("left")
        if (left?.kind() !== "member_expression") continue
        name = left.field("property")
        kind = callable(node.field("right"))
      }
      if (!name || !kind) continue
      const raw = name.text()
      if (!raw) continue
      for (let parent = span.parent(); parent; parent = parent.parent()) {
        if (parent.kind() !== "ambient_declaration" && parent.kind() !== "export_statement") break
        span = parent
      }
      const range = span.range()
      const start = offset + range.start.line + 1
      const end = offset + range.end.line + (range.end.column === 0 ? 0 : 1)
      const quoted = name.kind() === "string"
      const pos = name.range().start
      output.push({
        name: quoted ? raw.slice(1, -1) : raw,
        kind,
        start,
        end: Math.max(start, end),
        endColumn: range.end.column ? (range.end.line === 0 ? firstColumn : 0) + range.end.column : undefined,
        line: offset + pos.line + 1,
        column: (pos.line === 0 ? firstColumn : 0) + pos.column + (quoted ? 2 : 1),
      })
    }
    return output
  } catch {
    return candidates(".ts", source, offset, firstColumn)
  }
}

const python = /^(?:async\s+)?(def|class)\s+([_\p{ID_Start}][\p{ID_Continue}]*)(?=\s*(?:[(:]|\[|$))/u
const gd =
  /^(?:@\w+(?:\s*\([^()]*\))?\s+)*(?:static\s+)?(class_name|class|func|signal|enum|var|const)\s+([_\p{ID_Start}][\p{ID_Continue}]*)/u

// Preserve UTF-16 positions up to a line comment, including multiline strings.
export function indentedCode(source: string) {
  return source.replace(
    /#[^\n]*|("""|''')(?:(?!\1)[^\\]|\\[\s\S])*(?:\1|\\?$)|"(?:\\[\s\S]|[^"\\\n])*"|'(?:\\[\s\S]|[^'\\\n])*'/g,
    (token) => (token.startsWith("#") ? "" : "_" + token.slice(1).replace(/[^\n]/g, "\0")),
  )
}

function indentedCandidates(source: string, godot: boolean): Symbol[] {
  const text = indentedCode(source)
  const output: Symbol[] = []
  const open: { indent: number; symbol: Symbol }[] = []
  let previous = 0
  let depth = 0
  let continuation = false
  for (const [i, row] of text.split("\n").entries()) {
    const code = row.trimStart()
    if (!code) continue
    if (depth === 0 && !continuation && !code.startsWith("\0")) {
      const indent = row.slice(0, row.length - code.length).replace(/\t/g, "        ").length
      while (open.length && open[open.length - 1].indent >= indent) open.pop()!.symbol.end = previous
      const match = (godot ? gd : python).exec(code)
      // In GDScript local variables and constants belong to the function body, not the class outline.
      if (match && (!godot || !open.length || open[open.length - 1].symbol.kind === "class")) {
        const symbol = {
          name: match[2],
          kind: match[1] === "def" || match[1] === "func" ? "function" : match[1],
          line: i + 1,
          column: row.length - code.length + match[0].length - match[2].length + 1,
          start: i + 1,
          end: i + 1,
          candidate: true,
        }
        output.push(symbol)
        open.push({ indent, symbol })
      }
    }
    for (const token of code.matchAll(/[()[\]{}]/g)) {
      depth = Math.max(0, depth + ("([{".includes(token[0]) ? 1 : -1))
    }
    continuation = code.trimEnd().endsWith("\\")
    previous = i + 1
  }
  for (const entry of open) entry.symbol.end = previous
  return output
}

export const luaFunction = /^\s*(?:local\s+)?(function)\s+(?:[\w]+[.:])*([_\w]+)/

const patterns: Record<string, RegExp | undefined> = {
  ".ts":
    /^\s*(?:(?:export|default|declare|abstract|async)\s+)*(function|class|interface|enum|type|const|let|var)\s+([$A-Z_a-z][$\w]*)/,
  ".lua": luaFunction,
  ".sql":
    /^\s*create\s+(?:or\s+replace\s+)?(?:temporary\s+|unique\s+)?(table|view|function|procedure|index|trigger|type)\s+(?:if\s+not\s+exists\s+)?(?:[\w"]+\.)?["`\[]?([_\w]+)/i,
  ".rb": /^\s*(def|class|module)\s+(?:self\.)?([\w:]+[!?=]?)/,
  ".sh": /^\s*(?:(function)\s+)?([A-Z_a-z]\w*)(?=\s*\(\s*\))/,
  ".ps1": /^\s*(function|filter|class|enum)\s+([\w:-]+)/i,
}

function candidates(ext: string, source: string, offset = 0, firstColumn = 0): Symbol[] {
  const pattern = patterns[ext]
  if (!pattern) return []
  return source.split("\n").flatMap((line, i) => {
    const match = pattern.exec(line)
    if (!match) return []
    const kind = match[1]?.toLowerCase()
    const n = offset + i + 1
    return [
      {
        name: match[2],
        line: n,
        column: (i === 0 ? firstColumn : 0) + match[0].length - match[2].length + 1,
        start: n,
        end: n,
        kind: !kind || ["func", "fn", "def"].includes(kind) ? "function" : kind,
        candidate: true,
      },
    ]
  })
}
