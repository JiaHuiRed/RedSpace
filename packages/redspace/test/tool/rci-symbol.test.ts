import { expect, test } from "bun:test"
import { symbols } from "@/tool/rci-symbol"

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
    { name: "Model", kind: "interface", start: 2, end: 4 },
    { name: "load", kind: "method", start: 3, end: 3 },
    { name: "Name", kind: "type", start: 5, end: 5 },
    { name: "A", kind: "namespace", start: 6, end: 10 },
    { name: "load", kind: "function", start: 7, end: 9 },
    { name: "B", kind: "class", start: 11, end: 13 },
    { name: "load", kind: "method", start: 12, end: 12 },
    { name: "make", kind: "function", start: 14, end: 16 },
  ])
})

test("recognizes TSX, JSX in .js and CommonJS functions", async () => {
  expect(await symbols("Widget.tsx", "export const Widget = (p: Props) => (\n  <span>{p.title}</span>\n)\n")).toEqual([
    { name: "Widget", kind: "function", start: 1, end: 3 },
  ])
  expect(await symbols("view.js", "const View = () => <main />;\nexports.render = function () {};\n")).toEqual([
    { name: "View", kind: "function", start: 1, end: 1 },
    { name: "render", kind: "function", start: 2, end: 2 },
  ])
  expect(await symbols("view.mjs", "const first = 1,\n  second = () => 2\n")).toEqual([
    { name: "first", kind: "variable", start: 1, end: 1 },
    { name: "second", kind: "function", start: 2, end: 2 },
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
    { name: "first", kind: "function", start: 5, end: 7 },
    { name: "second", kind: "function", start: 9, end: 9 },
    { name: "third", kind: "function", start: 11, end: 11 },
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
    { name: "Server", kind: "class", start: 5, end: 12, candidate: true },
    { name: "load", kind: "function", start: 6, end: 11, candidate: true },
    { name: "save", kind: "function", start: 12, end: 12, candidate: true },
    { name: "main", kind: "function", start: 14, end: 14, candidate: true },
  ])
})

test("labels other-language hits as candidates and returns no symbols for plain text", async () => {
  expect(await symbols("server.go", "// func Fake() {}\nfunc (s Server) Run() {}\n")).toEqual([
    { name: "Run", kind: "function", start: 2, end: 2, candidate: true },
  ])
  expect(await symbols("main.rs", "pub(crate) async fn run() {}\n")).toEqual([
    { name: "run", kind: "function", start: 1, end: 1, candidate: true },
  ])
  expect(await symbols("readme.txt", "def demo(): pass")).toEqual([])
  expect(await symbols("empty.ts", "// function demo() {}")).toEqual([])
})
