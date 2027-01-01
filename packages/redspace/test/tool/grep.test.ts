import { describe, expect } from "bun:test"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { Cause, Effect, Exit } from "effect"
import { GrepTool } from "../../src/tool/grep"
import { provideInstance, TestInstance, tmpdirScoped } from "../fixture/fixture"
import { Global } from "@redcode-ai/core/global"
import { Ripgrep } from "../../src/file/ripgrep"
import { AppFileSystem } from "@redcode-ai/core/filesystem"
import { git, githubBase } from "../fixture/git-reference"
import { pollWithTimeout, testEffect } from "../lib/effect"
import { Permission } from "../../src/permission"
import type * as Tool from "../../src/tool/tool"
import { Filesystem } from "@/util/filesystem"
import { toolContext } from "../fixture/tool-context"
import { referenceSearchLayer } from "../fixture/search"

const it = testEffect(referenceSearchLayer())
const scout = testEffect(referenceSearchLayer({ experimentalReference: true }))

const ctx = toolContext({ callID: "" })
const program = toolContext({ extra: { programmatic: true, programFormat: "json" } })

const root = path.join(__dirname, "../..")
const full = (p: string) => (process.platform === "win32" ? Filesystem.normalizePath(p) : p)

describe("tool.grep", () => {
  const nativeTest = process.platform !== "win32" || process.arch !== "x64" ? it.instance.skip : it.instance
  nativeTest(
    "uses native single-literal declarations inside the requested directory only",
    () =>
      Effect.gen(function* () {
        const { directory } = yield* TestInstance
        const rg = yield* Ripgrep.Service
        const input = { cwd: path.join(directory, "src"), words: ["lookupItem"], literal: true, signal: ctx.abort }
        const hints = yield* pollWithTimeout(rg.sample(input), "native scan unavailable")
        expect(hints.map((hit) => hit.line)).toEqual([3])
        const grep = yield* (yield* GrepTool).init()
        const args = { pattern: "lookupItem", path: "src", literal: true, maxResults: 1 }
        const found = yield* grep.execute(args, ctx)
        expect(found.metadata.matches).toBe(2)
        expect(found.output).toContain("Line 3: export function lookupItem()")
        const rest = yield* grep.execute({ ...args, cursor: found.metadata.nextCursor }, ctx)
        expect(rest.output).toContain("Line 1: lookupItem()")
        expect(rest.metadata.nextCursor).toBeUndefined()
      }),
    {
      files: {
        "src/index.ts": "lookupItem()\nexport function LookupItem() {}\nexport function lookupItem() {}\n",
        "other.ts": "export function lookupItem() {}\n",
      },
    },
  )

  it.instance("requires external authorization before searching through a workspace alias", function* () {
    const { directory } = yield* TestInstance
    const outside = yield* tmpdirScoped()
    const alias = path.join(directory, "alias")
    yield* Effect.promise(() => fs.writeFile(path.join(outside, "mod.ts"), "before\nhit\n"))
    yield* Effect.promise(() => fs.symlink(outside, alias, process.platform === "win32" ? "junction" : "dir"))
    const rg = yield* Ripgrep.Service
    const info = yield* GrepTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      search: () => Effect.die(new Error("unexpected disk scan")),
      sample: () => Effect.die(new Error("unexpected index query")),
    }))
    const grep = yield* info.init()
    const denied = yield* grep.execute({ pattern: "hit", literal: true, path: alias, context: 1 }, {
      ...ctx,
      ask: (req) => req.permission === "external_directory" ? Effect.die(new Error("external denied")) : Effect.void,
    }).pipe(Effect.exit)
    expect(Exit.isFailure(denied) && Cause.pretty(denied.cause)).toContain("external denied")
  })

  it.instance("merges overlapping context, keeps hits distinct and asks to read only the displayed files", function* () {
    const grep = yield* (yield* GrepTool).init()
    const asked: Array<[string, readonly string[]]> = []
    const result = yield* grep.execute(
      { pattern: "a.b", or: ["c+d"], include: "*.ts", exclude: "**/test/**", context: 1 },
      { ...ctx, ask: (req) => Effect.sync(() => { asked.push([req.permission, req.patterns]) }) },
    )
    expect(asked).toEqual([["grep", ["a.b", "c+d"]], ["read", ["mod.ts"]]])
    expect(result.metadata.matches).toBe(2)
    expect(result.output).toContain("1| before\n  Line 2: a.b\n  3| 中文 😀\n  Line 4: c+d\n  5| after")
    expect(result.output.match(/中文/g)).toHaveLength(1)
    expect(result.output).not.toMatch(/unrelated|excluded|\.md/)
    const denied = yield* grep.execute({ pattern: "before", context: 1 }, {
      ...ctx,
      ask: (req) => req.permission === "read" ? Effect.die(new Error("read denied")) : Effect.void,
    }).pipe(Effect.exit)
    expect(Exit.isFailure(denied) && Cause.pretty(denied.cause)).toContain("read denied")
  }, { files: { "mod.ts": "before\r\na.b\r\n中文 😀\r\nc+d\r\nafter\r\nunrelated", "test/t.ts": "excluded a.b", "note.md": "c+d" } })

  it.instance("pages distinct files after counting matching lines, not occurrences or the current page", function* () {
    const grep = yield* (yield* GrepTool).init()
    const input = { pattern: "hit", output_mode: "count", maxResults: 1 } as const
    const first = yield* grep.execute(input, ctx)
    expect(first.metadata.matches).toBe(3)
    expect(first.metadata.nextCursor).toBeString()
    expect(first.output).toContain(`nextCursor: ${first.metadata.nextCursor}`)
    const second = yield* grep.execute({ ...input, cursor: first.metadata.nextCursor }, ctx)
    expect(second.metadata.nextCursor).toBeUndefined()
    const pages = first.output + "\n" + second.output
    expect(pages.match(/a\.ts: 2$/gm)).toHaveLength(1)
    expect(pages.match(/b\.ts: 1$/gm)).toHaveLength(1)
    const files = yield* grep.execute({ pattern: "hit", output_mode: "files_with_matches" }, ctx)
    expect(files.output.match(/\.ts$/gm)).toHaveLength(2)
    expect(files.output).not.toMatch(/Line |first hit|second hit/)
    const page = JSON.parse((yield* grep.execute(input, program)).output)
    expect(page).toMatchObject({ matches: 3, fileCount: 2, partial: false, truncated: true, nextCursor: first.metadata.nextCursor })
    expect(page.files).toHaveLength(1)
    expect(page.files[0].count).toBe(page.files[0].path.endsWith("a.ts") ? 2 : 1)
    expect(page.files[0].lines).toBeUndefined()
    const names = JSON.parse((yield* grep.execute({ pattern: "hit", output_mode: "files_with_matches" }, program)).output)
    expect(names.files).toHaveLength(2)
    expect(Object.keys(names.files[0])).toEqual(["path"])
    const changed = yield* grep.execute({ ...input, pattern: "first", cursor: first.metadata.nextCursor }, ctx).pipe(Effect.exit)
    expect(Exit.isFailure(changed) && Cause.pretty(changed.cause)).toContain("cursor")
  }, { files: { "a.ts": "first hit hit\nsecond hit\n", "b.ts": "first hit\n" } })

  it.instance("keeps page order when FFF warms, and rejects cursors after edits or filter changes", function* () {
    const { directory } = yield* TestInstance
    const rg = yield* Ripgrep.Service
    let ready = false
    const info = yield* GrepTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      sample: (args) => Effect.sync(() => {
        expect(args.cwd).toBe(path.join(directory, "src"))
        expect(args.words).toEqual(["a.b"])
        if (ready) return [{ file: "a.ts", line: 4, text: "const n = a.b" }]
      }),
    }))
    const grep = yield* info.init()
    const input = { pattern: "a.b", literal: true, path: "src", maxResults: 1 }
    const first = yield* grep.execute(input, ctx)
    expect(first.metadata.matches).toBe(3)
    expect(first.output).toContain("Line 1: a.b")
    ready = true
    const second = yield* grep.execute({ ...input, cursor: first.metadata.nextCursor, maxResults: 2 }, ctx)
    expect(second.output).toContain("Line 3: a.b")
    expect(second.output).toContain("Line 4: const n = a.b")
    expect(second.metadata.nextCursor).toBeUndefined()
    const warm = yield* grep.execute(input, ctx)
    expect(warm.output).toContain("Line 4: const n = a.b")
    const changed = yield* grep.execute({ ...input, include: "*.ts", cursor: warm.metadata.nextCursor }, ctx).pipe(Effect.exit)
    expect(Exit.isFailure(changed) && Cause.pretty(changed.cause)).toContain("cursor")
    yield* Effect.promise(() => fs.writeFile(path.join(directory, "src/a.ts"), "nothing\n"))
    const stale = yield* grep.execute({ ...input, cursor: warm.metadata.nextCursor }, ctx).pipe(Effect.exit)
    expect(Exit.isFailure(stale) && Cause.pretty(stale.cause)).toContain("cursor")
  }, { files: { "src/a.ts": "a.b\naxb\na.b\nconst n = a.b\n", "outside.ts": "a.b\n" } })

  it.instance("fits UTF-8 pages, keeping late matches visible and advancing by displayed hits", function* () {
    const { directory } = yield* TestInstance
    const file = path.join(directory, "long.txt")
    yield* Effect.promise(() => fs.writeFile(file, `${"中文😀".repeat(800)}needle\n`.repeat(18)))
    const grep = yield* (yield* GrepTool).init()
    const input = { pattern: "needle", path: file, context: 2 }
    const first = yield* grep.execute(input, ctx)
    const shown = first.output.match(/Line \d+:/g)?.length ?? 0
    expect(shown).toBeGreaterThan(0)
    expect(first.output.match(/Line \d+: .*needle/g)).toHaveLength(shown)
    expect(first.output).not.toContain("�")
    expect(Buffer.byteLength(first.output)).toBeLessThanOrEqual(32 * 1024)
    expect(first.metadata.nextCursor).toBeString()
    const next = yield* grep.execute({ ...input, cursor: first.metadata.nextCursor }, ctx)
    expect(next.output).toContain(`Line ${shown + 1}:`)
    const json = yield* grep.execute(input, program)
    const page = JSON.parse(json.output)
    expect(Buffer.byteLength(json.output)).toBeLessThanOrEqual(32 * 1024)
    expect(page.files[0].lines[0]).toMatchObject({ match: true, line: 1, clipped: true })
    expect(page.files[0].lines[0].text).toContain("needle")
    expect(page.nextCursor).toBeString()
    const more = JSON.parse((yield* grep.execute({ ...input, cursor: page.nextCursor }, program)).output)
    const hits = page.files[0].lines.filter((row: { match: boolean }) => row.match)
    expect(more.files[0].lines.find((row: { match: boolean }) => row.match).line).toBe(hits.length + 1)
  })

  it.instance("includes adjacent matches as context across pages without charging them as displayed hits", function* () {
    const grep = yield* (yield* GrepTool).init()
    const input = { pattern: "hit", maxResults: 1, context: 1 }
    const first = yield* grep.execute(input, ctx)
    expect(first.output).toContain("Line 1: hit one\n  2| hit two")
    const next = yield* grep.execute({ ...input, cursor: first.metadata.nextCursor }, ctx)
    expect(next.output).toContain("1| hit one\n  Line 2: hit two")
    expect(next.metadata.nextCursor).toBeUndefined()
  }, { files: { "hits.ts": "hit one\nhit two\n" } })

  it.instance("marks a clipped line even when the scan and hit list are complete", function* () {
    const grep = yield* (yield* GrepTool).init()
    const result = yield* grep.execute({ pattern: "needle" }, program)
    const page = JSON.parse(result.output)
    expect(page.files[0].lines[0]).toMatchObject({ clipped: true, text: "needle" + "x".repeat(1994) })
    expect(page).toMatchObject({ partial: false, truncated: true, matches: 1 })
    expect(page.nextCursor).toBeUndefined()
    expect(page.warning).toContain("clipped")
  }, { files: { "long.txt": "needle" + "x".repeat(2100) } })

  it.instance("keeps capped counts visibly partial and pages the same bounded scan", function* () {
    const { directory } = yield* TestInstance
    const fs = yield* AppFileSystem.Service
    for (const file of ["z.txt", "b.txt", "a.txt"]) {
      yield* fs.writeWithDirs(path.join(directory, file), "hit\n".repeat(2501))
    }
    const grep = yield* (yield* GrepTool).init()
    const input = { pattern: "hit", output_mode: "count", maxResults: 1 } as const
    const first = yield* grep.execute(input, ctx)
    expect(first.metadata).toMatchObject({ matches: 5000, capped: true, truncated: true })
    expect(first.metadata.nextCursor).toBeString()
    const next = yield* grep.execute({ ...input, cursor: first.metadata.nextCursor }, ctx)
    const pages = first.output + "\n" + next.output
    expect(pages).toContain("a.txt: 2501+")
    expect(pages).toContain("b.txt: 2499+")
    expect(pages).not.toContain("z.txt")
    expect(next.metadata.nextCursor).toBeUndefined()
    expect(next.metadata.truncated).toBe(true)
    expect(next.output).toContain("lower bounds")
  })

  it.instance("searches literal alternatives once and only promotes declarations still present on disk", function* () {
    const rg = yield* Ripgrep.Service
    const tool = yield* GrepTool.pipe(
      Effect.provideService(Ripgrep.Service, {
        ...rg,
        sample: () =>
          Effect.succeed([
            { file: "mod.ts", line: 4, text: "const total = a.b + 2" },
            { file: "mod.ts", line: 1, text: "stale" },
            { file: "ignored.md", line: 1, text: "c+d" },
          ]),
      }),
    )
    const grep = yield* tool.init()
    const asked: (readonly string[])[] = []
    const found = yield* grep.execute(
      { pattern: "a.b", or: ["c+d", "a.b"], include: "*.ts" },
      {
        ...ctx,
        ask: (req) =>
          Effect.sync(() => {
            asked.push(req.patterns)
          }),
      },
    )
    expect(asked).toEqual([["a.b", "c+d"]])
    expect(found.metadata.matches).toBe(2)
    expect(found.output).toContain("Line 1: c+d")
    expect(found.output.indexOf("Line 4:")).toBeLessThan(found.output.indexOf("Line 1:"))
    expect(found.output).not.toMatch(/ignored|stale|axb|ccccd/)
  }, { files: { "mod.ts": "c+d\naxb\nccccd\nconst total = a.b + 2\n", "ignored.md": "c+d" } })

  it.instance("reports oversized JSON records and keeps subsequent matches", function* () {
    const { directory } = yield* TestInstance
    const file = path.join(directory, "large.jsonl")
    const huge = "needle" + "x".repeat(1024 * 1024) + "\n"
    const grep = yield* (yield* GrepTool).init()
    const search = () => grep.execute({ path: file, pattern: "needle" }, ctx)
    yield* Effect.promise(() => fs.writeFile(file, huge))
    const skipped = yield* search()
    expect(skipped.output).toContain("oversized")
    expect(skipped.output).not.toContain("No files found")
    expect(skipped.metadata.truncated).toBe(true)
    yield* Effect.promise(() => fs.appendFile(file, "needle after\n"))
    const result = yield* search()
    expect(result.output).toContain("oversized")
    expect(result.output).toContain("Line 2: needle after")
    expect(result.metadata.matches).toBe(1)
  })

  it.instance("recovers one bounded UTF-8 fragment for an oversized literal in an authorized file", function* () {
    const { directory } = yield* TestInstance
    const file = path.join(directory, "index.jsonl")
    const prefix = "same.field\n" + "云🌱".repeat(40_000)
    const source = prefix + "same.field" + "🌱".repeat(100) + "\nsame.field after"
    yield* Effect.promise(() => fs.writeFile(file, source))
    const grep = yield* (yield* GrepTool).init()
    const input = { path: file, pattern: "same.field", literal: true }
    const result = yield* grep.execute(input, ctx)
    expect(result.output).toContain("Line 2 (fragment")
    expect(result.output).toContain("same.field🌱")
    expect(result.output).toContain("Line 3: same.field after")
    expect(result.output).not.toContain("�")
    expect(result.metadata).toMatchObject({ matches: 3, truncated: true })
    expect(Buffer.byteLength(result.output)).toBeLessThan(1024)
    const page = JSON.parse((yield* grep.execute(input, program)).output)
    expect(page.warning).toContain("oversized")
    expect(page.files[0].lines[1]).toMatchObject({ line: 2, match: true, clipped: true })
    expect(page.files[0].lines[1].byteStart).toBeLessThan(Buffer.byteLength(prefix))
    expect(page.files[0].lines[1].byteEnd).toBeGreaterThan(Buffer.byteLength(prefix))
    const stale = yield* grep.execute(input, {
      ...ctx, ask: (req) => req.permission === "read" ? Effect.promise(() => fs.writeFile(file, source + "!")) : Effect.void,
    })
    expect(stale.output).not.toContain("fragment")
    expect(stale.output).toContain("oversized")
  })

  it.live("basic search", function* () {
    const grep = yield* (yield* GrepTool).init()
    const result = yield* provideInstance(root)(
      grep.execute({ pattern: "export", path: path.join(root, "src/tool"), include: "*.ts" }, ctx),
    )
    expect(result.metadata.matches).toBeGreaterThan(0)
    expect(result.output).toContain("Found")
  })

  it.instance("no matches returns correct output", function* () {
    const test = yield* TestInstance
    yield* Effect.promise(() => Bun.write(path.join(test.directory, "test.txt"), "hello world"))
    const grep = yield* (yield* GrepTool).init()
    const result = yield* grep.execute({ pattern: "xyznonexistentpatternxyz123", path: test.directory }, ctx)
    expect(result.metadata.matches).toBe(0)
    expect(result.output).toBe("No files found")
  })

  it.instance("reports invalid patterns and missing paths as search failures", function* () {
    const { directory } = yield* TestInstance
    const grep = yield* (yield* GrepTool).init()
    const invalid = yield* Effect.exit(grep.execute({ pattern: "(", path: directory }, ctx))
    expect(Exit.isFailure(invalid) && Cause.pretty(invalid.cause)).toContain("regex parse error")
    const missing = yield* Effect.exit(
      grep.execute({ pattern: "needle", path: path.join(directory, "missing.txt") }, ctx),
    )
    expect(Exit.isFailure(missing) && Cause.pretty(missing.cause)).toContain("missing.txt")
  })

  it.instance("marks partial searches before displaying the usable matches", function* () {
    const { directory } = yield* TestInstance
    yield* Effect.promise(() => Bun.write(path.join(directory, "match.txt"), "needle\n"))
    const rg = yield* Ripgrep.Service
    // Use two explicit targets so partial failure does not depend on filesystem permissions.
    const info = yield* GrepTool.pipe(
      Effect.provideService(Ripgrep.Service, {
        ...rg,
        search: (input) => rg.search({ ...input, file: ["match.txt", "missing.txt"] }),
      }),
    )
    const result = yield* (yield* info.init()).execute({ path: directory, pattern: "needle" }, ctx)
    expect(result.output).toStartWith("Incomplete search")
    expect(result.output).toContain("missing.txt: not found")
    expect(result.output).not.toContain("os error")
    expect(result.output).toContain("Line 1: needle")
    expect(result.metadata.matches).toBe(1)
    expect(result.metadata).toMatchObject({ truncated: true, partial: true })
  })

  it.instance("never discloses sensitive or out-of-scope diagnostic paths even in count mode", function* () {
    const rg = yield* Ripgrep.Service
    const info = yield* GrepTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      search: (input) => rg.search({ ...input, file: ["match.txt", ".env.hidden", "../outside-missing.txt"] }),
    }))
    const result = yield* (yield* info.init()).execute({ pattern: "needle", output_mode: "count" }, ctx)
    expect(result.output).toContain("not found")
    expect(result.output).not.toContain(".env.hidden")
    expect(result.output).not.toContain("outside-missing")
    expect(result.output).toContain("1+")
    const json = yield* (yield* info.init()).execute({ pattern: "needle", output_mode: "count" }, program)
    expect(JSON.parse(json.output)).toMatchObject({
      partial: true, truncated: true, warning: expect.stringContaining("not found"), files: [{ count: 1 }],
    })
    expect(json.output).not.toMatch(/\.env|outside-missing/)
  }, { files: { "match.txt": "needle" } })

  it.instance("a single-file search does not disclose sibling names from diagnostics", function* () {
    const rg = yield* Ripgrep.Service
    const info = yield* GrepTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      search: (input) => rg.search({ ...input, file: ["match.txt", "sibling.txt"] }),
    }))
    const result = yield* (yield* info.init()).execute({ path: "match.txt", pattern: "needle" }, ctx)
    expect(result.output).toContain("not found")
    expect(result.output).not.toContain("sibling.txt")
    expect(result.output).toContain("Line 1: needle")
  }, { files: { "match.txt": "needle" } })

  it.instance("a vanished hit is incomplete, not an authoritative empty result", function* () {
    const rg = yield* Ripgrep.Service
    const info = yield* GrepTool.pipe(Effect.provideService(Ripgrep.Service, {
      ...rg,
      search: (input) => rg.search(input).pipe(Effect.tap(() => Effect.promise(() => fs.unlink(path.join(input.cwd, "gone.txt"))))),
    }))
    const result = yield* (yield* info.init()).execute({ pattern: "needle" }, ctx)
    expect(result.output).toContain("Incomplete search")
    expect(result.output).toContain("metadata")
    expect(result.output).not.toContain("No files found")
    expect(result.metadata).toMatchObject({ matches: 0, partial: true })
  }, { files: { "gone.txt": "needle" } })

  it.instance("finds matches in tmp instance", function* () {
    const test = yield* TestInstance
    const first = path.join(test.directory, "first.txt")
    const second = path.join(test.directory, "second.txt")
    yield* Effect.promise(() => Bun.write(first, "line1\nline2\nline3"))
    yield* Effect.promise(() => Bun.write(second, "other line"))
    const grep = yield* (yield* GrepTool).init()
    const result = yield* grep.execute({ pattern: "line", path: test.directory }, ctx)
    expect(result.metadata.matches).toBe(4)
    const output = result.output.split(/[\r\n]+/).join("\n")
    expect(output).toContain(`${AppFileSystem.resolve(first)}:\n  Line 1: line1\n  Line 2: line2\n  Line 3: line3`)
    expect(output).toContain(`${AppFileSystem.resolve(second)}:\n  Line 1: other line`)
  })

  it.instance("supports exact file paths", function* () {
    const test = yield* TestInstance
    const file = path.join(test.directory, "test.txt")
    yield* Effect.promise(() => Bun.write(file, "line1\nline2\nline3"))
    const grep = yield* (yield* GrepTool).init()
    const result = yield* grep.execute({ pattern: "line2", path: file }, ctx)
    expect(result.metadata.matches).toBe(1)
    expect(result.output).toContain(file)
    expect(result.output).toContain("Line 2: line2")
  })

  const posixTest = process.platform === "win32" ? it.instance.skip : it.instance
  posixTest("does not ask for external_directory when alias path is allowed", () =>
    Effect.gen(function* () {
      yield* TestInstance
      const tmp = yield* Effect.acquireRelease(
        Effect.promise(() => fs.mkdtemp(path.join(os.tmpdir(), "redcode-grep-alias-"))),
        (dir) => Effect.promise(() => fs.rm(dir, { recursive: true, force: true })),
      )
      const real = path.join(tmp, "real")
      const alias = path.join(tmp, "alias")
      yield* Effect.promise(() => fs.mkdir(real))
      yield* Effect.promise(() => fs.symlink(real, alias, "dir"))
      yield* Effect.promise(() => Bun.write(path.join(real, "test.txt"), "needle"))

      const ruleset = Permission.fromConfig({ grep: "allow", external_directory: { [path.join(alias, "*")]: "allow" } })
      const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
      const next: Tool.Context = {
        ...ctx,
        ask: (req) =>
          Effect.sync(() => {
            const needsAsk = req.patterns.some(
              (pattern) => Permission.evaluate(req.permission, pattern, ruleset).action !== "allow",
            )
            if (needsAsk) requests.push(req)
          }),
      }

      const grep = yield* (yield* GrepTool).init()
      const result = yield* grep.execute({ pattern: "needle", path: alias, include: "*.txt" }, next)

      expect(result.metadata.matches).toBe(1)
      expect(requests.find((req) => req.permission === "external_directory")).toBeUndefined()
    }),
  )

  scout.instance("does not ask for external_directory permission inside configured git references", function* () {
    yield* TestInstance
    const appfs = yield* AppFileSystem.Service
    const cache = path.join(Global.Path.repos, "github.com", "redcode-grep-reference", "repo")
    yield* appfs.remove(cache, { recursive: true }).pipe(Effect.ignore)
    yield* Effect.addFinalizer(() => appfs.remove(cache, { recursive: true }).pipe(Effect.ignore))

    const source = yield* tmpdirScoped({ git: true })
    const remoteRoot = yield* tmpdirScoped()
    const remoteDir = path.join(remoteRoot, "redcode-grep-reference")
    const remoteRepo = path.join(remoteDir, "repo.git")
    yield* appfs.writeWithDirs(path.join(source, "src", "notes.md"), "needle\n")
    yield* git(source, ["add", "."])
    yield* git(source, ["commit", "-m", "add notes"])
    yield* appfs.makeDirectory(remoteDir, { recursive: true }).pipe(Effect.orDie)
    yield* git(remoteRoot, ["clone", "--bare", source, remoteRepo])

    const requests: Array<Omit<Permission.Request, "id" | "sessionID" | "tool">> = []
    const next: Tool.Context = {
      ...ctx,
      ask: (req) =>
        Effect.sync(() => {
          requests.push(req)
        }),
    }

    const grep = yield* (yield* GrepTool).init()
    const result = yield* githubBase(
      `file://${remoteRoot}/`,
      grep.execute({ pattern: "needle", path: path.join(cache, "src"), include: "*.md" }, next),
    )

    expect(result.metadata.matches).toBe(1)
    expect(full(result.output)).toContain(full(path.join(cache, "src", "notes.md")))
    expect(requests.find((req) => req.permission === "external_directory")).toBeUndefined()
  }, { config: { reference: { docs: "redcode-grep-reference/repo" } } })
})
