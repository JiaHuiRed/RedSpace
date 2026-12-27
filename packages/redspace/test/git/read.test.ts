import { $ } from "bun"
import { expect } from "bun:test"
import { Effect, Layer } from "effect"
import fs from "node:fs/promises"
import path from "node:path"
import { File } from "@/file"
import { Git } from "@/git"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.merge(Git.defaultLayer, File.defaultLayer))

it.instance(
  "automatic Git and file previews use raw text without running configured conversions",
  () =>
    Effect.gen(function* () {
      const cwd = (yield* TestInstance).directory
      const git = yield* Git.Service
      const marker = path.join(cwd, ".git", "converted")
      yield* Effect.promise(async () => {
        await fs.writeFile(path.join(cwd, "tracked.txt"), "before\n")
        await $`git add tracked.txt`.cwd(cwd).quiet()
        await $`git commit -m base`.cwd(cwd).quiet()
        await fs.writeFile(path.join(cwd, "tracked.txt"), "after\n")
        await fs.writeFile(path.join(cwd, "new.txt"), "new\n")
        await fs.writeFile(path.join(cwd, ".gitattributes"), "*.txt filter=Mixed.Name diff=preview\n")
        await fs.writeFile(
          path.join(cwd, ".git", "included"),
          [
            '[filter "Mixed.Name"]',
            "  clean = echo clean >>.git/converted && cat",
            "  required = true",
            '[diff "preview"]',
            "  textconv = echo textconv >>.git/converted && cat",
            "  command = echo external >>.git/converted",
            "",
          ].join("\n"),
        )
        await $`git config include.path included`.cwd(cwd).quiet()
      })
      expect((yield* git.status(cwd)).some((item) => item.file === "tracked.txt")).toBe(true)
      expect((yield* git.stats(cwd, "HEAD"))[0]?.additions).toBe(1)
      expect(yield* git.show(cwd, "HEAD", "tracked.txt")).toBe("before\n")
      expect((yield* git.patchAll(cwd, "HEAD")).text).toContain("+after")
      expect((yield* git.patchUntracked(cwd, "new.txt")).text).toContain("+new")
      expect((yield* git.patchUntrackedBatch(cwd, ["new.txt"]))?.text).toContain("+new")
      expect((yield* File.use.status()).some((item) => item.path === "tracked.txt")).toBe(true)
      expect((yield* File.use.read("tracked.txt")).diff).toContain("+after")
      expect(yield* Effect.promise(() => fs.stat(marker).catch(() => undefined))).toBeUndefined()

      // A process driver from a different scope must not slip through a cached probe.
      const global = path.join(cwd, ".git", "test-global")
      yield* Effect.promise(() =>
        fs.writeFile(global, '[filter "Mixed.Name"]\n  process = echo process >>.git/converted\n'),
      )
      const env = { GIT_CONFIG_GLOBAL: global, GIT_CONFIG_NOSYSTEM: "1" }
      expect((yield* git.run(["diff", "HEAD"], { cwd, env })).text()).toContain("+after")
      const check = yield* git.command(["status", "--porcelain"], { cwd, env, isolateFilters: true, maxOutputBytes: 1 })
      expect(check.code).toBe(0)
      expect(check.truncated).toBe(true)
      const redirected = yield* git.command(["status", "--porcelain"], {
        cwd,
        env: { GIT_CONFIG: global },
        isolateFilters: true,
      })
      expect(redirected.code).not.toBe(0)
      expect(yield* Effect.promise(() => fs.stat(marker).catch(() => undefined))).toBeUndefined()
      expect((yield* git.command(["add", "tracked.txt"], { cwd })).code).toBe(0)
      expect(yield* Effect.promise(() => fs.readFile(marker, "utf8"))).toContain("clean")
    }),
  { git: true },
)

it.instance(
  "an unreadable Git configuration cannot be reported as a clean worktree",
  () =>
    Effect.gen(function* () {
      const cwd = (yield* TestInstance).directory
      const git = yield* Git.Service
      yield* Effect.promise(() => fs.appendFile(path.join(cwd, ".git", "config"), "\n[broken\n"))
      expect((yield* Effect.exit(git.status(cwd)))._tag).toBe("Failure")
      expect((yield* Effect.exit(File.use.status()))._tag).toBe("Failure")
    }),
  { git: true },
)
