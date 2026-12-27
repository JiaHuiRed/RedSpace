import { expect, test } from "bun:test"
import { symbols } from "@/tool/rci-symbol"
import { SymbolIndex } from "@/tool/rci-index"

test("an authorized source revision reuses only syntax, without retaining semantic overlays or stale edits", async () => {
  let parsed = 0
  const parse = (file: string, source: string) => {
    parsed++
    return symbols(file, source)
  }
  const index = new SymbolIndex(parse)
  const signal = new AbortController().signal
  const text = "func draw():\n  pass"
  const hit = await index.read("hero.gd", text, signal)
  hit[0].name = "serverOnly"
  hit.pop()
  expect((await index.read("hero.gd", text, signal))[0].name).toBe("draw")
  expect(parsed).toBe(1)
  expect((await index.read("hero.gd", text.replace("draw", "jump"), signal))[0].name).toBe("jump")
  await index.read("other.gd", text, signal)
  await new SymbolIndex(parse).read("hero.gd", text, signal)
  expect(parsed).toBe(4)
  const small = new SymbolIndex(parse, 8)
  await small.read("hero.gd", text, signal)
  await small.read("hero.gd", text, signal)
  expect(parsed).toBe(6)
  const ctrl = new AbortController()
  const cancelled = index.read("cancelled.gd", text, ctrl.signal)
  ctrl.abort()
  await expect(cancelled).rejects.toThrow()
  await index.read("cancelled.gd", text, signal)
  expect(parsed).toBe(8)
})

test("extracts TS declarations and keeps same-name definitions separate", async () => {
  const source = [
    "// function hidden() {}",
    "export interface Model {",
    "  load(): void",
    "}",
    "export type Name = string",
    "export namespace A {",
    "  export function load() {",
    "    return '}';",
    "  }",
    "}",
    "export class B {",
    "  load() {}",
    "}",
    "export const make = () => {",
    "  return new B()",
    "}",
    "",
  ].join("\r\n")
  expect(await symbols("Model.TS", source)).toEqual([
    { name: "Model", kind: "interface", start: 2, end: 4, endColumn: 1, line: 2, column: 18 },
    { name: "load", kind: "method", start: 3, end: 3, endColumn: 14, line: 3, column: 3 },
    { name: "Name", kind: "type", start: 5, end: 5, endColumn: 25, line: 5, column: 13 },
    { name: "A", kind: "namespace", start: 6, end: 10, endColumn: 1, line: 6, column: 18 },
    { name: "load", kind: "function", start: 7, end: 9, endColumn: 3, line: 7, column: 19 },
    { name: "B", kind: "class", start: 11, end: 13, endColumn: 1, line: 11, column: 14 },
    { name: "load", kind: "method", start: 12, end: 12, endColumn: 11, line: 12, column: 3 },
    { name: "make", kind: "function", start: 14, end: 16, endColumn: 1, line: 14, column: 14 },
  ])
})

test("recognizes TSX, JSX in .js and CommonJS functions", async () => {
  expect(await symbols("Widget.tsx", "export const Widget = (p: Props) => (\n  <span>{p.title}</span>\n)\n")).toEqual([
    { name: "Widget", kind: "function", start: 1, end: 3, endColumn: 1, line: 1, column: 14 },
  ])
  expect(await symbols("view.js", "const View = () => <main />;\nexports.render = function () {};\n")).toEqual([
    { name: "View", kind: "function", start: 1, end: 1, endColumn: 27, line: 1, column: 7 },
    { name: "render", kind: "function", start: 2, end: 2, endColumn: 31, line: 2, column: 9 },
  ])
  expect(await symbols("view.mjs", "const first = 1,\n  second = () => 2\n")).toEqual([
    { name: "first", kind: "variable", start: 1, end: 1, endColumn: 15, line: 1, column: 7 },
    { name: "second", kind: "function", start: 2, end: 2, endColumn: 18, line: 2, column: 3 },
  ])
})

test("maps inline scripts back to HTML lines and skips non-JS and external scripts", async () => {
  const source = [
    "<!-- <script>function commented() {}</script> -->",
    '<script type="application/json">function data() {}</script>',
    '<script src="">function external() {}</script>',
    '<div data-demo="<script>function attr() {}</script>">😀</div>',
    '<SCRIPT type="module">function first() {',
    "  return 1",
    "}</SCRIPT>",
    '<script defer data-demo=">">',
    "  const second = () => {}",
    "</script>",
    "<script>function third() {}</script>",
  ].join("\r\n")
  expect(await symbols("sample.html", source)).toEqual([
    { name: "first", kind: "function", start: 5, end: 7, endColumn: 1, line: 5, column: 32 },
    { name: "second", kind: "function", start: 9, end: 9, endColumn: 25, line: 9, column: 9 },
    { name: "third", kind: "function", start: 11, end: 11, endColumn: 27, line: 11, column: 18 },
  ])
})

test("Python candidates follow indentation and ignore comments and quoted declarations", async () => {
  const source = [
    'guide = """',
    "def fake(): pass",
    '"""',
    "# def commented(): pass",
    "class Server:",
    "    async def load(",
    "        self, value: str = '# not a comment',",
    "    ):",
    '        """Never loads.',
    "def also_fake(): pass",
    '        """',
    "    def save(self): return self",
    "",
    "def main(): pass",
    "",
  ].join("\n")
  expect(await symbols("server.py", source)).toEqual([
    { name: "Server", kind: "class", start: 5, end: 12, line: 5, column: 7, candidate: true },
    { name: "load", kind: "function", start: 6, end: 11, line: 6, column: 15, candidate: true },
    { name: "save", kind: "function", start: 12, end: 12, line: 12, column: 9, candidate: true },
    { name: "main", kind: "function", start: 14, end: 14, line: 14, column: 5, candidate: true },
  ])
})

test("labels other-language hits as candidates and returns no symbols for plain text", async () => {
  expect(await symbols("server.go", "// func Fake() {}\nfunc (s Server) Run() {}\n")).toEqual([
    { name: "Run", owner: "Server", kind: "function", start: 2, end: 2, line: 2, column: 17, candidate: true },
  ])
  expect(await symbols("main.rs", "pub(crate) async fn run() {}\n")).toEqual([
    { name: "run", kind: "function", start: 1, end: 1, line: 1, column: 21, candidate: true },
  ])
  expect(await symbols("readme.txt", "def demo(): pass")).toEqual([])
  expect(await symbols("empty.ts", "// function demo() {}")).toEqual([])
})

test("anchors point at the identifier, independent of spans, Unicode prefixes and inline script offsets", async () => {
  const source = [
    "export",
    "  /*星😀*/ function 计算() {}",
    'const api = { "load": () => 1 }',
  ].join("\r\n")
  const html = "😀<script>const 开始 = 1</script><script>function again() {}</script>"
  for (const [file, text, names] of [
    ["a.ts", source, ["计算", "api", "load"]],
    ["b.html", html, ["开始", "again"]],
  ] as const) {
    const items = await symbols(file, text)
    expect(items.map((item) => item.name)).toEqual([...names])
    for (const item of items) {
      const line = text.split("\r\n")[item.line - 1]
      expect(line.slice(item.column - 1, item.column - 1 + item.name.length)).toBe(item.name)
    }
  }
})

test("points Shell anchors at the name even with short names, indentation and spaced parentheses", async () => {
  const lines = [
    "total() { echo 2; }",
    "x() { :; }",
    "  function sum ( ) { :; }",
    "\tgo  (  ) { :; }",
    "function f() { :; }",
    "plain argument",
    "# fake() { :; }",
  ]
  const items = await symbols("tasks.sh", lines.join("\r\n"))
  expect(items.map((item) => [item.name, item.column])).toEqual([
    ["total", 1],
    ["x", 1],
    ["sum", 12],
    ["go", 2],
    ["f", 10],
  ])
  for (const item of items) {
    expect(item.candidate).toBe(true)
    expect(lines[item.line - 1].slice(item.column - 1, item.column - 1 + item.name.length)).toBe(item.name)
  }
})

test("GDScript outlines include member declarations and omit strings, comments and locals", async () => {
  const source = [
    "class_name Team",
    "extends Node",
    "signal changed(slot: int)",
    "enum Mode { FOLLOW, WAIT }",
    '@export_enum("甲😀", "乙") var style: int',
    '@onready var sprite := $"Sprite"',
    "const MAX_LEVEL := 120",
    "class Slot:",
    "\tvar stored: int",
    "\tstatic func 选中(",
    "\t\tindex: int,",
    "\t) -> int:",
    "\t\tvar local := 1",
    "\t\treturn index + local",
    "# func ignored():",
    'const NOTE := """',
    "func hidden():",
    '"""',
    "func _ready(): pass",
  ].join("\r\n")
  const items = await symbols("Team.GD", source)
  expect(items.map((item) => item.name)).toEqual([
    "Team", "changed", "Mode", "style", "sprite", "MAX_LEVEL", "Slot", "stored", "选中", "NOTE", "_ready",
  ])
  expect(items.find((item) => item.name === "选中")).toMatchObject({ start: 10, end: 14, kind: "function" })
  for (const item of items) {
    expect(item.candidate).toBe(true)
    const row = source.split("\r\n")[item.line - 1]
    expect(row.slice(item.column - 1, item.column - 1 + item.name.length)).toBe(item.name)
  }
})
