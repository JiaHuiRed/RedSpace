import { describe, expect } from "bun:test"
import { Effect } from "effect"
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
        for (const name of ["attach", "acp", "serve", "web", "github"]) {
          expect(result.stderr).toContain("redcode " + name)
        }
        expect(result.stderr).not.toMatch(
          /redcode (?:agent|auth|companion|completion|console|db|debug|doctor|export|import|mcp|models|plug|plugin|pr|providers|run|session|stats|uninstall|upgrade)\b/,
        )
      }),
    60_000,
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
