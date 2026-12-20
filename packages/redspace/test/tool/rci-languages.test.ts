import { expect, test } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Effect, Exit, Layer } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Ripgrep } from "@/file/ripgrep"
import { MessageID, SessionID } from "@/session/schema"
import { CodeSymbolTool } from "@/tool/rci"
import { symbols } from "@/tool/rci-symbol"
import { Truncate } from "@/tool/truncate"
import type * as Tool from "@/tool/tool"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    AppFileSystem.defaultLayer,
    Ripgrep.defaultLayer,
    Truncate.defaultLayer,
    Agent.defaultLayer,
  ),
)

const ctx = {
  sessionID: SessionID.make("ses_rci"),
  messageID: MessageID.make("msg_rci"),
  agent: "build",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
} satisfies Tool.Context

const cases = [
  [
    "java",
    "interface Api { int load(int x); }\nclass Impl implements Api {\n @Override public int load(int x) { return 1; }\n}",
    "load",
    2,
  ],
  [
    "cs",
    "public partial class Db {\n public Db() {}\n public Task<T> load<T>(T key) => mapper.Read(key);\n}",
    "load",
    1,
  ],
  ["h", "int load(const char* path);\n#define FAKE(x) load(x)\n", "load", 1],
  ["c", '/* void load() {} */\nstatic const char *\nload(int x)\n{\n return "load() }";\n}', "load", 1],
  [
    "cpp",
    "template<class T> struct Box { T load() const; };\ntemplate<class T> T Box<T>::load() const { return T(); }",
    "load",
    2,
  ],
  ["go", "package p\ntype S struct{}\nfunc (s *S) load() int {\n return 1\n}", "load", 1],
  ["rs", "impl Db {\n pub(crate) async fn load<T>(&self) -> T { todo!() }\n}", "load", 1],
  ["php", "<?php\nclass Db { public function load($a) { return $a; } }", "load", 1],
  ["kt", "class Db {\n override fun load(k: String): Int = 1\n}", "load", 1],
  ["swift", "struct Db {\n public func load(_ v: Int) -> Int { v }\n}", "load", 1],
  ["dart", "class Db { Future<int> load(String id) async { return 1; } }", "load", 1],
  ["lua", "-- function load() end\nlocal function load(x) return x end", "load", 1],
  [
    "sql",
    "-- create table load(id int);\nCREATE OR REPLACE FUNCTION public.load(x int) RETURNS int AS 'select 1';",
    "load",
    1,
  ],
  ["vue", "<template>😀</template><script lang='ts' setup>function load(k: string) {return k}</script>", "load", 1],
  ["svelte", '<script lang="ts">export function load(k:number){return k}</script>', "load", 1],
  ["rb", "class Db\n  def self.load(x)\n    x\n  end\nend", "load", 1],
  ["ps1", "function Get-ItemX { return 1 }", "Get-ItemX", 1],
  ["sh", "function load () { echo ready; }", "load", 1],
  ["py", "class Db:\n    def load(self):\n        return 1", "load", 1],
  ["gd", "class_name Db\nfunc load(): pass", "load", 1],
  ...["js", "jsx", "ts", "tsx", "html"].map(
    (ext) =>
      [ext, ext === "html" ? "<script>function load(){}</script>" : "export function load() {}", "load", 1] as const,
  ),
] as const

for (const [ext, text, name, count] of cases) {
  test("live declarations and UTF-16 anchors in ." + ext, async () => {
    for (const prefix of ["", "\r\n\r\n"]) {
      const src = prefix + text
      const items = (await symbols("example." + ext, src)).filter((x) => x.name === name)
      expect(items).toHaveLength(count)
      for (const item of items) {
        const row = src.split(/\r?\n/)[item.line - 1]
        expect(row.slice(item.column - 1, item.column - 1 + name.length)).toBe(name)
      }
    }
  })
}

test("C-family signatures carry scope and ignore literals, calls, parameters and preprocessor continuations", async () => {
  const src = [
    "#define DUP(x) \\",
    "    int phantom(int x)",
    "namespace N {",
    "class Box {",
    "public:",
    "  Box() : value(1) {}",
    "  int load(",
    "      int arg) const {",
    "    // void fake() {}",
    "    if (test()) { return other(); }",
    "    return 1;",
    "  }",
    "};",
    "}",
  ].join("\n")
  const results = await symbols("p.hpp", src)
  expect(results.map((x) => x.name)).toEqual(["N", "Box", "Box", "load"])
  expect(results.at(-1)).toMatchObject({ start: 7, end: 12, column: 7, owner: "N.Box", candidate: true })
})

test("braces inside parameter lists preserve the signature, body and following owner", async () => {
  const dart = [
    "class Store {",
    "  String render(",
    "    int n, {required String suffix, Set<int> ids = const {1, 2}}",
    "  ) => suffix;",
    "  void reset() {",
    "    run(() { flush(); });",
    "  }",
    "  int total() => 0;",
    "}",
    "String format(int n, {required String unit}) => unit;",
  ].join("\r\n")
  const declarations = await symbols("store.dart", dart)
  expect(declarations.map((entry) => entry.name)).toEqual(["Store", "render", "reset", "total", "format"])
  expect(declarations[0].end).toBe(9)
  expect(declarations[1]).toMatchObject({ owner: "Store", line: 2, column: 10, end: 4 })
  expect(declarations[2]).toMatchObject({ owner: "Store", end: 7 })
  expect(declarations[3].owner).toBe("Store")
  expect(declarations[4].owner).toBeUndefined()
  const cpp = await symbols("box.hpp", "struct Box { void draw(Point p = {0, 0}); int size() const; };")
  expect(cpp.map(({ name, owner }) => [name, owner])).toEqual([
    ["Box", undefined],
    ["draw", "Box"],
    ["size", "Box"],
  ])
})

test("a PHP call after a nested callback remains inside the enclosing method", async () => {
  const declarations = await symbols(
    "builder.php",
    [
      "<?php class Builder {",
      "  public function prepare() {",
      "    each(function ($item) { if ($item) { consume($item); } });",
      "    $this->configure();",
      "  }",
      "  private function configure() {}",
      "}",
    ].join("\n"),
  )
  expect(declarations.map((entry) => entry.name)).toEqual(["Builder", "prepare", "configure"])
  expect(declarations[1]).toMatchObject({ line: 2, end: 5 })
  expect(declarations[2]).toMatchObject({ owner: "Builder", line: 6 })
})

test("malformed or very long input stays bounded", async () => {
  const source = "/*" + "a".repeat(300_000) + "\nint fake(){}\n"
  expect(await symbols("a.cpp", source)).toEqual([])
})

it.instance(
  "each language honors read refusal, scope, duplicate files and live edits without a language server",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const tool = yield* (yield* CodeSymbolTool).init()
      for (const [ext, source, name, count] of cases) {
        const file = ext + "/first/source." + ext
        const args = { name, scope: ext }
        const listing = yield* tool.execute(args, ctx)
        expect(listing.metadata).toMatchObject({ matches: 2 * count })
        const before = yield* tool.execute({ ...args, file, semantic: true }, ctx)
        expect(before.output).toContain("No verified LSP")
        expect(before.metadata).toMatchObject({ matches: count })
        const denied = yield* tool
          .execute({ ...args, file }, { ...ctx, ask: () => Effect.die(new Error("refused")) })
          .pipe(Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
        yield* Effect.promise(() => fs.writeFile(path.join(directory, file), source.replaceAll(name, "Changed")))
        const after = yield* tool.execute({ ...args, file }, ctx)
        expect(after.metadata).toMatchObject({ matches: 0 })
        expect((yield* tool.execute({ ...args, file, name: "Changed" }, ctx)).metadata).toMatchObject({ matches: count })
      }
    }),
  {
    files: Object.fromEntries(
      cases.flatMap(([ext, text]) =>
        ["first", "second"].map((folder) => [ext + "/" + folder + "/source." + ext, text]),
      ),
    ),
  },
)
