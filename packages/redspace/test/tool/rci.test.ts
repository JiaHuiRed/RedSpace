import { expect } from "bun:test"
import path from "node:path"
import fs from "node:fs/promises"
import { Effect, Exit, Layer } from "effect"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Ripgrep } from "@/file/ripgrep"
import { MessageID, SessionID } from "@/session/schema"
import { CodeContextTool, CodeSymbolTool } from "@/tool/rci"
import { CodeRefsTool } from "@/tool/rci-refs"
import { Truncate } from "@/tool/truncate"
import type * as Tool from "@/tool/tool"
import { TestInstance, tmpdirScoped } from "../fixture/fixture"
import { pollWithTimeout, testEffect } from "../lib/effect"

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

it.instance(
  "uses the installed native engine and keeps directory handles isolated",
  () =>
    Effect.gen(function* () {
      if (process.platform !== "win32" || process.arch !== "x64") return
      const { directory } = yield* TestInstance
      const rg = yield* Ripgrep.Service
      const input = { cwd: path.join(directory, "src"), words: ["invoice", "charge"], signal: ctx.abort }
      const hits = yield* pollWithTimeout(rg.sample(input), "native scan unavailable")
      expect(hits).toContainEqual({ file: "billing.ts", line: 1, text: "export function chargeInvoice() {}" })
      expect(yield* rg.fuzzy({ ...input, query: "bllng" })).toContain("billing.ts")
      const other = { ...input, cwd: path.join(directory, "other") }
      const second = yield* pollWithTimeout(rg.sample(other), "second scope unavailable")
      expect(second.map((hit) => hit.file)).toEqual(["another.ts"])
      const abort = new AbortController()
      abort.abort()
      expect(Exit.isFailure(yield* Effect.exit(rg.sample({ ...input, signal: abort.signal })))).toBe(true)
    }),
  {
    files: {
      "src/billing.ts": "export function chargeInvoice() {}\n",
      "other/another.ts": "export function chargeInvoice() {}\n",
    },
  },
)

it.instance(
  "checks dense declaration hints against current scope, ignores, permissions and exact disk lines",
  () =>
    Effect.gen(function* () {
      const { directory } = yield* TestInstance
      const rg = yield* Ripgrep.Service
      const file = path.join(directory, "src", "invoice.ts")
      const text = "export function invoice() { return 'before' }"
      const hints = [
        { file: "invoice.ts", line: 12, text },
        { file: "../outside.ts", line: 1, text: "export function chargeInvoice() {}" },
        { file: "ignored.ts", line: 1, text: "export function chargeInvoice() {}" },
        ...Array.from({ length: 64 }, (_, i) => ({ file: `missing-${i}.ts`, line: 1, text })),
      ]
      let scans = 0
      const tool = yield* CodeContextTool.pipe(
        Effect.provideService(Ripgrep.Service, {
          ...rg,
          sample: ({ cwd }) =>
            Effect.sync(() => {
              expect(cwd).toBe(path.join(directory, "src"))
              scans++
              return hints
            }),
        }),
      )
      const context = yield* tool.init()
      const input = { query: "invoice charge", scope: "src" }
      const denied = yield* Effect.exit(context.execute(input, { ...ctx, ask: () => Effect.die("no") }))
      expect(Exit.isFailure(denied)).toBe(true)
      expect(scans).toBe(0)
      yield* Effect.promise(() => fs.writeFile(file, "charge(invoice)\n" + "\n".repeat(10) + text))
      const first = yield* context.execute(input, ctx)
      expect(first.metadata).toMatchObject({ nativeCandidates: 1, truncated: true })
      expect(first.output).toContain("before")
      expect(first.output).not.toMatch(/ignored|outside|missing-/)
      yield* Effect.promise(() => fs.writeFile(file, "charge(invoice)\n" + "\n".repeat(10) + "const redacted = 1"))
      const changed = yield* context.execute(input, ctx)
      expect(changed.output).not.toMatch(/before|redacted/)
      expect(changed.metadata).not.toHaveProperty("nativeCandidates")
      yield* Effect.promise(() => fs.unlink(file))
      yield* Effect.promise(() =>
        fs.writeFile(path.join(directory, "src/fresh.ts"), "export function chargeInvoice() {}"),
      )
      const fresh = yield* context.execute(input, ctx)
      expect(fresh.output).toContain("fresh.ts:1")
      expect(fresh.output).not.toContain("invoice.ts:")
    }),
  {
    git: true,
    files: {
      ".gitignore": "ignored.ts\n",
      "src/ignored.ts": "export function chargeInvoice() {}",
      "outside.ts": "export function chargeInvoice() {}",
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`src/m${i}.ts`, "charge(invoice)"])),
    },
  },
)

it.instance("ranks live source across files and replaces same-size declarations without reindexing", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const context = yield* (yield* CodeContextTool).init()
    const symbol = yield* (yield* CodeSymbolTool).init()
    const file = path.join(directory, "flight.ts")
    yield* Effect.promise(() => fs.writeFile(file, "export function recordMcpCall() { return 1 }"))
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "invoke.ts"), "recordMcpCall()"))
    const result = yield* context.execute({ query: "recordMcpCall" }, ctx)
    expect(result.output).toContain("flight.ts:1")
    expect(result.output).toContain("invoke.ts:1")
    expect((yield* symbol.execute({ name: "recordMcpCall" }, ctx)).output).toContain("return 1")
    yield* Effect.promise(() => fs.writeFile(file, "export function removeMcpCall() { return 2 }"))
    expect((yield* symbol.execute({ name: "recordMcpCall" }, ctx)).output).not.toContain("flight.ts:")
    expect((yield* symbol.execute({ file: "flight.ts" }, ctx)).output).toContain("removeMcpCall")
    expect((yield* context.execute({ query: "removeMcpCall" }, ctx)).output).toContain("return 2")
  }),
)

it.instance("asks for source reads, handles duplicate names, and bounds UTF-8 output", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const symbol = yield* (yield* CodeSymbolTool).init()
    const context = yield* (yield* CodeContextTool).init()
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "a.py"), "def greet():\n    return '你好'"))
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "b.html"), "<script>function greet(){}</script>"))
    const asks: string[] = []
    const found = yield* symbol.execute(
      { name: "greet" },
      {
        ...ctx,
        ask: (req) =>
          Effect.sync(() => {
            asks.push(req.permission)
          }),
      },
    )
    expect(asks).toEqual(["grep", "read", "read"])
    expect(found.output).toContain("a.py:1")
    expect(found.output).toContain("b.html:1")
    yield* Effect.promise(() =>
      fs.writeFile(path.join(directory, "long.ts"), `const chineseText = "${"汉".repeat(500)}"`),
    )
    const short = yield* context.execute({ query: "chineseText", maxBytes: 512 }, ctx)
    expect(Buffer.byteLength(short.output)).toBeLessThanOrEqual(512)
    expect(short.output).toContain("Partial")
    expect(short.output).not.toContain("�")
    const wide = yield* context.execute({ query: "chineseText", maxBytes: 4096 }, ctx)
    expect(wide.output).toContain("…")
    expect((wide.output.match(/汉/g) ?? []).length).toBeLessThan(220)
  }),
)

it.instance("keeps source definitions and calls when docs and tests also match", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const context = yield* (yield* CodeContextTool).init()
    const write = (name: string, text: string) =>
      Effect.promise(async () => {
        await fs.mkdir(path.dirname(path.join(directory, name)), { recursive: true })
        await fs.writeFile(path.join(directory, name), text)
      })
    yield* write("docs/guide.md", `guide ${"说明".repeat(40)} recordMcpCall()\n`.repeat(20))
    yield* write("test/use.test.ts", "recordMcpCall()\n".repeat(10))
    yield* write("src/flight.ts", "export function recordMcpCall() { return 1 }\n")
    yield* write("src/tools.ts", "recordMcpCall()\n")
    const result = yield* context.execute({ query: "recordMcpCall", maxBytes: 1024 }, ctx)
    const flight = `${path.join("src", "flight.ts")}:1`
    const tools = `${path.join("src", "tools.ts")}:1`
    expect(result.output).toContain(flight)
    expect(result.output).toContain(tools)
    expect(result.output.indexOf(flight)).toBeLessThan(result.output.indexOf(tools))
    expect(result.metadata.truncated).toBe(true)
  }),
)

it.instance(
  "scopes all RCI entry points to one package and keeps root-relative coordinates and ignores",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const symbol = yield* (yield* CodeSymbolTool).init()
      const refs = yield* (yield* CodeRefsTool).init()
      const scope = "packages/feature"
      const file = path.join(scope, "inside.ts")
      const name = "drawMarker"
      for (const found of [
        yield* context.execute({ query: name, scope }, ctx),
        yield* symbol.execute({ name, scope }, ctx),
        yield* refs.execute({ name, scope }, ctx),
      ]) {
        expect(found.metadata).toMatchObject({ scope })
        expect(found.output.replaceAll("\\", "/")).toContain("packages/feature/inside.ts:")
        expect(found.output).not.toMatch(/outside\.ts|ignored\.ts/)
      }
      expect((yield* symbol.execute({ file, scope }, ctx)).output).toContain(name)
      expect(Exit.isFailure(yield* Effect.exit(refs.execute({ name, scope: ".." }, ctx)))).toBe(true)
    }),
  {
    git: true,
    files: {
      ".gitignore": "ignored.ts\n",
      "packages/feature/inside.ts": "export function drawMarker() {}\n",
      "packages/feature/ignored.ts": "export function drawMarker() {}\n",
      "packages/other/outside.ts": "export function drawMarker() {}\n",
    },
  },
)

it.instance(
  "accepts an exact file scope without broadening it, escaping ignores or skipping read permission",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const symbol = yield* (yield* CodeSymbolTool).init()
      const refs = yield* (yield* CodeRefsTool).init()
      const scope = "src/icon.png/view.ts"
      const name = "drawMarker"
      for (const result of [
        yield* context.execute({ query: "draw marker", scope, imports: true }, ctx),
        yield* symbol.execute({ name, scope }, ctx),
        yield* refs.execute({ name, scope }, ctx),
      ]) {
        expect(result.metadata).toMatchObject({ scope })
        expect(result.output).toContain(name)
        expect(result.output).not.toContain("differentMarker")
      }
      const page = yield* symbol.execute({ scope, lines: 0, maxBytes: 512 }, ctx)
      expect(page.output).toContain("[outline]")
      const offset = Number(/Next offset=(\d+)/.exec(page.output)?.[1])
      expect(offset).toBeGreaterThan(0)
      expect((yield* symbol.execute({ scope, offset }, ctx)).output).toContain("row" + (offset - 1))
      for (const deny of ["glob", "read"]) {
        const denied: Tool.Context = {
          ...ctx,
          ask: (req) => (req.permission === deny ? Effect.die("denied") : Effect.void),
        }
        expect(Exit.isFailure(yield* Effect.exit(symbol.execute({ name, scope }, denied)))).toBe(true)
      }
      for (const value of ["src/ignored.ts", ".env", "file.PNG", "missing.ts", "node_modules/lib.ts", "../view.ts"])
        expect(Exit.isFailure(yield* Effect.exit(symbol.execute({ name, scope: value }, ctx)))).toBe(true)
      const other = "src/icon.png/other.ts"
      expect(Exit.isFailure(yield* Effect.exit(symbol.execute({ name, file: other, scope }, ctx)))).toBe(true)
      expect(
        Exit.isFailure(yield* Effect.exit(refs.execute({ name, file: other, line: 1, column: 17, scope }, ctx))),
      ).toBe(true)
    }),
  {
    git: true,
    files: {
      ".gitignore": "ignored.ts\n",
      "src/ignored.ts": "export function drawMarker() {}",
      "file.PNG": "export function drawMarker() {}",
      ".env": "secret=drawMarker",
      "node_modules/lib.ts": "export function drawMarker() {}",
      "src/icon.png/view.ts": [
        "export function drawMarker() {}",
        ...Array.from({ length: 20 }, (_, i) => "const row" + i + " = 1"),
      ].join("\n"),
      "src/icon.png/other.ts": "export function drawMarker() { return differentMarker() }",
    },
  },
)

it.instance(
  "workspace scans skip binary media by name but keep text assets and game scripts",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const symbol = yield* (yield* CodeSymbolTool).init()
      const refs = yield* (yield* CodeRefsTool).init()
      const name = "showBadge"
      for (const result of [yield* context.execute({ query: name }, ctx), yield* refs.execute({ name }, ctx)]) {
        expect(result.output).not.toContain("binary-")
        for (const file of ["game.gd", "view.tscn", "badge.svg", "model.gltf", "badge.gdshader", "route.ts"])
          expect(result.output).toContain(file)
      }
      expect((yield* symbol.execute({ name }, ctx)).output).toContain("game.gd:1")
    }),
  {
    files: {
      "game.gd": "func showBadge():\n    pass\n",
      "view.tscn": '[connection signal="ready" method="showBadge"]',
      "badge.svg": '<svg id="showBadge" />',
      "model.gltf": '{"name":"showBadge"}',
      "badge.gdshader": "void showBadge() {}",
      "icon.png/route.ts": "showBadge()",
      ...Object.fromEntries(["PNG", "WebP", "ogg", "glb", "blend"].map((ext) => [`binary-test.${ext}`, "showBadge"])),
    },
  },
)

it.instance(
  "RCI keeps time-limited matches as candidates and does not rescan or infer uniqueness",
  () =>
    Effect.gen(function* () {
      const rg = yield* Ripgrep.Service
      const budgets: (number | undefined)[] = []
      const limited: Ripgrep.Interface = {
        ...rg,
        search: (input) =>
          Effect.gen(function* () {
            budgets.push(input.budget?.maxDurationMs)
            const found = yield* rg.search(input)
            return input.file ? found : { ...found, partial: true, timedOut: true, capped: true }
          }),
      }
      const context = yield* (yield* CodeContextTool.pipe(Effect.provideService(Ripgrep.Service, limited))).init()
      const symbol = yield* (yield* CodeSymbolTool.pipe(Effect.provideService(Ripgrep.Service, limited))).init()
      const refs = yield* (yield* CodeRefsTool.pipe(Effect.provideService(Ripgrep.Service, limited))).init()
      const name = "drawMarker"
      const definition = yield* symbol.execute({ name, scope: "." }, ctx)
      expect(definition.metadata).not.toHaveProperty("sourceRows")
      expect(definition.output).not.toContain("return 1")
      for (const result of [
        definition,
        yield* context.execute({ query: "drawMarker draw", maxBytes: 512 }, ctx),
        yield* refs.execute({ name }, ctx),
      ]) {
        expect(result.output).toContain("drawing.ts")
        expect(result.output).toMatch(/timed out.*scope/i)
        expect(result.metadata.truncated).toBe(true)
      }
      const scoped = yield* symbol.execute({ name, scope: "src" }, ctx)
      expect(scoped.output).toContain("return 1")
      expect(budgets).toEqual([10_000, 10_000, 10_000, undefined])
    }),
  { files: { "src/drawing.ts": "export function drawMarker() { return 1 }\n" } },
)

it.instance(
  "keeps a matching line and a separate caller under a tight context budget",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const result = yield* context.execute({ query: "drawMarker", maxBytes: 512 }, ctx)
      expect(result.output).toContain("definition.ts:4\n3: // 汉")
      expect(result.output).toContain("\n4: export function drawMarker() {}\n[EOF]")
      expect(result.output).not.toContain("\n5: ")
      expect(result.output).not.toContain("2: // 汉")
      expect(result.output).toContain("use.ts:1")
      expect(result.metadata).toMatchObject({ truncated: true, blocks: 2 })
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(512)
    }),
  {
    files: {
      "definition.ts": `${`// ${"汉".repeat(100)}\n`.repeat(3)}export function drawMarker() {}\n`,
      "use.ts": "drawMarker()\n",
    },
  },
)

it.instance(
  "retains nearby calls just outside either edge of the definition excerpt",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const result = yield* context.execute({ query: "drawMarker" }, ctx)
      expect(result.metadata).toMatchObject({ truncated: false, blocks: 1 })
      expect(result.output).toContain("1: drawMarker()")
      expect(result.output).toContain("5: export function drawMarker")
      expect(result.output).toContain("10: drawMarker()")
      expect(result.output).toContain("11: drawMarker()")
    }),
  {
    files: {
      "view.ts": "drawMarker()\n\n\n\nexport function drawMarker() {}\n\n\n\n\ndrawMarker()\ndrawMarker()\n",
    },
  },
)

it.instance("merges overlapping windows from the same file", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const context = yield* (yield* CodeContextTool).init()
    const lines = Array.from({ length: 25 }, (_, i) =>
      i === 9 || i === 16 ? "recordMcpCall()" : `const line${i + 1} = 1`,
    )
    yield* Effect.promise(() =>
      fs
        .mkdir(path.join(directory, "src"), { recursive: true })
        .then(() => fs.writeFile(path.join(directory, "src", "long.ts"), lines.join("\n") + "\n")),
    )
    const result = yield* context.execute({ query: "recordMcpCall" }, ctx)
    const label = path.join("src", "long.ts")
    expect(result.output.split(label).length - 1).toBe(1)
    expect(result.output.split("\n").filter((line) => line.startsWith("14: "))).toHaveLength(1)
  }),
)

it.instance(
  "merges both stronger excerpts when a lower-ranked match bridges them",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const result = yield* context.execute({ query: "drawMarker" }, ctx)
      expect(result.metadata).toMatchObject({ truncated: false, blocks: 1 })
      expect(result.output.split("\n")[0]).toBe("bridge.ts:1")
      const lines = Array.from(result.output.match(/^\d+:/gm) ?? [])
      expect(lines).toEqual(Array.from({ length: 11 }, (_, i) => `${i + 1}:`))
    }),
  {
    files: {
      "bridge.ts": [
        "export function drawMarker(): void",
        ...Array(4).fill("// body"),
        "// drawMarker()",
        ...Array(4).fill("// body"),
        "export function drawMarker() {}",
      ].join("\n"),
    },
  },
)

it.instance("rejects direct and linked workspace escapes", () =>
  Effect.gen(function* () {
    const { directory } = yield* TestInstance
    const outside = yield* tmpdirScoped()
    const symbol = yield* (yield* CodeSymbolTool).init()
    const file = path.join(outside, "outside.ts")
    yield* Effect.promise(() => fs.writeFile(file, "export const outside = 42"))
    yield* Effect.promise(() => fs.symlink(outside, path.join(directory, "link"), "junction"))
    for (const target of [file, "link/outside.ts"]) {
      expect(Exit.isFailure(yield* Effect.exit(symbol.execute({ file: target }, ctx)))).toBe(true)
    }
  }),
)

it.instance(
  "reserves hits across files within default and explicit budgets",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const query = "probeBudget"
      const first = yield* context.execute({ query }, ctx)
      const large = yield* context.execute({ query, maxBytes: 16384 }, ctx)
      const tight = yield* context.execute({ query, maxBytes: 4096 }, ctx)
      expect(context.description).toContain("12288")
      expect(first.metadata).toMatchObject({ files: 10, blocks: 10, truncated: false })
      expect(Buffer.byteLength(first.output)).toBeGreaterThan(4096)
      expect(Buffer.byteLength(first.output)).toBeLessThanOrEqual(12288)
      expect(Buffer.byteLength(large.output)).toBeGreaterThanOrEqual(Buffer.byteLength(first.output))
      expect(Buffer.byteLength(large.output)).toBeLessThanOrEqual(16384)
      expect(tight.metadata).toMatchObject({ files: 10, blocks: 10, truncated: true })
      expect(Buffer.byteLength(tight.output)).toBeLessThanOrEqual(4096)
      for (let i = 0; i < 10; i++) {
        expect(first.output).toContain(`unit${i}.ts:4\n`)
        expect(first.output).toContain(`3: // before ${i}\n4: probeBudget(${i})\n5: // after ${i}`)
        expect(tight.output).toContain(`unit${i}.ts:4\n`)
        expect(tight.output).toContain(`4: probeBudget(${i})`)
      }
    }),
  {
    files: Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => [
        `unit${i}.ts`,
        [
          `// ${"红".repeat(120)}`,
          "",
          `// before ${i}`,
          `probeBudget(${i})`,
          `// after ${i}`,
          `// ${"字".repeat(120)}`,
        ].join("\n"),
      ]),
    ),
  },
)

it.instance(
  "summarizes overloads without unrelated bodies and supports qualified member names",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeSymbolTool).init()
      const many = yield* tool.execute({ name: "load" }, ctx)
      expect(many.output).toContain("in Cache")
      expect(many.output).toContain("in Disk")
      expect(many.output).toContain("load(int id)")
      expect(many.output).not.toContain("return 8")
      const one = yield* tool.execute({ name: "Disk.load" }, ctx)
      expect(one.output).toContain("return 8")
      expect(one.output).not.toContain("Cache")
    }),
  {
    files: {
      "Store.java":
        "class Cache {\n public int load(int id) { return 3; }\n public int load(String id) { return 4; }\n}\nclass Disk {\n public int load(int id) { return 8; }\n}",
    },
  },
)

it.instance("recovers precise identifiers past capped broad hits, including short acronyms in both orders", () =>
  Effect.gen(function* () {
    const tool = yield* (yield* CodeContextTool).init()
    const { directory } = yield* TestInstance
    const filler = "const privateValue = 0 // common\n".repeat(3100)
    const marker = "export function locateReview() { return 'PR' }\n"
    for (const text of [filler + marker, marker + filler]) {
      yield* Effect.promise(() => fs.writeFile(path.join(directory, "reviews.ts"), text))
      for (const query of ["PR 评论", "pr 评论", "locateReview common"]) {
        const result = yield* tool.execute({ query }, ctx)
        expect(result.output).toContain("function locateReview")
        expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(12288)
      }
    }
  }),
)

it.instance(
  "limits Godot inheritance and preloads to one visible hop within the project and scope",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeContextTool).init()
      const params = { query: "start_battle", imports: true }
      const result = yield* tool.execute(params, ctx)
      const hints = result.output.split("Local import candidates:")[1]
      expect(hints).toContain("base.gd")
      expect(hints).toContain("spell.gd")
      expect(hints).not.toMatch(/hidden|outside|other|grandchild|fake|dynamic/)
      const scoped = yield* tool.execute({ ...params, scope: "game/actors" }, ctx)
      const inside = scoped.output.split("Local import candidates:")[1]
      expect(inside).toContain("base.gd")
      expect(inside).not.toContain("spell.gd")
    }),
  {
    git: true,
    files: {
      ".gitignore": "game/hidden.gd\n",
      "project.godot": "",
      "game/project.godot": "",
      "game/actors/hero.gd": [
        'extends "base.gd"',
        'const Spell := preload("res://spell.gd")',
        'var bad = load("res://../outside.gd")',
        'var hidden = load("res://hidden.gd")',
        'var computed = load("res://dynamic.gd" + suffix)',
        'const story = """',
        'const Fake = preload("res://fake.gd")',
        '"""',
        "func start_battle(): pass",
      ].join("\n"),
      "game/actors/base.gd": 'extends "grandchild.gd"',
      "game/actors/grandchild.gd": "extends Node",
      "game/spell.gd": "extends Resource",
      "game/hidden.gd": "",
      "game/fake.gd": "",
      "game/dynamic.gd": "",
      "outside.gd": "",
    },
  },
)

it.instance(
  "offers one hop of relative import candidates without ignored files or out-of-scope imports",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeContextTool).init()
      const asked: string[] = []
      const result = yield* tool.execute(
        { query: "renderView", imports: true, scope: "src" },
        {
          ...ctx,
          ask: (req) =>
            Effect.sync(() => {
              asked.push(req.permission)
            }),
        },
      )
      expect(asked).toContain("glob")
      expect(result.output).toContain("Local import candidates")
      expect(result.output).toContain("item.ts")
      expect(result.output.split("Local import candidates").at(-1)).not.toMatch(/hidden|outside|other|grandchild/)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(12288)
      const plain = yield* tool.execute({ query: "renderView" }, ctx)
      expect(plain.output).not.toContain("Local import")
    }),
  {
    git: true,
    files: {
      ".gitignore": "src/hidden.ts\n",
      "src/view.ts":
        "import {item} from './item'\nimport './hidden'\nimport '../outside'\nexport function renderView(){return item}\n",
      "src/item.ts": "import './grandchild'\nexport const item = true",
      "src/grandchild.ts": "export const value=1",
      "src/hidden.ts": "export const value=2",
      "outside.ts": "export const value=3",
    },
  },
)

it.instance(
  "a unique function defaults to its complete body within the line and UTF-8 budgets",
  () =>
    Effect.gen(function* () {
      const symbol = yield* (yield* CodeSymbolTool).init()
      const args = { file: "battle.gd", name: "resume_battle" }
      const body = yield* symbol.execute(args, ctx)
      expect(body.output).toContain("battle.gd:1-84")
      expect(body.output).toEndWith("    return ready")
      expect(body.output).not.toContain("next_battle")
      expect(body.metadata).toMatchObject({ sourceRows: 84, sourceFirst: 1, truncated: false })
      expect(Buffer.byteLength(body.output)).toBeGreaterThan(4096)
      expect(Buffer.byteLength(body.output)).toBeLessThanOrEqual(8192)
      const compact = yield* symbol.execute({ ...args, maxBytes: 4096 }, ctx)
      expect(compact.output).toContain(" | func resume_battle")
      expect(compact.output).not.toContain("台词")
      expect(compact.metadata).not.toHaveProperty("sourceRows")
      const longer = yield* symbol.execute({ ...args, name: "next_battle" }, ctx)
      expect(longer.output).toContain("battle.gd:86-206")
      expect(longer.output).not.toContain("pass")
      const window = yield* symbol.execute({ ...args, lines: 86 }, ctx)
      expect(window.output).toEndWith("func next_battle():")
    }),
  {
    files: {
      "battle.gd": [
        "func resume_battle():",
        ...Array(82).fill(`    say("${"台词".repeat(9)}")`),
        "    return ready",
        "",
        "func next_battle():",
        ...Array(120).fill("    pass"),
      ].join("\n"),
    },
  },
)

it.instance(
  "a unique named declaration can show exact disk lines without expanding ambiguous matches",
  () =>
    Effect.gen(function* () {
      const symbol = yield* (yield* CodeSymbolTool).init()
      const one = yield* symbol.execute({ name: "Box.load", lines: 2 }, ctx)
      expect(one.output).toContain("box.ts:2-5")
      expect(one.output).toEndWith("  load() {\n    const item = '柚子'")
      expect(one.output).not.toContain("return item")
      expect(one.metadata).toMatchObject({ matches: 1, symbolFile: "box.ts", symbolStart: 2, symbolEnd: 5 })
      const location: Record<string, unknown> = one.metadata
      expect(location.symbolRevision).toMatch(/^[a-f0-9]{12}$/)
      const body = yield* symbol.execute({ name: "Box.load", lines: 80 }, ctx)
      expect(body.output).toContain("EOF")
      expect(body.output).toEndWith("  }\n}")
      const signature = yield* symbol.execute({ name: "Box.load", lines: 0 }, ctx)
      expect(signature.output).toContain(" | load()")
      expect(signature.output).not.toContain("柚子")
      expect(signature.metadata).toMatchObject({ symbolRevision: location.symbolRevision })
      expect(signature.metadata).not.toHaveProperty("sourceFirst")
      const header = yield* symbol.execute({ name: "run_job", lines: 0 }, ctx)
      expect(header.output).toContain("def run_job")
      expect(header.output).not.toContain("expensive")
      const last = yield* symbol.execute({ name: "run_job" }, ctx)
      expect(last.output.split("\n")[0]).toEndWith(" EOF")
      const context = yield* (yield* CodeContextTool).init()
      const end = yield* context.execute({ query: "run_job" }, ctx)
      expect(end.output).toContain("2:     expensive()\n[EOF]")
      expect(end.output).not.toContain("3: ")
      const ambiguous = yield* symbol.execute({ name: "load", lines: 10 }, ctx)
      expect(ambiguous.metadata).toMatchObject({ matches: 2 })
      expect(ambiguous.output).not.toContain("柚子")
      expect(ambiguous.output).not.toContain("other body")
      expect(ambiguous.metadata).not.toHaveProperty("sourceFirst")
      expect(ambiguous.metadata).not.toHaveProperty("symbolFile")
      const small = yield* symbol.execute({ name: "huge", lines: 4, maxBytes: 512 }, ctx)
      expect(small.output).toContain("Partial")
      expect(small.output).toContain("next")
      expect(small.metadata).not.toHaveProperty("symbolFile")
      expect(small.output).not.toContain("�")
      expect(small.output).not.toContain("汉")
      expect(Buffer.byteLength(small.output)).toBeLessThanOrEqual(512)
      const outline = yield* symbol.execute({ file: "box.ts", lines: 5 }, ctx)
      expect(outline.output).toContain("box.ts [outline]")
      expect(outline.output).toContain("method load")
      expect(outline.output).not.toContain("柚子")
    }),
  {
    files: {
      "jobs.py": "def run_job():\n    expensive()\n",
      "box.ts": "class Box {\r\n  load() {\r\n    const item = '柚子'\r\n    return item\r\n  }\r\n}\r\n",
      "other.ts": "function load() {\n  return 'other body'\n}\n",
      "long.ts": `function huge() {\n  return "${"汉".repeat(450)}"\n}\n`,
    },
  },
)

it.instance(
  "limits incidental chains in keyword searches and keeps distinct candidate files and locations",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const query = "build pending queue"
      const compact = yield* context.execute({ query }, ctx)
      const expanded = yield* context.execute({ query, maxBytes: 16384 }, ctx)
      for (const item of [compact, expanded]) {
        expect(item.output).toContain("buildPendingQueue()")
        expect(item.output).toContain("use.ts:1")
        expect(item.output).toContain("other.ts:1")
        expect(item.output).toContain("jobs.ts:1")
      }
      expect(compact.metadata.truncated).toBe(true)
      expect(compact.output).toContain("Partial")
      expect(Buffer.byteLength(compact.output)).toBeLessThan(Buffer.byteLength(expanded.output) / 2)
      expect(expanded.output).toContain("queue.consume(69)")
      const scoped = yield* context.execute({ query, scope: "isolated" }, ctx)
      expect(scoped.output).toContain("buildPendingQueue()")
      expect(scoped.metadata.truncated).toBe(true)
      expect(Buffer.byteLength(scoped.output)).toBeLessThan(1300)
    }),
  {
    files: {
      "isolated/jobs.ts":
        "export function buildPendingQueue() {\n" +
        Array.from({ length: 70 }, (_, i) => `  queue.consume(${i}) // consumes a pending job`).join("\n") +
        "\n}",
      "use.ts": "buildPendingQueue()\n",
      "other.ts": "export const pending = queue.size",
    },
  },
)

it.instance(
  "adds the enclosing declaration when task words occur only inside the body, without parsing more files",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeContextTool).init()
      const result = yield* tool.execute({ query: "pending invoice currency confirmation", scope: "in" }, ctx)
      expect(result.output).toContain("1: export function settle() {")
      expect(result.output).toContain("invoice")
      expect(result.output).not.toContain("unrelated")
      expect(result.output).not.toContain("outside")
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(4096)
    }),
  {
    files: {
      "in/actions.ts": [
        "export function settle() {",
        ...Array(10).fill("  prepare()"),
        "  const invoice = pending()",
        "  confirmation(invoice.currency)",
        "}",
        ...Array(10).fill(""),
        "export function unrelated() {}",
      ].join("\n"),
      "outside.ts": "export function outside() { pending(invoice, currency, confirmation) }",
    },
  },
)

it.instance(
  "paginates a compact outline without splitting records or skipping declarations on the same line",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeSymbolTool).init()
      const file = "nested/文件夹/module.ts"
      const names: string[] = []
      let offset = 0
      for (let i = 0; i < 8; i++) {
        const result = yield* tool.execute({ file, maxBytes: 512, offset }, ctx)
        expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(512)
        expect(result.output.replaceAll("\\", "/").split(file)).toHaveLength(2)
        expect(result.output).not.toContain("�")
        expect(result.metadata).toMatchObject({ matches: 48 })
        const page = Array.from(result.output.matchAll(/^(\d+)-(\d+) function (函数\d+) @(\d+):(\d+)$/gm))
        expect(page.length).toBeGreaterThan(0)
        names.push(...page.map((m) => m[3]))
        if (!result.metadata.truncated) break
        offset += page.length
        expect(result.output).toContain(`Next offset=${offset}`)
        expect(result.metadata).toMatchObject({ nextOffset: offset })
      }
      expect(names).toEqual(Array.from({ length: 48 }, (_, i) => `函数${i}`))
      expect((yield* tool.execute({ file, offset: 48 }, ctx)).output).toContain("End of outline")
      expect(Exit.isFailure(yield* Effect.exit(tool.execute({ file, name: "函数1", offset: 1 }, ctx)))).toBe(true)
    }),
  {
    files: {
      "nested/文件夹/module.ts": Array.from(
        { length: 24 },
        (_, i) => `function 函数${2 * i}() {} function 函数${2 * i + 1}() {}`,
      ).join("\n"),
    },
  },
)

it.instance(
  "finds English source from Chinese terms within the requested scope without another search",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeContextTool).init()
      const asks: string[] = []
      const request = {
        ...ctx,
        ask: (input: { permission: string }) =>
          Effect.sync(() => {
            asks.push(input.permission)
          }),
      }
      const found = yield* tool.execute({ query: "请求超时的中间件", scope: "src" }, request)
      expect(found.output.replaceAll("\\", "/")).toContain("src/middleware/timeout.go")
      expect(found.output).toContain("func Timeout(")
      expect(found.output).not.toContain("trap")
      expect(asks.filter((k) => k === "grep")).toHaveLength(1)
      expect(asks).toContain("read")
    }),
  {
    files: {
      "src/middleware/timeout.go": "package middleware\nfunc Timeout() {}\n",
      "src/debug.go": "package debug\nfunc debug() { log(request) }\n",
      "elsewhere.go": "package trap\nfunc Timeout() {}\n",
    },
  },
)

it.instance(
  "a capped scan can find separate rare terms without guessing a compound spelling",
  () =>
    Effect.gen(function* () {
      const tool = yield* (yield* CodeContextTool).init()
      const searches: string[] = []
      const result = yield* tool.execute(
        { query: "cache request dispatch", scope: "web" },
        {
          ...ctx,
          ask(input) {
            if (input.permission === "grep") searches.push(input.patterns[0])
            return Effect.void
          },
        },
      )
      expect(searches).toHaveLength(2)
      expect(searches[1]).toContain("dispatch")
      const requests: string[] = []
      const denied = yield* Effect.exit(
        tool.execute(
          { query: "cache request dispatch", scope: "web" },
          {
            ...ctx,
            ask(input) {
              requests.push(input.permission)
              return requests.length > 1 ? Effect.die(new Error("refine denied")) : Effect.void
            },
          },
        ),
      )
      expect(Exit.isFailure(denied)).toBe(true)
      expect(requests).toEqual(["grep", "grep"])
      expect(result.output).toContain("function dispatch()")
      expect(result.output).not.toContain("escaped")
      expect(result.metadata.truncated).toBe(true)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(4096)
    }),
  {
    files: {
      "web/actions.ts":
        "const cache = 1\n".repeat(3100) +
        "logRequest()\n".repeat(24) +
        "export function dispatch() { return request() }\n",
      "outside.ts": "export function dispatch() { return escaped() }\n",
    },
  },
)

it.instance(
  "keeps a second hit but spends a tight multi-word budget on the matching function body",
  () =>
    Effect.gen(function* () {
      const context = yield* (yield* CodeContextTool).init()
      const result = yield* context.execute({ query: "render badge", maxBytes: 640 }, ctx)
      expect(result.output).toContain("func render_badge():")
      expect(result.output).toContain("draw_icon()")
      expect(result.output).toContain("caller.gd:1")
      expect(result.metadata.truncated).toBe(true)
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(640)
    }),
  {
    files: {
      "badge.gd":
        ("# " + "a".repeat(220) + "\n").repeat(3) +
        [
          "func render_badge():",
          "  if hidden:",
          "    return",
          "  load_assets()",
          "  set_size()",
          "  set_color()",
          "  draw_icon()",
        ].join("\n"),
      "caller.gd": "func call_it(): render_badge()\n",
    },
  },
)
