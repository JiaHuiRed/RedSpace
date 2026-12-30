import { Instruction } from "@/session/instruction"
import { describe, expect } from "bun:test"
import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { Cause, Deferred, Effect, Exit, Fiber, Layer } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { IsolationBoundaryRef } from "@/effect/instance-ref"
import { Ripgrep } from "@/file/ripgrep"
import { LSP } from "@/lsp/lsp"
import { Permission } from "@/permission"
import { MessageID, SessionID } from "@/session/schema"
import { CodeSymbolTool } from "@/tool/rci"
import { CodeRefsTool } from "@/tool/rci-refs"
import { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Agent.defaultLayer,
    Instruction.defaultLayer,
    AppFileSystem.defaultLayer,
    Ripgrep.defaultLayer,
    Truncate.defaultLayer,
  ),
)
const init = Tool.init
const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_refs"),
  messageID: MessageID.make("msg_refs"),
  agent: "explore",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}

function permissions(denied?: string) {
  const requests: Parameters<Tool.Context["ask"]>[0][] = []
  const next: Tool.Context = {
    ...ctx,
    ask: (request) =>
      Effect.sync(() => {
        requests.push(request)
        if (request.permission === denied) throw new Permission.DeniedError({ ruleset: [] })
      }),
  }
  return { next, requests, scopes: () => requests.map((request) => request.permission) }
}

describe("tool.code_refs", () => {
  it.instance(
    "uses the installed TypeScript 7 LSP for unique declarations and explicit anchors",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        yield* Effect.promise(async () => {
          const modules = path.join(directory, "node_modules")
          await fs.mkdir(modules, { recursive: true })
          await fs.symlink(
            path.dirname(require.resolve("typescript/package.json")),
            path.join(modules, "typescript"),
            process.platform === "win32" ? "junction" : "dir",
          )
        })
        const refs = yield* init(yield* CodeRefsTool)
        for (const args of [{ name: "draw" }, { name: "draw", file: "view.ts", line: 2, column: 1 }]) {
          const { next, scopes } = permissions()
          const result = yield* refs.execute(args, next)
          expect(scopes()).toContain("lsp")
          expect(result.metadata.mode).toBe("semantic")
          expect(result.output).toContain("paint.ts:1:17")
          expect(result.output).toContain("view.ts:2:1")
          expect(result.output).not.toContain("unrelated.ts")
          // An explicit anchor skips the scan; the name-only scan also saw a comment.
          expect(result.output).not.toContain("All exact identifier hits")
        }
        const exact = yield* refs.execute({ name: "Basket.load" }, ctx)
        expect(exact.metadata.mode).toBe("semantic")
        expect(exact.output).toContain("owners.ts:3:")
        expect(exact.output).not.toMatch(/owners\.ts:[24]:/)
        const unknown = yield* refs.execute({ name: "obj.load" }, ctx)
        expect(unknown.metadata.mode).toBe("text")
        expect(unknown.output).toContain("No matching owner")
        const scoped = yield* refs.execute({ name: "draw", scope: "paint.ts" }, ctx)
        expect(scoped.output).toContain("paint.ts:1:17")
        expect(scoped.output).not.toContain("view.ts")
      }).pipe(Effect.provide(LSP.defaultLayer)),
    {
      config: { lsp: { eslint: { disabled: true }, biome: { disabled: true }, oxlint: { disabled: true } } },
      files: {
        "tsconfig.json": '{"include":["*.ts"]}',
        "paint.ts": "export function draw() {}\n",
        "view.ts": 'import { draw } from "./paint"\ndraw()\n',
        "unrelated.ts": "// draw()\n",
        "owners.ts": "class Basket { load() {} }\nclass Ship { load() {} }\nnew Basket().load()\nnew Ship().load()",
      },
    },
  )

  it.instance(
    "passes the symbol anchor directly to references across UTF-16 text and a multiline export",
    () =>
      Effect.gen(function* () {
        const symbol = yield* init(yield* CodeSymbolTool)
        const refs = yield* init(yield* CodeRefsTool)
        const name = "绘图"
        const file = "anchor.ts"
        const found = yield* symbol.execute({ name, file }, ctx)
        const match = /@(\d+):(\d+)/.exec(found.output)
        if (!match) throw new Error(found.output)
        const line = Number(match[1])
        const column = Number(match[2])
        const lsp = Layer.mock(LSP.Service, {
          hasClients: () => Effect.succeed(true),
          touchFile: () => Effect.void,
          references: (pos) =>
            Effect.sync(() => {
              expect(pos.line).toBe(1)
              expect(pos.character).toBe("/*🌊*/ function ".length)
              return [
                { uri: pathToFileURL(pos.file).href, range: { start: { line: pos.line, character: pos.character } } },
              ]
            }),
        })
        const result = yield* refs.execute({ name, file, line, column }, ctx).pipe(Effect.provide(lsp))
        expect(result.metadata.mode).toBe("semantic")
      }),
    { files: { "anchor.ts": "export\r\n/*🌊*/ function 绘图() {}\r\n" } },
  )

  it.instance(
    "finds exact text candidates in TSX, Python and inline HTML without needing LSP permissions",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions("lsp")
        // Name-only queries resolve declarations but do not ask for LSP permission when no client handles the file.
        const result = yield* tool
          .execute({ name: "$绘图" }, next)
          .pipe(Effect.provide(Layer.mock(LSP.Service, { hasClients: () => Effect.succeed(false) })))
        expect(scopes()).toEqual(["grep", "read"])
        expect(result.output).toContain("Auto-resolved declaration: other.tsx:1:10 function $绘图.")
        expect(result.metadata).toMatchObject({ mode: "text", shown: 8, incomplete: false })
        expect(result.output).toContain("not verified bindings")
        expect(result.output).toContain("view.tsx:1:10 [import/export]")
        // The emoji and variation selector occupy three UTF-16 code units.
        expect(result.output).toContain("view.tsx:2:23 [call]")
        expect(result.output).toContain("view.tsx:2:30 [call]")
        expect(result.output).toContain("view.tsx:4:4 [comment]")
        expect(result.output).toContain("other.tsx:1:10 [declaration]")
        expect(result.output).toContain("logic.py:1:9 [import/export]")
        expect(result.output).toContain("logic.py:2:3 [comment]")
        expect(result.output).toContain("page.html:1:9 [call]")
        expect(result.output).not.toContain("view.tsx:3:")
      }),
    {
      files: {
        "view.tsx":
          'import { $绘图 } from "./paint"\nconst v = <p>🌧️</p>; $绘图(); $绘图()\nconst _$绘图 = 1; $绘图Other()\n// $绘图()\n',
        "other.tsx": "function $绘图() {}\n",
        "logic.py": "import  $绘图\n# $绘图()\n",
        "page.html": "<script>$绘图()</script>\n",
      },
    },
  )

  it.instance(
    "distinguishes Godot declarations, comments, calls and connection candidates without inferring bindings",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const result = yield* tool.execute({ name: "on_hit" }, ctx)
        expect(result.metadata.mode).toBe("text")
        expect(result.output).toContain("not verified bindings")
        const sites = result.output
          .split("\n")
          .filter((line) => /^(actor\.gd|event\.gd|level\.tscn):\d+:\d+ /.test(line))
        expect(sites.map((line) => line.replace(/:\d+ \[(\S+)\].*$/, " $1")).sort()).toEqual([
          "actor.gd:1 comment",
          "actor.gd:2 declaration",
          "actor.gd:4 call",
          "actor.gd:5 connection",
          "actor.gd:6 connection",
          "actor.gd:7 call",
          "actor.gd:8 string",
          "actor.gd:9 comment",
          "event.gd:1 declaration",
          "level.tscn:1 connection",
          "level.tscn:2 string",
          "level.tscn:3 string",
        ])
      }),
    {
      files: {
        "actor.gd": [
          "# on_hit()",
          "func on_hit(): pass",
          "func bind(event):",
          "  on_hit()",
          "  event.connect(on_hit)",
          "  event.connect(self.on_hit, CONNECT_ONE_SHOT)",
          "  event.connect(on_hit())",
          '  const label = "# on_hit()"',
          '  print("#") # on_hit()',
        ].join("\n"),
        "event.gd": "signal on_hit()",
        "level.tscn": [
          '[connection signal="pressed" from="Button" to="." method="on_hit"]',
          '[connection signal="on_hit" from="Button" to="." method="other"]',
          '[node name="on_hit" type="Node"]',
        ].join("\n"),
      },
    },
  )

  it.instance(
    "falls back without an LSP service and sees edits and empty results on the same instance",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions("lsp")
        const first = yield* tool.execute({ name: "draw", file: "edit.ts", line: 1, column: 1 }, next)
        expect(first.output).toContain("No LSP service available")
        expect(first.output).toContain("edit.ts:1:1 [call] draw('old')")
        expect(scopes()).toEqual(["grep", "read"])
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "edit.ts"), "\ndraw('new')\n"))
        const edited = yield* tool.execute({ name: "draw" }, ctx)
        expect(edited.output).toContain("edit.ts:2:1 [call] draw('new')")
        expect(edited.output).not.toContain("old")
        yield* Effect.promise(() => fs.writeFile(path.join(directory, "edit.ts"), "redraw()\n"))
        const empty = yield* tool.execute({ name: "draw" }, ctx)
        expect(empty.metadata.shown).toBe(0)
        expect(empty.output).toContain("No results in the searched scope; this does not prove absence")
      }),
    { files: { "edit.ts": "draw('old')\n" } },
  )

  it.instance(
    "uses the authorized semantic locations, deduplicates them, and omits invalid or external responses",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const outside = yield* tmpdirScoped({ files: { "outside.ts": "draw()\n" } })
        const anchor = path.join(directory, "paint.ts")
        const consumer = path.join(directory, "view.tsx")
        const loc = (file: string, line: number, character: number) => ({
          uri: pathToFileURL(file).href,
          range: { start: { line, character } },
        })
        const { next, scopes, requests } = permissions("grep")
        const touched: string[] = []
        const lsp = Layer.mock(LSP.Service, {
          hasClients: () => Effect.succeed(true),
          touchFile: (file) =>
            Effect.sync(() => {
              touched.push(file)
            }),
          references: (pos) =>
            Effect.sync(() => {
              expect(pos).toEqual({ file: anchor, line: 0, character: 17 })
              expect(touched).toEqual([anchor])
              expect(scopes()).toEqual(["lsp", "read"])
              return [
                loc(anchor, 0, 16),
                loc(consumer, 0, 9),
                loc(consumer, 1, 0),
                loc(consumer, 1, 0),
                loc(path.join(outside, "outside.ts"), 0, 0),
                { uri: "https://unavailable.invalid/no-leak", range: { start: { line: 0, character: 0 } } },
              ]
            }),
        })
        const tool = yield* init(yield* CodeRefsTool)
        const result = yield* tool
          .execute({ name: "draw", file: anchor, line: 1, column: 18 }, next)
          .pipe(Effect.provide(lsp))
        expect(result.metadata).toMatchObject({ mode: "semantic", shown: 3, incomplete: true })
        expect(scopes()).toEqual(["lsp", "read", "read"])
        expect(result.output).toContain("paint.ts:1:17 [declaration]")
        expect(result.output).toContain("view.tsx:1:10 [import/export]")
        expect(result.output).toContain("view.tsx:2:1 [call]")
        expect(result.output).not.toMatch(/outside\.ts|unavailable\.invalid|unrelated\.ts/)
        expect(JSON.stringify(requests)).not.toContain("outside.ts")
        expect(result.output).toContain("Incomplete:")
      }),
    {
      files: {
        "paint.ts": "export function draw() {}\n",
        "view.tsx": 'import { draw } from "./paint"\ndraw()\n',
        "unrelated.ts": "function draw() {}\n",
      },
    },
  )

  it.instance(
    "auto-resolves a unique declaration for a name-only query and uses semantic references",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions()
        const touched: string[] = []
        const lsp = Layer.mock(LSP.Service, {
          hasClients: () => Effect.succeed(true),
          touchFile: (file) =>
            Effect.sync(() => {
              touched.push(file)
            }),
          references: (pos) =>
            Effect.sync(() => {
              expect(pos.line).toBe(0)
              expect(pos.character).toBe(16)
              return [
                { uri: pathToFileURL(pos.file).href, range: { start: { line: pos.line, character: pos.character } } },
              ]
            }),
        })
        const result = yield* tool.execute({ name: "draw" }, next).pipe(Effect.provide(lsp))
        expect(touched).toEqual([path.join(directory, "lib/paint.ts")])
        expect(scopes()).toEqual(["grep", "read", "lsp", "read"])
        expect(result.metadata).toMatchObject({ mode: "semantic", shown: 1 })
        expect(result.output.match(/paint\.ts:1:17/g)).toHaveLength(1)
        expect(result.output).toContain("paint.ts:1:17 [declaration]")
        expect(result.output).toContain("2 |   return 42\n    3 | }")
        expect(result.output).not.toContain("afterDraw")
        expect(result.output).not.toContain("All exact identifier hits")
        const scoped = yield* tool.execute({ name: "draw", scope: "lib" }, ctx).pipe(Effect.provide(lsp))
        expect(scoped.output).toContain("All exact identifier hits in this text scan")
        const anchored = yield* tool
          .execute({ name: "draw", file: "lib/paint.ts", line: 1, column: 17 }, ctx)
          .pipe(Effect.provide(lsp))
        expect(anchored.output).not.toContain("All exact identifier hits")
        expect(anchored.output).not.toContain("return 42")
        yield* Effect.promise(() =>
          fs.writeFile(path.join(directory, "lib/paint.ts"), "export function draw() { draw() }\n", "utf8"),
        )
        const missed = yield* tool.execute({ name: "draw", scope: "lib" }, ctx).pipe(Effect.provide(lsp))
        expect(missed.metadata.mode).toBe("semantic")
        expect(missed.output).not.toContain("All exact identifier hits")
      }),
    {
      files: {
        "lib/paint.ts": "export function draw() {\r\n  return 42\r\n}\r\nexport const afterDraw = 1\r\n",
        "view.tsx": 'import { draw } from "./lib/paint"\ndraw()\n',
      },
    },
  )

  it.instance(
    "semantic references show the adjacent guard exit once without treating it as a site",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions()
        const args = { name: "allow", file: "policy.ts", line: 1, column: 17 }
        const loc = (line: number, character: number) => ({
          uri: pathToFileURL(path.join(directory, "use.ts")).href,
          range: { start: { line, character } },
        })
        const client = Layer.mock(LSP.Service, {
          hasClients: () => Effect.succeed(true),
          touchFile: () => Effect.void,
          references: () => Effect.succeed([loc(0, 5), loc(0, 18), loc(2, 0), loc(4, 6), loc(8, 5), loc(14, 5)]),
        })
        const found = yield* tool.execute(args, next).pipe(Effect.provide(client))
        expect(scopes()).toEqual(["lsp", "read", "read"])
        expect(found.metadata).toMatchObject({ mode: "semantic", shown: 6, incomplete: false })
        expect(found.output).toContain("use.ts:1:6 [call]")
        expect(found.output.match(/2 \|   return \{\}/g)).toHaveLength(1)
        expect(found.output).not.toContain("unrelated")
        expect(found.output).toContain("8 | for (const c of choices) {")
        expect(found.output).toContain("10 |   throw denied")
        expect(found.output).toContain("12 | const candidate = pick()")
        expect(found.output).toContain("14 | // check before running")
        expect(found.output).toContain("16 |   return false")
        expect(found.output).not.toContain("doSomethingElse")
        const fallback = yield* tool.execute(args, { ...ctx, extra: { lspDenied: true } })
        expect(fallback.metadata.mode).toBe("text")
        expect(fallback.output).not.toContain("return {}")
      }),
    {
      files: {
        "policy.ts": "export function allow() {}\n",
        "use.ts": [
          "if (!allow(a) || !allow(b))",
          "  return {}",
          "allow(a)",
          "return unrelated",
          "if (!xallow())",
          "  return unrelated",
          "",
          "for (const c of choices) {",
          "if (!allow(c)) {",
          "  throw denied",
          "}",
          "const candidate = pick()",
          "const options = getOptions()",
          "// check before running",
          "if (!allow(candidate, options))",
          "  return false",
          "doSomethingElse()",
          "}",
        ].join("\n"),
      },
    },
  )

  it.instance(
    "budgets extra semantic source after locations and suppresses scan assurance on clipping",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const { directory } = yield* TestInstance
        const file = path.join(directory, "many.ts")
        const loc = (line: number, character: number) => ({
          uri: pathToFileURL(file).href,
          range: { start: { line, character } },
        })
        const client = Layer.mock(LSP.Service, {
          hasClients: () => Effect.succeed(true),
          touchFile: () => Effect.void,
          references: () => Effect.succeed([loc(0, 16), ...Array.from({ length: 90 }, (_, i) => loc(1 + 5 * i, 4))]),
        })
        for (const width of [1, 70]) {
          const guard = `if (draw()) { // ${"雨".repeat(width)}\n  break // ${"雪".repeat(60)}\n}\n\n\n`
          yield* Effect.promise(() => fs.writeFile(file, "export function draw() {}\n" + guard.repeat(90), "utf8"))
          const result = yield* tool.execute({ name: "draw" }, ctx).pipe(Effect.provide(client))
          expect(result.metadata.mode).toBe("semantic")
          expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(16 * 1024)
          expect(result.output.match(/many\.ts:\d+:\d+ \[/g)).toHaveLength(result.metadata.shown)
          if (width === 1) {
            expect(result.metadata).toMatchObject({ shown: 91, incomplete: false })
            expect(result.output).toContain("All exact identifier hits")
            const exits = result.output.match(/break/g)?.length ?? 0
            expect(exits).toBeGreaterThan(0)
            expect(exits).toBeLessThanOrEqual(5)
          } else {
            expect(result.output).toContain("Output exceeded 16 KiB")
            expect(result.output).not.toContain("All exact identifier hits")
          }
        }
      }),
  )

  it.instance(
    "can anchor outside scope while limiting semantic locations to scope",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const tool = yield* init(yield* CodeRefsTool)
        const lsp = Layer.mock(LSP.Service, {
          hasClients: () => Effect.succeed(true),
          touchFile: () => Effect.void,
          references: (pos) =>
            Effect.sync(() => {
              expect(pos.file).toBe(path.join(directory, "lib.ts"))
              return ["lib.ts", "app/use.ts", "other/use.ts"].map((relative) => ({
                uri: pathToFileURL(path.join(directory, relative)).href,
                range: { start: { line: 0, character: relative === "lib.ts" ? 16 : 0 } },
              }))
            }),
        })
        const result = yield* tool
          .execute({ name: "draw", file: "lib.ts", line: 1, column: 17, scope: "app" }, ctx)
          .pipe(Effect.provide(lsp))
        expect(result.metadata).toMatchObject({ mode: "semantic", shown: 1, incomplete: false, scope: "app" })
        expect(result.output).toContain("app/use.ts:1:1")
        expect(result.output).not.toMatch(/lib\.ts|other\/use\.ts/)
      }),
    { files: { "lib.ts": "export function draw() {}\n", "app/use.ts": "draw()\n", "other/use.ts": "draw()\n" } },
  )

  it.instance(
    "quotes a unique short offline body without promoting string contents or a namesake to a binding",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const offline = { ...ctx, extra: { lspDenied: true } }
        const result = yield* tool.execute({ name: "Hero.heal" }, offline)
        expect(result.metadata.mode).toBe("text")
        expect(result.output).toContain("not verified bindings")
        expect(result.output).toContain("hero.gd:2:6 [candidate function]")
        expect(result.output).toContain("3 |     life += 1")
        expect(result.output).toContain("[string] heal()")
        expect(result.output).not.toContain("life += 5")
        const ambiguous = yield* tool.execute({ name: "heal" }, offline)
        expect(ambiguous.output).toContain("Multiple declarations")
        expect(ambiguous.output).not.toContain("life +=")
      }),
    {
      files: {
        "hero.gd": 'class_name Hero\nfunc heal():\n    life += 1\nconst STORY = """\nheal()\n"""\n',
        "other.gd": "class_name Other\nfunc heal():\n    life += 5\n",
      },
    },
  )

  it.instance(
    "leaves capped scans and unconfirmed lexical declarations as text candidates",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const lsp = Layer.mock(LSP.Service, { hasClients: () => Effect.succeed(false) })
        const capped = yield* tool.execute({ name: "draw" }, ctx).pipe(Effect.provide(lsp))
        const candidate = yield* tool.execute({ name: "present" }, ctx).pipe(Effect.provide(lsp))
        expect(capped.metadata).toMatchObject({ mode: "text", incomplete: true })
        expect(capped.output).toContain("Declaration scan was incomplete; narrow scope")
        expect(capped.output).not.toContain("Auto-resolved")
        expect(candidate.metadata.mode).toBe("text")
        expect(candidate.output).toContain("demo.gd:1:6 [candidate function] func present()")
        expect(candidate.output.match(/demo\.gd:1:6/g)).toHaveLength(1)
        expect(candidate.output).toContain("same project in Godot")
      }),
    {
      files: {
        "draw.ts": "export function draw() {}\n" + "draw()\n".repeat(301),
        "demo.gd": "func present():\n  pass\n",
      },
    },
  )

  it.instance(
    "lists all candidate declarations for ambiguous names and falls back to text candidates",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions()
        // Ambiguous declarations must not pick one or call LSP.
        const result = yield* tool.execute({ name: "draw" }, next).pipe(Effect.provide(Layer.mock(LSP.Service, {})))
        expect(scopes()).toEqual(["grep", "read"])
        expect(result.metadata).toMatchObject({ mode: "text" })
        expect(result.output).toContain(
          "Multiple declarations found; pass file, line and column for semantic references: a.ts:1:17 function draw; b.ts:1:17 function draw.",
        )
        expect(result.output).toContain("use.ts:1:1 [call]")
      }),
    {
      files: {
        "a.ts": "export function draw() {}\n",
        "b.ts": "export function draw() {}\n",
        "use.ts": "draw()\n",
      },
    },
  )

  it.instance(
    "orders text fallback candidates by source, test then documentation tier",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const result = yield* tool.execute({ name: "draw" }, ctx)
        const source = result.output.indexOf("src/use.ts:1:1")
        const test = result.output.indexOf("test/use.test.ts:1:1")
        const docs = result.output.indexOf("docs/guide.md:1:1")
        expect(source).toBeGreaterThan(-1)
        expect(test).toBeGreaterThan(source)
        expect(docs).toBeGreaterThan(test)
      }),
    {
      files: {
        "docs/guide.md": "draw\n",
        "test/use.test.ts": "draw()\n",
        "src/use.ts": "draw()\n",
      },
    },
  )

  it.instance(
    "keeps both text paths usable when the effective policy rules out LSP",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        for (const args of [{ name: "draw" }, { name: "draw", file: "paint.ts", line: 1, column: 17 }]) {
          const { next, scopes } = permissions("lsp")
          const result = yield* tool
            .execute(args, { ...next, extra: { lspDenied: true } })
            .pipe(Effect.provide(Layer.mock(LSP.Service, {})))
          expect(result.metadata.mode).toBe("text")
          expect(result.output).toContain("not verified bindings")
          expect(result.output).toContain("use.ts:1:1 [call]")
          expect(scopes()).toEqual(["grep", "read"])
        }
      }),
    { files: { "paint.ts": "export function draw() {}\n", "use.ts": "draw()\n" } },
  )

  it.instance(
    "propagates LSP permission denial for an auto-resolved declaration",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions("lsp")
        const lsp = Layer.mock(LSP.Service, { hasClients: () => Effect.succeed(true) })
        const exit = yield* Effect.exit(tool.execute({ name: "draw" }, next).pipe(Effect.provide(lsp)))
        expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(Permission.DeniedError)
        expect(scopes()).toEqual(["grep", "read", "lsp"])
      }),
    { files: { "paint.ts": "export function draw() {}\n" } },
  )

  it.instance(
    "does not downgrade permission denials on either query path",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        for (const [denied, args, expected] of [
          ["lsp", { name: "draw", file: "paint.ts", line: 1, column: 1 }, ["lsp"]],
          ["grep", { name: "draw" }, ["grep"]],
          ["read", { name: "draw" }, ["grep", "read"]],
          ["read", { name: "draw", file: "paint.ts", line: 1, column: 1 }, ["lsp", "read"]],
        ] as const) {
          const { next, scopes } = permissions(denied)
          const exit = yield* Effect.exit(tool.execute(args, next).pipe(Effect.provide(Layer.mock(LSP.Service, {}))))
          expect(Exit.isFailure(exit) && Cause.squash(exit.cause)).toBeInstanceOf(Permission.DeniedError)
          expect(scopes()).toEqual([...expected])
        }
      }),
    { files: { "paint.ts": "draw()\n" } },
  )

  it.instance(
    "validates query inputs and falls back on stale positions or unsupported files",
    () =>
      Effect.gen(function* () {
        const tool = yield* init(yield* CodeRefsTool)
        for (const args of [
          { name: "draw|.*" },
          { name: "draw", file: "page.html" },
          { name: "draw", file: "page.html", line: 0, column: 1 },
        ]) {
          const { next, scopes } = permissions()
          expect(Exit.isFailure(yield* Effect.exit(tool.execute(args, next)))).toBe(true)
          expect(scopes()).toEqual([])
        }
        const stale = yield* tool
          .execute({ name: "draw", file: "page.html", line: 1, column: 1 }, ctx)
          .pipe(Effect.provide(Layer.mock(LSP.Service, {})))
        expect(stale.metadata.mode).toBe("text")
        expect(stale.output).toContain("anchor could not be verified")
        const unsupported = yield* tool
          .execute({ name: "draw", file: "page.html", line: 1, column: 9 }, ctx)
          .pipe(Effect.provide(Layer.mock(LSP.Service, { hasClients: () => Effect.succeed(false) })))
        expect(unsupported.metadata.mode).toBe("text")
        expect(unsupported.output).toContain("LSP was unavailable")
      }),
    { files: { "page.html": "<script>draw()</script>\n" } },
  )

  it.instance(
    "rejects lexical and symlink escapes and does not search outside through directory links",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const outside = yield* tmpdirScoped({ files: { "private.ts": "draw('not in workspace')\n" } })
        yield* Effect.promise(() =>
          fs.symlink(outside, path.join(directory, "alias"), process.platform === "win32" ? "junction" : "dir"),
        )
        const tool = yield* init(yield* CodeRefsTool)
        const { next, scopes } = permissions()
        for (const file of [path.join(outside, "private.ts"), "alias/private.ts"]) {
          const exit = yield* Effect.exit(tool.execute({ name: "draw", file, line: 1, column: 1 }, next))
          expect(Exit.isFailure(exit) && Cause.pretty(exit.cause)).toContain("inside the current workspace")
        }
        const wrongInstance = yield* Effect.exit(
          tool.execute({ name: "draw" }, next).pipe(Effect.provideService(IsolationBoundaryRef, outside)),
        )
        expect(Exit.isFailure(wrongInstance) && Cause.pretty(wrongInstance.cause)).toContain(
          "outside the isolated worktree",
        )
        expect(scopes()).toEqual([])
        const result = yield* tool.execute({ name: "draw" }, next)
        expect(result.metadata.shown).toBe(1)
        expect(result.output).toContain("local.ts:1:1")
        expect(result.output).not.toMatch(/alias|private\.ts|not in workspace/)
      }),
    { files: { "local.ts": "draw()\n" } },
  )

  it.instance("marks candidate and Ripgrep record limits without calling a capped search complete", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const tool = yield* init(yield* CodeRefsTool)
      yield* Effect.promise(() =>
        fs.writeFile(path.join(directory, "many.ts"), `draw() // ${"x".repeat(70 * 1024)}\n${"draw()\n".repeat(301)}`),
      )
      const result = yield* tool.execute({ name: "draw" }, ctx)
      expect(result.metadata).toMatchObject({ shown: 100, incomplete: true, truncated: true })
      expect(result.output).toContain("Ripgrep search limits")
      expect(result.output).toContain("More than 100 text candidates")
      expect(result.output).toContain("many.ts:2:1")
    }),
  )

  it.instance("caps model-facing output by UTF-8 bytes and keeps whole locations", () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const tool = yield* init(yield* CodeRefsTool)
      yield* Effect.promise(() =>
        fs.writeFile(path.join(directory, "many.ts"), `draw() // ${"雨".repeat(400)}\n`.repeat(80)),
      )
      const result = yield* tool.execute({ name: "draw" }, ctx)
      const size = Buffer.byteLength(result.output)
      expect(size).toBeLessThanOrEqual(16 * 1024)
      expect(size).toBeGreaterThan(15 * 1024)
      expect(result.output).toContain("Output exceeded 16 KiB")
      expect(result.output.match(/many\.ts:\d+:1 \[call\]/g)?.length).toBe(result.metadata.shown)
      expect(result.metadata).toMatchObject({ incomplete: true, truncated: true })
    }),
  )
})

it.instance(
  "verifies LSP document and workspace symbols and respects disabled and refused LSP",
  () =>
    Effect.gen(function* () {
      const tool = yield* init(yield* CodeSymbolTool)
      const { directory } = yield* TestInstance
      const loc = { start: { line: 0, character: 6 }, end: { line: 0, character: 10 } }
      const fn = { name: "draw", kind: 12, range: loc, selectionRange: loc }
      const client = Layer.mock(LSP.Service, {
        hasClients: () => Effect.succeed(true),
        touchFile: () => Effect.void,
        documentSymbol: () => Effect.succeed([fn, { ...fn, name: "fake" }]),
        workspaceSymbol: () =>
          Effect.succeed([
            { ...fn, location: { uri: pathToFileURL(path.join(directory, "a.ts")).href, range: loc } },
            { ...fn, location: { uri: pathToFileURL(path.join(directory, "..", "private.ts")).href, range: loc } },
          ]),
      })
      for (const args of [{ file: "a.ts" }, { name: "draw" }]) {
        const { next, scopes } = permissions()
        const r = yield* tool.execute({ ...args, semantic: true }, next).pipe(Effect.provide(client))
        expect(r.output).toContain("lsp function draw @1:7")
        expect(r.output).not.toMatch(/private|fake/)
        expect(scopes()).toContain("lsp")
        const refused = yield* tool
          .execute({ ...args, semantic: true }, permissions("lsp").next)
          .pipe(Effect.provide(client), Effect.exit)
        expect(Exit.isFailure(refused)).toBe(true)
        const off = yield* tool
          .execute({ ...args, semantic: true }, { ...ctx, extra: { lspDenied: true } })
          .pipe(Effect.provide(client))
        expect(off.output).toContain("No verified LSP")
      }
    }),
  { files: { "a.ts": "const draw = 7\n" } },
)

it.instance(
  "cancelling an active semantic lookup interrupts the waiter before fallback scanning",
  () =>
    Effect.gen(function* () {
      const refs = yield* init(yield* CodeRefsTool)
      const started = yield* Deferred.make<void>()
      const stopped = yield* Deferred.make<void>()
      const ctrl = new AbortController()
      const { next, scopes } = permissions()
      const client = Layer.mock(LSP.Service, {
        hasClients: () => Effect.succeed(true),
        touchFile: () => Effect.void,
        references: () => Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(Deferred.succeed(stopped, undefined)),
        ),
      })
      const pending = yield* refs.execute(
        { name: "draw", file: "api.ts", line: 1, column: 10 }, { ...next, abort: ctrl.signal },
      ).pipe(Effect.provide(client), Effect.exit, Effect.forkChild)
      yield* Deferred.await(started).pipe(Effect.timeout("5 seconds"))
      ctrl.abort()
      expect(Exit.isFailure(yield* Fiber.join(pending).pipe(Effect.timeout("2 seconds")))).toBe(true)
      expect(yield* Deferred.isDone(stopped)).toBe(true)
      expect(scopes()).not.toContain("grep")
    }),
  { files: { "api.ts": "function draw() {}\n" } },
)

it.instance(
  "LSP call directions and implementation links use authorized selection locations and deduplicate",
  () =>
    Effect.gen(function* () {
      const refs = yield* init(yield* CodeRefsTool)
      const { directory } = yield* TestInstance
      const anchor = { file: "src/api.ts", line: 1, column: 10, name: "draw" }
      const pos = { start: { line: 0, character: 9 }, end: { line: 0, character: 14 } }
      const item = (file: string) => ({ uri: pathToFileURL(path.join(directory, file)).href, selectionRange: pos })
      const client = Layer.mock(LSP.Service, {
        hasClients: () => Effect.succeed(true),
        touchFile: () => Effect.void,
        incomingCalls: () =>
          Effect.succeed([
            { from: item("src/start.ts") },
            { from: item("src/start.ts") },
            { from: item("else/other.ts") },
          ]),
        outgoingCalls: () => Effect.succeed([{ to: item("src/paint.ts") }]),
        implementation: () =>
          Effect.succeed([
            { targetUri: item("src/impl.ts").uri, targetSelectionRange: pos },
            { targetUri: "file:///outside.ts", targetRange: pos },
          ]),
      })
      for (const [relation, file] of [
        ["callers", "start"],
        ["callees", "paint"],
        ["implementation", "impl"],
      ] as const) {
        const { next, scopes } = permissions()
        const r = yield* refs.execute({ ...anchor, scope: "src", relation }, next).pipe(Effect.provide(client))
        expect(r.metadata).toMatchObject({ mode: "semantic", shown: 1, relation })
        expect(r.output).toContain("src/" + file + ".ts:1:10")
        expect(r.output).not.toMatch(/other.ts|outside.ts/)
        expect(scopes()).toEqual(["lsp", "read", "read"])
        const denied = yield* refs
          .execute({ ...anchor, relation }, permissions("lsp").next)
          .pipe(Effect.provide(client), Effect.exit)
        expect(Exit.isFailure(denied)).toBe(true)
        const fallback = yield* refs
          .execute({ ...anchor, relation }, { ...ctx, extra: { lspDenied: true } })
          .pipe(Effect.provide(client))
        expect(fallback.metadata.mode).toBe("text")
        expect(fallback.output).toContain("No verified " + relation)
      }
    }),
  {
    files: {
      "src/api.ts": "function draw(){}",
      "src/impl.ts": "function impl(){}",
      "src/start.ts": "function start(){draw()}",
      "src/paint.ts": "function paint(){}",
      "else/other.ts": "function other(){}",
    },
  },
)

it.instance(
  "reports the receiving script only for a literal local Godot scene connection",
  () =>
    Effect.gen(function* () {
      const tool = yield* init(yield* CodeRefsTool)
      const result = yield* tool.execute({ name: "on_click" }, ctx)
      expect(result.output).toContain("UI → res://controls.gd")
      expect(result.output.match(/res:\/\/controls.gd/g)).toHaveLength(1)
      expect(result.metadata.mode).toBe("text")
    }),
  {
    files: {
      "level.tscn": [
        '[ext_resource type="Script" path="res://controls.gd" id="1"]',
        '[node name="UI" parent="."]',
        'script = ExtResource("1")',
        '[connection signal="pressed" from="Button" to="UI" method="on_click"]',
        '[connection signal="pressed" from="Button" to="Other" method="on_click"]',
      ].join("\n"),
    },
  },
)

it.instance(
  "keeps distinct columns and their clues without repeating a complete source line",
  () =>
    Effect.gen(function* () {
      const refs = yield* init(yield* CodeRefsTool)
      const found = yield* refs.execute({ name: "draw" }, ctx)
      expect(found.output).toContain("twice.ts:1:1 [call]")
      expect(found.output).toContain("twice.ts:1:15 [call]")
      expect(found.output.split("draw('left')")).toHaveLength(2)
      expect(found.output).toContain("draw('right')")
      expect(found.metadata.shown).toBe(2)
      const long = yield* refs.execute({ name: "refresh" }, ctx)
      expect(long.output.replaceAll("\\", "/")).toContain("components/panel/draw.ts:1:1 [call] refresh()")
      expect(long.output).toContain("\n  :2:1 [call] refresh(2)")
      expect(long.output).toContain("other.ts:1:1 [call]")
      expect(long.metadata.shown).toBe(3)
    }),
  {
    files: {
      "twice.ts": "draw('left'); draw('right')\n",
      "components/panel/draw.ts": "refresh()\nrefresh(2)\n",
      "other.ts": "refresh(3)\n",
    },
  },
)

it.instance(
  "the text location cap leaves room for callers beyond the busiest file",
  () =>
    Effect.gen(function* () {
      const refs = yield* init(yield* CodeRefsTool)
      const found = yield* refs.execute({ name: "draw" }, ctx)
      expect(found.metadata).toMatchObject({ mode: "text", shown: 100, incomplete: true })
      expect(found.output).toContain("a.ts:1:1 [call]")
      expect(found.output).toContain("b.ts:1:1 [call]")
      expect(found.output).toContain("c.ts:1:1 [call]")
      expect(found.output).toContain("More than 100 text candidates")
    }),
  {
    files: {
      "a.ts": "draw()\n".repeat(125),
      "b.ts": "draw('second')\n",
      "c.ts": "draw('third')\n",
    },
  },
)

it.instance(
  "checks GDScript symbols against code, keeps scene candidates separate and rejects stale anchors",
  () =>
    Effect.gen(function* () {
      const tool = yield* init(yield* CodeRefsTool)
      let requests = 0
      const lsp = Layer.mock(LSP.Service, {
        hasClients: (_file, purpose) => Effect.succeed(purpose === "references"),
        touchFile: () => Effect.void,
        references: (pos) =>
          Effect.sync(() => {
            requests++
            expect(pos).toMatchObject({ line: 0, character: 5, verifyDeclaration: true })
            return [
              [0, 5],
              [3, 4],
              [5, 3],
              [6, 8],
              [8, 0],
              [10, 1],
              [11, 1],
            ].map(([line, character]) => ({
              uri: pathToFileURL(pos.file).href,
              range: { start: { line, character } },
            }))
          }),
      })
      const name = "is_ready_now"
      const denied = yield* Effect.exit(tool.execute({ name }, permissions("lsp").next).pipe(Effect.provide(lsp)))
      expect(Exit.isFailure(denied)).toBe(true)
      const stale = yield* tool.execute({ name, file: "hero.gd", line: 6, column: 4 }, ctx).pipe(Effect.provide(lsp))
      expect(stale.metadata.mode).toBe("text")
      expect(requests).toBe(0)
      const result = yield* tool.execute({ name }, ctx).pipe(Effect.provide(lsp))
      expect(requests).toBe(1)
      expect(result.metadata).toMatchObject({ mode: "semantic", shown: 2, incomplete: true })
      expect(result.output).toContain("hero.gd:1:6 [declaration]")
      expect(result.output).toContain("hero.gd:4:5 [call]")
      expect(result.output).toContain("4 | \tif is_ready_now():\n    5 | \t\treturn false")
      expect(result.output).not.toContain("All exact identifier hits")
      expect(result.output).toContain("Scene connections (text candidates): level.tscn:4 → . → res://hero.gd")
      expect(result.output).not.toContain("level.tscn:5")
      expect(result.output).not.toContain("is_ready_now_extra")
      expect(result.output).not.toContain("# is_ready_now")
    }),
  {
    files: {
      "hero.gd": [
        "func is_ready_now():",
        "\treturn true",
        "func run_test():",
        "\tif is_ready_now():",
        "\t\treturn false",
        "\t# is_ready_now()",
        '\tprint("is_ready_now")',
        '\tprint("""',
        "is_ready_now()",
        '""")',
        "\tis_ready_now_extra()",
        "\tpass",
      ].join("\n"),
      "level.tscn": [
        '[ext_resource type="Script" path="res://hero.gd" id="1"]',
        '[node name="Hero" type="Node"]',
        'script = ExtResource("1")',
        '[connection signal="ready" from="." to="." method="is_ready_now"]',
        '[connection signal="is_ready_now" from="." to="." method="other"]',
      ].join("\n"),
    },
  },
)

it.instance(
  "requests definition confirmation in each language and stays inside indented guard bodies",
  () =>
    Effect.gen(function* () {
      const tool = yield* init(yield* CodeRefsTool)
      const client = Layer.mock(LSP.Service, {
        hasClients: () => Effect.succeed(true),
        touchFile: () => Effect.void,
        references: (pos) =>
          Effect.sync(() => {
            expect(pos.verifyDeclaration).toBe(true)
            const positions = [{ line: pos.line, character: pos.character }]
            if (/\.(gd|py)$/.test(pos.file)) positions.push({ line: 3, character: 7 }, { line: 6, character: 7 })
            return positions.map((start) => ({ uri: pathToFileURL(pos.file).href, range: { start } }))
          }),
      })
      for (const scope of ["gd", "py", "go", "rs", "java", "cs", "cpp"]) {
        const result = yield* tool.execute({ scope, name: "available" }, ctx).pipe(Effect.provide(client))
        expect(result.metadata.mode).toBe("semantic")
        expect(result.output).toContain("[declaration]")
        if (scope === "py" || scope === "gd") {
          expect(result.output).toContain("5 |         use_item()")
          expect(result.output).toContain("if available(): return")
          expect(result.output).not.toContain("unrelated")
        }
      }
    }),
  {
    files: {
      "gd/use.gd": "func available():\n    return true\nfunc run():\n    if available():\n        use_item()\n    unrelated()\n    if available(): return\n    unrelated()",
      "py/use.py": "def available():\n    return True\ndef run():\n    if available():\n        use_item()\n    unrelated()\n    if available(): return\n    unrelated()",
      "go/use.go": "package demo\nfunc available() bool { return true }",
      "rs/use.rs": "pub fn available() -> bool { true }",
      "java/Use.java": "class Use { boolean available() { return true; } }",
      "cs/Use.cs": "class Use { public bool available() => true; }",
      "cpp/use.cpp": "bool available() { return true; }",
    },
  },
)
