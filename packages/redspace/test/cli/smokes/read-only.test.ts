import { describe, expect } from "bun:test"
import { Database } from "bun:sqlite"
import { Effect } from "effect"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { cliIt } from "../../lib/cli-process"

describe("RedSpace terminal entrypoints", () => {
  cliIt.live(
    "root help keeps the TUI and integration commands and omits standalone commands",
    ({ redcode }) =>
      Effect.gen(function* () {
        const result = yield* redcode.spawn(["--help"])
        redcode.expectExit(result, 0, "--help")
        expect(result.stderr).toContain("redcode [project]")
        expect(result.stderr).toContain("--partner")
        for (const name of ["attach", "acp", "serve", "web", "github", "storage"]) {
          expect(result.stderr).toContain("redcode " + name)
        }
        expect(result.stderr).not.toMatch(
          /redcode (?:agent|auth|companion|completion|console|db|debug|doctor|export|import|mcp|models|plug|plugin|pr|providers|run|session|stats|uninstall|upgrade)\b/,
        )
      }),
    60_000,
  )

  cliIt.live(
    "OpenAPI generation leaves the profile alone and storage backs up before migration",
    ({ redcode, home }) =>
      Effect.gen(function* () {
        const file = join(home, "legacy.db")
        const env = { REDCODE_DB: file }
        redcode.expectExit(yield* redcode.spawn(["generate"], { env }), 0, "generate")
        expect(existsSync(file)).toBeFalse()
        const original = new Database(file, { create: true })
        original.exec("CREATE TABLE original(id TEXT PRIMARY KEY)")
        original.close()
        const snapshot = join(home, "backup.db")
        const result = yield* redcode.spawn(["storage", "backup", "--backup", snapshot], { env })
        redcode.expectExit(result, 0, "storage backup")
        for (const path of [file, snapshot]) {
          using db = new Database(path, { readonly: true })
          expect(db.query("SELECT name FROM sqlite_schema WHERE type='table'").all()).toEqual([{ name: "original" }])
        }
      }),
    90_000,
  )

  cliIt.live(
    "retired command names cannot fall through to the TUI project positional",
    ({ redcode }) =>
      Effect.gen(function* () {
        for (const args of [["run"], ["--pure", "models"], ["auth"]]) {
          const result = yield* redcode.spawn(args)
          redcode.expectExit(result, 1, args.join(" "))
          expect(result.stderr).toContain("This command was removed")
        }
      }),
    90_000,
  )

  cliIt.live(
    "the startup benchmark still passes through instance-independent middleware",
    ({ redcode }) =>
      Effect.gen(function* () {
        const result = yield* redcode.spawn(["--pure", "debug", "startup"])
        redcode.expectExit(result, 0, "debug startup")
        expect(Number(result.stdout.trim())).toBeGreaterThan(0)
      }),
    60_000,
  )
})
