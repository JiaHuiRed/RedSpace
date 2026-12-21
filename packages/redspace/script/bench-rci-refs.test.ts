// Opt-in local benchmark. Only the generated project below is opened by Godot.
// The same file runs against the pre-change worktree for a paired comparison.
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { createConnection } from "node:net"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { CrossSpawnSpawner } from "@redcode-ai/core/cross-spawn-spawner"
import { Agent } from "@/agent/agent"
import { Ripgrep } from "@/file/ripgrep"
import { LSP } from "@/lsp/lsp"
import { MessageID, SessionID } from "@/session/schema"
import { CodeRefsTool } from "@/tool/rci-refs"
import type { Tool } from "@/tool/tool"
import { Truncate } from "@/tool/truncate"
import { TestInstance } from "../test/fixture/fixture"
import { testEffect } from "../test/lib/effect"

const out = process.env.RCI_REFS_BENCH
const port = Number(process.env.REDCODE_GDSCRIPT_LSP_PORT ?? 6005)
const it = testEffect(
  Layer.mergeAll(
    CrossSpawnSpawner.defaultLayer,
    Agent.defaultLayer,
    AppFileSystem.defaultLayer,
    Ripgrep.defaultLayer,
    Truncate.defaultLayer,
    LSP.defaultLayer,
  ),
)
const ctx: Tool.Context = {
  sessionID: SessionID.make("ses_refs"),
  messageID: MessageID.make("msg_refs"),
  agent: "explore",
  abort: AbortSignal.any([]),
  messages: [],
  metadata: () => Effect.void,
  ask: () => Effect.void,
}
const files = {
  "project.godot": 'config_version=5\n[application]\nconfig/name="RCI test"\n',
  "hero.gd": [
    "class_name RciHero",
    "extends Node",
    "",
    "func add_bonus(value: int) -> int:",
    "\treturn value + 2",
    "",
    "func heal() -> void:",
    "\tadd_bonus(5)",
    "\tself.add_bonus(4)",
    "\t# add_bonus(8)",
    '\tprint("add_bonus")',
    '\tprint("""text',
    "add_bonus(4)",
    'end""")',
    "",
    "func on_hit() -> void:",
    "\tpass",
    "",
    "func connect_hit() -> void:",
    "\tready.connect(on_hit)",
    "",
    "func shared() -> void:",
    "\tpass",
    "",
    "func run_local() -> void:",
    "\tshared()",
    "",
  ].join("\n"),
  "call.gd": "extends Node\nfunc cast(hero: RciHero) -> void:\n\thero.add_bonus(3)\n",
  "other.gd": "extends Node\nfunc shared() -> void:\n\tpass\nfunc test() -> void:\n\tshared()\n",
  "ui.tscn": [
    "[gd_scene load_steps=2 format=3]",
    '[ext_resource type="Script" path="res://hero.gd" id="1"]',
    '[node name="Hero" type="Node"]',
    'script = ExtResource("1")',
    '[connection signal="ready" from="." to="." method="on_hit"]',
    "",
  ].join("\n"),
  "lib.py": 'def score_up(value):\n    return value + 2\n\nprint(score_up(1))\n# score_up(0)\nprint("score_up")\n',
  "use.py": "from lib import score_up\nprint(score_up(2))\n",
  "pyrightconfig.json": '{"include":["*.py"]}',
  "lib.ts": "export function scoreUp(n: number) { return n + 2 }\n// scoreUp(4)\n",
  "use.ts": 'import { scoreUp } from "./lib"\nscoreUp(7)\n',
  "tsconfig.json": '{"include":["*.ts"]}',
  "lib.cpp": "int score_points(int n) { return n+2; }\nint play() { return score_points(5); }\n// score_points(2)\n",
}
const cases = [
  { name: "add_bonus" },
  { name: "on_hit" },
  { name: "shared", file: "hero.gd", line: 22, column: 6 },
  { name: "shared" },
  { name: "scoreUp" },
  { name: "score_up" },
  { name: "score_points" },
  { name: "RciHero.shared" },
]
// Null requires an ambiguous text result. Otherwise compare exact positions,
// including declarations and excluding decoys, strings and comments.
const expected = [
  ["call.gd:3:7", "hero.gd:4:6", "hero.gd:8:2", "hero.gd:9:7"],
  ["hero.gd:16:6", "hero.gd:20:16"],
  ["hero.gd:22:6", "hero.gd:26:2"],
  null,
  ["lib.ts:1:17", "use.ts:1:10", "use.ts:2:1"],
  ["lib.py:1:5", "lib.py:4:7", "use.py:1:17", "use.py:2:7"],
  ["lib.cpp:1:5", "lib.cpp:2:21"],
  ["hero.gd:22:6", "hero.gd:26:2"],
]
// Run without an editor before starting any language server. Verify declaration, local
// evidence and caller separately. A text match must never be counted as a semantic result.
const offline = [
  [undefined, "RciHero.add_bonus", "hero.gd:4:6", "return value + 2", "call.gd:3:7"],
  ["go", "Actor.Heal", "a.go:3:16", "a.life += 1", "a.go:6:"],
  ["rs", "Actor.heal", "a.rs:3:8", "self.life += 2", "a.rs:7:"],
  ["java", "Actor.heal", "A.java:2:8", "life += 3", "A.java:5:"],
  ["cs", "Actor.Heal", "A.cs:2:8", "life += 4", "A.cs:5:"],
] as const
const offlineFiles = {
  "go/a.go":
    "package a\ntype Actor struct{ life int }\nfunc (a Actor) Heal() {\n a.life += 1\n}\nfunc run(a Actor) { a.Heal() }\n",
  "rs/a.rs":
    "struct Actor { life: i32 }\nimpl Actor {\n    fn heal(&mut self) {\n        self.life += 2;\n    }\n}\nfn run(a: &mut Actor) { a.heal(); }\n",
  "java/A.java": "class Actor { int life;\n  void heal() {\n    life += 3;\n  }\n  void run() { heal(); }\n}\n",
  "cs/A.cs": "class Actor { int life;\n  void Heal() {\n    life += 4;\n  }\n  void Run() { Heal(); }\n}\n",
}
const ready = () =>
  new Promise<boolean>((resolve) => {
    const client = createConnection({ host: "127.0.0.1", port })
    client.once("connect", () => {
      client.destroy()
      resolve(true)
    })
    client.once("error", () => resolve(false))
  })
if (out)
  it.instance(
    "reference precision and cold/warm return sizes",
    () =>
      Effect.gen(function* () {
        const dir = (yield* TestInstance).directory
        const tool = yield* (yield* CodeRefsTool).init()
        yield* Effect.promise(async () => {
          await fs.mkdir(path.join(dir, "node_modules"), { recursive: true })
          await fs.symlink(
            path.dirname(require.resolve("typescript/package.json")),
            path.join(dir, "node_modules/typescript"),
            process.platform === "win32" ? "junction" : "dir",
          )
          expect(await ready()).toBe(false)
        })
        const offlineRows: { name: string; scope?: string; ms: number; output: string }[] = []
        for (const [scope, name, location, evidence, caller] of offline) {
          const start = performance.now()
          const result = yield* tool.execute({ name, scope }, { ...ctx, extra: { lspDenied: true } })
          offlineRows.push({ name, scope, ms: performance.now() - start, output: result.output })
          expect(result.metadata.mode).toBe("text")
          for (const value of [location, caller, "not verified bindings"]) expect(result.output).toContain(value)
          if (process.env.RCI_REFS_BASELINE !== "1") {
            expect(result.output).toContain(evidence)
            if (!scope) expect(result.output).toContain("[string] add_bonus(4)")
          }
        }
        yield* Effect.promise(() => Bun.write(out + ".offline", JSON.stringify(offlineRows, null, 2)))
        const engine = yield* Effect.acquireRelease(
          Effect.sync(() =>
            Bun.spawn(
              [
                "godot",
                "--headless",
                "--editor",
                "--path",
                dir,
                "--lsp-port",
                String(port),
                "--dap-port",
                String(port + 1),
              ],
              { stdout: "ignore", stderr: "ignore" },
            ),
          ),
          (child) =>
            Effect.promise(async () => {
              child.kill()
              await child.exited
            }),
        )
        const started = yield* Effect.promise(async () => {
          for (let i = 0; i < 250 && engine.exitCode === null; i++) {
            if (await ready()) return true
            await Bun.sleep(100)
          }
          return false
        })
        expect(started).toBe(true)
        const rows: { round: number; params: (typeof cases)[number]; ms: number; mode: string; output: string }[] = []
        for (const round of [1, 2, 3]) {
          for (const params of cases) {
            const start = performance.now()
            const result = yield* tool.execute(params, ctx)
            rows.push({
              round,
              params,
              ms: Math.round(performance.now() - start),
              mode: result.metadata.mode,
              output: result.output,
            })
          }
        }
        yield* Effect.promise(() => Bun.write(out, JSON.stringify(rows, null, 2)))
        expect(rows.length).toBe(cases.length * 3)
        if (process.env.RCI_REFS_BASELINE !== "1") {
          for (const [index, row] of rows.entries()) {
            const targets = expected[index % cases.length]
            if (!targets) {
              expect(row.mode).toBe("text")
              expect(row.output).toContain("Multiple declarations")
              continue
            }
            expect(row.mode).toBe("semantic")
            const positions: string[] = row.output.match(/^\S+:\d+:\d+(?= \[)/gm) ?? []
            expect(positions.sort()).toEqual(targets.toSorted())
            if (row.params.name === "on_hit")
              expect(row.output).toContain("Scene connections (text candidates): ui.tscn:5")
          }
        }
      }),
    {
      files: { ...files, ...offlineFiles },
      config: { lsp: { eslint: { disabled: true }, biome: { disabled: true }, oxlint: { disabled: true } } },
    },
    120_000,
  )
