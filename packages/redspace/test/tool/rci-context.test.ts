import { describe, expect, test } from "bun:test"
import { concepts, rank, terms } from "../../src/tool/rci-context"

describe("RCI context terms", () => {
  test("extracts Chinese words, English keywords and literal identifiers", () => {
    expect(terms("请查找recordMcpCall() 的重试策略，以及 `mcp_client`，where is the timeout? TIMEOUT")).toEqual([
      "recordMcpCall",
      "mcp_client",
      "重试",
      "策略",
      "timeout",
    ])
    expect(terms("Where is recordMcpCall? recordMcpCall().$retry")).toEqual(["recordMcpCall", "$retry"])
    expect(terms("please show the ... , ，。")).toEqual([])
  })

  test("caps unique terms at twelve and keeps an identifier after long prose", () => {
    const words = terms("alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi recordMcpCall")
    expect(words).toHaveLength(12)
    expect(words).toContain("recordMcpCall")
  })
})

describe("RCI context ranking", () => {
  test("distinct terms beat repeats; a matching definition beats mentions", () => {
    const hits = [
      { file: "a.ts", line: 1, text: "retry(retry(retry()))" },
      { file: "b.ts", line: 1, text: "retry(request)" },
      { file: "c.ts", line: 1, text: "export async function retry(request: Request) {" },
      { file: "d.ts", line: 1, text: "const result = retry(request)" },
      { file: "e.ts", line: 1, text: "// function retry(request: Request)" },
      { file: "f.ts", line: 1, text: "unrelated" },
    ]
    expect(rank(terms("retry Retry request"), hits)).toEqual([hits[2], hits[1], hits[3], hits[4], hits[0]])
    expect(hits[0].file).toBe("a.ts")
  })

  test("recognizes Python and inline-script declarations and TSX methods", () => {
    const hits = [
      { file: "a.py", line: 1, text: "result = route()" },
      { file: "b.py", line: 1, text: "async def route():" },
      { file: "c.html", line: 1, text: "<script>function route() {" },
      { file: "d.tsx", line: 1, text: "  private route(): JSX.Element {" },
    ]
    expect(rank(["route"], hits)).toEqual([hits[1], hits[2], hits[3], hits[0]])
  })

  test("keeps the strongest nearby anchor and diversifies the remaining snippets", () => {
    const hits = [
      { file: "a.ts", line: 4, text: "retry()" },
      { file: "a.ts", line: 7, text: "function retry() {" },
      { file: "a.ts", line: 30, text: "function retry() {" },
      { file: "a.ts", line: 7, text: "function retry() {" },
      { file: "b.ts", line: 7, text: "function retry() {" },
    ]
    expect(rank(["retry"], hits)).toEqual([hits[1], hits[4], hits[2]])
  })

  test("ranks source above test and documentation lines, and calls above mentions", () => {
    const hits = [
      { file: "docs/guide.md", line: 1, text: "recordMcpCall()" },
      { file: "test/use.test.ts", line: 1, text: "recordMcpCall()" },
      { file: "src/mention.ts", line: 1, text: "const value = recordMcpCall" },
      { file: "src/call.ts", line: 1, text: "recordMcpCall()" },
    ]
    expect(rank(["recordMcpCall"], hits).map((hit) => hit.file)).toEqual([
      "src/call.ts",
      "src/mention.ts",
      "test/use.test.ts",
      "docs/guide.md",
    ])
  })

  test("matches Chinese text and handles empty inputs", () => {
    const hits = [
      { file: "a.ts", line: 1, text: "// 重试" },
      { file: "b.ts", line: 1, text: "// 重试策略" },
    ]
    expect(rank(terms("重试策略"), hits)).toEqual([hits[1], hits[0]])
    expect(rank([], hits)).toEqual([])
    expect(rank(["retry"], [])).toEqual([])
  })
})

test("GDScript declarations outrank otherwise identical usage hits", () => {
  for (const text of ["static func find_slot():", "signal find_slot()", "@export var find_slot: int"]) {
    const hits = [
      { file: "a.gd", line: 1, text: "find_slot()" },
      { file: "z.gd", line: 1, text },
    ]
    expect(rank(["find_slot"], hits)[0].file).toBe("z.gd")
  }
})

test("explicit test intent promotes tests and a compound identifier beats noisy prose", () => {
  const hits = [
    { file: "src/store.go", line: 1, text: "func saveRow() {}" },
    { file: "src/store_test.go", line: 1, text: "saveRow()" },
  ]
  expect(rank(["saveRow", "测试"], hits)[0].file).toContain("_test.go")
  expect(rank(["saveRow"], hits)[0].file).toBe("src/store.go")
  const cases = [
    { file: "a.md", line: 2, text: "// Cache the route result now" },
    { file: "z.ts", line: 4, text: "export function loadCache() {" },
  ]
  expect(rank(["loadCache", "cache", "route", "result"], cases)[0].file).toBe("z.ts")
})

test("task keywords favor segmented names, including acronyms and nested generics, over repeated calls", () => {
  for (const [query, name, text] of [
    ["handle pending jobs", "handlePendingJobs", "fn handlePendingJobs() {"],
    ["sync inventory", "sync_inventory", "static void sync_inventory(const char *key) {"],
    ["transformItems request", "transformItems", "pub fn transformItems<T: AsRef<Path>>(args: T) {"],
  ]) {
    const rows = [
      { file: "a.rs", line: 1, text: "return " + name + "(request);" },
      { file: "z.rs", line: 1, text },
    ]
    expect(rank(terms(query), rows)[0].file).toBe("z.rs")
  }
})

test("uses a few Chinese search hints without displacing technical names or broadening explicit symbols", () => {
  const expand = (q: string) => concepts(q, terms(q))
  const plain = expand("缓存的历史消息")
  expect(plain).toContain("历史")
  expect(plain).toContain("cache")
  expect(plain).toContain("history")
  expect(plain).not.toContain("message")
  expect(expand("字符串转义")).toContain("string")
  expect(expand("字符串转义")).not.toContain("char")
  expect(expand("LSP 诊断去重")).toContain("diagnostic")
  for (const id of ["readFrame", "QueryResult", "parse_path", "Mount"]) {
    const query = id + " 解析响应路径"
    expect(expand(query)).toEqual(terms(query))
  }
  expect(expand("缓存、消息、队列、工具、参数、查询、诊断、序列化、重试、文件、路径、时间")).toHaveLength(12)
})

test("ranks multiple relevant path components ahead of unrelated source ties", () => {
  const rows = [
    { file: "src/a.ts", line: 1, text: "export const preview = partial(output)" },
    { file: "src/checkout/output.ts", line: 2, text: "export const preview = partial(output)" },
    { file: "src/shell/output.ts", line: 3, text: "export const preview = partial(output)" },
  ]
  expect(rank(terms("shell partial output preview"), rows)[0]).toBe(rows[2])
  const route = { file: "src/router.ts", line: 4, text: "export function dispatch() {}" }
  const query = "路由 dispatch"
  const found = rank(concepts(query, terms(query)), [{ ...route, file: "src/alerts.ts" }, route])
  expect(found[0]).toBe(route)
})

test("prefers an exact exported declaration over a local capture of the same name", () => {
  const local = { file: "a.ts", line: 1, text: "const capture = snapshot()" }
  const global = { file: "b.ts", line: 1, text: "export function capture(context) {" }
  expect(rank(["capture"], [local, global])[0]).toEqual(global)
})

test("a matching compound identifier favors its module across path styles", () => {
  for (const id of ["refreshCache", "refresh_cache"]) {
    const common = { file: "a.ts", line: 1, text: `${id}()` }
    const owner = { file: "src\\data\\refresh-cache.ts", line: 1, text: common.text }
    expect(rank([id, "key"], [common, owner])[0]).toBe(owner)
  }
})

test("Lua module functions and receiver methods outrank calls and comments", () => {
  for (const owner of ["module.", "obj.methods:", ""]) {
    const def = { file: "z.lua", line: 3, text: "function " + owner + "read_frame(input)" }
    const call = { file: "a.lua", line: 7, text: "return input:read_frame(input)" }
    const comment = { file: "a.lua", line: 20, text: "-- function read_frame(input)" }
    for (const query of ["read_frame", "read frame input"]) {
      expect(rank(terms(query), [call, comment, def])[0]).toEqual(def)
    }
  }
})
